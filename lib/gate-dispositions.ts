/**
 * Owner gate dispositions (GST-2491, docs/ship-policy.md#gate-dispositions): the owner's recorded answer to a gate finding
 * (a loosened gate the review logged with a `gate` tag and the hunk identity `gate_id`). An unattended session cannot answer
 * `review-gate-disposition`, so gstack-review-log logs its gate findings `open`; the owner closes one through the approval
 * record instead, with `gstack-approvals gate`, outside the lane's /ship run. A disposition is one approved row with scope
 * `gate_disposition <fingerprint> <gate_id> <head>` and ask `gate_disposition <fingerprint> <gate_id> at <head>: <reason>`,
 * the owner's exact words in `words`, the recorder in `by` and the time in `recorded_at`. A review-log field never makes one.
 *
 * A row counts only with every field the writer writes (`source: gate`, the branch of the store it is in, an approval-shaped id
 * the writer's hash reproduces) and its `digest` over those fields, so a hand-typed or edited row is ignored. The digest catches
 * edits; it is not authentication: a same-user lane can compute it too. What authorizes a disposition is the lander's explicit
 * `--accept-gate-disposition <id>` (`gateAcceptance`, run by `gstack-ship-queue land --pin` and `verify --pin`), re-derived from
 * the store at the pin, never from the receipt or the PR body (docs/ship-policy.md#gate-dispositions). A store lives on the machine
 * that recorded the row, so `ready` also copies each applied non-security row, signed and whole, into the READY note on the
 * notes ref, and a lander on another machine reads those rows beside its own store under the same checks (#4581).
 */
import { createHash } from 'node:crypto';
import { spawnSync } from './spawn-sync';
import * as fs from 'node:fs';
import { appendRows, approvalRowId, CAPS, locate, readRecord, repoVisibility, type ApprovalRow, type Env, type RecordError, type RepoVisibility, type StoreLocation } from './approval-record';
import { isAuthoritativeForChannel, isLabOriginatedRecord, isLabSession } from './lab-provenance';
import type { ShipReceipt } from './headless-artifacts';
import type { ResultCodeName } from './result-codes';
import { fingerprintAliases, isGstackActor, redactInternalIds, shiftedFinding, type RuledNote } from './ruled-notes';
import { isSecurityFinding, REDACTED_FINDING, REDACTED_REASON, REDACTED_WORDS } from './security-findings';
import { hasGateTag, isEnforcedGateFinding } from './review-finding-state';
import { openRun, readRunRecord, withGateLock } from './ship-run-record';

export interface GateDisposition { finding: string; gate_id: string; head: string; by: string; reason: string; words: string; at: string; approval: string }

const SCOPE = /^gate_disposition (\S+) (\S+) ([0-9a-f]{40})$/;
const ASK = /^gate_disposition (\S+) (\S+) at ([0-9a-f]{40}): (\S(?:.*\S)?)$/;
export const GATE_DISPOSITION_SCOPE = /^\s*gate_disposition\b/;
export const ONE_LINE = /^[^\x00-\x1f\x7f]*$/;
/** The `source` only `gstack-approvals gate` writes. */
export const GATE_SOURCE = 'gate';
const APPROVAL_ID = /^a-[0-9a-f]{12}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
/** A gate_id a gate finding can carry: one token, never a stringified missing value. */
export const validGateId = (id: unknown): id is string => typeof id === 'string' && /^\S+$/.test(id) && !/^(?:undefined|null)$/i.test(id);
/** The checksum over a disposition row's canonical fields: it catches an edited or hand-built row, and anyone can compute it. */
export const gateDispositionDigest = (r: Record<string, unknown>) => 'sha256:' + createHash('sha256')
  .update(JSON.stringify([
    ...['schema_version', 'id', 'date', 'ask', 'words', 'by', 'scope', 'pending', 'outcome', 'source', 'branch', 'recorded_at'].map(k => r[k] ?? null),
    ...(isLabOriginatedRecord(r) ? ['lab'] : []),
  ])).digest('hex');
