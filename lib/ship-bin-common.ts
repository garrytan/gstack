/**
 * ship-bin-common — what gstack-ship-preflight and gstack-ship-release share: running git
 * and sibling bins with timeouts, flag reading, the effective ship policy, and the compact
 * result every step prints (KEY: lines, STOP: where the agent must judge, NEXT: what it
 * does next). The bins chain existing commands and never make a decision the /ship prose
 * assigns to the agent.
 */
import { spawn } from 'node:child_process';
import { spawnSync } from './spawn-sync';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fragmentSlug } from './changelog-fragments';
import { laneMapping, recordCiResult, type ShipLaneMapping } from './ci-carry';
import { isConfigUnavailable, loadConfigFromBase, loadConfigFromUser } from './pregate/config';
import { defaultUserConfigPath, userConfigRejection } from './pregate/context';
import { ISOLATION_ENV_VAR, killIsolatedProcess } from './pregate/isolation';
import { groupAlive, killGroup, killPidTree, killTree, waitWhileAlive } from './pregate/supervise';
import { parseUnifiedDiff, versionAtRef } from './restamp';
import { branchSides, stampOnlyLine } from './stamp-only';
import { DEFAULT_POLICY, matchesAny } from './ship-policy';
import { ghSpawnSync } from './gh-poll';
import { detectGitHost, parseRemoteUrl, type DetectedGitHost, type GitHost } from './git-host';
import { extractVersion } from './version-source';
import { BIN_DIR, runBashSync, runScriptSync, scriptInvocation } from './script-invocation';

/** `timedOut`: the call's own time limit stopped the process (spawnSync's ETIMEDOUT), whatever exit status it then gave. */
export interface Run { status: number | null; stdout: string; stderr: string; timedOut?: boolean }
const done = (r: { status: number | null; stdout?: string | Buffer | null; stderr?: string | Buffer | null; error?: Error }): Run =>
  ({ status: r.status, stdout: String(r.stdout ?? ''), stderr: String(r.stderr ?? '') + (r.error ? r.error.message : ''), ...((r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT' ? { timedOut: true } : {}) });

export function git(cwd: string, args: string[], timeout = 120_000): Run {
  return done(spawnSync('git', args, { cwd, encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }));
}
export function bin(cwd: string, name: string, args: string[], timeout = 600_000): Run {
  return done(runScriptSync(path.join(BIN_DIR, name), args, { cwd, encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024 }));
}
/** Whether origin's configured URL names a host (https, ssh or scp form, including userless SSH-config aliases), before any insteadOf rewrite; a local path or file:// remote has none. */
export function hostedOrigin(cwd: string): boolean {
  const url = git(cwd, ['config', '--get', 'remote.origin.url']).stdout.trim();
  return Boolean(url) && parseRemoteUrl(url).hosted;
}
/** gh with argv, never a shell, so a branch name cannot change what runs. */
export function gh(cwd: string, args: string[], timeout = 60_000): Run {
  return done(ghSpawnSync(args, { cwd, encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }));
}
/** glab with argv, never a shell, so a branch name cannot change what runs. */
export function glab(cwd: string, args: string[], timeout = 60_000, stripRepoEnv = false): Run {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  if (stripRepoEnv) delete env.GITLAB_REPO;
  return done(spawnSync('glab', args, { cwd, encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024, windowsHide: true, env }));
}

export type OpenBodyResult =
  | { ok: true; body: string }
  | { ok: false; error: string };

export type OpenReadyResult =
  | { ok: true; kind: 'PR' | 'MR'; number: string | null }
  | { ok: false; error: string };

const GLAB_MR_PAGE_LIMIT = 100;
const GLAB_MR_STATES = new Set(['opened', 'closed', 'merged', 'locked']);

function validMrIid(raw: unknown): string | null {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) return String(raw);
  if (typeof raw === 'string' && /^[1-9][0-9]*$/.test(raw)) return raw;
  return null;
}

function parseGlabOpenMrs(raw: string): { ok: true; mrs: Array<Record<string, unknown> & { _iid: string }>; rawCount: number } | { ok: false; error: string } {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return { ok: false, error: 'glab mr list returned invalid JSON' }; }
  if (!Array.isArray(parsed)) return { ok: false, error: 'glab mr list returned unexpected JSON' };
  const mrs: Array<Record<string, unknown> & { _iid: string }> = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: 'glab mr list returned malformed MR entry' };
    }
    const row = item as Record<string, unknown>;
    if (typeof row.state !== 'string' || !GLAB_MR_STATES.has(row.state)) {
      return { ok: false, error: 'glab mr list returned invalid MR state' };
    }
    if (row.state !== 'opened') continue;
    const iid = validMrIid(row.iid);
    if (!iid) return { ok: false, error: 'glab mr list returned an open MR without a valid iid' };
    mrs.push({ ...row, _iid: iid });
  }
  return { ok: true, mrs, rawCount: parsed.length };
}

function isIpLiteral(host: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':');
}

function glabOriginTarget(detected: DetectedGitHost): string | undefined {
  if (detected.httpTarget) return detected.httpTarget;
  if (!detected.repoPath) return undefined;
  const rawHost = detected.hostname;
  const sshHost = detected.sshHost;
  const useSshHost = Boolean(
    sshHost && sshHost.includes('.') && !isIpLiteral(sshHost)
    && (!rawHost?.includes('.') || !/^(?:alt)?ssh\./i.test(sshHost)),
  );
  const chosenHost = useSshHost ? sshHost : rawHost;
  const targetHost = chosenHost && /^(?:alt)?ssh\./i.test(chosenHost)
    ? chosenHost.replace(/^(?:alt)?ssh\./i, '')
    : chosenHost;
  if (targetHost && targetHost.includes('.')) return `https://${targetHost}/${detected.repoPath}`;
  return detected.repoPath;
}

type GlabMrRow = Record<string, unknown> & { _iid: string };

function hasInvalidSourceProjectId(mrs: readonly GlabMrRow[]): boolean {
  return mrs.some(
    r => r.source_project_id !== undefined && r.source_project_id !== null
      && (typeof r.source_project_id !== 'number' || !Number.isInteger(r.source_project_id) || r.source_project_id <= 0),
  );
}

