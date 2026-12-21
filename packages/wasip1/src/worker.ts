/// <reference lib="webworker" />
// WASI Preview 1 worker entry point. Serves the exec and fs RPC methods over
// the control channel: fs.init (build Vfs from config), run (instantiate +
// execute wasm) and path-based Vfs access.
// stdin/stdout/stderr travel on separate host-supplied MessagePorts.

import { memoryVfsFactory } from './fs-mem';
import { registerVfs } from './fs-registry';
import { createRpcServer } from './ipc-mp';
import { createExecServer, type ExecProtocol } from './rpc-exec';
import { createFsServer, type FsProtocol } from './rpc-fs';

// A rejection nobody handles raises no `error` event on the host's side, so a
// worker broken by an async bug would look alive there. Rethrow it: an
// uncaught exception in a handler does raise one.
self.addEventListener('unhandledrejection', (e: PromiseRejectionEvent) => {
  throw e.reason;
});

// Register vfs factories.
registerVfs('memory', memoryVfsFactory);

// ---- Bootstrapping ----
const fs = createFsServer();
const protocol: ExecProtocol & FsProtocol = {
  ...createExecServer({ getVfs: fs.getVfs }).protocol,
  ...fs.protocol,
};
createRpcServer(self as unknown as Worker, protocol);
