# @playground/wasip1

A hand-rolled WASI Preview 1 runtime. Its core shape is a main-thread `WasiHost` plus a Web Worker executing the wasm with JSPI handling blocking semantics. It contains an fd layer, a virtual file system (with pluggable backends), and transport-agnostic RPC / byte-stream IPC infrastructure.

## API surface

| Export | Purpose |
| --- | --- |
| `WasiHost` | Main-thread entry: constructor spawns the worker; `init(config)` builds the worker-side Vfs and returns a `FsClient`; `run(ExecConfig)` synchronously returns `{stdin, stdout, stderr, exit}` (stdio via per-call MessageChannels) — `exit` resolves with the `proc_exit` code or rejects with an `ExecError`, and a second `run` before the previous one exited throws; `terminate()` |
| `ExecConfig` | `wasmUrl`, `args`, `env`, and `options?` |
| `ExecOptions` | Optional per-exec switches (currently `nbStdin` / `nbStdout` / `nbStderr` to set `FdFlags.NONBLOCK` on stdio fds before `_start`) |
| `ExecError` | Why a run has no exit code: thrown by `run` when it cannot start one, and the rejection of `exit` otherwise; `kind` is one of `busy`, `failed`, `lost` |
| `FsClient` / `createFsServer` | RPC client/server pair for the worker-side Vfs: `init` builds it from a backend config, the other methods are path-level async fs access (an `FsError` crosses the wire as `{name, message, payload}` and arrives as a plain `Error`; the errno is in `payload.errno`) |
| `ExecProtocol` / `ExecMethodNames` / `ExecServerDeps` / `FsProtocol` / `FsMethodNames` / `ExecArgs` / `ExecResult` / `ExecErrorKind` | The RPC contract between `WasiHost` and the worker, each service with its client and server in one module (`src/rpc-exec.ts`, `src/rpc-fs.ts`): method names and server-side signatures for exec (`run`) and fs (`fs.init`, which builds the Vfs, plus `fs.*`); `ExecArgs` is the `run` payload (`ExecConfig` with defaults applied, plus the stdio ports); `ExecResult` is the `run` result as the worker reports it, plain data: `{ code, error: null }` after `proc_exit`, otherwise `{ code: null, error: { kind, message } }` |
| `Vfs` / `FileBackend` / `DirBackend` / `FsError` | Synchronous VFS abstraction (paths must already be normalized) |
| `MemoryVfs` / `registerVfs` / `createVfs` | Pure-memory backend + a registry dispatching on `config.backend` |
| `Fd` / `FileFd` / `DirFd` / `PipeReadFd` / `PipeWriteFd` / `FdTable` | fd layer (vtable-based; unimplemented ops throw `UnsupportedError`) |
| `createWasiImports` / `WasiCtx` | Build the `wasi_snapshot_preview1` import object for custom hosts/tests |
| `RpcClient`/`RpcServer`, `StreamProvider`/`StreamConsumer`, `DEFAULT_DISPOSE_REASON` | MessagePort/Worker RPC + one-way byte streams with explicit state machines; `toReadableStream`/`toWritableStream` adapters; `RpcClient.dispose(reason?)` rejects pending and later calls — with `DEFAULT_DISPOSE_REASON` when no reason is given — while `RpcServer.dispose()` only stops listening |
| `Result`, `Rights`, `Filetype`, `Oflags`, … | WASI constants |

## Usage

```ts
const host = new WasiHost();
const fs = await host.init({ backend: 'memory' }); // FsClient
await fs.writeFile('/root/hello.txt', bytes);

const handle = host.run({ wasmUrl, args: ['prog'], env: {} });
await handle.stdin.write(encoder.encode('input'));
const code = await handle.exit; // proc_exit code; rejects with an ExecError when there is none
host.terminate();
```

## Caveats

- **JSPI required on the web**: `_start` is wrapped with `WebAssembly.Suspending`/`promising`; `fd_read`/`fd_write`, `poll_oneoff`, and `sched_yield` may suspend (this is how pipe blocking reads work). `WasiCtx.wrapSuspending` can inject an identity function to degrade in non-JSPI environments (Node, tests)
- A suspended run yields the worker's event loop, so RPC calls (including `FsClient`) keep being answered while the guest is parked
- `nbStdin` avoids suspending the wasm stack on an empty stdin (`EAGAIN` per standard `O_NONBLOCK`); `nbStdout` / `nbStderr` only affect `fd_fdstat_get` since write pipes never block
- `exit` resolves with the `proc_exit` code and rejects with an `ExecError` when there is none: `failed` (the program could not be started, or aborted while running), or `lost` (the worker was terminated or crashed mid-run). stderr carries only the guest's own bytes
- The wasm module is fetched via `fetch(wasmUrl)` and compile-cached by URL
- One `run` at a time per worker: a second `run` throws an `ExecError` of kind `busy` without starting anything (through the raw protocol the worker instead answers the result `{ code: null, error: { kind: 'busy', … } }`); fds 0/1/2 are stdio pipes, fd 3 is the Vfs root
- The worker-side Vfs is synchronous; everything on the host side goes through RPC and becomes async
- After `terminate()`, pending RPC calls reject with "worker terminated" and the run in flight — and any later one — rejects as `lost`; whatever that run left unread on stdout/stderr fails with a `CancelledError` (after draining what was buffered), since a killed worker cannot send EOF; stream payloads may be transferred (detached) — do not reuse passed ArrayBuffers
- An uncaught error in the worker, or a failure to load it, fails the pending calls the same way (`lost`, message `worker error: …`) and terminates the worker. An unhandled promise rejection counts too: the worker rethrows it from its `unhandledrejection` listener, which raises the same `error` event on the host
