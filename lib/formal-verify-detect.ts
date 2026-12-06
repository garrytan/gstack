/**
 * Non-executing formal verification backend detector (TLA+/TLC, Lean 4/Lake, Z3, Kani).
 * Probes only PATH, explicit GSTACK_FORMAL_* overrides, and user-home toolchain dirs;
 * never executes repository code. Every subprocess probe uses a bounded timeout.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from './spawn-sync';
import { sanitizeChildEnv } from './formal-verify-paths';
import {
  DETECT_PROBE_TIMEOUT_MS,
  DETECTABLE_TOOLS,
  PBT_FALLBACK_GUIDANCE,
  TOOL_INSTALL_HINTS,
  type DetectResult,
  type DetectableToolName,
  type ExecOutcome,
  type ToolDetectionEntry,
} from './formal-verify-types';

export interface DetectOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  probeTimeoutMs?: number;
  cwd?: string;
  leanLakeDir?: string | null;
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform === 'win32') return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isRegularFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function executableExtensions(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  if (platform !== 'win32') return [''];
  const pathext = (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  return ['', ...pathext.map((e) => e.toLowerCase()), ...pathext];
}

function findInDirs(name: string, dirs: string[], env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  const exts = executableExtensions(env, platform);
  const seen = new Set<string>();
  for (const dir of dirs) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    for (const ext of exts) {
      const candidate = path.join(dir, ext && !name.toLowerCase().endsWith(ext.toLowerCase()) ? `${name}${ext}` : name);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

function pathDirs(env: NodeJS.ProcessEnv): string[] {
  return (env.PATH || '').split(path.delimiter).filter(Boolean);
}

function userHome(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  const h = env.HOME || (platform === 'win32' ? env.USERPROFILE : undefined);
  return h && h.trim() ? h.trim() : null;
}

function resolveBinary(
  names: string[],
  overrideVar: string,
  extraDirs: string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): { found: string | null; error: string | null } {
  const override = env[overrideVar]?.trim();
  if (override) {
    if (isExecutableFile(override, platform)) return { found: path.resolve(override), error: null };
    return { found: null, error: `${overrideVar} points to a missing or non-executable file: ${override}` };
  }
  const dirs = [...pathDirs(env), ...extraDirs];
  for (const name of names) {
    const hit = findInDirs(name, dirs, env, platform);
    if (hit) return { found: hit, error: null };
  }
  return { found: null, error: null };
}

function probeVersion(
  exe: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  pattern?: RegExp,
  cwd: string = os.tmpdir(),
): { ok: boolean; version: string | null; error: string | null; timedOut?: boolean } {
  const r = spawnSync(exe, args, {
    cwd,
    env: sanitizeChildEnv(env),
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 2 * 1024 * 1024,
  });
  const combined = `${r.stdout || ''}\n${r.stderr || ''}`.trim();
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') {
    return { ok: false, version: null, error: `version probe timed out after ${timeoutMs}ms`, timedOut: true };
  }
  if (r.error) {
    return { ok: false, version: null, error: r.error.message };
  }
  if (r.signal) {
    return { ok: false, version: null, error: `version probe terminated by signal ${r.signal}` };
  }
  const match = pattern ? combined.match(pattern) : null;
  const firstLine = combined.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? null;
  const version = match ? match[0].trim() : firstLine ? firstLine.slice(0, 120) : null;
  return { ok: r.status === 0 || Boolean(match), version, error: r.status === 0 || match ? null : `exit ${r.status}` };
}

function findTla2ToolsJar(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): { jar: string | null; error: string | null } {
  const override = env.GSTACK_FORMAL_TLA2TOOLS_JAR?.trim() || env.TLA2TOOLS_JAR?.trim();
  if (override) {
    if (isRegularFile(override)) return { jar: path.resolve(override), error: null };
    return { jar: null, error: `tla2tools.jar override not found: ${override}` };
  }
  const home = userHome(env, platform);
  const candidates: string[] = [];
  if (home) {
    candidates.push(path.join(home, '.tla', 'tla2tools.jar'), path.join(home, '.local', 'lib', 'tla2tools.jar'));
  }
  if (env.GSTACK_FORMAL_NO_SYSTEM_PATHS !== '1') {
    candidates.push('/usr/local/lib/tla2tools.jar', '/opt/tla/tla2tools.jar', '/usr/share/java/tla2tools.jar');
  }
  for (const c of candidates) {
    if (isRegularFile(c)) return { jar: c, error: null };
  }
  return { jar: null, error: null };
}

function detectTlc(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, timeoutMs: number): ToolDetectionEntry {
  const meta = TOOL_INSTALL_HINTS.tlc;
  const tlcBin = resolveBinary(['tlc', 'tlc2'], 'GSTACK_FORMAL_TLC_BIN', [], env, platform);
  if (tlcBin.found) {
    const p = probeVersion(tlcBin.found, ['-h'], env, timeoutMs, /TLC2?\s+Version\s+[^\r\n]+/i);
    return {
      tool: 'tlc',
      available: p.ok,
      version: p.ok ? p.version : null,
      executable: p.ok ? tlcBin.found : null,
      auxiliary: { jar: null, java: null },
      install_hint: meta.hint,
      env_override: meta.envOverride,
      error: p.ok ? null : (p.error ?? 'TLC version probe failed'),
    };
  }
  const jarHit = findTla2ToolsJar(env, platform);
  const javaHit = resolveBinary(['java'], 'GSTACK_FORMAL_JAVA_BIN', [], env, platform);
  if (jarHit.jar && javaHit.found) {
    const p = probeVersion(
      javaHit.found,
      ['-cp', jarHit.jar, 'tlc2.TLC', '-h'],
      env,
      timeoutMs,
      /TLC2?\s+Version\s+[^\r\n]+/i,
    );
    return {
      tool: 'tlc',
      available: p.ok,
      version: p.ok ? p.version : null,
      executable: p.ok ? javaHit.found : null,
      auxiliary: { jar: jarHit.jar, java: javaHit.found },
      install_hint: meta.hint,
      env_override: meta.envOverride,
      error: p.ok ? null : (p.error ?? 'TLC version probe failed'),
    };
  }
  const error =
    tlcBin.error ||
    jarHit.error ||
    (jarHit.jar && !javaHit.found ? 'tla2tools.jar found, but java runtime is missing on PATH' : null);
  return {
    tool: 'tlc',
    available: false,
    version: null,
    executable: null,
    auxiliary: { jar: jarHit.jar, java: javaHit.found },
    install_hint: meta.hint,
    env_override: meta.envOverride,
    error,
  };
}

function detectLean(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, timeoutMs: number, cwd?: string, leanLakeDir?: string | null): ToolDetectionEntry {
  const meta = TOOL_INSTALL_HINTS.lean;
  const home = userHome(env, platform);
  const extraDirs = home ? [path.join(home, '.elan', 'bin')] : [];
  const leanBin = resolveBinary(['lean'], 'GSTACK_FORMAL_LEAN_BIN', extraDirs, env, platform);
  const lakeBin = resolveBinary(['lake'], 'GSTACK_FORMAL_LAKE_BIN', extraDirs, env, platform);
  const useLake = Boolean(leanLakeDir && lakeBin.found && !env.GSTACK_FORMAL_LEAN_BIN);
  if (!leanBin.found && !useLake) {
    return {
      tool: 'lean',
      available: false,
      version: null,
      executable: null,
      auxiliary: { lake: lakeBin.found },
      install_hint: meta.hint,
      env_override: meta.envOverride,
      error: leanBin.error,
    };
  }
  const probeExe = useLake ? lakeBin.found! : leanBin.found!;
  const probeArgs = useLake ? ['env', 'lean', '--version'] : ['--version'];
  const probeCwd = useLake ? leanLakeDir! : (cwd ?? os.tmpdir());
  const p = probeVersion(probeExe, probeArgs, env, timeoutMs, /Lean\s+\(version\s+[^\r\n]+|Lean\s+[0-9][^\r\n]*/i, probeCwd);
  return {
    tool: 'lean',
    available: p.ok,
    version: p.ok ? p.version : null,
    executable: p.ok ? (leanBin.found ?? lakeBin.found) : null,
    auxiliary: { lake: lakeBin.found },
    install_hint: meta.hint,
    env_override: meta.envOverride,
    error: p.ok ? null : (p.error ?? 'Lean version probe failed'),
    probeTimedOut: p.timedOut,
  };
}

