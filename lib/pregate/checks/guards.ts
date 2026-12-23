/**
 * pregate check `guards` (tier 2, preflight; field wave CD1): the repo's own
 * mechanical gates a lane must pass before it reports done. Each
 * `.gstack/pregate.json` guard `{ id, when, command, fix?, timeout_s? }`
 * whose `when` globs match a touched file runs in its own process group
 * (lib/pregate/supervise.ts: bash, under the verified launch Bun, output to a
 * log file, with its own timeout and the stall timeout). A failing guard
 * fails pregate naming the guard and its fix; a timed-out one is
 * `incomplete`; without --allow-repo-commands the selected guards are listed
 * and the check is `incomplete`. Guards are never downgradable. Field
 * incident: a gbrain serial test landed without its manifest row and
 * passed both the isolation check and pregate; `test/cli-goldens.test.ts`
 * spawns the CLI as a subprocess, so no import graph selects it.
 *
 * GST-1186: a guard whose exact command already passed at this tree is not run
 * again. #3901's carry (gstack-evidence record-ci) carries it from a verified
 * CI run when the base's ship_lanes_from maps the command, else a counted
 * ledger pass of the same command at the same working tree stands
 * (gstack-evidence passed). ship_lanes_from is read from origin/<base> only, so
 * the PR that adds a mapping cannot carry from it yet.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { evidenceRuntimeIdentity, findReusableGuardCheck, guardRuntimeIdentity, laneMapping, recordCiResult } from '../../ci-carry';
import { wtreeFingerprint } from '../../script-invocation';
import { spawnSync } from '../../spawn-sync';
import { resolveStateRoot } from '../../state-root';
import { matchesAny } from '../../ship-policy';
import type { Guard } from '../config';
import { baseInputs, sha256 } from '../context';
import { classifyCommandEnvironment, classifyEnvironment, environmentLine, environmentResult, launchCause } from '../environment';
import { launchRuntime } from '../runtime';
import { checkScratch } from '../run-scratch';
import { readRange, STALL_IDLE, supervise } from '../supervise';
import type { EnvironmentCause } from '../types';
import type { CheckDef, CheckResult, PregateContext } from '../types';
import { runScriptSync } from '../../script-invocation';

interface GuardRun { guard: Guard; exit: number | null; timedOut: boolean; stalled: boolean; tail: string[]; log: string; environment: EnvironmentCause | null; prior?: string; source: 'local' | 'ci'; carryNone?: string }

const EVIDENCE = path.resolve(import.meta.dir, '..', '..', '..', 'bin', 'gstack-evidence');
const SLUG_BIN = path.resolve(import.meta.dir, '..', '..', '..', 'bin', 'gstack-slug');
const GUARD_VETO_LEDGER_REL = 'gstack/guard-vetoes.jsonl';

function guardVetoLedgerPath(ctx: PregateContext): string | null {
  const gp = spawnSync('git', ['rev-parse', '--git-path', GUARD_VETO_LEDGER_REL], { cwd: ctx.repoRoot, env: ctx.env, encoding: 'utf8', timeout: 15_000 });
  if (gp.status !== 0 || !gp.stdout.trim()) return null;
  return path.resolve(ctx.repoRoot, gp.stdout.trim());
}

/**
 * Append one immutable veto row to this checkout's .git/gstack/guard-vetoes.jsonl on any non-pass guard run.
 * Survives pregate.json overwrites, by-tree mirror clobbers (--only secrets / clear), and prepushGuards rmSync.
 */
function recordGuardVeto(ctx: PregateContext, baseLabel: string, status: string, ts: string, ledgerPath?: string | null): void {
  const ledger = ledgerPath === undefined ? guardVetoLedgerPath(ctx) : ledgerPath;
  if (!ledger) return;
  try {
    fs.mkdirSync(path.dirname(ledger), { recursive: true });
    fs.appendFileSync(ledger, JSON.stringify({ ts, tree: ctx.wtree, head: ctx.head, base: baseLabel, status }) + '\n');
  } catch { /* best-effort append; pregate.json itself still records the failure */ }
}

