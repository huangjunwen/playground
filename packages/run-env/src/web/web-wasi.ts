/** {@link RunEnv} adapter for the web — wraps wasip1's {@link WasiHost} to
 *  implement the generic program-execution interface. The wasm binary runs in
 *  a dedicated Worker; `fs` is the RPC-backed `FsClient` that routes path
 *  operations to the worker's Vfs.
 */

import { type ExecConfig, type FsClient, WasiHost } from '@playground/wasip1';
import type { Command, RunEnv, RunHandle } from '../types';

export class WebWasiRunEnv implements RunEnv {
  readonly name = 'web-wasi';
  private readonly _host: WasiHost;
  readonly fs: FsClient;

  private constructor(host: WasiHost, fs: FsClient) {
    this._host = host;
    this.fs = fs;
  }

  /** Create a `WebWasiRunEnv` by initialising the worker's Vfs. The `config` is
   *  forwarded to `WasiHost.init` (e.g. `{ backend: 'memory' }`). */
  static async create(
    config: Record<string, unknown> = { backend: 'memory' },
  ): Promise<WebWasiRunEnv> {
    const host = new WasiHost();
    const fs = await host.init(config);
    return new WebWasiRunEnv(host, fs);
  }

  run(cmd: Command): RunHandle {
    const cfg: ExecConfig = {
      wasmUrl: cmd.program,
      args: cmd.args,
      env: cmd.env,
      options: cmd.options,
    };
    const inner = this._host.run(cfg);
    return { stdin: inner.stdin, stdout: inner.stdout, stderr: inner.stderr, exit: inner.exit };
  }

  terminate(): void {
    this._host.terminate();
  }
}
