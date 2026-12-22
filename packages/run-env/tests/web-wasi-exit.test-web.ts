import { describe, expect, it } from 'vitest';
import { WebWasiRunEnv } from '../src/web/web-wasi';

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

/** The error a reader of `stream` ends with; undefined when it reaches EOF. */
async function readFailure(stream: ReadableStream): Promise<string | undefined> {
  const reader = stream.getReader();
  try {
    // Read to the end: the chunks themselves are not what is under test.
    while (!(await reader.read()).done);
    return undefined;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

describe('WebWasiRunEnv: how a run ends', () => {
  it(
    'a program failure rejects exit with the reason',
    async () => {
      const env = await WebWasiRunEnv.create();
      const handle = env.run({ program: TRAP_URL, args: [] });
      await expect(handle.exit).rejects.toMatchObject({ kind: 'failed', message: 'unreachable' });
      env.terminate();
    },
    TIMEOUT,
  );

  it(
    "terminate rejects exit as lost: 'worker terminated'",
    async () => {
      const env = await WebWasiRunEnv.create();
      const handle = env.run({ program: TRAP_URL, args: [] });
      const stdout = readFailure(handle.stdout);
      env.terminate();
      await expect(handle.exit).rejects.toMatchObject({
        kind: 'lost',
        message: 'worker terminated',
      });
      // Its readers fail too, instead of waiting for an EOF that cannot come.
      expect(await stdout).toBe('stream consumer cancelled: worker terminated');
    },
    TIMEOUT,
  );

  it(
    'a second run while one is in progress throws',
    async () => {
      const env = await WebWasiRunEnv.create();
      const first = env.run({ program: TRAP_URL, args: [] });
      expect(() => env.run({ program: TRAP_URL, args: [] })).toThrow(
        'a run is already in progress',
      );
      await expect(first.exit).rejects.toMatchObject({ kind: 'failed', message: 'unreachable' });
      env.terminate();
    },
    TIMEOUT,
  );
});