/** True when any existing ancestor component of filePath is a dangling symlink or unreadable. */
function hasBrokenAncestor(filePath: string): boolean {
  let cur = path.dirname(path.resolve(filePath));
  while (true) {
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        try { fs.statSync(cur); } catch { return true; }
      }
      return false;
    } catch (e: any) {
      if (e?.code !== 'ENOENT') return true;
      const parent = path.dirname(cur);
      if (parent === cur) return false;
      cur = parent;
    }
  }
}

/**
 * Fail-closed check against this checkout's append-only guard veto ledger. Returns true on unreadable/corrupt
 * ledger lines, git-path resolution error, or any non-pass row at the same working tree (wtree) at or after passTs.
 */
/** Read a regular file fail-closed: only ENOENT with intact ancestors counts as absent; EACCES/ELOOP/ENOTDIR/dangling symlinks/non-files return 'error'. */
function readRegularFileFailClosed(filePath: string): { kind: 'missing' } | { kind: 'error' } | { kind: 'ok'; text: string } {
  try {
    fs.lstatSync(filePath);
  } catch (e: any) {
    return e?.code === 'ENOENT' && !hasBrokenAncestor(filePath) ? { kind: 'missing' } : { kind: 'error' };
  }
  try {
    if (!fs.statSync(filePath).isFile()) return { kind: 'error' };
    return { kind: 'ok', text: fs.readFileSync(filePath, 'utf8') };
  } catch {
    return { kind: 'error' };
  }
}

function checkoutDigest(repoRoot: string): string {
  let canon = path.resolve(repoRoot);
  try { canon = fs.realpathSync.native(canon); } catch { /* fall back to resolved path */ }
  return sha256(process.platform === 'win32' || process.platform === 'darwin' ? canon.toLowerCase() : canon);
}

