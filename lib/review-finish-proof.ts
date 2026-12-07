/**
 * Proof that a checkout has not changed since a review was logged.
 *
 * gstack-review-log --finish calls recordFinishProof: it fingerprints the
 * checkout (lib/worktree-fingerprint.ts) and saves the result under the state
 * root, named by the review's start token. The Stop hook calls
 * verifyFinishProof with the token it read from the session, fingerprints the
 * same checkout again, reading the same global ignore file the finish read,
 * and compares.
 *
 *   unchanged  the two fingerprints are equal
 *   changed    they differ, the record is damaged or belongs to another
 *              review, or the checkout can no longer be fingerprinted
 *   unknown    there is nothing to compare: no record for this token, the
 *              checkout is gone, or the session did not start inside it
 *
 * The caller's JSON never reaches this file: the record holds only what the
 * logger worked out itself.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteSync } from './fs-atomic';
import { worktreeFingerprint } from './worktree-fingerprint';

export interface FinishProof { version: 1; token: string; skill: string; repo_root: string; worktree_sha256: string; ignore_file: string; finished_at: string }
export type FinishVerdict = { state: 'unchanged' } | { state: 'changed' | 'unknown'; why: string };

/** A finish records a fingerprint only when it takes at most this long, which leaves the Stop hook room to repeat it. */
export const RECORD_DEADLINE_MS = 1000;
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const proofDir = (stateRoot: string) => path.join(stateRoot, 'review-finishes');

function prune(dir: string, now: number): void {
  try {
    for (const name of fs.readdirSync(dir).slice(0, 2000)) {
      const file = path.join(dir, name);
      try { if (now - fs.statSync(file).mtimeMs > KEEP_MS) fs.unlinkSync(file); } catch { /* another finish removed it */ }
    }
  } catch { /* nothing to prune */ }
}

/** Fingerprint repo and save the record for token. Returns what the review row should carry, or undefined when there is no fingerprint. */
export function recordFinishProof(input: { token: string; skill: string; repo: string; stateRoot: string; transientDirs?: string[]; env?: NodeJS.ProcessEnv }): Pick<FinishProof, 'version' | 'repo_root' | 'worktree_sha256'> | undefined {
  if (!TOKEN.test(input.token) || !input.repo || !input.stateRoot) return undefined;
  const print = worktreeFingerprint(input.repo, { deadlineMs: RECORD_DEADLINE_MS, transientDirs: [input.stateRoot, ...(input.transientDirs ?? [])], env: input.env });
  if (!print.ok) return undefined;
  const row = { version: 1 as const, repo_root: print.repo_root, worktree_sha256: print.sha256 };
  try {
    const dir = proofDir(input.stateRoot);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    prune(dir, Date.now());
    const proof: FinishProof = { ...row, ignore_file: print.ignore_file, token: input.token, skill: input.skill, finished_at: new Date().toISOString() };
    atomicWriteSync(path.join(dir, input.token + '.json'), JSON.stringify(proof) + '\n', { mode: 0o600 });
  } catch {
    return undefined;
  }
  return row;
}

function readProof(file: string): FinishProof | 'missing' | 'damaged' {
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'damaged'; }
  try {
    const p = JSON.parse(text);
    const ok = p !== null && typeof p === 'object' && p.version === 1 && typeof p.token === 'string' && typeof p.skill === 'string' &&
      typeof p.repo_root === 'string' && path.isAbsolute(p.repo_root) && typeof p.worktree_sha256 === 'string' && /^[0-9a-f]{64}$/.test(p.worktree_sha256) &&
      typeof p.ignore_file === 'string' && path.isAbsolute(p.ignore_file);
    return ok ? p as FinishProof : 'damaged';
  } catch { return 'damaged'; }
}

/**
 * Compare the checkout now with the record for token. startedIn is the folder the session was in when the skill
 * began; a record for a checkout the session did not start inside proves nothing about this session.
 */
export function verifyFinishProof(input: { token: string; skill: string; startedIn: string | undefined; stateRoot: string; env?: NodeJS.ProcessEnv }): FinishVerdict {
  if (!TOKEN.test(input.token)) return { state: 'unknown', why: 'the finish token is not one gstack-review-log printed' };
  const proof = readProof(path.join(proofDir(input.stateRoot), input.token + '.json'));
  if (proof === 'missing') return { state: 'unknown', why: 'no fingerprint was recorded for this review' };
  if (proof === 'damaged' || proof.token !== input.token || proof.skill !== input.skill) return { state: 'changed', why: 'the fingerprint recorded for this review cannot be read back' };
  let root: string;
  let startedIn: string;
  try { root = fs.realpathSync(proof.repo_root); } catch { return { state: 'unknown', why: 'the reviewed checkout is gone' }; }
  try { startedIn = fs.realpathSync(input.startedIn ?? ''); } catch { return { state: 'unknown', why: 'the session does not say where it started' }; }
  if (startedIn !== root && !startedIn.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) {
    return { state: 'unknown', why: 'the session did not start inside the reviewed checkout' };
  }
  const now = worktreeFingerprint(root, { transientDirs: [input.stateRoot], ignoreFile: proof.ignore_file, env: input.env });
  if (!now.ok) return { state: 'changed', why: 'the checkout could not be fingerprinted again (' + now.why + ')' };
  return now.sha256 === proof.worktree_sha256 ? { state: 'unchanged' } : { state: 'changed', why: 'files, HEAD or staged content differ from what the review logged' };
}