/** Whether a row has every field the writer writes, in the writer's shape, for the store's own branch. */
function writerShaped(r: ApprovalRow, branch: string): boolean {
  const str = (v: unknown, cap: number) => typeof v === 'string' && v.trim() === v && v !== '' && v.length <= cap && ONE_LINE.test(v);
  const lab = isLabOriginatedRecord(r);
  return r.schema_version === 1 && typeof r.id === 'string' && APPROVAL_ID.test(r.id) && r.source === GATE_SOURCE && r.outcome === 'approved' &&
    r.pending === 'none' && str(r.by, CAPS.by) && !isGstackActor(r.by) && str(r.words, CAPS.words) && typeof r.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.date) &&
    typeof r.recorded_at === 'string' && ISO_TIME.test(r.recorded_at) && r.branch === branch && str(r.ask, CAPS.ask) && str(r.scope, CAPS.scope) &&
    (r.id === approvalRowId(r, lab) || r.id === approvalRowId(r, lab, 'legacy')) &&
    r.digest === gateDispositionDigest(r as unknown as Record<string, unknown>);
}
/** The key a disposition and a gate finding share: the fingerprint and the hunk identity the gate scan gave it. */
export const gateKey = (finding: unknown, gateId: unknown) => `${finding} ${gateId}`;

export const gateDispositionRow = (finding: string, gateId: string, head: string, reason: string) => ({ scope: `gate_disposition ${finding} ${gateId} ${head}`, ask: `gate_disposition ${finding} ${gateId} at ${head}: ${reason}` });

/**
 * The approved disposition rows of `branch`'s store, one per finding, gate_id and head (the newest wins). A row counts only in
 * the writer's full shape with its digest (`writerShaped`) and a real gate_id; a row gstack wrote is none.
 */
export function gateDispositions(rows: readonly ApprovalRow[], branch: string): GateDisposition[] {
  const byFinding = new Map<string, GateDisposition>();
  for (const r of rows) {
    if (!r || !writerShaped(r, branch)) continue;
    const scope = SCOPE.exec(r.scope), ask = ASK.exec(r.ask);
    if (!scope || !ask || ask[1] !== scope[1] || ask[2] !== scope[2] || ask[3] !== scope[3] || !validGateId(scope[2])) continue;
    const [, finding, gate_id, head] = scope as unknown as [string, string, string, string], key = `${finding} ${gate_id} ${head}`;
    byFinding.delete(key);
    byFinding.set(key, { finding, gate_id, head, by: r.by, reason: ask[4]!, words: r.words, at: r.recorded_at, approval: r.id });
  }
  return [...byFinding.values()];
}

/** The dispositions in the checked-out branch's approval record (and its mirror). */
export function readGateDispositions(cwd: string, env: Env = process.env, branch?: string): GateDisposition[] {
  const loc = locate({ cwd, env, ...(branch ? { branch } : {}) });
  return 'code' in loc ? [] : gateDispositions(readRecord(loc).rows.filter(r => isAuthoritativeForChannel(r, env)), loc.branch);
}

/**
 * The dispositions `branch`'s store applies at `pin`: every counted row whose head the pin contains. Throws when the store is
 * unreadable, when the pin is not in this clone, or when a shallow clone cannot prove a row's head is or is not an ancestor. In a
 * full clone a row whose head commit is gone (a rewritten and collected branch, a reused name) is not applied: the pin's history
 * is all present, so a missing commit cannot be in it.
 */
