/** {@link RunEnv} for native binaries — spawns the program as a direct child
 *  process with no WASI sandboxing. The filesystem is the real host fs with no
 *  path translation. */

import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import type { Command, RunEnv, RunHandle } from '../types';
import { NodeFs } from './fs';
import { childToRunHandle } from './util';

export class NativeRunEnv implements RunEnv {
  readonly name = 'node-native';
  readonly fs = new NodeFs();
  private child: ChildProcessWithoutNullStreams | null = null;

  run(cmd: Command): RunHandle {
    this.child = spawn(cmd.program, cmd.args, {
      env: { ...process.env, ...cmd.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return childToRunHandle(this.child);
  }

  terminate(): void {
    try {
      this.child?.kill('SIGKILL');
    } catch {
      /* already dead */
    }
  }
}
