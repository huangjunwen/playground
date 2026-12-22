# @playground/run-env

A unified "program execution environment" abstraction: run programs (`run`) and manipulate their file systems (`fs`) through one interface, erasing the differences between three backends — WASI wasm on the web, WASI wasm on Node, and native binaries on Node.

## API surface

The root entry exports the types; implementations live on platform sub-paths.

| Export | Purpose |
| --- | --- |
| `RunEnv` | `name` / `fs: Fs` / `run(cmd): RunHandle` / `terminate()` |
| `Command` | `program` is interpreted by the backend: URL (web-wasi), host-absolute path (node-wasi), or PATH binary name (node-native); `options` is an opaque `Record<string, unknown>` — each backend reads the keys it defines and ignores the rest (web-wasi forwards it to wasip1's `ExecOptions`, node-wasi reads `nbStdin` and `nodeFlags`, node-native none) |
| `RunHandle` | `stdin/stdout/stderr` as Web Streams + `exit: Promise<number>` — resolves with the exit code, rejects when there is none (see Caveats) |
| `Fs` | Path-level, whole-file, fully async file-system interface |
| `./node` → `NodeWasiRunEnv` | Spawns a child Node process running `node:wasi`; `preopens` map guest→host paths |
| `./node` → `NativeRunEnv` | Spawns native processes directly (no sandbox) |
| `./web` → `WebWasiRunEnv` | Static `create(config)`; wraps `WasiHost` from `@playground/wasip1` |

Construction takes only the filesystem in every backend — `preopens` for `NodeWasiRunEnv`, the Vfs `config` for `WebWasiRunEnv.create` — because `fs` needs it before any run. How a run executes is per run, in `Command.options`.

## Usage

```ts
// web
const env = await WebWasiRunEnv.create({ backend: 'memory' });
// node
const env = new NodeWasiRunEnv({ preopens: { '/root': '/tmp/host-root' } });

const handle = env.run({ program, args: ['als', '--raw'], env: { HOME: '/root' } });
const code = await handle.exit; // stdout/stderr are ReadableStream<ArrayBuffer>

await env.fs.writeFile('/root/Main.agda', bytes);
env.terminate();
```

## Relationships

Depends on `@playground/wasip1` (the web backend embeds `WasiHost`; `fs` is the RPC version of `FsClient`).

## Caveats

- `exit` resolves with the program's exit code and rejects when there is none. On node the process was killed by a signal (`killed by SIGKILL`); on web-wasi the program never reached `proc_exit` (a trap, a failed start-up) or the worker was lost — the rejection is wasip1's `ExecError`, whose `kind` says which. There is no `128+N` code for a kill, unlike a shell. A second `run` while one is in progress throws. After `terminate()` the streams of the killed run end at once: on node they reach EOF, on web-wasi they fail (`CancelledError`) because a dead worker sends no EOF
- `NodeWasiRunEnv` spawns a fresh child Node process per `run` call (`node:wasi` `start()` blocks synchronously) and needs `--experimental-wasi-unstable-preview1`
- On node-wasi, `options.nbStdin` flips `O_NONBLOCK` on the child's real stdin: an empty read returns `EAGAIN` instead of freezing the child; `options.nodeFlags` are extra CLI flags for the child Node process (e.g. `--liftoff-only`). `options` is untyped, so a misspelt key is ignored silently — that freeze is the symptom
- The two Node backends only track the **last** `run`'s child process — `terminate()` kills only that one
- `Fs` is a whole-file API (open-op-close per operation), not a streaming/handle-based fs
