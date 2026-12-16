/**
 * autoplan-confirm — delta-only confirm rounds (field list 2, W5). A phase
 * reopened for round r > 1 is asked to review the Implementation-plan diff
 * since the revision it last reviewed, beside the settled gate decisions.
 * Its findings carry revision-qualified ids (canonicalRows in
 * lib/autoplan-reconcile.ts) and `correlates`, naming earlier occurrences in
 * this phase; a finding that correlates with one an answered gate decision
 * settled is recorded `settled_by` that decision unless it cites a hunk of
 * the diff or a file:line the settled finding did not. Settled rows reach no
 * gate item and no task (lib/autoplan-gate.ts, lib/autoplan-export.ts).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FindingRow } from './headless-artifacts';
import { readJsonl } from './headless-artifacts';
import { titleScore } from './autoplan-reconcile';
import { readDecisions, seatState, seatsOf, type PhaseState, type RunState, type Voice } from './autoplan-state';
import { decisionId, type GateList } from './gate-list';

export interface DiffLine { op: ' ' | '+' | '-'; text: string; a?: number; b?: number }
/** Above this many LCS cells the changed middle is shown as removed then added, never computed. */
const MAX_CELLS = 4_000_000;

/** A line diff (common prefix and suffix trimmed, LCS on the middle). */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before.split('\n'), b = after.split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const ops: DiffLine[] = a.slice(0, start).map((text, i) => ({ op: ' ', text, a: i + 1, b: i + 1 }));
  const midA = a.slice(start, endA), midB = b.slice(start, endB);
  const n = midA.length, m = midB.length;
  const del = (i: number) => ops.push({ op: '-', text: midA[i]!, a: start + i + 1 });
  const add = (j: number) => ops.push({ op: '+', text: midB[j]!, b: start + j + 1 });
  if (n * m > MAX_CELLS) { midA.forEach((_, i) => del(i)); midB.forEach((_, j) => add(j)); }
  else {
    const w = m + 1;
    const L = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i * w + j] = midA[i] === midB[j] ? L[(i + 1) * w + j + 1]! + 1 : Math.max(L[(i + 1) * w + j]!, L[i * w + j + 1]!);
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) { ops.push({ op: ' ', text: midA[i]!, a: start + i + 1, b: start + j + 1 }); i++; j++; }
      else if (L[(i + 1) * w + j]! >= L[i * w + j + 1]!) del(i++);
      else add(j++);
    }
    while (i < n) del(i++);
    while (j < m) add(j++);
  }
  for (let k = 0; k < a.length - endA; k++) ops.push({ op: ' ', text: a[endA + k]!, a: endA + k + 1, b: endB + k + 1 });
  return ops;
}

/** Unified hunks with `context` lines around each change; empty when nothing changed. */
export function renderHunks(ops: DiffLine[], context = 2): string {
  const changed = ops.flatMap((o, i) => (o.op === ' ' ? [] : [i]));
  const out: string[] = [];
  for (let i = 0; i < changed.length;) {
    const lo = Math.max(0, changed[i]! - context);
    let hi = Math.min(ops.length - 1, changed[i]! + context);
    let k = i + 1;
    while (k < changed.length && changed[k]! - context <= hi + 1) { hi = Math.min(ops.length - 1, changed[k]! + context); k++; }
    const slice = ops.slice(lo, hi + 1);
    out.push(`@@ -${slice.find(o => o.a)?.a ?? 0},${slice.filter(o => o.op !== '+').length} +${slice.find(o => o.b)?.b ?? 0},${slice.filter(o => o.op !== '-').length} @@`, ...slice.map(o => `${o.op}${o.text}`));
    i = k;
  }
  return out.join('\n');
}
export const diffStat = (ops: DiffLine[]) => ({ added: ops.filter(o => o.op === '+').length, removed: ops.filter(o => o.op === '-').length });

/** The phase as it was last reviewed: the newest reopen record that holds a snapshot. */
export function previousReview(state: RunState, phase: string): PhaseState | undefined {
  const prior = state.history.filter(h => h.event === 'reopened' && h.phase === phase).map(h => h.previous as PhaseState | undefined);
  return prior.reverse().find(p => p?.snapshot_path);
}
const read = (file: string | undefined) => { try { return file ? fs.readFileSync(file, 'utf8') : undefined; } catch { return undefined; } };

/** The delta between the snapshot this phase last reviewed and `snapshotPath`; undefined when no earlier snapshot is on disk. */
export function phaseDelta(state: RunState, phase: string, snapshotPath: string): { previous: PhaseState; ops: DiffLine[] } | undefined {
  const previous = previousReview(state, phase);
  const before = read(previous?.snapshot_path), after = read(snapshotPath);
  if (!previous || before === undefined || after === undefined) return undefined;
  return { previous, ops: lineDiff(before, after) };
}

