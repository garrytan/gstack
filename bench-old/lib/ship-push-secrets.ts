/**
 * ship-push-secrets — the key check `gstack-ship-release push` runs before every push, over every commit its destination doesn't have.
 * A pregate pass recorded earlier can't stand in for it: a commit that adds a key and one that deletes it leave the recorded
 * tree as it was, and the push publishes both.
 */
import * as fs from 'node:fs';
import { gitPath } from './git-path';
import { firstPushFindings, ORIGIN_NOT_ASKED } from './pregate/checks/secrets';
import { bin, firstLine } from './ship-bin-common';

export interface PushSecrets { line: string; stop?: string }

const notAsked = (remote: string) => `${remote} couldn't be asked which commits it already has: check \`git remote get-url --push --all ${remote}\` and that \`git ls-remote\` can read it without a question (\`ssh-add\` an SSH key that has a passphrase)`;
const listed = (found: readonly string[]) => `${found.slice(0, 5).join('; ')}${found.length > 5 ? ` and ${found.length - 5} more` : ''}`;

/** Pregate's `secrets` check of `head`, the commit about to be pushed to `remote`, under the base branch's policy. */
export function pushSecrets(cwd: string, head: string, base: string | undefined, remote = 'origin'): PushSecrets {
  const where = gitPath(cwd, 'gstack/pregate-push-secrets.json');
  if (!where.ok) return { line: 'SECRETS: not run (no git directory path for their record)', stop: `the secrets scan has no place for its record (${where.error}): rerun push` };
  fs.rmSync(where.path, { force: true });
  const run = bin(cwd, 'gstack-pregate', ['--stage', 'preflight', '--only', 'secrets', '--out', where.path, ...(base ? ['--base', base] : [])], 600_000);
  const verdict = /^PREGATE: (.+?) tree=/m.exec(run.stdout + run.stderr)?.[1] ?? `unreadable (exit ${run.status})`;
  const line = `SECRETS: ${verdict}`;
  let row: { lines?: string[]; fix?: string; inputs?: Record<string, string> } | undefined;
  try { row = JSON.parse(fs.readFileSync(where.path, 'utf8')).checks.find((c: { id: string }) => c.id === 'secrets'); } catch { /* refused before the check ran */ }
  if (run.status === 0 && /^(pass|warn)/.test(verdict)) {
    const why = !row ? 'its record could not be read' : row.inputs?.commits_to !== head ? 'HEAD changed before it ran' : (row.inputs.push_remote ?? 'origin') !== remote ? `it was compared with ${row.inputs.push_remote ?? 'origin'}, not ${remote}` : row.inputs.origin === ORIGIN_NOT_ASKED.origin ? notAsked(remote) : '';
    return why ? { line: 'SECRETS: not certified', stop: `the secrets scan doesn't cover this push: ${why}. Then rerun push` } : { line };
  }
  const what = row?.lines?.length ? `${listed(row.lines)}: ${row.fix ?? 'take it out of the commits'}` : firstLine(run.stderr) || verdict;
  return { line, stop: `the secrets scan did not pass before the push: ${what.replace(/\.$/, '')}. Then rerun push` };
}

/** A first push to an origin with no other branch has no base to read a policy from: every credential in it refuses. */
export function firstPushSecrets(cwd: string, head: string, branch: string, remote = 'origin'): PushSecrets {
  let scan: ReturnType<typeof firstPushFindings>;
  try { scan = firstPushFindings(cwd, head, branch, 600_000, remote); } catch (e: any) { scan = { error: e.message }; }
  if ('error' in scan) return { line: 'SECRETS: not run (every commit)', stop: `the secrets scan did not finish before the push (${scan.error}): repair it, then rerun push` };
  if (!scan.found.length) return { line: 'SECRETS: pass (every commit)' };
  return { line: 'SECRETS: fail (every commit)', stop: `the secrets scan did not pass before the push: ${listed(scan.found)}: ${scan.fix} Then rerun push. If every one of them is a harmless sample, the owner can publish this first branch with a plain git push; after that the base branch's .gstack/pregate.json can allow it` };
}
