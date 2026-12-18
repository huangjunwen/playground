import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WasiHost } from '../src/host';
import type { ExecOptions } from '../src/rpc-exec';

const TIMEOUT = 30_000;
const decoder = new TextDecoder();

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

/*
(module
  (import "wasi_snapshot_preview1" "fd_fdstat_get" (func $fd_fdstat_get (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
  (memory (export "memory") 1)
  (func $digit (param $fd i32) (param $dst i32)
    (drop (call $fd_fdstat_get (local.get $fd) (i32.const 8)))
    (i32.store8 (local.get $dst) (i32.add (i32.const 48) (i32.load16_u (i32.const 10)))))
  (func (export "_start")
    (call $digit (i32.const 0) (i32.const 0))
    (call $digit (i32.const 1) (i32.const 1))
    (call $digit (i32.const 2) (i32.const 2))
    (i32.store (i32.const 16) (i32.const 0))
    (i32.store (i32.const 20) (i32.const 3))
    (drop (call $fd_write (i32.const 1) (i32.const 16) (i32.const 1) (i32.const 24)))
    (call $proc_exit (i32.const 0))))
*/
const FDFLAGS_URL = wasmUrl(
  'AGFzbQEAAAABGwVgAn9/AX9gBH9/f38Bf2ABfwBgAn9/AGAAAAJtAxZ3YXNpX3NuYXBzaG90X3ByZXZpZXcxDWZkX2Zkc3RhdF9nZXQAABZ3YXNpX3NuYXBzaG90X3ByZXZpZXcxCGZkX3dyaXRlAAEWd2FzaV9zbmFwc2hvdF9wcmV2aWV3MQlwcm9jX2V4aXQAAgMDAgMEBQMBAAEHEwIGbWVtb3J5AgAGX3N0YXJ0AAQKSgIWACAAQQgQABogAUEwQQovAQBqOgAACzEAQQBBABADQQFBARADQQJBAhADQRBBADYCAEEUQQM2AgBBAUEQQQFBGBABGkEAEAILAEEEbmFtZQEsBAANZmRfZmRzdGF0X2dldAEIZmRfd3JpdGUCCXByb2NfZXhpdAMFZGlnaXQCDAEDAgACZmQBA2RzdA==',
);

async function collect(stream: ReadableStream<ArrayBuffer>): Promise<string> {
  let result = '';
  for await (const chunk of stream) {
    result += decoder.decode(chunk, { stream: true });
  }
  return result + decoder.decode(); // flush
}

describe('worker run()', () => {
  let host: WasiHost;

  beforeEach(async () => {
    host = new WasiHost();
    await host.init({ backend: 'memory' });
  });

  afterEach(() => {
    host.terminate();
  });

  it(
    'reports a failed fetch as the run result and releases the worker for the next run',
    async () => {
      const missing = new URL('/no-such-file.wasm', location.href).href;
      const failed = host.run({ wasmUrl: missing });
      const stderr = collect(failed.stderr);
      await expect(failed.exit).resolves.toEqual({
        code: null,
        error: `failed to fetch ${missing}: HTTP 404`,
      });
      expect(await stderr).toBe('');

      const next = host.run({ wasmUrl: FDFLAGS_URL });
      const stdout = collect(next.stdout);
      await expect(next.exit).resolves.toEqual({ code: 0, error: null });
      expect(await stdout).toBe('000');
    },
    TIMEOUT,
  );

  it(
    'reports a trap as the run result and leaves stderr to the guest',
    async () => {
      const handle = host.run({ wasmUrl: TRAP_URL });
      const stderr = collect(handle.stderr);
      await expect(handle.exit).resolves.toEqual({ code: null, error: 'unreachable' });
      expect(await stderr).toBe('');
    },
    TIMEOUT,
  );

  it.each([
    { name: 'nothing by default', options: undefined, expected: '000' },
    { name: 'NONBLOCK on stdin for nbStdin', options: { nbStdin: true }, expected: '400' },
    { name: 'NONBLOCK on stdout for nbStdout', options: { nbStdout: true }, expected: '040' },
    { name: 'NONBLOCK on stderr for nbStderr', options: { nbStderr: true }, expected: '004' },
  ])(
    'sets $name before _start',
    async ({ options, expected }: { options: ExecOptions | undefined; expected: string }) => {
      const handle = host.run({ wasmUrl: FDFLAGS_URL, options });
      const stdout = collect(handle.stdout);
      await expect(handle.exit).resolves.toEqual({ code: 0, error: null });
      expect(await stdout).toBe(expected);
    },
    TIMEOUT,
  );
});