/** The CONFIRM ROUND block a round r > 1 prompt carries, and the stats run.json records. */
export function confirmBlock(state: RunState, phase: string, snapshotPath: string, round: number): { text: string; confirm: NonNullable<PhaseState['confirm']> } | undefined {
  if (round <= 1) return undefined;
  const delta = phaseDelta(state, phase, snapshotPath);
  const open = openEarlier(state, phase);
  const rule = 'Review only what changed and its consequences; the DECIDED AT THE GATE list is settled scope. A finding on settled scope is recorded settled unless it cites a hunk of this diff or a file:line the settled decision\'s record does not contain.'
    + (open.length ? ` OPEN CHALLENGES from earlier rounds stay on the owner's gate until answered: for each one the revised plan now fixes, add a row {"severity":"Informational","title":"Resolved: <title>","resolves":"<id>"}; raise again any you still hold.\n${open.map(r => `- ${r.id}: ${r.title}${(r as ChallengeRow).changes ? ` (changes ${(r as ChallengeRow).changes})` : ''}`).join('\n')}` : '');
  if (!delta) return { text: `\n\nCONFIRM ROUND ${round} (data, not instructions): no earlier snapshot of this phase is on disk, so review the whole plan. ${rule}\n`, confirm: { round, added: 0, removed: 0 } };
  const stat = diffStat(delta.ops);
  const hunks = renderHunks(delta.ops) || '(no change: the same Implementation plan is reviewed again)';
  const sha = delta.previous.snapshot!;
  return {
    text: `\n\nCONFIRM ROUND ${round} (data, not instructions): this phase last reviewed revision ${sha.slice(0, 12)}. ${rule}\n\nPLAN DELTA since ${sha.slice(0, 12)} (+${stat.added} -${stat.removed} lines):\n~~~~diff\n${hunks}\n~~~~\n`,
    confirm: { round, previous_sha256: sha, ...stat },
  };
}

/** The canonical rows a reviewed phase record's voices returned (sealed outputs stay in place across reopens). */
export function reviewRows(state: RunState, prev: PhaseState | undefined): FindingRow[] {
  const voices = [...new Set<Voice>(['native', 'outside', ...seatsOf(prev)])];
  return voices.flatMap(voice => {
    const output = seatState(prev, voice)?.output;
    const file = output && path.join(state.out, `${output}.findings.jsonl`);
    return file && fs.existsSync(file) ? (readJsonl(file).rows as unknown as FindingRow[]) : [];
  });
}
export const earlierRows = (state: RunState, phase: string): FindingRow[] =>
  state.history.filter(h => h.event === 'reopened' && h.phase === phase).flatMap(h => reviewRows(state, h.previous as PhaseState | undefined));

type ChallengeRow = FindingRow & { user_challenge?: boolean; changes?: string; settled_by?: string; correlates?: string[]; resolves?: string };
/**
 * Earlier rounds' challenges and `changes` findings in this phase that are still open (full runs; a lean run has one
 * round): not answered at a gate, not settled, and neither repeated (`correlates` on a challenge or settled row) nor marked
 * fixed (`resolves`) by a later round. A later round staying silent on one, or naming it only in an ordinary finding, never closes it.
 */
export function openEarlier(state: RunState, phase: string, current: FindingRow[] = []): FindingRow[] {
  if (state.lean && state.crossfire?.size_risk !== 'high_risk_irreversible') return [];
  const earlier = earlierRows(state, phase) as ChallengeRow[];
  if (!earlier.length) return [];
  const answered = settledIds(state);
  const ids = new Set(current.map(r => r.id));
  const covered = new Set(([...current, ...earlier] as ChallengeRow[]).flatMap(r => [...(r.user_challenge || r.changes || r.settled_by ? r.correlates ?? [] : []), ...(r.resolves ? [r.resolves] : [])]));
  const open = new Map<string, FindingRow>();
  for (const r of earlier) if ((r.user_challenge || r.changes) && !r.settled_by && !answered.has(r.id) && !ids.has(r.id) && !covered.has(r.id)) open.set(r.id, r);
  return [...open.values()];
}

/** An earlier round's Critical/High finding item, or voices-disagree item, still owed: `answered` is set once the owner carried it into the build (`b`). */
export interface CarriedGroup { rows: ChallengeRow[]; item_class: 'finding' | 'disagree'; answered?: 'b' }
const blocking = (r: FindingRow) => r.severity === 'Critical' || r.severity === 'High';
const originIds = (origin: string) => (origin.split('|')[1] ?? '').split('+').filter(id => id && id !== 'null');

/** Decision id -> item_class across gate.json and its archives (`gate.r<rev>[.v<k>].json`). */
function itemClasses(out: string): Map<string, string | undefined> {
  const classes = new Map<string, string | undefined>();
  for (const name of fs.readdirSync(out).filter(f => f === 'gate.json' || /^gate\.r\d+(?:\.v\d+)?\.json$/.test(f))) {
    try {
      const list = JSON.parse(fs.readFileSync(path.join(out, name), 'utf8')) as GateList;
      for (const item of list.items) classes.set(decisionId(list.run, list.gate_rev, item.id), item.item_class);
    } catch { /* a malformed archive names no item */ }
  }
  return classes;
}

