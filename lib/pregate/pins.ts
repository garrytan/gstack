/**
 * pregate/pins — the bytes behind an allowlist pin entry (GST-4446, HARN-202). A pin accepts named findings only in a
 * file whose exact bytes hash (SHA-256) to the pinned digest. The digest is taken from the file on disk, while the
 * scan reads the text git diffed, so a pin counts only when those are provably the same bytes: the file is tracked
 * with mode 100644 at stage 0, carries no assume-unchanged or skip-worktree flag, no .gitattributes filter, ident or
 * working-tree-encoding conversion, is a regular file (never a symlink), and its bytes hash to the index blob. The
 * bytes are read once for both hashes. Anything else makes the pin inert, with the reason the report prints (fail
 * closed); CI's fresh checkout meets every condition. Pins never count from a branch's own unreviewed policy
 * (--policy-from head with no base copy). review_vendored (lib/review-vendored.ts) pins vendored source to an
 * upstream commit by blob id in the same spirit; a pin covers built files no upstream holds byte for byte.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from '../spawn-sync';
import type { PinState } from './allowlist';
import { isPinEntry, type AllowlistEntry } from './config';

/** Secret ids a pin may name without --accept: generic shapes that vendored code and fixtures carry as placeholders. Every provider-format key (and a private key) needs --accept <id>. */
export const GENERIC_PIN_IDS = ['env.kv', 'env.kv.go', 'env.kv.js', 'env.kv.rust', 'db.url_with_password', 'creds.basic_auth_url', 'creds.basic_auth_url_reserved_host'] as const;
const CONVERSIONS = ['filter', 'ident', 'working-tree-encoding'] as const;
export const UNREVIEWED_POLICY = 'the policy is the branch\'s own unreviewed copy (--policy-from head with no base policy), so its pins do not count; land the pin on the base branch';

const git = (cwd: string, args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });

/** Files a pin entry names for one of these findings: the only files worth hashing. */
export function pinnedPaths(entries: readonly AllowlistEntry[], findings: readonly { file: string }[]): string[] {
  const files = new Set(findings.map(f => f.file));
  return [...new Set(entries.flatMap(e => isPinEntry(e) ? Object.keys(e.files).filter(p => files.has(p)) : []))].sort();
}

/** Each file's SHA-256 when its bytes are provably the bytes git diffed, else why not. */
export function hashPinnable(repoRoot: string, paths: readonly string[], trusted = true): PinState {
  const digests = new Map<string, string>();
  const inert = new Map<string, string>();
  if (!paths.length) return { digests, inert };
  if (!trusted) { for (const p of paths) inert.set(p, UNREVIEWED_POLICY); return { digests, inert }; }
  const listed = git(repoRoot, ['ls-files', '-s', '-v', '-z', '--', ...paths.map(p => `:(literal)${p}`)]);
  const attrs = git(repoRoot, ['check-attr', '-z', ...CONVERSIONS, '--', ...paths]);
  const format = git(repoRoot, ['rev-parse', '--show-object-format']);
  if (listed.status !== 0 || listed.error || attrs.status !== 0 || attrs.error) {
    for (const p of paths) inert.set(p, 'git could not list the file or its attributes');
    return { digests, inert };
  }
  const index = new Map<string, { tag: string; mode: string; blob: string; stage: string }[]>();
  for (const rec of listed.stdout.split('\0').filter(Boolean)) {
    const m = /^(\S) (\d{6}) ([0-9a-f]+) (\d)\t([\s\S]*)$/.exec(rec);
    if (m) index.set(m[5]!, [...(index.get(m[5]!) ?? []), { tag: m[1]!, mode: m[2]!, blob: m[3]!, stage: m[4]! }]);
  }
  const converted = new Map<string, string[]>();
  const triples = attrs.stdout.split('\0');
  for (let i = 0; i + 2 < triples.length; i += 3) if (!['unspecified', 'unset'].includes(triples[i + 2]!)) converted.set(triples[i]!, [...(converted.get(triples[i]!) ?? []), triples[i + 1]!]);
  const algo = format.status === 0 && format.stdout.trim() === 'sha256' ? 'sha256' : 'sha1';
  for (const p of paths) {
    const rows = index.get(p);
    if (!rows) { inert.set(p, 'git does not track it: commit the file first; a pin counts only on a tracked file'); continue; }
    const row = rows[0]!;
    if (rows.length > 1 || row.stage !== '0') { inert.set(p, 'it has an unresolved merge conflict'); continue; }
    if (row.tag !== 'H') { inert.set(p, `git marks it ${row.tag === 'S' ? 'skip-worktree' : 'assume-unchanged'}, so git may diff other bytes than the file holds; clear the flag (git update-index --no-assume-unchanged --no-skip-worktree -- <path>)`); continue; }
    if (row.mode !== '100644') { inert.set(p, `its mode is ${row.mode}; a pin counts only on a plain file (100644)`); continue; }
    const conv = converted.get(p);
    if (conv) { inert.set(p, `.gitattributes sets ${conv.join(', ')} on it, so git may diff other bytes than the file holds`); continue; }
    let bytes: Buffer;
    try {
      const st = fs.lstatSync(path.join(repoRoot, p));
      if (!st.isFile()) { inert.set(p, 'it is not a regular file'); continue; }
      bytes = fs.readFileSync(path.join(repoRoot, p));
    } catch { inert.set(p, 'it could not be read'); continue; }
    const blob = createHash(algo).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (blob !== row.blob) { inert.set(p, 'its bytes differ from the staged copy git diffs (uncommitted edits, or a checkout conversion): commit or restore the file'); continue; }
    digests.set(p, createHash('sha256').update(bytes).digest('hex'));
  }
  return { digests, inert };
}

/**
 * A finding's value for an evidence line: a little context and the first four characters, never the whole value. The context
 * is masked from the first other finding on the line that starts before this one, so it never shows another value's tail.
 */
export function maskedPreview(lineText: string | undefined, col: number | undefined, lineCols: readonly number[] = []): string {
  if (lineText === undefined || !col) return '(no position)';
  const clean = (s: string) => s.replace(/[^\x20-\x7e]/g, '.');
  const start = Math.max(0, col - 1 - 16);
  const cut = Math.max(start, Math.min(col - 1, ...lineCols.filter(c => c > 0 && c < col).map(c => c - 1)));
  const before = clean(lineText.slice(start, cut)) + '*'.repeat(col - 1 - cut);
  return `${before}${clean(lineText.slice(col - 1, col + 3))}****`;
}
