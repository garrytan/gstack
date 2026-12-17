/**
 * review-outside-defer: diff-verified locus=outside deferred CRITICAL finding checks.
 * Leaf module shared by lib/review-evidence.ts and lib/review-trailer-clearing.ts with zero cycle through review-eligibility.
 */
import { spawnSync } from './spawn-sync';

const HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

function record(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function relativeSourcePath(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 &&
    !/^[A-Za-z]:|[\\\x00-\x1f\x7f]/.test(value) &&
    value.split('/').every(part => part !== '' && part !== '.' && part !== '..' && part !== '.git');
}

function normalizeFindingPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value !== value.trim()) return undefined;
  const normalized = value.replace(/^\.\//, '');
  return relativeSourcePath(normalized) ? normalized : undefined;
}

function findingOutsidePaths(f: Record<string, any>): string[] | null {
  const paths: string[] = [];
  if (f.path !== undefined) {
    const p = normalizeFindingPath(f.path);
    if (!p) return null;
    paths.push(p);
  }
  if (f.cause !== undefined) {
    if (!record(f.cause)) return null;
    if (f.cause.path !== undefined) {
      const p = normalizeFindingPath(f.cause.path);
      if (!p) return null;
      paths.push(p);
    }
  }
  if (typeof f.fingerprint === 'string' && !f.fingerprint.startsWith('shared-libs:') && f.fingerprint.includes(':')) {
    const head = f.fingerprint.slice(0, f.fingerprint.indexOf(':'));
    if (head !== '?') {
      const p = normalizeFindingPath(head);
      if (!p) return null;
      paths.push(p);
    }
  }
  const unique = [...new Set(paths)];
  return unique.length ? unique : null;
}

/**
 * A non-gate deferred finding whose locus=outside is verified against the PR diff:
 * every path referenced by the finding (path, cause.path, and fingerprint path) must be a valid
 * placed path that has an empty PR diff against the base. Fails closed whenever no diff verifier is supplied.
 */
const hasOutsideGateTag = (f: Record<string, any>): boolean =>
  (f.gate !== undefined && f.gate !== null && f.gate !== '' && f.gate !== false) ||
  (f.gate_id !== undefined && f.gate_id !== null && f.gate_id !== '' && f.gate_id !== false);
const isAllowedOutsideState = (v: unknown): boolean =>
  v === undefined || v === null || (typeof v === 'string' && v.trim().toLowerCase() === 'deferred');
export function isVerifiedOutsideDeferred(f: unknown, hasEmptyPrDiff?: (path: string) => boolean): boolean {
  if (!hasEmptyPrDiff || !record(f)) return false;
  if (f.action !== 'deferred' || f.locus !== 'outside' || f.scope !== 'defer' || hasOutsideGateTag(f)) return false;
  if (f.blocking !== undefined && f.blocking !== null && typeof f.blocking !== 'boolean') return false;
  if (!isAllowedOutsideState(f.disposition) || !isAllowedOutsideState(f.status)) return false;
  const paths = findingOutsidePaths(f);
  return paths !== null && paths.every(p => hasEmptyPrDiff(p));
}

/**
 * Build a path verifier for diff-verified locus=outside deferred findings against `base`:
 * returns true only under review_scope=frozen for a tracked base regular file that has an empty PR diff
 * (not modified, added, deleted, renamed, staged, unstaged, or untracked). Returns undefined on any git
 * or policy error so callers fail closed.
 */