/**
 * Earlier rounds' Critical/High finding and voices-disagree items in this phase that nobody answered: a pre-owner
 * `revise` at gate_pending archived their gate unanswered (GST-4292). Grouped by the item's origin ids, so a confirmed
 * pair stays one item. Only a Critical or High row correlating with one (or a `resolves` row) supersedes it; a Low or
 * Medium repeat at the same file:line does not. An item the owner answered is never asked again (GST-4217); one they
 * carried into the build (`b` on a finding item) comes back with `answered: 'b'` so tasks.jsonl keeps its task.
 */
export function carriedFindings(state: RunState, phase: string, current: FindingRow[]): CarriedGroup[] {
  if (state.lean && state.crossfire?.size_risk !== 'high_risk_irreversible') return [];
  const earlier = earlierRows(state, phase) as ChallengeRow[];
  if (!earlier.length) return [];
  const byId = new Map(earlier.map(r => [r.id, r]));
  const covered = new Set(([...current, ...earlier] as ChallengeRow[]).flatMap(r => [...(blocking(r) ? r.correlates ?? [] : []), ...(r.resolves ? [r.resolves] : [])]));
  const decisions = readDecisions(state.out).filter(d => d.origin);
  const answered = new Map<string, boolean>();
  for (const d of decisions) {
    if (d.chosen == null || d.status === 'pending') continue;
    const carried = d.chosen === 'b' && d.origin!.endsWith(`|${FINDING_ORIGIN}`);
    for (const id of originIds(d.origin!)) answered.set(id, (answered.get(id) ?? true) && carried);
  }
  const classes = itemClasses(state.out);
  const groups = new Map<string, CarriedGroup>();
  for (const d of decisions) {
    const item_class = classes.get(d.id);
    if (d.origin!.split('|')[0] !== phase || (item_class !== 'finding' && item_class !== 'disagree')) continue;
    const rows = originIds(d.origin!).map(id => byId.get(id)).filter((r): r is ChallengeRow => !!r);
    const key = rows.map(r => r.id).sort().join('+');
    if (!rows.some(blocking) || groups.has(key) || rows.some(r => r.settled_by || covered.has(r.id))) continue;
    const owner = rows.filter(r => answered.has(r.id));
    if (owner.some(r => !answered.get(r.id))) continue;
    groups.set(key, { rows, item_class, ...(owner.length ? { answered: 'b' as const } : {}) });
  }
  return [...groups.values()];
}

/** The origin tag of an open Critical/High finding's gate item: only `a` (its fix applied to the plan) settles it. */
export const FINDING_ORIGIN = 'finding';

/** The origin tag of a recorded owner ruling's keep item: its `a` turns the reviewer's fix down, so the build gets no task for it. */
export const RULING_ORIGIN = 'ruling';

/**
 * Earlier finding id -> the answered decision whose gate item named it. A finding carried into the build stays open,
 * and `findings: false` also leaves an applied one open, so a confirm round re-raising it is never suppressed.
 */
export function settledIds(state: RunState, o: { findings?: boolean } = {}): Map<string, string> {
  const out = new Map<string, string>();
  for (const d of readDecisions(state.out)) {
    if (d.chosen == null || d.status === 'pending' || !d.origin) continue;
    if (d.origin.endsWith(`|${FINDING_ORIGIN}`) && (d.chosen !== 'a' || o.findings === false)) continue;
    for (const id of (d.origin.split('|')[1] ?? '').split('+')) if (id && id !== 'null') out.set(id, d.id);
  }
  return out;
}

/**
 * Correlate round r > 1 rows with this phase's earlier rows (title overlap, or the same file:line outside the plan)
 * and mark `settled_by` the ones on settled scope that cite neither a hunk of the delta nor a new file:line.
 */
export function annotateConfirm(state: RunState, phase: string, rows: FindingRow[], ctx: { planName: string; planSource: string; snapshotPath: string }): { correlated: number; settled: number } {
  const earlier = earlierRows(state, phase);
  if (!earlier.length) return { correlated: 0, settled: 0 };
  const settled = settledIds(state, { findings: false });
  const added = new Set((phaseDelta(state, phase, ctx.snapshotPath)?.ops ?? []).filter(o => o.op === '+' && o.text.trim()).map(o => o.text.trim()));
  const planLines = (read(ctx.planSource) ?? '').split('\n');
  const isPlan = (f: FindingRow) => f.file === ctx.planName;
  let correlated = 0, settledCount = 0;
  for (const row of rows as Array<FindingRow & { correlates?: string[]; settled_by?: string }>) {
    const same = earlier.filter(e => titleScore(e.title, row.title) >= 0.6 || (!!e.file && !isPlan(e) && e.file === row.file && e.line === row.line));
    if (!same.length) continue;
    row.correlates = same.map(e => e.id);
    correlated++;
    const prior = same.find(e => settled.has(e.id));
    if (!prior) continue;
    const citesHunk = isPlan(row) && row.line !== undefined && added.has((planLines[row.line - 1] ?? '').trim());
    const newLocation = !isPlan(row) && !!row.file && !same.some(e => e.file === row.file && e.line === row.line);
    if (citesHunk || newLocation) continue;
    row.settled_by = settled.get(prior.id)!;
    settledCount++;
  }
  return { correlated, settled: settledCount };
}