function resolveGlabOriginProject(
  cwd: string,
  detected: DetectedGitHost,
): { ok: true; id: number; forkParent?: { id?: number; target: string } } | { ok: false; error: string } {
  const originTarget = glabOriginTarget(detected);
  const rv = glab(cwd, ['repo', 'view', ...(originTarget ? [originTarget] : []), '--output', 'json'], 60_000, true);
  if (rv.status !== 0) return { ok: false, error: `glab repo view failed while disambiguating fork MRs: ${firstLine(rv.stderr)}` };
  let proj: { id?: unknown; path_with_namespace?: unknown; web_url?: unknown; forked_from_project?: unknown };
  try {
    proj = JSON.parse(rv.stdout) as { id?: unknown; path_with_namespace?: unknown; web_url?: unknown; forked_from_project?: unknown };
  } catch {
    return { ok: false, error: 'glab repo view returned invalid JSON while disambiguating fork MRs' };
  }
  if (typeof proj?.id !== 'number' || !Number.isInteger(proj.id) || proj.id <= 0) {
    return { ok: false, error: 'glab repo view returned no numeric project id while disambiguating fork MRs' };
  }
  const projPath = (typeof proj.path_with_namespace === 'string' && proj.path_with_namespace)
    || (typeof proj.web_url === 'string' ? parseRemoteUrl(proj.web_url).repoPath : undefined);
  if (detected.repoPath && (!projPath || projPath.toLowerCase() !== detected.repoPath.toLowerCase())) {
    return { ok: false, error: 'glab repo view did not resolve origin project while disambiguating fork MRs' };
  }
  let forkParent: { id?: number; target: string } | undefined;
  if (proj.forked_from_project && typeof proj.forked_from_project === 'object' && !Array.isArray(proj.forked_from_project)) {
    const fp = proj.forked_from_project as { id?: unknown; web_url?: unknown; path_with_namespace?: unknown };
    const fpId = typeof fp.id === 'number' && Number.isInteger(fp.id) && fp.id > 0 ? fp.id : undefined;
    const fpWeb = typeof fp.web_url === 'string' ? parseRemoteUrl(fp.web_url).httpTarget : undefined;
    const fpPath = typeof fp.path_with_namespace === 'string' && fp.path_with_namespace ? fp.path_with_namespace : undefined;
    const fpTarget = fpWeb ?? (fpPath ? glabOriginTarget({ ...detected, httpTarget: undefined, repoPath: fpPath }) : undefined);
    if (fpTarget) forkParent = { id: fpId, target: fpTarget };
  }
  return { ok: true, id: proj.id, ...(forkParent ? { forkParent } : {}) };
}

/** List open GitLab MRs originating from `origin`, including fork-to-parent MRs when no upstream remote is configured. */
function listGlabOriginMrs(
  cwd: string,
  detected: DetectedGitHost,
  branch: string,
): { ok: true; mrs: GlabMrRow[]; truncated: boolean } | { ok: false; error: string } {
  const listed = glab(cwd, ['mr', 'list', '--source-branch', branch, '--per-page', String(GLAB_MR_PAGE_LIMIT), '--output', 'json']);
  if (listed.status !== 0) return { ok: false, error: `glab mr list failed: ${firstLine(listed.stderr)}` };
  const parsed = parseGlabOpenMrs(listed.stdout);
  if (!parsed.ok) return parsed;
  if (hasInvalidSourceProjectId(parsed.mrs)) {
    return { ok: false, error: 'glab mr list returned invalid source_project_id' };
  }
  let truncated = parsed.rawCount >= GLAB_MR_PAGE_LIMIT;
  const hasSourceProjectId = parsed.mrs.some(r => r.source_project_id !== undefined);
  if (parsed.mrs.length > 0 && !hasSourceProjectId) {
    return { ok: true, mrs: parsed.mrs, truncated };
  }
  const originProj = resolveGlabOriginProject(cwd, detected);
  if (!originProj.ok) return originProj;
  const originMrs = parsed.mrs.filter(r => r.source_project_id === undefined || r.source_project_id === originProj.id);
  const alreadyTargetedParent = Boolean(
    originProj.forkParent?.id !== undefined && parsed.mrs.some(r => r.target_project_id === originProj.forkParent!.id),
  );
  if (originProj.forkParent && !alreadyTargetedParent) {
    const parentListed = glab(
      cwd,
      ['mr', 'list', '--repo', originProj.forkParent.target, '--source-branch', branch, '--per-page', String(GLAB_MR_PAGE_LIMIT), '--output', 'json'],
      60_000,
      true,
    );
    if (parentListed.status !== 0) {
      return { ok: false, error: `glab mr list failed on fork parent: ${firstLine(parentListed.stderr)}` };
    }
    const parentParsed = parseGlabOpenMrs(parentListed.stdout);
    if (!parentParsed.ok) return parentParsed;
    if (hasInvalidSourceProjectId(parentParsed.mrs)) {
      return { ok: false, error: 'glab mr list returned invalid source_project_id on fork parent' };
    }
    if (parentParsed.rawCount >= GLAB_MR_PAGE_LIMIT) truncated = true;
    const seen = new Set(originMrs.map(r => `${String(r.target_project_id ?? '')}:${r._iid}`));
    for (const row of parentParsed.mrs) {
      if (row.source_project_id !== undefined && row.source_project_id !== originProj.id) continue;
      const key = `${String(row.target_project_id ?? '')}:${row._iid}`;
      if (!seen.has(key)) { seen.add(key); originMrs.push(row); }
    }
  }
  return { ok: true, mrs: originMrs, truncated };
}

