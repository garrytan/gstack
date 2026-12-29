/** Shared cross-platform child process-tree termination helper. */
import { spawn, type ChildProcess } from 'node:child_process';
import * as path from 'node:path';

export interface KillableChild {
  readonly pid?: number;
  readonly exitCode?: number | null;
  kill(signal?: NodeJS.Signals | number): unknown;
}

export interface KillProcessTreeOptions {
  /** Signal used on POSIX (defaults to 'SIGKILL'). */
  signal?: NodeJS.Signals;
  /** True when the child was spawned with `detached: true` on POSIX so `-pid` is its own process group. */
  detached?: boolean;
  /** Milliseconds to wait for Windows `taskkill` before falling back to `child.kill()`. Defaults to 5000. */
  taskkillTimeoutMs?: number;
  /** Called with a diagnostic line when Windows `taskkill` fails to start, times out, or exits non-zero. */
  onTaskkillFailure?: (diagnostic: string) => void;
  /** Platform override for unit tests (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Executable override for unit tests (defaults to `SystemRoot\System32\taskkill.exe`). */
  taskkillBin?: string;
  /** Leading arguments inserted before `/PID <pid> /T /F` when `taskkillBin` is overridden in tests. */
  taskkillArgsPrefix?: string[];
}

const MAX_STDERR_CHARS = 4096;

function defaultWindowsTaskkill(): string {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  return path.win32.join(systemRoot, 'System32', 'taskkill.exe');
}

/** Kill only the process (or process tree on Windows / detached POSIX) owned by this invocation. */
export function killProcessTree(child: KillableChild | undefined, opts: KillProcessTreeOptions = {}): void {
  if (!child || typeof child.pid !== 'number' || child.pid <= 0) return;
  const platform = opts.platform ?? process.platform;
  if (platform === 'win32') {
    const pid = child.pid;
    const timeoutMs = opts.taskkillTimeoutMs ?? 5_000;
    const taskkill = opts.taskkillBin ?? defaultWindowsTaskkill();
    const argsPrefix = opts.taskkillBin ? (opts.taskkillArgsPrefix ?? []) : [];
    const captureStderr = Boolean(opts.onTaskkillFailure);
    let settled = false;
    let errBuf = '';
    const fallbackKill = () => {
      try { child.kill(); } catch { /* Already exited. */ }
    };
    let killer: ChildProcess;
    const args = [...argsPrefix, '/PID', String(pid), '/T', '/F'];
    try {
      killer = spawn(taskkill, args, {
        stdio: captureStderr ? ['ignore', 'ignore', 'pipe'] : 'ignore',
        windowsHide: true,
      });
    } catch (error) {
      opts.onTaskkillFailure?.(`taskkill /PID ${pid} /T /F failed to start: ${(error as Error).message}`);
      fallbackKill();
      return;
    }
    if (captureStderr && killer.stderr) {
      killer.stderr.on('data', (chunk: Buffer | string) => {
        if (errBuf.length < MAX_STDERR_CHARS) {
          errBuf += (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk).slice(0, MAX_STDERR_CHARS - errBuf.length);
        }
      });
    }
    const finish = (diagnostic?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (diagnostic) opts.onTaskkillFailure?.(diagnostic);
      fallbackKill();
    };
    const timer = setTimeout(() => {
      try { killer.kill(); } catch { /* Already exited. */ }
      killer.stderr?.destroy();
      const detail = errBuf.trim();
      finish(`taskkill /PID ${pid} /T /F timed out after ${timeoutMs}ms${detail ? `: ${detail}` : ''}`);
    }, timeoutMs);
    timer.unref();
    killer.once('error', (error) => {
      finish(`taskkill /PID ${pid} /T /F failed: ${error.message}`);
    });
    killer.once('close', (code) => {
      const detail = errBuf.trim();
      const alreadyGone = code === 128 && child.exitCode !== null && child.exitCode !== undefined;
      finish(code !== 0 && !alreadyGone
        ? `taskkill /PID ${pid} /T /F exited ${code ?? 'signal'}${detail ? `: ${detail}` : ''}`
        : undefined);
    });
    killer.unref();
    return;
  }

  const signal = opts.signal ?? 'SIGKILL';
  if (opts.detached) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
    }
  }
  try { child.kill(signal); } catch { /* Already reaped. */ }
}
