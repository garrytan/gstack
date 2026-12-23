/**
 * finding-proof-log: records a regression test for an open finding (`gstack-review-log --fixed <id> --test <file>`), and runs the recorded
 * tests of this branch again when a later commit made their result stale. gstack-review-plan, gstack-review-scope summary and
 * gstack-ship-receipt write call the second, so nobody has to remember it.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Env } from './approval-record';
import { readBranchRoundSummary, unprovenFindingsAt } from './branch-review-rounds';
import { branchRoundsPath } from './branch-rounds-path';
import { closedByTest, FINDING_PROOF, proveFinding, rulingTest, type ClosedByTest, type ProofClaim, type ProofResult } from './finding-proof';
import { stampToolProvenance } from './lab-provenance';
import { readRuledNotes, recordRuledTestRun, ruledTestRun, rulingHolds, type RuledNote } from './ruled-notes';
import type { FindingClosureInput, UnprovenFinding } from './review-finding-closure';
import { sharedFindingRows } from './shared-finding-rows';
import { bodyShowing } from './shared-findings';
import { spawnSync } from './spawn-sync';

const CLAIM_FLAG: Record<ProofClaim, string> = { fixed: '--fixed', 'not-a-bug': '--not-a-bug' };
export const proofCommand = (finding: string, claim: ProofClaim = 'fixed', test = '<test file>'): string => `gstack-review-log ${CLAIM_FLAG[claim]} '${finding.replace(/'/g, "'\\''")}' --test ${test}`;

function openAt(cwd: string, env: Env, base?: string, onTested?: FindingClosureInput['onTested'], prBody?: string) {
  const git = (args: string[]) => String(spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 30_000 }).stdout ?? '').trim();
  const root = git(['rev-parse', '--show-toplevel']), head = git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  const summary = root && head ? readBranchRoundSummary(root, env, { head, ...(base ? { base } : {}), ...(prBody ? { prBody } : {}) }) : null;
  return summary ? { root, head, summary, open: unprovenFindingsAt(root, env, summary, { head, onTested, ...(base ? { base } : {}) }) } : undefined;
}
/** The blocking findings this checkout's branch still has open at HEAD, each with the id its pull request shows it by. */
export function openFindings(cwd: string, env: Env): readonly UnprovenFinding[] {
  const at = openAt(cwd, env);
  if (!at?.open.length) return [];
  const markers = sharedFindingRows([...(at.summary.carried_lineage_logs ?? []).map(l => l.review_log_path), at.summary.review_log]);
  return at.open.map(f => { const ids = markers.filter(m => m.finding === f.finding && m.commit === f.commit).map(m => m.id); return ids.length ? { ...f, also: [...(f.also ?? []), ...ids] } : f; });
}

/** Whether any review log of this project holds a recorded test; reading the branch's open findings takes seconds, and most branches have no test to look at. A renamed branch keeps its old log here too. */
function anyRecorded(cwd: string, env: Env): boolean {
  const dir = path.dirname(branchRoundsPath(cwd, env).reviewLog);
  return fs.existsSync(dir) && fs.readdirSync(dir).some(f => f.endsWith('-reviews.jsonl') && fs.readFileSync(path.join(dir, f)).includes(`"${FINDING_PROOF}"`));
}

/** Each finding a recorded test closed at HEAD, beside that test, for the receipt; undefined when there is none. */
export function testedFindings(cwd: string, env: Env, base: string): ClosedByTest[] | undefined {
  const closed: ClosedByTest[] = [];
  if (!anyRecorded(cwd, env)) return;
  openAt(cwd, env, base, (finding, summary, proof) => closed.push(closedByTest(finding, summary, proof)));
  return closed.length ? closed : undefined;
}
type OpenAt = NonNullable<ReturnType<typeof openAt>>;

function record(at: OpenAt, env: Env, f: UnprovenFinding, test: string, claim: ProofClaim): ProofResult {
  const { summary, root, head } = at;
  const done = proveFinding(root, env, { target: { finding: f.finding, several: f.several, ...f.raised! }, test, claim, head, keep: path.join(path.dirname(summary.review_log), 'finding-proofs') });
  if (done.ok) {
    fs.mkdirSync(path.dirname(summary.review_log), { recursive: true });
    fs.appendFileSync(summary.review_log, `${JSON.stringify({ ...done.proof, logged_branch_id: createHash('sha256').update(summary.branch).digest('hex'), ...stampToolProvenance(env) })}\n`, { mode: 0o600 });
  }
  return done;
}