/** Open PR/MR body for `branch`, routed by detected git host (`gh pr list` on GitHub, `glab mr list` on GitLab). */
export function openReviewBody(cwd: string, branch: string, explicitHost?: GitHost): OpenBodyResult {
  if (!branch) return { ok: true, body: '' };
  const detected = detectGitHost(cwd, explicitHost);
  if (!explicitHost && !detected.hosted) return { ok: true, body: '' };
  if (detected.host === 'github') {
    const listed = gh(cwd, ['pr', 'list', '--head', branch, '--state', 'open', '--json', 'body', '--jq', '.[0].body // empty']);
    if (listed.status !== 0) return { ok: false, error: `gh pr list failed: ${firstLine(listed.stderr)}` };
    return { ok: true, body: listed.stdout.trim() };
  }
  if (detected.host === 'gitlab') {
    const scoped = listGlabOriginMrs(cwd, detected, branch);
    if (!scoped.ok) return scoped;
    if (scoped.truncated) {
      return { ok: false, error: `glab mr list hit the ${GLAB_MR_PAGE_LIMIT}-item page limit for branch ${branch}; cannot verify unique MR` };
    }
    if (scoped.mrs.length === 0) return { ok: true, body: '' };
    if (scoped.mrs.length > 1) {
      return { ok: false, error: `glab mr list returned ${scoped.mrs.length} open MRs for branch ${branch}; ambiguous MR body` };
    }
    const first = scoped.mrs[0]!;
    if (!('description' in first) || (first.description !== null && typeof first.description !== 'string')) {
      return { ok: false, error: 'glab mr list returned missing or non-string MR description' };
    }
    return { ok: true, body: typeof first.description === 'string' ? first.description.trim() : '' };
  }
  return { ok: false, error: `cannot tell whether ${detected.hostname ?? 'origin'} is GitHub or GitLab; pass --host github|gitlab` };
}

/** First open non-draft PR/MR number for `branch` (Step 17 open-gate guard); fails closed on any ambiguity or malformed response. */
export function openReadyReviewNumber(cwd: string, branch: string, explicitHost?: GitHost): OpenReadyResult {
  const detected = detectGitHost(cwd, explicitHost);
  if (!detected.hosted) {
    return { ok: false, error: 'open-PR lookup unavailable: origin is a local path, not a hosted remote gh/glab can map; it must succeed before pushing open gate findings' };
  }
  if (detected.host === 'github') {
    const pr = gh(cwd, ['pr', 'list', '--head', branch, '--state', 'open', '--json', 'number,isDraft', '--jq', '[.[] | select(.isDraft | not) | .number] | first // empty']);
    if (pr.status !== 0) return { ok: false, error: `open-PR lookup failed (${firstLine(pr.stderr)}): it must succeed before pushing open gate findings` };
    return { ok: true, kind: 'PR', number: pr.stdout.trim() || null };
  }
  if (detected.host === 'gitlab') {
    const scoped = listGlabOriginMrs(cwd, detected, branch);
    if (!scoped.ok) return { ok: false, error: `open-MR lookup failed (${scoped.error}): it must succeed before pushing open gate findings` };
    for (const row of scoped.mrs) {
      if (row.draft !== undefined && typeof row.draft !== 'boolean') {
        return { ok: false, error: 'open-MR lookup failed (glab mr list returned non-boolean draft field): it must succeed before pushing open gate findings' };
      }
      if (row.work_in_progress !== undefined && typeof row.work_in_progress !== 'boolean') {
        return { ok: false, error: 'open-MR lookup failed (glab mr list returned non-boolean work_in_progress field): it must succeed before pushing open gate findings' };
      }
      if (row.draft === true || row.work_in_progress === true) continue;
      return { ok: true, kind: 'MR', number: row._iid };
    }
    if (scoped.truncated) {
      return { ok: false, error: `open-MR lookup failed (glab mr list hit the ${GLAB_MR_PAGE_LIMIT}-item page limit for branch ${branch}; cannot verify no ready MR exists on later pages): it must succeed before pushing open gate findings` };
    }
    return { ok: true, kind: 'MR', number: null };
  }
  return { ok: false, error: `open-PR/MR lookup failed (cannot tell whether ${detected.hostname ?? 'origin'} is GitHub or GitLab; pass --host github|gitlab): it must succeed before pushing open gate findings` };
}
export function sh(cwd: string, command: string, timeout = 1_800_000): Run {
  return done(runBashSync(command, { cwd, encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024 }));
}
/** Active async children: pid -> whether it runs in its own detached process group. */
const ACTIVE_SHIP_PIDS = new Map<number, boolean>();
const PENDING_SHIP_PIDS = new Set<number>();
const PENDING_SHIP_GROUPS = new Set<number>();
let SHIP_SHUTTING_DOWN = false;
let SHIP_HANDLERS_ATTACHED = false;
let SHIP_SIGNAL_SHUTTING = false;

interface KilledTargets { pids: Set<number>; groups: Set<number> }

function pidAlive(pid: number): boolean {
  if (process.platform === 'win32' || pid <= 1 || pid === process.pid) return false;
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; }
}

function signalShipChild(pid: number, detached: boolean, signal: NodeJS.Signals, known?: KilledTargets): KilledTargets {
  if (process.platform === 'win32') {
    killTree(pid, signal);
    return { pids: new Set([pid]), groups: new Set() };
  }
  if (detached) return { pids: new Set(), groups: killTree(pid, signal, known?.groups) };
  return killPidTree(pid, signal, known?.pids, known?.groups);
}

function reapSurviving(detached: boolean, targets: KilledTargets, excludePid?: number): void {
  if (process.platform === 'win32') return;
  for (const g of targets.groups) if (g > 1 && groupAlive(g)) killGroup(g, 'SIGKILL');
  if (!detached) {
    for (const p of targets.pids) {
      if (p > 1 && p !== process.pid && p !== excludePid && pidAlive(p)) killPidTree(p, 'SIGKILL');
    }
  }
}

function targetsAlive(detached: boolean, targets: KilledTargets): boolean {
  if (process.platform === 'win32') return false;
  if ([...targets.groups].some(g => g > 1 && groupAlive(g))) return true;
  if (detached) return false;
  let any = false;
  for (const p of [...targets.pids]) {
    if (pidAlive(p)) any = true;
    else { targets.pids.delete(p); PENDING_SHIP_PIDS.delete(p); }
  }
  return any;
}

export function cancelActiveShipChildren(): number {
  const entries = [...ACTIVE_SHIP_PIDS.entries()];
  for (const [pid, detached] of entries) signalShipChild(pid, detached, 'SIGKILL');
  for (const g of PENDING_SHIP_GROUPS) if (g > 1 && groupAlive(g)) killGroup(g, 'SIGKILL');
  for (const p of PENDING_SHIP_PIDS) if (pidAlive(p)) { try { process.kill(p, 'SIGKILL'); } catch (e: any) { if (e?.code === 'EPERM') killIsolatedProcess(p, 'SIGKILL'); } }
  ACTIVE_SHIP_PIDS.clear();
  PENDING_SHIP_PIDS.clear();
  PENDING_SHIP_GROUPS.clear();
  return entries.length;
}