export function appliedGateDispositions(cwd: string, o: { branch?: string; pin: string; env?: Env; noted?: readonly ApprovalRow[] }): { applied: GateDisposition[]; rows: ApprovalRow[]; loc: StoreLocation } {
  const loc = locate({ cwd, env: o.env ?? process.env, branch: o.branch });
  if ('code' in loc) throw new Error(loc.message);
  const git = (...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 10_000 });
  if (git('cat-file', '-e', `${o.pin}^{commit}`).status !== 0) throw new Error(`the pin ${o.pin.slice(0, 12)} is not a commit in this clone; fetch it and rerun`);
  let shallow: boolean | undefined;
  const contains = (head: string) => {
    const r = git('merge-base', '--is-ancestor', head, o.pin);
    if (r.status === 0) return true;
    shallow ??= git('rev-parse', '--is-shallow-repository').stdout?.trim() !== 'false';
    if (shallow) throw new Error(`this clone is shallow, so whether disposition head ${head.slice(0, 12)} is in the pin's history cannot be proved; deepen the clone (git fetch --unshallow) and rerun`);
    if (r.status === 1 || git('cat-file', '-e', `${head}^{commit}`).status !== 0) return false;
    throw new Error(`git merge-base --is-ancestor ${head.slice(0, 12)} ${o.pin.slice(0, 12)} failed (${(r.stderr ?? r.error?.message ?? '').trim().slice(0, 120) || `exit ${r.status}`})`);
  };
  const effEnv = o.env ?? process.env;
  const byId = new Map([...(o.noted ?? []), ...readRecord(loc).rows].filter(r => isAuthoritativeForChannel(r, effEnv)).map(r => [r.id, r]));
  const rows = [...byId.values()].sort((a, b) => String(a.recorded_at).localeCompare(String(b.recorded_at)));
  const applied = gateDispositions(rows, loc.branch).filter(d => contains(d.head));
  return { applied, rows: applied.map(d => byId.get(d.approval)!), loc };
}

/**
 * The /ship runs open on `branch` in any worktree of this repository (found through the git common dir); a detached worktree's run
 * counts too. Each worktree's run record decides (lib/ship-run-record.ts): an open, stopped, legacy or unreadable record counts,
 * a finished or abandoned one does not, and no timer ends a run. `detail` is the record's state, beat_age and abandon command.
 */
export function openShipRunsOn(cwd: string, branch: string, env: Env = process.env): Array<{ text: string; detail: string }> {
  const list = spawnSync('git', ['worktree', 'list', '--porcelain'], { cwd, encoding: 'utf8', timeout: 10_000 });
  if (list.status !== 0) return [{ text: `unknown (git worktree list failed: ${(list.stderr ?? '').trim().slice(0, 120)})`, detail: '' }];
  const here = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', timeout: 10_000 }).stdout?.trim() ?? '';
  const real = (p: string) => { try { return fs.realpathSync(p); } catch { return p; } };
  const open: Array<{ text: string; detail: string }> = [];
  for (const block of list.stdout.split(/\n\n+/).filter(b => b.trim())) {
    const dir = /^worktree (.+)$/m.exec(block)?.[1];
    const on = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1];
    if (!dir || /^bare$/m.test(block) || (on !== undefined && on !== branch)) continue;
    const run = openRun(readRunRecord(dir, undefined, env));
    if (!run) continue;
    open.push({ text: real(dir) === real(here) ? `${run.run} is open on this checkout` : `${run.run} is open in the worktree ${dir}`, detail: `${run.run}: ${run.detail}` });
  }
  return open;
}