function detectZ3(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, timeoutMs: number): ToolDetectionEntry {
  const meta = TOOL_INSTALL_HINTS.z3;
  const z3Bin = resolveBinary(['z3'], 'GSTACK_FORMAL_Z3_BIN', [], env, platform);
  if (!z3Bin.found) {
    return {
      tool: 'z3',
      available: false,
      version: null,
      executable: null,
      install_hint: meta.hint,
      env_override: meta.envOverride,
      error: z3Bin.error,
    };
  }
  const p = probeVersion(z3Bin.found, ['--version'], env, timeoutMs, /Z3\s+version\s+[^\r\n]+/i);
  return {
    tool: 'z3',
    available: p.ok,
    version: p.ok ? p.version : null,
    executable: p.ok ? z3Bin.found : null,
    install_hint: meta.hint,
    env_override: meta.envOverride,
    error: p.ok ? null : (p.error ?? 'Z3 version probe failed'),
  };
}

function detectKani(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, timeoutMs: number): ToolDetectionEntry {
  const meta = TOOL_INSTALL_HINTS.kani;
  const home = userHome(env, platform);
  const extraDirs = home ? [path.join(home, '.cargo', 'bin')] : [];
  const kaniBin = resolveBinary(['cargo-kani', 'kani'], 'GSTACK_FORMAL_KANI_BIN', extraDirs, env, platform);
  const cargoBin = resolveBinary(['cargo'], 'GSTACK_FORMAL_CARGO_BIN', extraDirs, env, platform);
  if (!kaniBin.found) {
    return {
      tool: 'kani',
      available: false,
      version: null,
      executable: null,
      auxiliary: { cargo: cargoBin.found },
      install_hint: meta.hint,
      env_override: meta.envOverride,
      error: kaniBin.error,
    };
  }
  const p = probeVersion(kaniBin.found, ['--version'], env, timeoutMs, /kani[^\r\n]*[0-9]+\.[0-9]+[^\r\n]*/i);
  return {
    tool: 'kani',
    available: p.ok,
    version: p.ok ? p.version : null,
    executable: p.ok ? kaniBin.found : null,
    auxiliary: { cargo: cargoBin.found },
    install_hint: meta.hint,
    env_override: meta.envOverride,
    error: p.ok ? null : (p.error ?? 'Kani version probe failed'),
  };
}