export async function cancelActiveShipChildrenGraceful(graceMs = 2500): Promise<number> {
  SHIP_SHUTTING_DOWN = true;
  const entries = [...ACTIVE_SHIP_PIDS.entries()];
  if (!entries.length) return 0;
  if (process.platform === 'win32') return cancelActiveShipChildren();
  const targets = entries.map(([pid, detached]) => {
    const killed = signalShipChild(pid, detached, 'SIGTERM');
    for (const g of killed.groups) if (g > 1) PENDING_SHIP_GROUPS.add(g);
    for (const p of killed.pids) if (p > 1 && p !== process.pid) PENDING_SHIP_PIDS.add(p);
    return { pid, detached, killed };
  });
  await waitWhileAlive(graceMs, () => targets.some(t => targetsAlive(t.detached, t.killed)));
  for (const t of targets) {
    if (ACTIVE_SHIP_PIDS.has(t.pid)) signalShipChild(t.pid, t.detached, 'SIGKILL', t.killed);
    else reapSurviving(t.detached, t.killed, t.pid);
    ACTIVE_SHIP_PIDS.delete(t.pid);
    for (const g of t.killed.groups) PENDING_SHIP_GROUPS.delete(g);
    for (const p of t.killed.pids) PENDING_SHIP_PIDS.delete(p);
  }
  return entries.length;
}

const onShipSignal = (code: number) => () => {
  if (SHIP_SIGNAL_SHUTTING) {
    cancelActiveShipChildren();
    process.exit(code);
  }
  SHIP_SIGNAL_SHUTTING = true;
  void cancelActiveShipChildrenGraceful(2500).then(() => process.exit(code));
};
const SHIP_SIG_HANDLERS: Array<['SIGINT' | 'SIGTERM' | 'SIGHUP', () => void]> = [
  ['SIGINT', onShipSignal(130)],
  ['SIGTERM', onShipSignal(143)],
  ['SIGHUP', onShipSignal(129)],
];
const onShipExit = () => { cancelActiveShipChildren(); };

/** Attach signal cleanup handlers ONLY while async children are live, so synchronous git/push steps keep default OS termination. */
function trackShipChild(pid: number, detached: boolean): void {
  ACTIVE_SHIP_PIDS.set(pid, detached);
  if (!SHIP_HANDLERS_ATTACHED) {
    SHIP_HANDLERS_ATTACHED = true;
    for (const [sig, fn] of SHIP_SIG_HANDLERS) process.on(sig, fn);
    process.on('exit', onShipExit);
  }
}

function untrackShipChild(pid: number): void {
  ACTIVE_SHIP_PIDS.delete(pid);
  PENDING_SHIP_PIDS.delete(pid);
  if (ACTIVE_SHIP_PIDS.size === 0 && SHIP_HANDLERS_ATTACHED && !SHIP_SHUTTING_DOWN) {
    SHIP_HANDLERS_ATTACHED = false;
    for (const [sig, fn] of SHIP_SIG_HANDLERS) process.off(sig, fn);
    process.off('exit', onShipExit);
  }
}

function tailBuffer(maxBytes: number) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  return {
    push(chunk: Buffer | string) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks.push(buf);
      bytes += buf.length;
      while (bytes > maxBytes && chunks.length > 1) {
        bytes -= chunks.shift()!.length;
      }
      if (bytes > maxBytes && chunks.length === 1) {
        chunks[0] = chunks[0]!.subarray(chunks[0]!.length - maxBytes);
        bytes = chunks[0]!.length;
      }
    },
    text() { return Buffer.concat(chunks).toString('utf8'); },
  };
}

export interface BinAsyncOptions {
  /** Hold stdin open and pass GSTACK_PARENT_GUARD=<pid> so the child reaps its tree even if this process is SIGKILLed. */
  parentGuard?: boolean;
  maxBytes?: number;
  graceMs?: number;
  env?: NodeJS.ProcessEnv;
}

/** A sibling bin run without blocking, detached under parentGuard and PID-tree reaped otherwise so timeouts and cancellation leave no orphans. */
export function binAsync(cwd: string, name: string, args: string[], timeout = 3_600_000, opts: BinAsyncOptions = {}): Promise<Run> {
  const inv = scriptInvocation(path.join(BIN_DIR, name), args);
  if (!inv.ok) return Promise.resolve({ status: null, stdout: '', stderr: inv.error });
  if (SHIP_SHUTTING_DOWN) return new Promise(() => {});
  const maxBytes = opts.maxBytes ?? 200_000;
  const graceMs = opts.graceMs ?? 2500;
  const detached = !!opts.parentGuard && process.platform !== 'win32';
  return new Promise(resolve => {
    const baseEnv = opts.env ?? process.env;
    const child = spawn(inv.cmd, inv.argv, {
      cwd,
      env: opts.parentGuard ? { ...baseEnv, GSTACK_PARENT_GUARD: String(process.pid) } : baseEnv,
      stdio: [opts.parentGuard ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      detached,
      windowsHide: true,
    });
    child.stdin?.on('error', () => {});
    if (child.pid) trackShipChild(child.pid, detached);
    const out = tailBuffer(maxBytes);
    const err = tailBuffer(maxBytes);
    child.stdout?.on('data', d => out.push(d));
    child.stderr?.on('data', d => err.push(d));
    let settled = false;
    let timedOut = false;
    let killed: KilledTargets = { pids: new Set(), groups: new Set() };
    let escalate: ReturnType<typeof setTimeout> | null = null;
    const finish = (status: number | null, errorMsg?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (escalate) clearTimeout(escalate);
      child.stdin?.destroy();
      if (child.pid) untrackShipChild(child.pid);
      if (SHIP_SHUTTING_DOWN) return;
      if (child.pid && timedOut) reapSurviving(detached, killed, child.pid);
      const stderrText = errorMsg ? [errorMsg, err.text()].filter(Boolean).join('\n') : err.text();
      resolve({ status, stdout: out.text(), stderr: stderrText, ...(timedOut ? { timedOut: true } : {}) });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      if (!child.pid) return;
      killed = signalShipChild(child.pid, detached, 'SIGTERM');
      escalate = setTimeout(() => {
        if (child.pid) killed = signalShipChild(child.pid, detached, 'SIGKILL', killed);
      }, graceMs);
    }, timeout);
    child.on('error', e => finish(null, e.message));
    child.on('close', status => finish(status));
  });
}

