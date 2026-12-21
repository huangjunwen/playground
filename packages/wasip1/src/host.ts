// Main-thread driver for WASI Preview 1. Spawns a worker and exposes Web
// Streams for stdin/stdout/stderr plus the run result.

import { type RpcClient, toReadableStream, toWritableStream } from './ipc';
import { createRpcClient, createStreamConsumer, createStreamProvider } from './ipc-mp';
import {
  type ExecArgs,
  ExecClient,
  type ExecConfig,
  type ExecErrorKind,
  type ExecResult,
} from './rpc-exec';
import { FsClient } from './rpc-fs';

export interface ExecHandle {
  stdin: WritableStream<ArrayBuffer>;
  stdout: ReadableStream<ArrayBuffer>;
  stderr: ReadableStream<ArrayBuffer>;
  /** Resolves with the `proc_exit` code. Rejects with an `ExecError` when the
   *  run has none: the program failed, or the worker was lost. */
  exit: Promise<number>;
}

/** Why a run has no exit code: the rejection of `ExecHandle.exit`, and what
 *  `WasiHost.run` throws when it cannot start a run. */
export class ExecError extends Error {
  constructor(
    readonly kind: ExecErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'ExecError';
  }
}

export class WasiHost {
  private readonly worker: Worker;
  private readonly rpc: RpcClient;
  private readonly exec: ExecClient;
  // Mirrors the worker's own one-run-at-a-time guard (it clears its flag before
  // answering), so a second `run` fails here at the call site rather than
  // returning a live-looking handle whose streams lead nowhere.
  private _exit: Promise<number> | null = null;

  constructor() {
    this.worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
    this.rpc = createRpcClient(this.worker);
    this.exec = new ExecClient(this.rpc);
    // An uncaught error (or a failure to load the worker script) leaves the
    // worker unable to answer: fail the pending calls instead of hanging.
    this.worker.addEventListener('error', e => {
      this.rpc.dispose(new Error(e.message ? `worker error: ${e.message}` : 'worker error'));
      this.worker.terminate();
    });
  }

  /** Build the worker-side Vfs from a backend config and return an FsClient
   *  for host-side path operations over RPC. */
  async init(config: Record<string, unknown>): Promise<FsClient> {
    const fs = new FsClient(this.rpc);
    await fs.init(config);
    return fs;
  }

  /** Run a wasm program. Returns stdio streams and the exit-code promise
   *  synchronously; the caller drives the streams while awaiting the exit.
   *  Three MessageChannels are created per invocation for stdin/stdout/stderr.
   *  One run at a time: a `run` before the previous one exited throws. */
  run(config: ExecConfig): ExecHandle {
    if (this._exit) throw new ExecError('busy', 'a run is already in progress');
    const stdinCh = new MessageChannel();
    const stdoutCh = new MessageChannel();
    const stderrCh = new MessageChannel();

    const stdoutConsumer = createStreamConsumer(stdoutCh.port1);
    const stderrConsumer = createStreamConsumer(stderrCh.port1);
    const stdin = toWritableStream(createStreamProvider(stdinCh.port1));
    const stdout = toReadableStream(stdoutConsumer);
    const stderr = toReadableStream(stderrConsumer);

    const args: ExecArgs = {
      wasmUrl: config.wasmUrl,
      args: config.args ?? [],
      env: config.env ?? {},
      options: config.options ?? {},
      stdinPort: stdinCh.port2,
      stdoutPort: stdoutCh.port2,
      stderrPort: stderrCh.port2,
    };
    const exit = (async (): Promise<number> => {
      let result: ExecResult;
      try {
        result = await this.exec.run(args);
      } catch (e) {
        // The call got no answer: its client was disposed, which happens when
        // rpc.dispose is called:
        //   - terminate() -> rpc.dispose('worker terminated')
        //   - worker script failed to load / uncaught error / unhandled rejection
        //     -> worker 'error' event -> rpc.dispose('worker error: …')
        const reason = e instanceof Error ? e.message : String(e);
        // The worker is gone, so no EOF will reach stdout/stderr: readers would
        // wait forever. End the streams here; buffered bytes still drain first.
        stdoutConsumer.cancel(reason);
        stderrConsumer.cancel(reason);
        throw new ExecError('lost', reason);
      }
      // The worker answered, so it is alive — and its `run` closes the stdio
      // pipes before answering, which sends EOF: nothing to end here.
      if (result.error !== null) {
        // The worker's `run` caught the failure itself:
        //   wasm not fetched / compiled / instantiated, or trapped while running
        //     -> closes its fds -> { code: null, error: { kind: 'failed' } }
        //   (a `busy` answer cannot get here: `run` above refuses a second run)
        throw new ExecError(result.error.kind, result.error.message);
      }
      // _start returned -> { code: 0 };  proc_exit(n) -> { code: n }
      return result.code;
    })();
    this._exit = exit;
    const release = (): void => {
      this._exit = null;
    };
    // Whichever way the run ends, the worker is free for the next one.
    exit.then(release, release);

    return { stdin, stdout, stderr, exit };
  }

  /** Abort the worker. The run in flight — and any later one — rejects with an
   *  `ExecError` of kind `lost`, and its unread stdout/stderr fail rather than
   *  stay open; other pending RPC calls reject too. */
  terminate(): void {
    this.rpc.dispose(new Error('worker terminated'));
    this.worker.terminate();
  }
}