export function detectTool(tool: DetectableToolName, opts: DetectOptions = {}): ToolDetectionEntry {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const timeoutMs = opts.probeTimeoutMs ?? DETECT_PROBE_TIMEOUT_MS;
  if (tool === 'tlc') return detectTlc(env, platform, timeoutMs);
  if (tool === 'lean') return detectLean(env, platform, timeoutMs, opts.cwd, opts.leanLakeDir);
  if (tool === 'z3') return detectZ3(env, platform, timeoutMs);
  return detectKani(env, platform, timeoutMs);
}

export function detectTools(opts: DetectOptions = {}): DetectResult {
  const tools: Record<DetectableToolName, ToolDetectionEntry> = {
    tlc: detectTool('tlc', opts),
    lean: detectTool('lean', opts),
    z3: detectTool('z3', opts),
    kani: detectTool('kani', opts),
  };

  const available_tools = DETECTABLE_TOOLS.filter((t) => tools[t].available);
  const missing_tools = DETECTABLE_TOOLS.filter((t) => !tools[t].available);

  return {
    schema_version: 1,
    kind: 'detect',
    generated_at: new Date().toISOString(),
    available_tools,
    missing_tools,
    tools,
    fallback_guidance: available_tools.length === 0 ? PBT_FALLBACK_GUIDANCE : null,
  };
}

export function formatDetectText(result: DetectResult): string {
  const lines: string[] = ['Formal verification backends:'];
  for (const name of DETECTABLE_TOOLS) {
    const entry = result.tools[name];
    if (entry.available) {
      lines.push(`  [ok]      ${name.padEnd(5)} ${entry.version ?? '(version unknown)'} (${entry.executable})`);
    } else {
      const detail = entry.error ? ` — ${entry.error}` : '';
      lines.push(`  [missing] ${name.padEnd(5)} not installed${detail}`);
      lines.push(`            install: ${entry.install_hint}`);
    }
  }
  if (result.fallback_guidance) {
    lines.push(`Fallback: ${result.fallback_guidance}`);
  }
  const availList = result.available_tools.length ? result.available_tools.join(',') : 'none';
  lines.push(`FORMAL_VERIFY_DETECT: available=${result.available_tools.length} total=${DETECTABLE_TOOLS.length} tools=${availList}`);
  return lines.join('\n') + '\n';
}

const MAX_CAPTURE_BYTES = 16 * 1024 * 1024;
const activeChildren = new Map<number, () => boolean>();
let signalHandlersInstalled = false;

export function killProcessTree(pid: number | undefined, signal: NodeJS.Signals, groupOnly = false): void {
  if (!pid || pid <= 0) return;
  try {
    if (process.platform !== 'win32') process.kill(-pid, signal);
    else process.kill(pid, signal);
  } catch {
    if (groupOnly || process.platform === 'win32') return;
    try {
      process.kill(pid, signal);
    } catch {
      // process already exited
    }
  }
}