export function flagReader(argv: readonly string[]) {
  const all = (n: string) => argv.flatMap((a, i) => (a === n && argv[i + 1] !== undefined ? [argv[i + 1]!] : []));
  return { all, flag: (n: string) => all(n).at(-1), has: (n: string) => argv.includes(n) };
}

/** --lane <label>=<command> pairs (Step 5's labels and exact commands). */
export function lanes(argv: readonly string[]): { label: string; command: string }[] | string {
  const out: { label: string; command: string }[] = [];
  for (const raw of flagReader(argv).all('--lane')) {
    const at = raw.indexOf('=');
    if (at < 1 || at === raw.length - 1) return `--lane ${raw} is not <label>=<command>`;
    out.push({ label: raw.slice(0, at), command: raw.slice(at + 1) });
  }
  return out;
}

/** The base branch's effective ship policy (gstack-ship-policy show-effective --json), or null when unreadable. */
export function shipPolicy(cwd: string, base: string): Record<string, any> | null {
  const r = bin(cwd, 'gstack-ship-policy', ['show-effective', '--base', base, '--json'], 60_000);
  try { return JSON.parse(r.stdout).policy ?? null; } catch { return null; }
}

/** Manifests a version stamp writes: release metadata only while the edit changes nothing but the version. */
export const VERSIONED_MANIFESTS = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json'];

/** True when `p` in the working tree differs from `p` at `ref` (a commit or tree) in its version fields alone; a new, deleted or unparseable file never qualifies. */
export function versionOnlyEdit(cwd: string, ref: string, p: string): boolean {
  const before = git(cwd, ['show', `${ref}:${p}`]);
  if (before.status !== 0) return false;
  let now: string;
  try { now = fs.readFileSync(path.join(cwd, p), 'utf8'); } catch { return false; }
  const strip = (s: string) => {
    const o = JSON.parse(s);
    delete o.version;
    if (o.packages?.['']) delete o.packages[''].version;
    return JSON.stringify(o);
  };
  try { return strip(before.stdout) === strip(now); } catch { return false; }
}

/**
 * Release metadata a version stamp and Steps 13-14 write, compared against `ref`: the release commit's paths,
 * never a behavior change. A manifest counts only while its edit is version-only (a dependency, script or
 * lockfile change is a build input); bun.lock never counts. `stampOnly` (a landed stack parent's checks, GST-1399)
 * counts a `stamp_paths` or `release_outputs` file only while its edit is a version stamp, as `stamp_files` are.
 */
export function releasePaths(policy: Record<string, any> | null, cwd: string, ref: string, base: string, stampOnly = false): string[] {
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);
  const fragment = fragmentPath(policy, cwd);
  const declared = [...list(policy?.release_outputs), ...list(policy?.stamp_paths)];
  return [...new Set(['VERSION', 'CHANGELOG.md', 'TODOS.md', 'agents-digest/gstack-AGENTS.md', ...VERSIONED_MANIFESTS.filter(p => versionOnlyEdit(cwd, ref, p)),
    ...(typeof policy?.changelog === 'string' ? [policy.changelog] : []), ...(fragment ? [fragment] : []), ...(stampOnly ? [] : declared),
    ...stampedFiles(stampOnly ? { ...policy, stamp_files: [...list(policy?.stamp_files), ...declared] } : policy, cwd, ref, base)])];
}

/**
 * `stamp_files` paths whose working-tree edit against `ref` is a version stamp alone: every changed line swaps the
 * old version for the new one under a built-in form or a `stamp_patterns` template (lib/tree-receipt.ts classifyFile).
 * A moved version is floored at `ref`'s VERSION, except on a line the branch added itself (gstack-restamp's own rule:
 * added since the merge base with origin/<base>, and not added by the base since): after a lost slot and a merge of the
 * base its stale stamp is older than `ref`'s VERSION, so it must be at or newer than the fork point's version instead,
 * the bound gstack-restamp's stamp_paths stage uses (GST-895; the fork version itself since GST-963). A branch line is
 * named by its position, and with a kept VERSION only such a line may move (GST-979, GST-980); on it a declared
 * `stamp_placeholders` value may also become the new version inside a `stamp_patterns` template (GST-1026).
 */