/** Run `test` on both sides of the fix for `finding` and record the result, or say why nothing was recorded. */
export function recordFindingProof(cwd: string, env: Env, o: { finding: string; test: string; claim: ProofClaim }): { ok: boolean; line: string } {
  const at = openAt(cwd, env, undefined, undefined, bodyShowing(cwd, env, o.finding)), f = at?.open.find(x => x.finding === o.finding);
  if (!at) return { ok: false, line: 'this checkout has no branch with a review log' };
  if (!f) return { ok: false, line: `${o.finding} is not open at ${at.head.slice(0, 12)}; open: ${at.open.map(x => x.finding).join(', ') || 'none'}` };
  if (f.gate) return { ok: false, line: `${f.finding} is a gate finding, which only its owner's gstack-approvals gate closes` };
  const done = record(at, env, f, o.test, o.claim);
  if (!done.ok) return { ok: false, line: done.why };
  const { proof } = done, { before, after } = proof, said = o.claim === 'fixed' ? 'fails' : 'passes';
  return { ok: true, line: `FINDING_PROVED: ${f.finding} test=${proof.test.file} ${said} at ${before.commit.slice(0, 12)} and passes at ${after.commit.slice(0, 12)}: ${proof.test.cases.map(c => JSON.stringify(c)).join(', ')}` };
}

/** Run the test an earlier ruling on `f` names, once for each version of the code; a run that could not start is tried again. */
function rerunRuledTest(at: OpenAt, cwd: string, env: Env, f: UnprovenFinding, notes: readonly RuledNote[], done: Set<string>): string[] {
  const ids = [f.finding, ...(f.also ?? [])];
  const n = notes.filter(x => ids.includes(x.finding) && x.covers?.test && x.head !== at.head && !rulingHolds(cwd, x, at.head) && spawnSync('git', ['merge-base', '--is-ancestor', x.head, at.head], { cwd, timeout: 30_000 }).status === 0).at(-1);
  if (!n) return [];
  const test = n.covers!.test!, key = `${n.head} ${test}`, before = ruledTestRun(cwd, n, at.head);
  if (done.has(key) || before?.result === 'fail') return [];
  done.add(key);
  const ran = rulingTest(at.root, env, { test, ruled: n.head, head: at.head, finding: f.finding }), here = at.head.slice(0, 12);
  recordRuledTestRun(cwd, env, { schema: 1, at: new Date().toISOString(), test, ruled_head: n.head, commit: at.head, tree: String(spawnSync('git', ['rev-parse', `${at.head}^{tree}`], { cwd, encoding: 'utf8', timeout: 30_000 }).stdout ?? '').trim(), ...ran });
  return [ran.result === 'pass' ? `RULING_TEST_RERUN: ${f.finding} test=${test} passes at ${here}, so the ruling at ${n.head.slice(0, 12)} still counts`
    : `RULING_LAPSED: ${f.finding} test=${test} ${ran.result === 'fail' ? 'fails' : 'cannot run'} at ${here}: ${ran.why}`];
}

/** Run again each recorded test, and each test a ruling names, whose result was for an earlier commit; returns a line for each. */
export function rerunFindingProofs(cwd: string, env: Env, base?: string): string[] {
  const ruledByTest = (branch?: string) => readRuledNotes(cwd, env, branch).filter(n => n.covers?.test);
  const at = anyRecorded(cwd, env) || ruledByTest().length ? openAt(cwd, env, base) : undefined, ran = new Set<string>();
  const notes = at?.open.length ? [...(at.summary.carried_lineage_logs ?? []).map(l => l.branch).filter(b => b !== at.summary.branch), at.summary.branch].flatMap(ruledByTest) : [];
  return (at?.open ?? []).filter(f => !f.gate).flatMap(f => {
    if (!f.test || !f.raised) return rerunRuledTest(at!, cwd, env, f, notes, ran);
    const done = record(at!, env, f, f.test.file, f.test.claim);
    return done.ok ? `FINDING_PROOF_RERUN: ${f.finding} test=${f.test.file} still holds at ${at!.head.slice(0, 12)}`
      : [`FINDING_PROOF_FAILED: ${f.finding} test=${f.test.file} at ${at!.head.slice(0, 12)}: ${done.why}`, ...rerunRuledTest(at!, cwd, env, f, notes, ran)];
  });
}
