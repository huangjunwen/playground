/** Program execution environment — a general abstraction for running programs
 *  and manipulating their filesystem, regardless of whether the program runs
 *  as web WASM, node WASI, or a native binary. */

/** A program execution environment: provides filesystem access plus the
 *  ability to run commands. */
export interface RunEnv {
  /** Backend identifier (e.g. 'web-wasi', 'node-wasi', 'node-native'). */
  readonly name: string;
  readonly fs: Fs;
  run(cmd: Command): RunHandle;
  /** Terminate the execution environment */
  terminate(): void;
}

/** Command to execute via {@link RunEnv.run}. */
export interface Command {
  /** Program to run. Interpretation is implementation-specific:
   *  - web WASM: resolved URL of the `.wasm` binary
   *  - node WASI: absolute path to the `.wasm` binary on the host
   *  - native: binary name (resolved via PATH) or absolute path */
  program: string;
  args: string[];
  env?: Record<string, string>;
  /** Backend-defined switches, opaque to this layer */
  options?: Record<string, unknown>;
}

/** Handle to a running command. */
export interface RunHandle {
  stdin: WritableStream<ArrayBuffer>;
  stdout: ReadableStream<ArrayBuffer>;
  stderr: ReadableStream<ArrayBuffer>;
  /** Resolves with the exit code. Rejects when there is none: the process was
   *  killed by a signal (node), or never reached its exit — a trap, a failed
   *  start-up, a lost worker (web). */
  exit: Promise<number>;
}

/** Path-based whole-file filesystem interface. Methods are async round-trips
 *  — each operation opens, performs the op, and closes. */
export interface Fs {
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
  mkdir(path: string, opts?: { recursive?: boolean }): Promise<void>;
  stat(path: string): Promise<StatInfo>;
  remove(path: string): Promise<void>;
  listDir(path: string): Promise<DirEntry[]>;
  rename(oldPath: string, newPath: string): Promise<void>;
}

/** Result of {@link Fs.stat}. */
export interface StatInfo {
  size: number;
  isDirectory: boolean;
}

/** A directory entry listing. */
export interface DirEntry {
  name: string;
  isDirectory: boolean;
}
