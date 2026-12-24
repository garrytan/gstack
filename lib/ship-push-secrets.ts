/**
 * ship-push-secrets — the key check `gstack-ship-release push` runs before every push, over every commit origin doesn't have.
 * A pregate pass recorded earlier can't stand in for it: a commit that adds a key and one that deletes it leave the recorded
 * tree as it was, and the push publishes both.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pushUrls } from './commit-message-scan';
import { gitPath } from './git-path';
import { BIN_DIR, runScriptSync } from './script-invocation';
import { bin, firstLine, git } from './ship-bin-common';

export interface PushSecrets { line: string; stop?: string }

/** Pregate's `secrets` check, under the base branch's policy. */
export function pushSecrets(cwd: string, base: string | undefined): PushSecrets {
  const where = gitPath(cwd, 'gstack/pregate-push-secrets.json');
  if (!where.ok) return { line: 'SECRETS: not run (no git directory path for their record)', stop: `the secrets scan has no place for its record (${where.error}): rerun push` };
  fs.rmSync(where.path, { force: true });
  const run = bin(cwd, 'gstack-pregate', ['--stage', 'preflight', '--only', 'secrets', '--out', where.path, ...(base ? ['--base', base] : [])], 600_000);
  const verdict = /^PREGATE: (.+?) tree=/m.exec(run.stdout + run.stderr)?.[1] ?? `unreadable (exit ${run.status})`;
  const line = `SECRETS: ${verdict}`;
  if (run.status === 0 && /^(pass|warn)/.test(verdict)) return { line };
  let row: { lines?: string[]; fix?: string } | undefined;
  try { row = JSON.parse(fs.readFileSync(where.path, 'utf8')).checks.find((c: { id: string }) => c.id === 'secrets'); } catch { /* refused before the check ran */ }
  const found = row?.lines ?? [];
  const what = found.length ? `${found.slice(0, 5).join('; ')}${found.length > 5 ? ` and ${found.length - 5} more` : ''}: ${row?.fix ?? 'take it out of the commits'}` : firstLine(run.stderr) || verdict;
  return { line, stop: `the secrets scan did not pass before the push: ${what.replace(/\.$/, '')}. Then rerun push` };
}

/** A first push to an origin with no other branch has no base to read a policy from: the pre-push guard reads every commit instead. */
export function firstPushSecrets(cwd: string, branch: string): PushSecrets {
  const head = git(cwd, ['rev-parse', 'HEAD']).stdout.trim();
  const ref = `refs/heads/${branch}`;
  for (const url of pushUrls(cwd, 'origin')) {
    const run = runScriptSync(path.join(BIN_DIR, 'gstack-redact-prepush'), ['origin', url], { cwd, encoding: 'utf8', timeout: 600_000, maxBuffer: 64 * 1024 * 1024, input: `${ref} ${head} ${ref} ${'0'.repeat(head.length)}\n`, env: { ...process.env, GSTACK_REDACT_PREPUSH: '' } });
    if (run.status === 0) continue;
    const said = String(run.stderr ?? '').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('This is a guardrail')).slice(0, 8).join(' ');
    return { line: 'SECRETS: fail (pre-push guard, every commit)', stop: `the secrets scan did not pass before the push: ${said || `exit ${run.status}`} Then rerun push` };
  }
  return { line: 'SECRETS: pass (pre-push guard, every commit)' };
}
