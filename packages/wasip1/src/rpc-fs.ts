/**
 * The fs RPC service: contract, client and server in one module. `init` builds
 * the worker-side Vfs from a backend config; every other method is stateless
 * path-based access to it (whole-file reads/writes, no handle table): the
 * server wraps that sync `Vfs` (open + op + close per call), the client
 * forwards each call over RPC. An `FsError` crosses the wire as
 * `{ name, message, payload }` (`ipc-mp.ts`) and arrives as a plain `Error`
 * carrying those fields: the errno is in `payload.errno`, and
 * `instanceof FsError` no longer holds.
 */

import { Filetype, Result } from './consts';
import { type DirBackend, type FileBackend, FsError, type Vfs } from './fs';
import { createVfs } from './fs-registry';
import type { RpcClient } from './ipc';
import { mkdir, mkdirRecursive, normalizePath } from './path';

// ---- Contract ----

/** RPC method names of the fs service; the keys of `FsProtocol`. */
export const FsMethodNames = {
  INIT: 'fs.init',
  READ_FILE: 'fs.readFile',
  WRITE_FILE: 'fs.writeFile',
  LIST_DIR: 'fs.listDir',
  STAT: 'fs.stat',
  REMOVE: 'fs.remove',
  RENAME: 'fs.rename',
  MKDIR: 'fs.mkdir',
} as const;

export type FsProtocol = {
  /** Build the worker-side Vfs from a backend config. */
  [FsMethodNames.INIT](config: Record<string, unknown>): Promise<void>;
  [FsMethodNames.READ_FILE](path: string): Uint8Array;
  [FsMethodNames.WRITE_FILE](path: string, data: Uint8Array): void;
  [FsMethodNames.LIST_DIR](path: string): { name: string; isDirectory: boolean }[];
  [FsMethodNames.STAT](path: string): { size: number; isDirectory: boolean };
  [FsMethodNames.REMOVE](path: string): void;
  [FsMethodNames.RENAME](oldPath: string, newPath: string): void;
  [FsMethodNames.MKDIR](path: string, opts?: { recursive?: boolean }): void;
};

// ---- Client ----

/** Async path-based filesystem backed by an RPC channel to the worker.
 *  Each method is one round-trip; the server holds no per-handle state. */
export class FsClient {
  constructor(private readonly _rpc: RpcClient) {}

  init(config: Record<string, unknown>): Promise<void> {
    return this._rpc.call<void>(FsMethodNames.INIT, [config]);
  }

  readFile(path: string): Promise<Uint8Array> {
    return this._rpc.call<Uint8Array>(FsMethodNames.READ_FILE, [path]);
  }

  writeFile(path: string, data: Uint8Array): Promise<void> {
    return this._rpc.call<void>(FsMethodNames.WRITE_FILE, [path, data]);
  }

  listDir(path: string): Promise<{ name: string; isDirectory: boolean }[]> {
    return this._rpc.call<{ name: string; isDirectory: boolean }[]>(FsMethodNames.LIST_DIR, [path]);
  }

  stat(path: string): Promise<{ size: number; isDirectory: boolean }> {
    return this._rpc.call<{ size: number; isDirectory: boolean }>(FsMethodNames.STAT, [path]);
  }

  remove(path: string): Promise<void> {
    return this._rpc.call<void>(FsMethodNames.REMOVE, [path]);
  }

  rename(oldPath: string, newPath: string): Promise<void> {
    return this._rpc.call<void>(FsMethodNames.RENAME, [oldPath, newPath]);
  }

  /** Create a directory. With `recursive: true`, creates parents and swallows
   *  EEXIST at any level; default `recursive: false` is single-level (parent
   *  must exist, EEXIST if target exists). */
  mkdir(path: string, opts?: { recursive?: boolean }): Promise<void> {
    return this._rpc.call<void>(FsMethodNames.MKDIR, [path, opts]);
  }
}

// ---- Server ----

/** Serve the fs methods. Owns the worker's Vfs, built by `init`; `getVfs`
 *  lets other services reach that Vfs. Until `init` has run there is none:
 *  any other method then fails, and the failure travels back as an error. */
export function createFsServer(): { protocol: FsProtocol; getVfs: () => Vfs } {
  let vfs: Vfs = null!;

  async function init(config: Record<string, unknown>): Promise<void> {
    vfs = await createVfs(config);
  }

  // Stateless: each call opens the path, performs the op, and closes — no
  // handle table persists across calls.
  const openFileRead = (p: string): FileBackend => {
    const r = vfs.open(p, {
      create: false,
      exclusive: false,
      truncate: false,
      directory: false,
    });
    if (r.kind !== 'file') throw new FsError(Result.EISDIR);
    return r.backend;
  };

  const openFileWrite = (p: string): FileBackend => {
    const r = vfs.open(p, {
      create: true,
      exclusive: false,
      truncate: true,
      directory: false,
    });
    if (r.kind !== 'file') throw new FsError(Result.EISDIR);
    return r.backend;
  };

  const openDirList = (p: string): DirBackend => {
    const r = vfs.open(p, {
      create: false,
      exclusive: false,
      truncate: false,
      directory: true,
    });
    if (r.kind !== 'dir') throw new FsError(Result.ENOTDIR);
    return r.backend;
  };

  const protocol: FsProtocol = {
    [FsMethodNames.INIT]: init,

    [FsMethodNames.READ_FILE](path: string): Uint8Array {
      const backend = openFileRead(normalizePath(path));
      try {
        const dst = new Uint8Array(backend.getSize());
        backend.read(0, dst);
        return dst;
      } finally {
        backend.close();
      }
    },

    [FsMethodNames.WRITE_FILE](path: string, data: Uint8Array): void {
      const backend = openFileWrite(normalizePath(path));
      try {
        backend.write(0, data);
        backend.setSize(data.length);
      } finally {
        backend.close();
      }
    },

    [FsMethodNames.LIST_DIR](path: string): { name: string; isDirectory: boolean }[] {
      const backend = openDirList(normalizePath(path));
      try {
        return backend.list().map(e => ({
          name: e.name,
          isDirectory: e.type === Filetype.DIRECTORY,
        }));
      } finally {
        backend.close();
      }
    },

    [FsMethodNames.STAT](path: string): { size: number; isDirectory: boolean } {
      const s = vfs.stat(normalizePath(path));
      return { size: s.size, isDirectory: s.filetype === Filetype.DIRECTORY };
    },

    [FsMethodNames.REMOVE](path: string): void {
      vfs.remove(normalizePath(path));
    },

    [FsMethodNames.RENAME](oldPath: string, newPath: string): void {
      vfs.rename(normalizePath(oldPath), normalizePath(newPath));
    },

    [FsMethodNames.MKDIR](path: string, opts?: { recursive?: boolean }): void {
      const p = normalizePath(path);
      if (opts?.recursive) {
        mkdirRecursive(vfs, p);
      } else {
        mkdir(vfs, p);
      }
    },
  };

  return { protocol, getVfs: () => vfs };
}