/** Append one disposition row under the lock, refused while any /ship run is open on its branch in any worktree (the check and the append are one step). */
export function recordGateDisposition(cwd: string, loc: StoreLocation, row: ApprovalRow, env: Env = process.env): ReturnType<typeof appendRows> {
  if (isLabSession(env) !== isLabOriginatedRecord(row)) {
    return { code: 'APPROVAL_RECORD_INVALID', message: isLabSession(env)
      ? 'gate disposition row was built without lab provenance while GSTACK_LAB_ACTIVE is set; rebuild with lab env before recording'
      : 'refusing to record a lab-originated gate disposition row in a stable session' };
  }
  const signed = { ...row, digest: gateDispositionDigest(row as unknown as Record<string, unknown>) } as ApprovalRow;
  if (!gateDispositions([signed], loc.branch).length) return { code: 'APPROVAL_RECORD_INVALID', message: 'the row would not count as a gate disposition (gstack-approvals dispositions would not list it: a 40-hex --head and one-line fields are required), so it would close nothing; nothing was written' };
  const held = withGateLock(cwd, () => {
    const open = openShipRunsOn(cwd, loc.branch, env);
    if (open.length) return { code: 'APPROVAL_RECORD_INVALID' as const, message: `/gstack-ship run ${open.map(o => o.text).join('; /gstack-ship run ')} (branch ${loc.branch}): a gate disposition is the owner's, never the lane's own runner's; record it from the owner's session once no /gstack-ship run is open on the branch (${open.map(o => o.detail).filter(Boolean).join('; ')})` };
    const legacyId = approvalRowId(signed, isLabOriginatedRecord(signed), 'legacy');
    const legacy = readRecord(loc).rows.find(r => r.id === legacyId && gateDispositions([r], loc.branch).length);
    return appendRows(loc, [legacy ?? signed], env);
  });
  return held;
}

export type GateAcceptanceCode = Extract<ResultCodeName, 'QUEUE_GATE_DISPOSITION'>;
/**
 * The lander's check (docs/ship-policy.md#gate-dispositions), one function for `land --pin`, `verify --pin` and `ready`: the
 * dispositions `branch`'s store applies at `pin`, re-derived here, each printed as GATE_DISPOSITION. It refuses when the
 * receipt's gate_dispositions or the PR body's `Gate disposition:` lines differ from them, and, with `accepted` (land and
 * verify; ready passes none), when an applied disposition is not accepted or an accepted id is not applied. On a repository gh
 * reports private, a body written before GST-1955 that carries the line with its Capy ids unredacted still counts (GST-4105).
 */
export function gateAcceptance(o: { cwd: string; branch: string; pin: string; body: string; receipt?: ShipReceipt; accepted?: readonly string[]; env?: Env; noted?: readonly ApprovalRow[] }):
  { lines: string[]; applied: GateDisposition[]; noteRows?: ApprovalRow[]; failure?: { code: GateAcceptanceCode; message: string; fix: string } } {
  const fix = 'the lander reads each GATE_DISPOSITION line and reruns with --accept-gate-disposition <approval id> for each one it accepts; a receipt or body that differs from the store is rewritten by /gstack-ship at the pin (crew/docs/troubleshooting.md#queue-gate-disposition)';
  let got: ReturnType<typeof appliedGateDispositions>;
  try { got = appliedGateDispositions(o.cwd, o); }
  catch (e: any) { return { lines: [], applied: [], failure: { code: 'QUEUE_GATE_DISPOSITION', message: `the gate dispositions for ${o.branch} at the pin cannot be derived (${e.message}); an unreadable store or a git error refuses, never reads as none`, fix } }; }
  const { applied, loc } = got;
  const noteRows = got.rows.filter(r => !isSecurityFinding(SCOPE.exec(r.scope)![1]!));
  const recorded = o.receipt?.gate_dispositions;
  const listed = recorded ?? [];
  const where = `the store at ${loc.mirror ?? loc.file}${o.noted?.length ? ' with the READY note\'s rows' : ''}`;
  const lines = applied.map(d => `GATE_DISPOSITION: ${gateDispositionText(d)}`);
  const bodyHas = (text: string) => o.body.split(/\r?\n/).some(b => b.trim() === `Gate disposition: ${text}`);
  let visibility: RepoVisibility | undefined;
  const isPrivate = () => (visibility ??= repoVisibility(o.cwd, o.env ?? process.env)) === 'private';
  if (!applied.length && !listed.length && !o.accepted?.length) return { lines, applied, noteRows };
  const problems: string[] = [];
  for (const d of applied) {
    const r = listed.find(l => l.approval === d.approval), legacy = dispositionLine(securityRedacted(d));
    if (!r) problems.push(recorded ? `the receipt omits applied disposition ${d.approval}` : `the receipt has no gate_dispositions field (written before receipts always recorded it, or edited), but ${where} applies disposition ${d.approval}`);
    else if (gateDispositionText(r as GateDisposition) !== gateDispositionText(d)) problems.push(`the receipt's disposition ${d.approval} differs from the store's row`);
    if (!bodyHas(gateDispositionText(d)) && !(legacy !== gateDispositionText(d) && bodyHas(legacy) && isPrivate())) problems.push(`the PR body lacks the line "Gate disposition: ${gateDispositionText(d)}"`);
  }
  for (const l of listed) if (!applied.some(d => d.approval === l.approval)) problems.push(`the receipt lists disposition ${l.approval}, which ${where} does not apply at ${o.pin.slice(0, 12)}: this lander may read another GSTACK_STATE_ROOT or approvals mirror than the one the owner recorded into (set GSTACK_APPROVALS_DIR to it), or the row was removed after the receipt was written`);
  if (o.accepted) {
    for (const d of applied) if (!o.accepted.includes(d.approval)) problems.push(`disposition ${d.approval} is not accepted (--accept-gate-disposition ${d.approval})`);
    for (const id of o.accepted) if (!applied.some(d => d.approval === id)) problems.push(`--accept-gate-disposition ${id} names no disposition the store applies at ${o.pin.slice(0, 12)}`);
  }
  lines.push(`GATE_DISPOSITIONS: applied=${applied.map(d => d.approval).join(',') || 'none'}${o.accepted ? ` accepted=${o.accepted.join(',') || 'none'}` : ''} store=${loc.mirror ?? loc.file}${o.noted?.length ? ` ready_note_rows=${o.noted.length}` : ''}`);
  return problems.length ? { lines, applied, noteRows, failure: { code: 'QUEUE_GATE_DISPOSITION', message: problems.join('; '), fix } } : { lines, applied, noteRows };
}