export function stampedFiles(policy: Record<string, any> | null, cwd: string, ref: string, base: string): string[] {
  const globs = Array.isArray(policy?.stamp_files) ? policy.stamp_files.filter((s: unknown): s is string => typeof s === 'string') : [];
  if (!globs.length) return [];
  const before = versionAtRef(cwd, ref);
  if (!('version' in before)) return [];
  let after = '';
  try { after = extractVersion(fs.readFileSync(path.join(cwd, before.rel), 'utf8'), before.rel); } catch { return []; }
  if (!after) return [];
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);
  const templates = strings(policy?.stamp_patterns);
  const placeholders = strings(policy?.stamp_placeholders);
  const diff = git(cwd, ['diff', '--unified=0', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', ref]);
  if (diff.status !== 0) return [];
  const side = branchSides(cwd, `origin/${base}`, 'HEAD', before.version, ref);
  const stamp = (rel: string, removed: string, added: string, at: number): boolean => stampOnlyLine(removed, added, before.version, after, templates, side(rel), at, placeholders);
  return parseUnifiedDiff(diff.stdout).filter(f => f.status === 'M' && !f.binary && !f.modeChanged && matchesAny(globs, f.path) && f.hunks.length > 0 &&
    f.hunks.every(h => h.removed.length === h.added.length && h.removed.every((line, i) => stamp(f.path, line, h.added[i]!, h.removedAt[i]!)))).map(f => f.path);
}

/** Under `changelog_fragments`, the branch's own Step 13 entry `<dir>/<branch-slug>.md` (docs/ship-policy.md#changelog-fragments); null without the key. */
export function fragmentPath(policy: Record<string, any> | null, cwd: string): string | null {
  const dir = policy?.changelog_fragments?.dir;
  if (typeof dir !== 'string') return null;
  return `${dir.replace(/\/+$/, '')}/${fragmentSlug(git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim())}.md`;
}

/** The paths a lane receipt may ignore: release metadata except TODOS.md, whose Step 14 edit reruns the lanes (ship/SKILL.md Step 16). */
export const evidenceExempt = (release: readonly string[]) => release.filter(p => p !== 'TODOS.md');

export const short = (list: readonly string[], n = 6) => list.slice(0, n).join(',') + (list.length > n ? `,+${list.length - n} more` : '');
export const firstLine = (s: string) => s.trim().split('\n').filter(Boolean).at(-1)?.slice(0, 240) ?? '';

/** The compact result: at most MAX_LINES lines; STOP and NEXT always survive the cap. */
export const MAX_LINES = 30;
export class Report {
  readonly lines: string[] = [];
  exit = 0;
  add(line: string): this { this.lines.push(line); return this; }
  next(what: string): this { return this.add(`NEXT: ${what}`); }
  stop(what: string): Report { this.exit = 3; return this.add(`STOP: ${what}`); }
  render(): string {
    const keep = this.lines.length <= MAX_LINES ? this.lines
      : [...this.lines.filter(l => !/^(STOP|NEXT):/.test(l)).slice(0, MAX_LINES - 1 - this.lines.filter(l => /^(STOP|NEXT):/.test(l)).length), `… ${this.lines.length - MAX_LINES + 1} line(s) cut`, ...this.lines.filter(l => /^(STOP|NEXT):/.test(l))];
    return keep.join('\n') + '\n';
  }
}

/**
 * How many lanes run at once (GST-851): `--lanes serial` one, `--lanes parallel` all; unset, one on a machine with 4 or fewer
 * cores (six lanes at once took 4-core machines down on gstack-evals) and all above that. Any other value is a usage error.
 */
export function laneConcurrency(mode: string | undefined, cpus = os.availableParallelism()): number | string {
  if (mode === 'serial') return 1;
  if (mode === 'parallel') return Infinity;
  if (mode !== undefined) return `--lanes ${mode} is not serial or parallel`;
  return cpus <= 4 ? 1 : Infinity;
}

export interface LaneResult { label: string; exit: number | null; testsRan: string; log: string; carried?: string; treeSource?: string; from?: string; held?: true; reused?: string; carryNone?: string; diagnosis?: string[]; notOwed?: string; here?: string; exception?: string; remoteGate?: string; standIn?: string }

/** The base branch's `ship_lanes_from` entry for each lane whose command is a key or a declared alias, byte for byte (the ledger binds its sha256). */
export function mappedLanes(cwd: string, base: string, list: { label: string; command: string }[]): Map<string, ShipLaneMapping> {
  const loaded = loadConfigFromBase(cwd, base);
  const map = new Map<string, ShipLaneMapping>();
  if (isConfigUnavailable(loaded) || loaded.errors.length) return map;
  const from = loaded.config.ship_lanes_from;
  for (const l of list) { const m = laneMapping(from, l.command); if (m) map.set(l.label, m); }
  return map;
}

/**
 * A mapped lane carried from CI at HEAD's clean tree: gstack-evidence record-ci finds and verifies the run (lib/ci-carry.ts)
 * and records the CI-sourced ledger row; or, when the lane's inventory refuses this tree, the cleared remote gate for this exact
 * tree stands in (`remoteGate`, lib/remote-gate-stand-in.ts, GST-1688); or why neither held (`carryNone`), so the caller runs it.
 */
export async function carryLane(cwd: string, base: string, l: { label: string; command: string }, timeoutS = recordCiTimeout(shipPolicy(cwd, base), base).seconds, opts: { isolateTests?: boolean } = {}): Promise<LaneResult> {
  const isoArgs = opts.isolateTests ? ['--isolate-tests'] : [];
  const childEnv = opts.isolateTests ? { ...process.env, [ISOLATION_ENV_VAR]: '1' } : process.env;
  const inv = scriptInvocation(path.join(BIN_DIR, 'gstack-evidence'), ['record-ci', ...isoArgs, '--label', l.label, '--base', base, '--remote-gate-stands-in', '--', l.command]);
  if (!inv.ok) return { label: l.label, exit: null, testsRan: 'unknown', log: '-', carryNone: `record_failed: ${inv.error}` };
  const rec = await new Promise<{ status: number | null; stderr: string; bound: boolean }>(resolve => {
    const child = spawn(inv.cmd, inv.argv, { cwd, env: childEnv, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    if (child.pid) trackShipChild(child.pid, false);
    let stderr = '', local = false, bound = false, stopped = false, settled = false;
    let killed: KilledTargets = { pids: new Set(), groups: new Set() };
    let escalate: ReturnType<typeof setTimeout> | null = null;
    const stopChild = () => {
      stopped = true;
      if (!child.pid) return;
      killed = signalShipChild(child.pid, false, 'SIGTERM');
      escalate = setTimeout(() => { if (child.pid) killed = signalShipChild(child.pid, false, 'SIGKILL', killed); }, 2500);
    };
    const finish = (status: number | null, errMsg?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (escalate) clearTimeout(escalate);
      if (child.pid) untrackShipChild(child.pid);
      if (SHIP_SHUTTING_DOWN) return;
      if (child.pid && stopped) reapSurviving(false, killed, child.pid);
      resolve({ status, stderr: errMsg ? [errMsg, stderr].filter(Boolean).join('\n') : stderr, bound });
    };
    let timer = setTimeout(() => { bound = true; stopChild(); }, timeoutS * 1000);
    child.stderr.on('data', d => {
      stderr = (stderr + d).slice(-200_000);
      if (local || !/^CI_RECORD_PHASE: local /m.test(stderr)) return;
      local = true;
      clearTimeout(timer);
      timer = setTimeout(() => stopChild(), LOCAL_RUNS_ALLOWANCE_S * 1000);
    });
    child.on('error', e => finish(null, e.message));
    child.on('close', status => finish(status));
  });
  if (rec.bound) return { label: l.label, exit: null, testsRan: 'unknown', log: '-', carryNone: `ci_record_timeout: finding and verifying the CI run took over the ${timeoutS} s bound (ci_record_timeout_s); nothing was recorded` };
  const got = recordCiResult(rec.stderr);
  if (rec.status === 0 && got.remoteGate) return { label: l.label, exit: 0, testsRan: got.tests!, log: '-', remoteGate: got.remoteGate, standIn: got.standIn ?? 'not carried' };
  if (rec.status === 0 && got.runs) return { label: l.label, exit: 0, testsRan: got.files ? `${got.tests} (files)` : got.tests!, log: '-', carried: got.runs, ...(got.treeSource ? { treeSource: got.treeSource } : {}), ...(got.notOwed ? { notOwed: got.notOwed } : {}), ...(got.here ? { here: got.here } : {}), ...(got.exception ? { exception: got.exception } : {}), ...(got.reused ? { reused: got.reused } : {}), ...(got.from ? { from: got.from } : {}) };
  return { label: l.label, exit: null, testsRan: 'unknown', log: '-', carryNone: got.none ?? `record_failed: ${firstLine(rec.stderr)}`, ...(got.diagnosis ? { diagnosis: got.diagnosis } : {}) };
}

/** How long a record-ci may run once it prints CI_RECORD_PHASE: local, for the local runs of its per_file remainder or exception preflight, which the bound does not count (GST-3560). */
const LOCAL_RUNS_ALLOWANCE_S = 3600;

/** The bound on one record-ci's finding and verifying of the CI run, in accept, finish and preflight alike (GST-1606, GST-3360, GST-3560): the base policy's `ci_record_timeout_s`, 600 s by default, clamped to 3600 s. */
export function recordCiTimeout(policy: Record<string, any> | null, base: string): { seconds: number; line: string } {
  const set = policy?.ci_record_timeout_s;
  if (typeof set !== 'number' || set === DEFAULT_POLICY.ci_record_timeout_s) return { seconds: DEFAULT_POLICY.ci_record_timeout_s, line: `CI_RECORD_TIMEOUT: ${DEFAULT_POLICY.ci_record_timeout_s}s (default)` };
  if (set > 3600) return { seconds: 3600, line: `CI_RECORD_TIMEOUT: 3600s (origin/${base} ci_record_timeout_s ${set} is over the 3600s ceiling)` };
  return { seconds: set, line: `CI_RECORD_TIMEOUT: ${set}s (origin/${base} ci_record_timeout_s)` };
}

export const STEP_TIMEOUT_USAGE = '--step-timeout needs whole seconds from 1 to 86400';
export const stepTimeoutValid = (v: string | undefined): boolean => !!v && /^[1-9]\d*$/.test(v) && Number(v) <= 86_400;
export interface StepBudget { seconds: number; source: string }

/**
 * The whole pregate's budget under one /ship step (#4429, GST-4192): --step-timeout, else step_timeout_s from the base
 * branch's .gstack/pregate.json (a branch's own value counts once it lands), else 3600 s.
 */
export function stepBudget(cwd: string, base: string | undefined, flagValue: string | undefined): StepBudget {
  if (flagValue) return { seconds: Number(flagValue), source: '--step-timeout' };
  const loaded = base ? loadConfigFromBase(cwd, base) : null;
  if (loaded && (isConfigUnavailable(loaded) || loaded.errors.length)) return { seconds: 3600, source: `the default, because origin/${base!.replace(/^origin\//, '')}'s .gstack/pregate.json is unreadable or invalid` };
  if (loaded?.config.step_timeout_s) return { seconds: loaded.config.step_timeout_s, source: `step_timeout_s from ${loaded.label}` };
  return { seconds: 3600, source: 'the default; set --step-timeout or step_timeout_s' };
}

/** Forward --timeout or a larger explicit --step-timeout to gstack-pregate so runners are not cut off by a shorter base or user-policy timeout. */
export function pregateStepTimeoutArgs(cwd: string, base: string | undefined, step: StepBudget, explicitStepTimeout: string | undefined, explicitTimeout?: string): string[] {
  if (explicitTimeout) return ['--timeout', explicitTimeout];
  if (explicitStepTimeout === undefined) return [];
  const loaded = base ? loadConfigFromBase(cwd, base) : null;
  let configuredRunnerS: number | null = loaded && !isConfigUnavailable(loaded) && !loaded.errors.length && loaded.present
    ? loaded.config.timeout_s
    : null;
  if (configuredRunnerS === null && (!loaded || (!isConfigUnavailable(loaded) && !loaded.present))) {
    const userPath = defaultUserConfigPath(cwd);
    const userLoaded = userPath && !userConfigRejection(cwd, userPath) ? loadConfigFromUser(userPath) : null;
    if (userLoaded && !isConfigUnavailable(userLoaded) && !userLoaded.errors.length && userLoaded.present) {
      configuredRunnerS = userLoaded.config.timeout_s;
    }
  }
  const effectiveRunnerS = configuredRunnerS ?? 600;
  return step.seconds > effectiveRunnerS ? ['--step-timeout', explicitStepTimeout] : [];
}

/** A pregate the step budget stopped: a verdict-free line and the way out, never `unreadable (exit 143)`. */
export function pregateTimeLimit(what: string, step: StepBudget, pg: Run, base: string, rerun: string, carry = true): { line: string; stop: string } {
  const way = carry ? `carry the long lanes from CI instead (map them in origin/${base}'s .gstack/pregate.json ship_lanes_from, push, gstack-ci-carry wait --base ${base}), or ` : '';
  return {
    line: `PREGATE: time limit hit (${what} ran past its ${step.seconds} s budget, ${step.source}, and was stopped with exit ${pg.status ?? 'none'}; no verdict)`,
    stop: `the pregate is longer than this step's ${step.seconds} s budget on this machine: ${way}${rerun} with --step-timeout <s> above ${step.seconds} (a repo sets its default with step_timeout_s; docs/pregate.md#step-timeout)`,
  };
}

/**
 * Run each lane, at most `concurrency` at a time; results keep the lanes' order. With `base`, a lane the base branch maps in
 * `ship_lanes_from` is carried from a verified CI run at this exact tree when one exists; every mapped lane's carry is
 * decided before any lane runs. With `hold`, a mapped lane that does not carry stops the call: nothing runs, and every
 * lane that did not carry comes back `held` (GST-3019: --tests-only never starts a long lane on its own). Under `hold`,
 * gstack-ci-carry find checks every mapped lane read-only first, so a refusal stops before any lane's record-ci runs its
 * per_file remainder or exception preflight here; only the refused lanes go to record-ci, for a cleared remote gate. Every other
 * lane runs through gstack-evidence run --reuse (a pass at this tree, command and runtime is reused; `reuse: false` forces a run).
 */
/** Classify a gstack-pregate subprocess outcome; fails closed with ISOLATION_EXIT when isolated and exit !== 0. */
export function classifyPregateVerdict(pg: Run, opts: { isolated?: boolean } = {}): { verdict: string; blocking: boolean; isolationExit?: boolean } {
  const refusal = pg.status === 3 ? /\((PREGATE_[A-Z_]+|POLICY_[A-Z_]+|ISOLATION_[A-Z_]+|WTREE_UNAVAILABLE|BASE_CONTAINS_HEAD|REGEN_REGISTRY_INVALID)[;)]/.exec(pg.stderr)?.[1] : undefined;
  let verdict = refusal ? `refused (${refusal})` : /^PREGATE: (.+?) tree=/m.exec(pg.stdout + pg.stderr)?.[1] ?? `unreadable (exit ${pg.status})`;
  if (opts.isolated && pg.status !== 0 && !/^(fail|incomplete|unreadable|refused)/.test(verdict)) {
    verdict = `refused (ISOLATION_EXIT: gstack-pregate exited ${pg.status ?? 'signal'} after printing ${verdict})`;
    return { verdict, blocking: true, isolationExit: true };
  }
  return { verdict, blocking: /^(fail|incomplete|unreadable|refused)/.test(verdict) };
}

export async function runLanes(cwd: string, list: { label: string; command: string }[], concurrency = Infinity, opts: { base?: string; reuse?: boolean; hold?: boolean; recordCiTimeoutS?: number; timeoutMs?: number; isolateTests?: boolean } = {}): Promise<LaneResult[]> {
  const out: LaneResult[] = [];
  const isoArgs = opts.isolateTests ? ['--isolate-tests'] : [];
  const isoEnv = opts.isolateTests ? { ...process.env, [ISOLATION_ENV_VAR]: '1' } : undefined;
  const mapped = opts.base ? mappedLanes(cwd, opts.base, list) : new Map<string, ShipLaneMapping>();
  const bound = mapped.size ? opts.recordCiTimeoutS ?? recordCiTimeout(shipPolicy(cwd, opts.base!), opts.base!).seconds : 0;
  const refused = list.map(l => !!opts.hold && mapped.has(l.label) && bin(cwd, 'gstack-ci-carry', ['find', ...isoArgs, '--base', opts.base!, '--command', l.command, '--allow-repo-commands']).status !== 0);
  const carries: (LaneResult | null)[] = [];
  for (const [i, l] of list.entries()) carries.push(refused[i] ? await carryLane(cwd, opts.base!, l, bound, { isolateTests: opts.isolateTests }) : null);
  const done = (c: LaneResult | null) => !!(c?.carried || c?.remoteGate);
  const held = () => list.map((l, i) => { const c = carries[i]; return c && done(c) ? c : { ...(c ?? { label: l.label, exit: null, testsRan: 'unknown', log: '-' }), held: true as const }; });
  if (opts.hold && carries.some(c => c && !done(c))) return held();
  for (const [i, l] of list.entries()) if (!carries[i] && mapped.has(l.label)) carries[i] = await carryLane(cwd, opts.base!, l, bound, { isolateTests: opts.isolateTests });
  if (opts.hold && carries.some(c => c && !done(c))) return held();
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const i = next++;
      const l = list[i]!;
      const carry = carries[i];
      if (carry && done(carry)) { out[i] = carry; continue; }
      const r = await binAsync(cwd, 'gstack-evidence', ['run', ...isoArgs, ...(opts.reuse === false ? [] : ['--reuse']), '--label', l.label, '--', l.command], opts.timeoutMs, isoEnv ? { env: isoEnv } : {});
      const rec = /gstack-evidence: recorded label=\S+ exit=(\S+) tests_ran=(\S+) log=(\S+)/.exec(r.stderr);
      const reused = /gstack-evidence: reused label=\S+ tree=\S+ from=(\S+)/.exec(r.stderr)?.[1];
      out[i] = { label: l.label, exit: r.status, testsRan: rec?.[2] ?? 'unknown', log: rec?.[3] ?? '-', ...(reused ? { reused } : {}), ...(carry?.carryNone ? { carryNone: carry.carryNone } : {}) };
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, list.length)) }, worker));
  return out;
}

