/**
 * A blocking finding one machine logged reaches every machine that could land its pull request. The pull request shows a marker with a
 * random id, the code the finding was raised on and the time; what the finding says stays in the review log of the machine that has it.
 * There the finding's own state decides. Anywhere else the marker is an open finding under its id, closed by a recorded test or an owner's
 * ruling on that id, or by the first machine taking the marker down once it has closed the finding.
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { readBranchRoundSummary, unprovenFindingsAt, type BranchRoundSummary } from './branch-review-rounds';
import { ghSpawnSync } from './gh-poll';
import { stampToolProvenance } from './lab-provenance';
import { placeRunEntry, withoutRunEntries } from './pr-review-history';
import { SHARED_FINDING, sharedFindingRows, shownFindings, type SharedFindingRow } from './shared-finding-rows';
import type { ReceiptRun } from './ship-receipt';
import { spawnSync } from './spawn-sync';

type Env = Record<string, string | undefined>;

/** `body` with one marker for each blocking finding open here at `heads`, and without the markers of findings closed here at all of them. */
export function withFindingMarkers(cwd: string, env: Env, body: string, o: { heads: readonly string[]; base?: string }): { body: string; added: string[]; removed: string[] } {
  const summaries = o.heads.flatMap(head => { const s = readBranchRoundSummary(cwd, env, { head, prBody: body, ...(o.base ? { base: o.base } : {}) }); return s ? [{ head, s }] : []; });
  if (!summaries.length) return { body, added: [], removed: [] };
  const open = summaries.flatMap(({ head, s }) => unprovenFindingsAt(cwd, env, s, { head, base: o.base }));
  const { review_log } = summaries[0]!.s, known = sharedFindingRows(logsOf(summaries[0]!.s)), shown = shownFindings(body, env);
  const wanted = new Set<string>(), added: string[] = [];
  let next = body;
  for (const f of open) {
    if (shown.some(m => m.run === f.finding)) { wanted.add(f.finding); continue; }
    const had = known.findLast(r => r.finding === f.finding && r.commit === f.commit);
    const id = had?.id ?? `finding-${[...randomBytes(12)].map(b => 'abcdefghijklmnop'[b & 15]).join('')}`, at = had?.timestamp ?? new Date().toISOString();
    if (!had) {
      const row: SharedFindingRow = { skill: SHARED_FINDING, id, finding: f.finding, commit: f.commit, timestamp: at };
      fs.appendFileSync(review_log, `${JSON.stringify({ ...row, ...stampToolProvenance(env) })}\n`, { mode: 0o600 });
      known.push(row);
    }
    wanted.add(id);
    if (shown.some(m => m.run === id) || added.includes(id)) continue;
    const marker: ReceiptRun = { head: f.raised?.commit || f.commit, tree: f.raised?.tree, run: id, mark: 'finding', at, ...stampToolProvenance(env) };
    next = placeRunEntry(next, marker);
    added.push(id);
  }
  const removed = shown.map(m => m.run!).filter(id => !wanted.has(id));
  return { body: removed.length ? withoutRunEntries(next, r => r.mark === 'finding' && removed.includes(r.run ?? '')) : next, added, removed };
}

/** Whether this machine has a finding to show, or one whose marker it may take down, so a branch with neither never asks GitHub. */
export function hasFindingsToShare(cwd: string, env: Env = process.env): boolean {
  const s = readBranchRoundSummary(cwd, env);
  return !!s && (logsOf(s).some(f => fs.existsSync(f) && /"finding-[a-p]{12}"/.test(fs.readFileSync(f, 'utf8'))) || unprovenFindingsAt(cwd, env, s, { head: s.revision.head }).length > 0);
}

/** The text of the open pull request that shows `finding`, for a command that names a finding another machine logged. */
export function bodyShowing(cwd: string, env: Env, finding: string): string | undefined {
  if (!/^finding-[a-p]{12}$/.test(finding)) return;
  const branch = String(spawnSync('git', ['branch', '--show-current'], { cwd, encoding: 'utf8', timeout: 10_000 }).stdout ?? '').trim();
  const r = ghSpawnSync(['pr', 'list', '--head', branch, '--state', 'open', '--json', 'body'], { cwd, encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024, env: env as NodeJS.ProcessEnv });
  try { return (JSON.parse(String(r.stdout ?? '')) as Array<{ body?: string }>).map(p => p.body ?? '').find(b => shownFindings(b, env).some(m => m.run === finding)); } catch { return; }
}

const logsOf = (s: BranchRoundSummary): string[] => [...(s.carried_lineage_logs ?? []).map(l => l.review_log_path), s.review_log];
