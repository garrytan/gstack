/**
 * left-over-ruling: a fix may ship with a serious problem it leaves behind when a test shows the problem is no worse than on the base
 * branch (docs/review-policy.md#left-over-no-worse). It is a ruled note whose reason starts `left over, no worse`, so the finding stays
 * listed with its owner and date. It counts for one commit, until that date.
 */
import type { Env } from './approval-record';
import { openFindings } from './finding-proof-log';
import { noWorse } from './finding-proof';
import { leftOver } from './ruled-notes';
import { resolveBaseBranch } from './ship-policy';
import { spawnSync } from './spawn-sync';

const RELEASE_NOTES = /(?:^|\/)(?:change(?:log|s)[^/]*|release[-_ ]?notes?[^/]*|changelog\.d\/.+)$/i;
/** Categories a left-over ruling never covers: gstack cannot tell a leak that is happening from one that could, so these need a test or the owner. */
const LEAKS = /:(?:privacy|pii|secrets?)$/i;
const plain = (s: string) => s.replace(/\s+/g, ' ').trim();
/** The names one person is given as: the whole text, and the parts outside and inside its brackets. */
const namesOf = (who: string) => [who, ...who.split(/[()<>]/)].map(n => plain(n).replace(/^@/, '').toLowerCase()).filter(Boolean);
const today = () => new Date().toISOString().slice(0, 10);

export interface LeftOverInput { finding: string; head: string; by: string; owner?: string; due?: string; test?: string; releaseNote?: string; noNewExposure: boolean; noPrivateLeak: boolean; reason: string }

/** The reason a left-over ruling is recorded with, after gstack ran the comparison itself, or why it may not be recorded. */
export function leftOverReason(cwd: string, env: Env, o: LeftOverInput): { ok: true; reason: string } | { ok: false; why: string } {
  const no = (why: string) => ({ ok: false as const, why });
  const git = (...args: string[]) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 120_000 }); return r.status === 0 ? String(r.stdout ?? '').trim() : ''; };
  const owner = plain(o.owner ?? ''), due = (o.due ?? '').trim(), note = plain(o.releaseNote ?? '');
  if (!owner || /[.,]\s|[.,]$/.test(owner)) return no('--left-over needs --owner <who has the fix>, one name with no full stop or comma');
  if (!/^\d{4}-\d\d-\d\d$/.test(due) || new Date(`${due}T00:00:00Z`).toJSON()?.slice(0, 10) !== due) return no('--left-over needs --due <the day the fix is due, a real YYYY-MM-DD day>');
  if (due < today()) return no(`--due ${due} has passed; fix the problem, or have its owner name a new day`);
  if (!o.test) return no('--left-over needs --test <file>: a test that passes on the base branch and here, and would fail if the problem got worse');
  if (!note) return no('--left-over needs --release-note <the sentence in this change\'s release notes that names the problem in plain words>');
  if (!o.noNewExposure) return no('--left-over needs --no-new-exposure: whoever read the run says no new feature here exposes more people to the problem');
  if (!o.noPrivateLeak) return no('--left-over needs --no-private-leak: whoever read the run says no private information is leaking now');
  if (LEAKS.test(o.finding)) return no(`${o.finding} is about private information, which --left-over never covers; close it with a test, or have the owner accept the risk`);
  if (o.head !== git('rev-parse', 'HEAD')) return no(`--left-over covers only the exact commit that ships, so --head must be HEAD (${git('rev-parse', '--short=12', 'HEAD')})`);

  const base = resolveBaseBranch(cwd);
  git('fetch', '--quiet', 'origin', base);
  const main = git('rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}^{commit}`), from = main && git('merge-base', main, o.head);
  if (!from) return no(`origin/${base} cannot be read here, so there is nothing to compare with`);
  if (from === o.head) return no(`HEAD has no commit that origin/${base} lacks, so there is nothing to compare`);
  const reader = namesOf(o.by), wrote = git('log', '--format=%an%n%ae%n%cn%n%ce', `${main}..${o.head}`).split('\n').flatMap(n => [n, n.split('@')[0]!.replace(/^\d+\+/, '')]).map(n => n.toLowerCase());
  if (reader.some(n => wrote.includes(n))) return no(`${o.by} wrote a commit of this change; someone else has to read the run and be named with --by`);
  if (reader.some(n => namesOf(owner).includes(n))) return no(`${o.by} owns the fix; someone else has to read the run and be named with --by`);
  const notes = git('diff', '--name-only', '--no-renames', '--diff-filter=d', from, o.head).split('\n').filter(p => RELEASE_NOTES.test(p));
  if (!notes.some(p => plain(git('show', `${o.head}:${p}`)).includes(note) && !plain(git('show', `${from}:${p}`)).includes(note))) return no(`no release notes this change adds hold ${JSON.stringify(note)}${notes.length ? ` (read ${notes.join(', ')})` : ''}; name the problem there first`);

  const open = openFindings(cwd, env);
  if (!open.some(f => f.finding === o.finding && !f.gate)) return no(`${o.finding} is not an open finding a ruling can cover here; open: ${open.filter(f => !f.gate).map(f => f.finding).join(', ') || 'none'}`);
  const ran = noWorse(cwd, env, { main, head: o.head, test: o.test });
  if (!ran.ok) return no(ran.why);
  const reason = `left over, no worse. Main: ${main}. Here: ${o.head}. Read by: ${plain(o.by)}. Owner: ${owner}, ${due}. Proof: ${ran.file} passes on both (${ran.cases.length} case${ran.cases.length === 1 ? '' : 's'}). ${plain(o.by)} says no new feature here exposes more people to it and nothing private is leaking now. ${o.reason}`;
  return leftOver(reason) ? { ok: true, reason } : no('--by, --owner and --reason must read as one line each');
}