function guardVetoLedgerHit(ctx: PregateContext, passTs: number): boolean {
  const ledger = guardVetoLedgerPath(ctx);
  if (!ledger) return true;
  const read = readRegularFileFailClosed(ledger);
  if (read.kind === 'missing') return false;
  if (read.kind === 'error') return true;
  for (const line of read.text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { return true; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return true;
    const rec = parsed as { tree?: unknown; ts?: unknown };
    if (typeof rec.tree !== 'string' || !rec.tree) return true;
    if (rec.tree !== ctx.wtree) continue;
    const ts = typeof rec.ts === 'string' && rec.ts ? Date.parse(rec.ts) : NaN;
    if (!Number.isFinite(ts) || ts >= passTs) return true;
  }
  return false;
}

/**
 * Return true if the per-command local evidence ledger is corrupt/unreadable or has a non-pass local row
 * (exit !== 0 or tests_ran <= 0 ZERO-RUN) at `ctx.wtree` for any selected guard at or after `passTs`
 * not superseded by a strictly newer counted pass under the same runtime identity. Runs only on a cache hit.
 */
function evidenceLedgerVeto(ctx: PregateContext, selected: readonly Guard[], env: NodeJS.ProcessEnv, passTs: number): boolean {
  const rawHome = resolveStateRoot(env);
  const home = path.isAbsolute(rawHome) ? rawHome : path.resolve(ctx.repoRoot, rawHome);
  const slugOut = runScriptSync(SLUG_BIN, [], { cwd: ctx.repoRoot, env, encoding: 'utf8', timeout: 15_000 });
  if (slugOut.status !== 0) return true;
  const slug = /^SLUG=(.+)$/m.exec(String(slugOut.stdout ?? ''))?.[1]?.trim() || 'unknown';
  const branch = /^BRANCH=(.+)$/m.exec(String(slugOut.stdout ?? ''))?.[1]?.trim() || 'no-branch';
  const ledgerFile = path.join(home, 'projects', slug, `${branch}-evidence.jsonl`);
  const read = readRegularFileFailClosed(ledgerFile);
  if (read.kind === 'missing') return false;
  if (read.kind === 'error') return true;
  const nowMs = Date.now();
  const cmdHashes = new Set(selected.map(g => sha256(g.command)));
  const expectedIdentity = evidenceRuntimeIdentity(env);
  const byCmd = new Map<string, { latestFailTs?: number; latestValidPassTs?: number }>();
  for (const line of read.text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { return true; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return true;
    const rec = parsed as { cmd_sha256?: unknown; wtree?: unknown; source?: unknown; exit?: unknown; tests_ran?: unknown; identity?: unknown; ts?: unknown };
    if (rec.wtree !== ctx.wtree || rec.source !== undefined || typeof rec.cmd_sha256 !== 'string' || !cmdHashes.has(rec.cmd_sha256)) continue;
    const ts = typeof rec.ts === 'string' && rec.ts ? Date.parse(rec.ts) : NaN;
    const exit = typeof rec.exit === 'number' ? rec.exit : 1;
    const testsRan = typeof rec.tests_ran === 'number' && Number.isFinite(rec.tests_ran) ? rec.tests_ran : null;
    const isZeroRun = testsRan !== null && testsRan <= 0;
    const validPass = exit === 0 && testsRan !== null && testsRan > 0 && rec.identity === expectedIdentity;
    const entry = byCmd.get(rec.cmd_sha256) ?? {};
    if (exit !== 0 || isZeroRun) {
      const failTs = Number.isFinite(ts) ? ts : Number.POSITIVE_INFINITY;
      if (entry.latestFailTs === undefined || failTs > entry.latestFailTs) entry.latestFailTs = failTs;
    } else if (validPass && Number.isFinite(ts) && ts <= nowMs) {
      if (entry.latestValidPassTs === undefined || ts > entry.latestValidPassTs) entry.latestValidPassTs = ts;
    }
    byCmd.set(rec.cmd_sha256, entry);
  }
  for (const row of byCmd.values()) {
    if (row.latestFailTs !== undefined && row.latestFailTs >= passTs && !(row.latestValidPassTs !== undefined && row.latestValidPassTs > row.latestFailTs)) {
      return true;
    }
  }
  return false;
}

function pregateFilesHaveVeto(
  files: readonly (import('../../headless-artifacts').PregateFile | null | undefined)[],
  tree: string,
  passTs: number,
): boolean {
  for (const cand of files) {
    if (!cand || cand.tree !== tree) continue;
    for (const guard of cand.checks) {
      if (guard.id !== 'guards' || guard.status === 'pass') continue;
      const rawTs = guard.inputs?.executed_at ?? cand.generated_at;
      const ts = rawTs ? Date.parse(rawTs) : NaN;
      if (!Number.isFinite(ts) || ts >= passTs) return true;
    }
  }
  return false;
}

/**
 * The pass that already covers this guard's exact command at this tree (GST-1186): a CI carry (or a CI skip the unchanged gate
 * decided, printed as not owed), else a same-tree local ledger pass under the runtime the guard would launch with,
 * gated on the same fail-closed wtree veto boundary as whole-check reuse (surviving HEAD amends and base fetches).
 */
function priorPass(
  ctx: PregateContext,
  guard: Guard,
  env: NodeJS.ProcessEnv,
  localVeto?: { blocked: boolean; allFiles: readonly import('../../headless-artifacts').PregateFile[] },
): { prior?: string; source?: 'local' | 'ci'; carryNone?: string } {
  const evidence = (args: string[]) => runScriptSync(EVIDENCE, args, { cwd: ctx.repoRoot, env, encoding: 'utf8', timeout: 600_000 });
  let carryNone: string | undefined;
  if (laneMapping(ctx.config.ship_lanes_from, guard.command)) {
    const ci = evidence(['record-ci', '--label', `guard-${guard.id}`, '--base', ctx.base, '--', guard.command]);
    const got = recordCiResult(String(ci.stderr ?? ''));
    if (ci.status === 0 && got.runs) return { prior: got.notOwed ? `not owed: ${got.notOwed} runs=${got.runs}` : `carried runs=${got.runs}`, source: 'ci' };
    carryNone = got.none ?? `record-ci exit ${ci.status}`;
  }
  if (localVeto?.blocked) return { carryNone };
  const local = evidence(['passed', '--', guard.command]);
  const hit = /^PASSED: (.+)$/m.exec(String(local.stdout ?? ''))?.[1];
  if (local.status !== 0 || !hit) return { carryNone };
  if (localVeto) {
    const rawTs = /\bts=(\S+)/.exec(hit)?.[1];
    const priorTs = rawTs ? Date.parse(rawTs) : NaN;
    if (!Number.isFinite(priorTs) || priorTs > Date.now()) return { carryNone };
    if (
      guardVetoLedgerHit(ctx, priorTs) ||
      pregateFilesHaveVeto(localVeto.allFiles, ctx.wtree, priorTs) ||
      evidenceLedgerVeto(ctx, [guard], env, priorTs)
    ) {
      return { carryNone };
    }
  }
  return { prior: `reused ${hit}`, source: 'local', carryNone };
}

async function runGuard(ctx: PregateContext, guard: Guard, env: NodeJS.ProcessEnv, dir: string): Promise<GuardRun> {
  const timeoutMs = guard.timeout_s ? guard.timeout_s * 1000 : ctx.timeoutMs;
  const log = path.join(dir, `${guard.id}.log`);
  fs.writeFileSync(log, '');
  const r = await supervise({ command: guard.command, cwd: ctx.repoRoot, env: { ...env, CI: env.CI ?? '1' }, log, deadline: Date.now() + timeoutMs, stallMs: ctx.stallTimeoutMs, label: `guard ${guard.id}`, progress: ctx.progress });
  const output = readRange(log, r.start, r.end).trim();
  // A guard that could not start, or whose own binary is off PATH (exit 127), is the machine's failure; a guard that ran and said no is the diff's,
  // whatever its output mentions (a test about rate limits must not read as a quota refusal, and a `bun run lint` whose script names a missing tool is the diff's).
  const environment = r.outcome === 'spawn-failed' ? { ...(classifyEnvironment(r.error ?? '', null) ?? launchCause('missing-binary', r.error ?? 'the guard could not be started')), proof: 'launch' as const } : r.outcome === 'exited' && r.exit === 127 ? classifyCommandEnvironment(guard.command, output, r.exit, env) : null;
  return { guard, exit: r.exit, timedOut: r.outcome !== 'exited' && r.outcome !== 'spawn-failed', stalled: r.outcome === 'stalled', tail: output ? output.split('\n').slice(-15) : [], log, environment, source: 'local' };
}

async function run(ctx: PregateContext): Promise<CheckResult> {
  const touched = ctx.touched.flatMap(t => (t.renamedFrom ? [t.path, t.renamedFrom] : [t.path]));
  const selected = ctx.config.guards.filter(g => touched.some(f => matchesAny(g.when, f)));
  const inputs = baseInputs(ctx, { guards: sha256(selected.map(g => `${g.id}\0${g.command}`).join('\n')) });
  const base: CheckResult = { id: 'guards', stage: 'preflight', status: 'pass', inputs };
  if (ctx.config.guards.length === 0) return { ...base, detail: `no guards declared (${ctx.configLabel})` };
  if (selected.length === 0) return { ...base, detail: `no guard's files touched (${ctx.config.guards.length} declared)` };
  const listed = selected.map(g => `COMMAND: ${g.id}=${JSON.stringify(g.command)} when=${g.when.join(',')}`);
  if (!ctx.allowRepoCommands) {
    return { ...base, status: 'incomplete', code: 'REPO_COMMANDS_NOT_ALLOWED', lines: listed, detail: `${selected.length} guard(s) not run (pass --allow-repo-commands): ${selected.map(g => g.id).join(', ')}`, fix: 'rerun with --allow-repo-commands (what a lane runs before reporting done, and what /ship passes)' };
  }
  const baseLabel = `${ctx.baseRef}@${ctx.baseSha.slice(0, 12)}`;
  const runtime = launchRuntime(ctx.repoRoot, ctx.env);
  if (runtime.refusal) {
    recordGuardVeto(ctx, baseLabel, 'incomplete', new Date().toISOString());
    return { ...base, ...runtime.refusal, cause: 'environment', environment: launchCause('runtime', runtime.refusal.detail), lines: [`runtime: ${runtime.label}`, environmentLine(launchCause('runtime', runtime.refusal.detail))] };
  }
  const checkout = checkoutDigest(ctx.repoRoot);
  const runtimeIdentity = guardRuntimeIdentity(runtime.env, runtime.label);
  const liveFiles = ctx.ciCarry !== false && ctx.loadGuardReuseFiles ? ctx.loadGuardReuseFiles() : null;
  const reuseBlocked = liveFiles ? liveFiles.blocked : Boolean(ctx.guardReuseBlocked);
  const priorFiles = liveFiles ? liveFiles.prior : (ctx.priorPregateFiles ?? []);
  const vetoFiles = liveFiles ? liveFiles.veto : (ctx.vetoPregateFiles ?? []);
  if (ctx.ciCarry !== false && !reuseBlocked && priorFiles.length) {
    const hit = findReusableGuardCheck(
      priorFiles,
      {
        tree: ctx.wtree,
        head: ctx.head,
        base: baseLabel,
        policy: ctx.configLabel,
        policyDigest: ctx.configDigest,
        policyUserPath: ctx.absentUserPolicy,
        guardsHash: inputs.guards!,
        touchedHash: inputs.touched!,
        runtime: runtime.label,
        runtimeIdentity,
        checkout,
      },
      () => { const fp = wtreeFingerprint({ cwd: ctx.repoRoot, env: ctx.env }); return 'tree' in fp ? fp.tree : null; },
      passTs => guardVetoLedgerHit(ctx, passTs) || evidenceLedgerVeto(ctx, selected, runtime.env, passTs),
      vetoFiles,
    );
    if (hit) {
      return {
        ...base,
        status: 'pass',
        inputs: { ...inputs, runtime: runtime.label, runtime_identity: runtimeIdentity, checkout, source: 'local', executed_at: hit.recordedAt },
        lines: [
          `runtime: ${runtime.label}`,
          `GUARD_TREE_REUSE: reused ${selected.length} guard(s) at tree=${ctx.wtree.slice(0, 12)} head=${ctx.head.slice(0, 12)} key=${hit.key.slice(0, 12)} (from ${hit.recordedAt})`,
          ...selected.map(g => `GUARD: ${g.id} reused tree=${ctx.wtree.slice(0, 12)}`),
        ],
        detail: `${selected.length} guard(s) passed: ${selected.map(g => g.id).join(', ')} (reused at tree ${ctx.wtree.slice(0, 12)})`,
      };
    }
  }
  const startedAtIso = new Date().toISOString();
  const dir = checkScratch(ctx.scratch, 'guards');
  const runs: GuardRun[] = [];
  const localVeto = { blocked: reuseBlocked, allFiles: [...priorFiles, ...vetoFiles] };
  let vetoLedger: string | null | undefined;
  const resolveVetoLedger = (): string | null => (vetoLedger === undefined ? (vetoLedger = guardVetoLedgerPath(ctx)) : vetoLedger);
  let lastVetoTs: string | null = null;
  try {
    for (const g of selected) {
      const p = ctx.ciCarry !== false ? priorPass(ctx, g, runtime.env, localVeto) : {};
      if (p.prior) {
        runs.push({ guard: g, exit: 0, timedOut: false, stalled: false, tail: [], log: '-', environment: null, prior: p.prior, source: p.source ?? 'local', carryNone: p.carryNone });
      } else {
        const res = { ...(await runGuard(ctx, g, runtime.env, dir)), carryNone: p.carryNone };
        runs.push(res);
        if (res.environment || res.timedOut || res.exit !== 0) {
          lastVetoTs = new Date().toISOString();
          recordGuardVeto(ctx, baseLabel, res.environment || res.timedOut ? 'incomplete' : 'fail', lastVetoTs, resolveVetoLedger());
        }
      }
    }
  } catch (err) {
    recordGuardVeto(ctx, baseLabel, 'incomplete', new Date().toISOString(), resolveVetoLedger());
    throw err;
  }
  const lines = [`runtime: ${runtime.label}`];
  for (const r of runs) {
    if (r.carryNone) lines.push(`CI_CARRY: none guard=${r.guard.id} (${r.carryNone})`);
    if (r.prior) { lines.push(`GUARD: ${r.guard.id} ${r.prior}`); continue; }
    lines.push(r.stalled ? `GUARD: ${r.guard.id} stalled: no output for ${ctx.stallTimeoutMs / 1000} s${STALL_IDLE}; process tree killed (log ${r.log})` : r.timedOut ? `GUARD: ${r.guard.id} timed out after ${r.guard.timeout_s ?? ctx.timeoutMs / 1000} s (log ${r.log})` : `GUARD: ${r.guard.id} exit=${r.exit} (log ${r.log})`);
    if (r.exit !== 0) lines.push(...r.tail.map(l => `  ${l}`));
    if (r.environment) lines.push(`  ${r.guard.id} ${environmentLine(r.environment)}`);
  }
  const blocked = runs.filter(r => r.environment);
  const failed = runs.filter(r => !r.timedOut && !r.environment && r.exit !== 0);
  const timedOut = runs.filter(r => r.timedOut);
  const allExecutedLocally = runs.every(r => !r.prior && r.source === 'local');
  const anyCi = runs.some(r => r.source === 'ci');
  const source = anyCi ? 'ci' : allExecutedLocally ? 'local' : 'evidence';
  const nonPass = failed.length > 0 || blocked.length > 0 || timedOut.length > 0;
  const executedAt = nonPass ? (lastVetoTs ?? new Date().toISOString()) : startedAtIso;
  const withRuns = { ...base, lines, inputs: { ...inputs, runtime: runtime.label, runtime_identity: runtimeIdentity, checkout, source, executed_at: executedAt } };
  const fixOf = (rs: GuardRun[]) => rs.map(r => `${r.guard.id}: ${r.guard.fix ?? `read ${r.log}, fix the failure, rerun gstack-pregate --only guards`}`).join('; ');
  if (failed.length) {
    return { ...withRuns, status: 'fail', cause: 'diff', code: 'PREGATE_GUARD_FAILED', detail: `${failed.length} guard(s) failed: ${failed.map(r => r.guard.id).join(', ')}${timedOut.length ? `; timed out: ${timedOut.map(r => r.guard.id).join(', ')}` : ''}${blocked.length ? `; blocked by the environment: ${blocked.map(r => r.guard.id).join(', ')}` : ''}`, fix: fixOf(failed) };
  }
  if (blocked.length) {
    return environmentResult(withRuns, blocked[0]!.environment!, `${blocked.length} guard(s) could not run on this machine: ${blocked.map(r => `${r.guard.id} (${r.environment!.kind})`).join(', ')}${timedOut.length ? `; timed out: ${timedOut.map(r => r.guard.id).join(', ')}` : ''}`);
  }
  if (timedOut.length) {
    return { ...withRuns, status: 'incomplete', code: timedOut.some(r => r.stalled) ? 'PREGATE_STALLED' : 'PREGATE_INCOMPLETE', detail: `${timedOut.length} guard(s) did not finish: ${timedOut.map(r => `${r.guard.id} (${r.stalled ? 'stalled' : 'timed out'})`).join(', ')}`, fix: 'fix the hang, or raise the guard\'s timeout_s, --timeout or --stall-timeout; an unfinished guard never passes' };
  }
  const prior = runs.filter(r => r.prior).length;
  return { ...withRuns, detail: `${runs.length} guard(s) passed: ${runs.map(r => r.guard.id).join(', ')}${prior ? ` (${prior} from an earlier pass at this tree)` : ''}` };
}

export const guardsCheck: CheckDef = { id: 'guards', stage: 'preflight', tier: 2, downgradable: false, needsRepoCommands: true, run };
