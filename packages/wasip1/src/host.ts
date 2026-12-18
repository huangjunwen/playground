// Main-thread driver for WASI Preview 1. Spawns a worker and exposes Web
// Streams for stdin/stdout/stderr plus the run result.

import { type RpcClient, toReadableStream, toWritableStream } from './ipc';
import { createRpcClient, createStreamConsumer, createStreamProvider } from './ipc-mp';
import { type ExecArgs, ExecClient, type ExecConfig, type ExecResult } from './rpc-exec';
import { FsClient } from './rpc-fs';

export interface ExecHandle {
  stdin: WritableStream<ArrayBuffer>;
  stdout: ReadableStream<ArrayBuffer>;
  stderr: ReadableStream<ArrayBuffer>;
  /** Resolves when the run ends: `code` is the `proc_exit` code, or null with
   *  `error` set when the guest ended without calling it. Rejects only when the
   *  worker itself is gone. */
  exit: Promise<ExecResult>;
}

export class WasiHost {
  private readonly worker: Worker;
  private readonly rpc: RpcClient;
  private readonly exec: ExecClient;

  constructor() {
    this.worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
    this.rpc = createRpcClient(this.worker);
    this.exec = new ExecClient(this.rpc);
  }

  /** Build the worker-side Vfs from a backend config and return an FsClient
   *  for host-side path operations over RPC. */
  async init(config: Record<string, unknown>): Promise<FsClient> {
    await this.exec.init(config);
    return new FsClient(this.rpc);
  }

  /** Run a wasm program. Returns stdio streams and the run-result promise
   *  synchronously; the caller drives the streams while awaiting the result.
   *  Three MessageChannels are created per invocation for stdin/stdout/stderr. */
  run(config: ExecConfig): ExecHandle {
    const stdinCh = new MessageChannel();
    const stdoutCh = new MessageChannel();
    const stderrCh = new MessageChannel();

    const stdin = toWritableStream(createStreamProvider(stdinCh.port1));
    const stdout = toReadableStream(createStreamConsumer(stdoutCh.port1));
    const stderr = toReadableStream(createStreamConsumer(stderrCh.port1));

    const args: ExecArgs = {
      wasmUrl: config.wasmUrl,
      args: config.args ?? [],
      env: config.env ?? {},
      options: config.options ?? {},
      stdinPort: stdinCh.port2,
      stdoutPort: stdoutCh.port2,
      stderrPort: stderrCh.port2,
    };
    const exit = this.exec.run(args);

    return { stdin, stdout, stderr, exit };
  }

  /** Abort the worker. Pending RPC calls reject with "rpc client disposed". */
  terminate(): void {
    this.rpc.dispose();
    this.worker.terminate();
  }
}