/**
 * The disposition as public text may carry it: a security-class finding's fingerprint, reason and owner words stay in the approval
 * record (GST-3076), and a Capy thread or message id in its recorder, reason or words reads PRIVATE_REF on every repository
 * (GST-1955), so the dispositions command, finish, the receipt and the queue's store check render one line.
 */
export const publicGateDisposition = (d: GateDisposition): GateDisposition => {
  const p = securityRedacted(d);
  return { ...p, by: redactInternalIds(p.by), reason: redactInternalIds(p.reason), words: redactInternalIds(p.words) };
};
const securityRedacted = (d: GateDisposition): GateDisposition => isSecurityFinding(d.finding) ? { ...d, finding: REDACTED_FINDING, reason: REDACTED_REASON, words: REDACTED_WORDS } : d;
const dispositionLine = (d: GateDisposition) => `${d.finding} [gate ${d.gate_id}] at ${d.head.slice(0, 12)} by ${d.by} at ${d.at}: ${d.reason} — "${d.words}" (approval ${d.approval})`;

/** The one-line form finish prints after `GATE_DISPOSITION: ` and the PR body carries after `Gate disposition: `, from publicGateDisposition. */
export const gateDispositionText = (disposition: GateDisposition) => dispositionLine(publicGateDisposition(disposition));

/**
 * The dispositions that close a review row's gate findings: the same fingerprint and gate_id on a gate finding the logger left
 * `open` (or that gstack-review-read already shows kept for a non-interactive actor, which only a disposition produces), recorded
 * at a head inside the row's `range_base..commit_full` (both ends included, the test rulings and review_loop_grant use), or at the
 * row's own commit when the row has no range_base (a first pass). The approval row decides; nothing on the review row counts.
 */
export function dispositionedOn(cwd: string, row: Record<string, any>, dispositions: readonly GateDisposition[]): GateDisposition[] {
  const open = new Set((Array.isArray(row?.findings) ? row.findings : [])
    .filter((f: any) => isEnforcedGateFinding(f) && typeof f.fingerprint === 'string' && validGateId(f.gate_id) && (f.action === 'open' || (f.action === 'kept' && f.actor !== 'interactive')))
    .map((f: any) => gateKey(f.fingerprint, f.gate_id)));
  const mine = dispositions.filter(d => open.has(gateKey(d.finding, d.gate_id)));
  const holds = mine.length ? rowRange(cwd, row) : null;
  return holds ? mine.filter(d => holds(d.head)) : [];
}

