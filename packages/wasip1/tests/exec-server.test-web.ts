import { describe, expect, it } from 'vitest';
import { memoryVfsFactory } from '../src/fs-mem';
import { registerVfs } from '../src/fs-registry';
import { createExecServer, type ExecArgs } from '../src/rpc-exec';
import { createFsServer, FsMethodNames } from '../src/rpc-fs';

const TIMEOUT = 30_000;

function wasmUrl(base64: string): string {
  const binary = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return URL.createObjectURL(new Blob([bytes], { type: 'application/wasm' }));
}

/*
(module
  (memory (export "memory") 1)
  (func (export "_start")
    unreachable))
*/
const TRAP_URL = wasmUrl('AGFzbQEAAAABBAFgAAADAgEABQMBAAEHEwIGbWVtb3J5AgAGX3N0YXJ0AAAKBQEDAAAL');

/** A `run` payload with fresh stdio ports: a port is moved by the call, so it cannot be reused. */
function trapArgs(): ExecArgs {
  return {
    wasmUrl: TRAP_URL,
    args: [],
    env: {},
    options: {},
    stdinPort: new MessageChannel().port2,
    stdoutPort: new MessageChannel().port2,
    stderrPort: new MessageChannel().port2,
  };
}

// The worker's own one-run-at-a-time guard. `WasiHost` throws before it sends
// a second run, so only a caller of the protocol reaches it.
describe('exec server run()', () => {
  it(
    'answers a second run with busy while the first is in flight',
    async () => {
      // worker.ts is what registers the backends; this test serves in its place.
      registerVfs('memory', memoryVfsFactory);
      const fs = createFsServer();
      const { protocol } = createExecServer({ getVfs: fs.getVfs });
      await fs.protocol[FsMethodNames.INIT]({ backend: 'memory' });

      const first = protocol.run(trapArgs());
      expect(await protocol.run(trapArgs())).toEqual({
        code: null,
        error: { kind: 'busy', message: 'a run is already in progress' },
      });

      expect(await first).toEqual({
        code: null,
        error: { kind: 'failed', message: 'unreachable' },
      });
    },
    TIMEOUT,
  );
});
