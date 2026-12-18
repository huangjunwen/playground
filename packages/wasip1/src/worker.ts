/// <reference lib="webworker" />
// WASI Preview 1 worker entry point. Serves the exec and fs RPC methods over
// the control channel: init (build Vfs from config), run (instantiate +
// execute wasm) and path-based Vfs access.
// stdin/stdout/stderr travel on separate host-supplied MessagePorts.

import { memoryVfsFactory } from './fs-mem';
import { registerVfs } from './fs-registry';
import { createRpcServer } from './ipc-mp';
import { createExecServer, type ExecProtocol } from './rpc-exec';
import { createFsServer, type FsProtocol } from './rpc-fs';

// Register vfs factories.
registerVfs('memory', memoryVfsFactory);

// ---- Bootstrapping ----
const exec = createExecServer();
const protocol: ExecProtocol & FsProtocol = {
  ...exec.protocol,
  ...createFsServer({ getVfs: exec.getVfs }),
};
createRpcServer(self as unknown as Worker, protocol);
