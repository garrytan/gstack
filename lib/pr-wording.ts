/**
 * Which findings are only about how the pull request's own title or description is worded. That text can be edited at any time and is in no
 * commit, so such a finding stops nothing. A finding that says the text holds a secret or something private is never one of them.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export const canonicalOrResolved = (dir: string): string => { try { return fs.realpathSync(dir); } catch { return path.resolve(dir); } };
export function checkoutRootOf(dir: string): string | undefined {
  let cur = canonicalOrResolved(dir), prev = '';
  while (cur && cur !== prev) { if (fs.existsSync(path.join(cur, '.git'))) return cur; prev = cur; cur = path.dirname(cur); }
  return undefined;
}

/** The names readers give that text, such as `pr-body.md` and `PR description`. */
const PR_TEXT = /^(?:pr|pull[ -]request)[ _-](?:body|description|text|title)(?![a-z0-9])[^/\\]*$/i;
const PRIVATE = /secret|credential|token|password|passphrase|\bkeys?\b|private|personal|privacy|leak|expos|customer|e-?mail|phone/i;

/** A bare name, or a saved copy outside every checkout. A path inside a repository is that repository's own file. */
const isPrText = (p: string): boolean => {
  const dir = path.dirname(p);
  return PR_TEXT.test(path.basename(p)) && (path.basename(p) === p || (path.isAbsolute(p) && fs.existsSync(dir) && !checkoutRootOf(dir)));
};

export function isAboutPrWording(f: Record<string, unknown>): boolean {
  if (typeof f.summary !== 'string' || !f.summary.trim() || PRIVATE.test(JSON.stringify(f))) return false;
  const places = [f.path, f.file, typeof f.fingerprint === 'string' ? f.fingerprint.replace(/:\d*:[^:]*$/, '') : ''].flatMap(p => (typeof p === 'string' && p.trim() ? [p.trim()] : []));
  return places.length > 0 && places.every(isPrText);
}