function isProcessGroupAlive(pid: number | undefined): boolean {
  if (!pid || pid <= 0 || process.platform === 'win32') return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

function ensureSignalCleanupInstalled(): void {
  if (signalHandlersInstalled || process.platform === 'win32') return;
  signalHandlersInstalled = true;
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.on(sig, () => {
      for (const [pid, exited] of activeChildren) killProcessTree(pid, 'SIGKILL', exited());
      activeChildren.clear();
      process.exit(sig === 'SIGINT' ? 130 : sig === 'SIGHUP' ? 129 : 143);
    });
  }
}

/** Spawn a verifier without a shell, enforcing a strict monotonic timeout, capture cap, and process-group cleanup. */
export function execBounded(
  exe: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<ExecOutcome> {
  ensureSignalCleanupInstalled();
  return new Promise((resolve) => {
    const start = performance.now();
    const detached = process.platform !== 'win32';
    const child = spawn(exe, args, { cwd, env: sanitizeChildEnv(env), stdio: ['ignore', 'pipe', 'pipe'], detached });
    let leaderExited = false;
    if (child.pid) activeChildren.set(child.pid, () => leaderExited);

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0, errBytes = 0, overflow = false, timedOut = false, settled = false;
    let spawnError: string | null = null;
    let hardKillTimer: ReturnType<typeof setTimeout> | null = null;
    let exitDrainTimer: ReturnType<typeof setTimeout> | null = null;

    const finalize = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (child.pid) activeChildren.delete(child.pid);
      const elapsedMs = Math.max(0, Math.round(performance.now() - start));
      const errMsg = overflow ? `${exe}: output exceeded ${MAX_CAPTURE_BYTES} bytes (SPAWN_OUTPUT_INCOMPLETE)` : spawnError;
      const incomplete = overflow || Boolean(errMsg?.includes('SPAWN_OUTPUT_INCOMPLETE'));
      resolve({
        exitCode: incomplete || timedOut ? null : exitCode,
        signal,
        timedOut,
        spawnError: timedOut ? null : errMsg,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        elapsedMs,
      });
    };

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (hardKillTimer) clearTimeout(hardKillTimer);
      if (exitDrainTimer) clearTimeout(exitDrainTimer);
      if (timedOut || overflow) {
        killProcessTree(child.pid, 'SIGKILL', leaderExited);
        finalize(exitCode, signal);
        return;
      }
      if (detached && child.pid) {
        killProcessTree(child.pid, 'SIGTERM', true);
        if (isProcessGroupAlive(child.pid)) {
          setTimeout(() => {
            killProcessTree(child.pid, 'SIGKILL', true);
            finalize(exitCode, signal);
          }, 150);
          return;
        }
      }
      finalize(exitCode, signal);
    };

    const forceClosePipes = () => {
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
    };

    const stopTree = () => {
      if (hardKillTimer) return;
      killProcessTree(child.pid, 'SIGTERM', leaderExited);
      hardKillTimer = setTimeout(() => {
        killProcessTree(child.pid, 'SIGKILL', leaderExited);
        forceClosePipes();
        finish(null, 'SIGKILL');
      }, 150);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      stopTree();
    }, Math.max(1, timeoutMs));

    const capture = (chunks: Buffer[], isErr: boolean) => (chunk: Buffer) => {
      const cur = isErr ? errBytes : outBytes;
      if (cur + chunk.length <= MAX_CAPTURE_BYTES) {
        chunks.push(chunk);
        if (isErr) errBytes += chunk.length; else outBytes += chunk.length;
      } else if (!overflow) {
        overflow = true;
        stopTree();
      }
    };
    child.stdout?.on('data', capture(outChunks, false));
    child.stderr?.on('data', capture(errChunks, true));

    child.on('error', (err: Error) => {
      leaderExited = true;
      spawnError = err.message;
      finish(null, null);
    });

    child.on('exit', () => {
      leaderExited = true;
      if (settled || exitDrainTimer) return;
      exitDrainTimer = setTimeout(() => {
        killProcessTree(child.pid, 'SIGTERM', true);
        killProcessTree(child.pid, 'SIGKILL', true);
        forceClosePipes();
        if (!timedOut && !overflow && !spawnError) {
          spawnError = `${exe}: descendant process kept stdio pipes open after exit (SPAWN_OUTPUT_INCOMPLETE)`;
        }
        finish(null, null);
      }, 250);
    });

    child.on('close', (code, signal) => {
      leaderExited = true;
      finish(code, signal);
    });
  });
}
