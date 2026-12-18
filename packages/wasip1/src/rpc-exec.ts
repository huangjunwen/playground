/// <reference path="./jspi.d.ts" />
// The exec RPC service: contract, client and server in one module. It is the
// worker's lifecycle — `init` builds the Vfs from a backend config, `run`
// executes a wasm program against it. `worker.ts` serves it, `host.ts` calls it.

import { FdFlags, Result, Rights } from './consts';
import { DirFd } from './fd-dir';
import { PipeReadFd, PipeWriteFd } from './fd-pipe';
import { FdTable } from './fd-table';
import { FsError, type Vfs } from './fs';
import { createVfs } from './fs-registry';
import { createWasiImports, ProcExit, type WasiCtx } from './imports';
import type { RpcClient } from './ipc';
import { createStreamConsumer, createStreamProvider, transfer } from './ipc-mp';

// ---- Contract ----

/** RPC method names of the exec service; the keys of `ExecProtocol`. */
export const ExecMethodNames = {
  INIT: 'init',
  RUN: 'run',
} as const;

export type ExecProtocol = {
  /** Build the worker-side Vfs from a backend config. */
  [ExecMethodNames.INIT](config: Record<string, unknown>): Promise<void>;
  /** Run a wasm program to completion. */
  [ExecMethodNames.RUN](args: ExecArgs): Promise<ExecResult>;
};

/** How a run ended. */
export interface ExecResult {
  /** Exit code passed to `proc_exit`; null when the guest ended without calling it. */
  code: number | null;
  /** Why the run ended without `proc_exit` (start-up error, trap); null on a normal exit. */
  error: string | null;
}

/** Optional per-exec switches passed to the worker. */
export interface ExecOptions {
  /** Set `FdFlags.NONBLOCK` on stdin (fd 0) before `_start`. */
  nbStdin?: boolean;
  /** Set `FdFlags.NONBLOCK` on stdout (fd 1) before `_start`. */
  nbStdout?: boolean;
  /** Set `FdFlags.NONBLOCK` on stderr (fd 2) before `_start`. */
  nbStderr?: boolean;
}

export interface ExecConfig {
  wasmUrl: string;
  args?: string[];
  env?: Record<string, string>;
  options?: ExecOptions;
}

/** Payload of `run`: the `ExecConfig` with its optional fields defaulted, plus the stdio ports. */
export type ExecArgs = Required<ExecConfig> & {
  stdinPort: MessagePort;
  stdoutPort: MessagePort;
  stderrPort: MessagePort;
};

// ---- Client ----

/** Calls the exec methods of a worker over an RPC channel. */
export class ExecClient {
  constructor(private readonly _rpc: RpcClient) {}

  init(config: Record<string, unknown>): Promise<void> {
    return this._rpc.call<void>(ExecMethodNames.INIT, [config]);
  }

  /** `run` takes ownership of the stdio ports: a MessagePort cannot be cloned,
   *  only moved, so they are transferred with the call. */
  run(args: ExecArgs): Promise<ExecResult> {
    return this._rpc.call<ExecResult>(ExecMethodNames.RUN, [
      {
        ...args,
        stdinPort: transfer(args.stdinPort),
        stdoutPort: transfer(args.stdoutPort),
        stderrPort: transfer(args.stderrPort),
      },
    ]);
  }
}

// ---- Server ----

/** Serve the exec methods. Owns the worker's Vfs (built by `init`) and its
 *  compiled-module cache; `getVfs` lets other services reach that Vfs. */
export function createExecServer(): { protocol: ExecProtocol; getVfs: () => Vfs } {
  let busy = false;
  let vfs: Vfs = null!;
  const moduleCache = new Map<string, WebAssembly.Module>();

  async function init(config: Record<string, unknown>): Promise<void> {
    vfs = await createVfs(config);
  }

  // run owns a whole wasm execution; a guest that ends without proc_exit is
  // reported through the result, not as a rejection.
  async function run(args: ExecArgs): Promise<ExecResult> {
    if (busy) throw new FsError(Result.EBUSY);
    busy = true;
    const fdTable = new FdTable();

    try {
      const stdinFd = new PipeReadFd(createStreamConsumer(args.stdinPort));
      fdTable.open(stdinFd, Rights.FD_READ, {
        fd: 0,
        onClose: () => args.stdinPort.close(),
      });
      const stdoutFd = new PipeWriteFd(createStreamProvider(args.stdoutPort));
      fdTable.open(stdoutFd, Rights.FD_WRITE, {
        fd: 1,
        onClose: () => args.stdoutPort.close(),
      });
      const stderrFd = new PipeWriteFd(createStreamProvider(args.stderrPort));
      fdTable.open(stderrFd, Rights.FD_WRITE, {
        fd: 2,
        onClose: () => args.stderrPort.close(),
      });
      // Set before the guest starts, so fd_fdstat_get reports them and the
      // guest's own fd_fdstat_set_flags still wins.
      const options = args.options;
      if (options?.nbStdin) stdinFd.setFlags(FdFlags.NONBLOCK);
      if (options?.nbStdout) stdoutFd.setFlags(FdFlags.NONBLOCK);
      if (options?.nbStderr) stderrFd.setFlags(FdFlags.NONBLOCK);

      const root = vfs.open('/', {
        create: false,
        exclusive: false,
        truncate: false,
        directory: true,
      });
      if (root.kind !== 'dir') throw new Error('root is not a directory');
      const rootEntries = root.backend.list();
      fdTable.open(new DirFd(rootEntries, '/'), Rights.FD_READ, { fd: 3 });

      const mod = await getModule(moduleCache, args.wasmUrl);

      let instance: WebAssembly.Instance;
      const ctx: WasiCtx = {
        getMem: () => new Uint8Array((instance.exports.memory as WebAssembly.Memory).buffer),
        wrapSuspending,
        fdTable,
        vfs,
        args: args.args,
        env: args.env,
      };
      instance = await WebAssembly.instantiate(mod, {
        wasi_snapshot_preview1: createWasiImports(ctx),
      });

      await WebAssembly.promising(instance.exports._start as () => void)();
      return { code: 0, error: null };
    } catch (e) {
      if (e instanceof ProcExit) return { code: e.code, error: null };
      return { code: null, error: e instanceof Error ? e.message : String(e) };
    } finally {
      try {
        fdTable.closeAll();
      } finally {
        busy = false;
      }
    }
  }

  return {
    protocol: {
      [ExecMethodNames.INIT]: init,
      [ExecMethodNames.RUN]: run,
    },
    getVfs: () => vfs,
  };
}

// ---- internal ----

// The worker is a JSPI environment (it relies on WebAssembly.promising for
// _start), so wrapSuspending is the real WebAssembly.Suspending.
const wrapSuspending: WasiCtx['wrapSuspending'] = fn => new WebAssembly.Suspending(fn);

async function getModule(
  moduleCache: Map<string, WebAssembly.Module>,
  wasmUrl: string,
): Promise<WebAssembly.Module> {
  let mod = moduleCache.get(wasmUrl);
  if (!mod) {
    const res = await fetch(wasmUrl);
    if (!res.ok) throw new Error(`failed to fetch ${wasmUrl}: HTTP ${res.status}`);
    mod = await WebAssembly.compile(await res.arrayBuffer());
    moduleCache.set(wasmUrl, mod);
  }
  return mod;
}
