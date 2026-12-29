/**
 * What `ready` and `land` say about a pull request on which no check passed because none ran or every one was skipped
 * (lib/ci-verdict.ts), and the one way land goes on without a test: `--docs-only`, for a landing docsOnlyOnto calls human
 * documentation only. Such a change is why a workflow's path filter usually skips everything, and it can't alter the
 * workflow or any code. Everything else needs a test run on the commit, or a person's yes through /land-and-deploy.
 */
import type { QueueFailure } from '../crew/lib/ship-queue-gate';
import { ALL_SKIPPED_FIX, RUN_A_TEST, allSkipped } from './ci-verdict';
import { docsOnlyOnto } from './land-docs-only';
import { defaultBaseBranch } from './default-base';
import { declaredCommands, type ShipPolicy } from './ship-policy';

export interface UntestedQuestion {
  root: string; pr: string; base: string;
  /** The base policy as fetched just now: a check it requires by name is never excused. */ policy: ShipPolicy;
  /** The reviewed head, and the commit whose checks were read (the pin, or land's stamp commit on it). */ pin: string; commit: string;
  repair?: boolean; docsOnly?: boolean; code: QueueFailure['code'];
}

/** One word for a POSIX shell: a branch or file name may hold signs a shell reads as a command. */
export const shArg = (p: string) => (/^[A-Za-z0-9._/@+][A-Za-z0-9._/@+-]*$/.test(p) ? p : `'${p.replace(/'/g, "'\\''")}'`);

/** The land command that takes --docs-only under this policy, or null where only a train or a full test run lands. */
export function landCommand(q: Pick<UntestedQuestion, 'root' | 'pr' | 'base' | 'policy' | 'pin' | 'repair'>): string | null {
  const p = q.policy;
  const direct = p.merge === 'direct';
  if (p.full_e2e || !p.changelog_fragments || (!direct && p.train)) return null;
  const commands = direct ? p.land?.merged_checks?.length : declaredCommands(p).length;
  return ['gstack-ship-queue land --pr', q.pr, ...(direct ? ['--pin', q.pin] : []), ...(q.repair ? ['--repair'] : []), ...(commands ? ['--allow-repo-commands'] : []),
    ...(q.base === (defaultBaseBranch(q.root).branch ?? 'main') ? [] : ['--base', shArg(q.base)]), '--docs-only'].join(' ');
}

/** Null when a check ran at the commit; else a line to print and go on with, or the refusal. */
export function untested(ci: { none: boolean; skipped?: boolean }, q: UntestedQuestion): { line: string } | QueueFailure | null {
  if (!ci.none && !ci.skipped) return null;
  const what = ci.skipped ? allSkipped(q.commit) : `no check ran on ${q.commit.slice(0, 12)}`;
  const required = (q.policy.changelog_fragments?.required_checks ?? []).join(', ');
  if (required) return { code: q.code, message: `${what}, and the base policy requires ${required}`, fix: `run ${required} on this commit (gh workflow run <workflow> --ref <branch>), then try again` };
  const docs = docsOnlyOnto(q.root, `origin/${q.base}`, q.pin);
  const why = !docs.ok ? docs.why : docs.tests.length ? `docs_only.tests names ${docs.tests.join(', ')} to run for it` : null;
  const command = why ? null : landCommand(q);
  if (docs.ok && command && q.docsOnly) return { line: `DOCS_ONLY: ${what}; #${q.pr} changes only documentation (${docs.files} file${docs.files === 1 ? '' : 's'}), so land goes on without a test` };
  if (command) return { code: q.code, message: `${what}. #${q.pr} changes only documentation, and a path filter in the workflow often skips every check then`, fix: `land it without a test: ${command}` };
  const wait = ci.none ? 'if it was pushed just now, wait a minute and try again; otherwise ' : '';
  return { code: q.code, message: `${what}${q.docsOnly && why ? `; --docs-only doesn't cover it: ${why}` : ''}`, fix: `${wait}${q.commit === q.pin ? ALL_SKIPPED_FIX : `${RUN_A_TEST}, then rerun gstack-ship-queue land --pr ${q.pr}`}` };
}