/** Step 5's lane verdict: a lane passes on its runner count, never exit 0 alone; a carried lane names its CI runs. */
export function laneLine(l: LaneResult): { line: string; ok: boolean } {
  if (l.notOwed) return { line: `LANE: ${l.label} not owed: ${l.notOwed} run=${l.carried}`, ok: true };
  if (l.carried) return { line: `LANE: ${l.label} carried run=${l.carried} tests_ran=${l.testsRan}${l.treeSource ? ` tree_source=${l.treeSource}` : ''}${l.here ? ` ${l.here}` : ''}${l.from ? ` from=${l.from} (same tree as HEAD)` : ''}${l.reused ? ` (reused the CI record at tree ${l.reused})` : ''}`, ok: true };
  if (l.remoteGate) return { line: `LANE: ${l.label} satisfied by remote_gate receipt=${l.remoteGate}`, ok: true };
  if (l.held) return { line: `LANE: ${l.label} held: not run`, ok: false };
  const zero = l.exit === 0 && l.testsRan === '0';
  const state = l.exit !== 0 ? 'FAIL' : zero ? 'ZERO-RUN' : l.testsRan === 'unknown' ? 'pass (count unavailable)' : 'pass';
  return { line: `LANE: ${l.label} ${state} exit=${l.exit} tests_ran=${l.testsRan} log=${l.log}${l.reused ? ` reused=${l.reused}` : ''}`, ok: l.exit === 0 && !zero };
}

/**
 * The CI_CARRY line for a mapped lane that ran here instead, then a CARRY_DIAGNOSIS line per uncovered file another test file imports
 * (or why no remote gate stood in); for a lane the cleared remote gate stood in for, the line that names the substitution.
 */
export const carryNoneLines = (l: LaneResult): string[] => l.remoteGate ? [`CI_CARRY: remote_gate label=${l.label} receipt=${l.remoteGate} (${(l.standIn ?? '').length > 160 ? `${l.standIn!.slice(0, 160)}…` : l.standIn}; the cleared pregate.json/remote_gate for this exact tree stands in)`] : (l.carryNone ? [`CI_CARRY: none label=${l.label} (${l.carryNone.length > 220 ? `${l.carryNone.slice(0, 220)}…` : l.carryNone})`, ...(l.diagnosis ?? []).map(d => `CARRY_DIAGNOSIS: ${d}`)] : []);