/**
 * The owner's rulings that apply to a review row, as gstack-review-read reads it for Step 11.5 (harness-evals#498, HARN-1): a
 * ruling for a finding the row carries that is not a gate finding (a ruling never closes one), recorded at a head inside the
 * row's range by the same test dispositions use. A ruling whose line only moved by the row's commit (shiftedFinding, GSKI-1 #5) applies
 * under the fingerprint the row carries, so receipt write and Step 11.5 read the same rulings.
 */
export function ruledOn(cwd: string, row: Record<string, any>, notes: readonly RuledNote[]): RuledNote[] {
  const fingerprints = new Set((Array.isArray(row?.findings) ? row.findings : []).flatMap((f: any) => f && !hasGateTag(f) && typeof f.fingerprint === 'string' ? [f.fingerprint] : []));
  const at = typeof row?.commit_full === 'string' && /^[0-9a-f]{40}$/.test(row.commit_full) ? row.commit_full : '';
  const moved = (n: RuledNote) => { const m = at ? /^(.+):[1-9]\d*:([^:\s]+)$/.exec(n.finding) : null;
    const fp = m && [...fingerprints].some(f => f.startsWith(`${m[1]}:`) && f.endsWith(`:${m[2]}`)) ? shiftedFinding(cwd, n.finding, n.head, at) : null;
    return fp && fp !== n.finding && fingerprints.has(fp) ? [{ ...n, finding: fp }] : []; };
  const direct = (n: RuledNote) => { const hit = fingerprintAliases(n.finding).find(fp => fingerprints.has(fp)); return hit ? [{ ...n, finding: hit }] : null; };
  const mine = notes.flatMap(n => direct(n) ?? moved(n));
  const holds = mine.length ? rowRange(cwd, row) : null;
  return holds ? mine.filter(n => holds(n.head)) : [];
}

/** Whether an owner's answer at `head` lies inside a review row's `range_base..commit_full` (both ends), or is the row's own commit when it has no range_base; null when those commits do not resolve. */
function rowRange(cwd: string, row: Record<string, any>): ((head: string) => boolean) | null {
  const commitOf = (c: unknown) => typeof c === 'string' && /^[0-9a-f]{7,40}$/.test(c) ? spawnSync('git', ['rev-parse', '--verify', '--quiet', `${c}^{commit}`], { cwd, encoding: 'utf8', timeout: 10_000 }).stdout?.trim() ?? '' : '';
  const ancestor = (a: string, d: string) => spawnSync('git', ['merge-base', '--is-ancestor', a, d], { cwd, timeout: 10_000 }).status === 0;
  const to = commitOf(row.commit_full), from = row.range_base == null ? '' : commitOf(row.range_base);
  if (!to || (row.range_base != null && !from)) return null;
  return head => from ? ancestor(from, head) && ancestor(head, to) : head === to;
}

/**
 * gstack-review-read's view of a row the owner's dispositions close: each such gate finding reads `kept` with the disposition's
 * reason and approval id, so /ship's existing gate rules (`--blocking-open`, `--gate-open`, the draft state, the Gate edits
 * counts) treat it as kept. The review log itself keeps `open`.
 */
export function showDispositioned(row: Record<string, any>, closed: readonly GateDisposition[]): void {
  if (!closed.length || !Array.isArray(row.findings)) return;
  row.gate_dispositions = closed.map(d => d.approval);
  for (const f of row.findings) {
    const d = isEnforcedGateFinding(f) ? closed.find(c => gateKey(c.finding, c.gate_id) === gateKey(f.fingerprint, f.gate_id)) : undefined;
    if (d) Object.assign(f, { action: 'kept', reason: `owner disposition ${d.approval}: ${d.reason}`, disposition: d.approval });
  }
}