export function prOutsideDiffChecker(cwd: string, base: string, commit?: string, targetHead?: string): ((path: string) => boolean) | undefined {
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', timeout: 30_000 });
  const root = top.status === 0 ? top.stdout.trim() : '';
  if (!root) return undefined;
  const run = (args: string[]) => spawnSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd: root, encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024,
  });
  const rev = (spec: string) => {
    const r = run(['rev-parse', '--verify', '--quiet', '--end-of-options', spec]);
    return r.status === 0 ? r.stdout.trim() : undefined;
  };
  const gitHead = rev('HEAD^{commit}');
  const head = targetHead !== undefined
    ? (HASH.test(targetHead) ? rev(`${targetHead}^{commit}`) : undefined)
    : gitHead;
  const rawBase = base.trim();
  const hadOrigin = rawBase.startsWith('origin/');
  const branch = hadOrigin ? rawBase.slice('origin/'.length) : rawBase;
  if (!head || !branch || branch === 'HEAD' || branch.startsWith('-') || branch.startsWith('refs/') ||
      run(['check-ref-format', `refs/heads/${branch}`]).status !== 0) return undefined;
  const baseRef = rev(`refs/remotes/origin/${branch}^{commit}`)
    ? `refs/remotes/origin/${branch}`
    : !hadOrigin && rev(`refs/heads/${branch}^{commit}`)
      ? `refs/heads/${branch}`
      : undefined;
  const baseSha = baseRef ? rev(`${baseRef}^{commit}`) : undefined;
  if (!baseRef || !baseSha || baseSha === head) return undefined;
  if (run(['cat-file', '-e', `${baseSha}:.gstack/ship-policy.json`]).status === 0) {
    const policyShow = run(['show', `${baseSha}:.gstack/ship-policy.json`]);
    if (policyShow.status !== 0) return undefined;
    try {
      const parsed = JSON.parse(policyShow.stdout);
      if (!record(parsed) || (parsed.review_scope ?? 'frozen') !== 'frozen') return undefined;
    } catch {
      return undefined;
    }
  }
  const mbRes = run(['merge-base', baseRef, head]);
  const mergeBase = mbRes.status === 0 ? mbRes.stdout.trim() : '';
  if (!mergeBase || mergeBase === head) return undefined;
  const touched = new Set<string>();
  const collect = (args: string[]) => {
    const r = run(args);
    if (r.status !== 0) return false;
    for (const p of r.stdout.split('\0')) if (p) touched.add(p);
    return true;
  };
  if (!collect(['diff', '--name-only', '-z', '--no-renames', mergeBase, head])) return undefined;
  if (targetHead === undefined || (gitHead && head === gitHead)) {
    if (!collect(['diff', '--name-only', '-z', '--no-renames', head]) ||
        !collect(['diff', '--cached', '--name-only', '-z', '--no-renames', head]) ||
        !collect(['ls-files', '--others', '--exclude-standard', '-z'])) return undefined;
  }
  let recMb: string | undefined;
  let commitSha: string | undefined;
  if (commit !== undefined) {
    if (!HASH.test(commit)) return undefined;
    commitSha = rev(`${commit}^{commit}`);
    if (!commitSha) return undefined;
  }
  if (commitSha && commitSha !== head) {
    if (baseSha === commitSha) return undefined;
    const rmb = run(['merge-base', baseRef, commitSha]);
    recMb = rmb.status === 0 ? rmb.stdout.trim() : '';
    if (!recMb || recMb === commitSha || !collect(['diff', '--name-only', '-z', '--no-renames', recMb, commitSha])) return undefined;
  }
  const baseFiles = new Map<string, boolean>();
  const isRegularFileAt = (ref: string, p: string) => {
    const r = run(['ls-tree', '-z', ref, '--', p]);
    if (r.status !== 0) return false;
    const entry = r.stdout.split('\0').find(Boolean);
    return !!entry && /^100(?:644|755) blob [0-9a-f]+\t/.test(entry) && entry.slice(entry.indexOf('\t') + 1) === p;
  };
  const isBaseRegularFile = (p: string) => {
    if (!baseFiles.has(p)) baseFiles.set(p, isRegularFileAt(mergeBase, p) && (recMb === undefined || isRegularFileAt(recMb, p)));
    return baseFiles.get(p)!;
  };
  return (p: string) => !touched.has(p) && isBaseRegularFile(p);
}
