#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
/**
 * freeze-precheck — a helper freeze/bin/check-freeze.sh starts once while a /freeze boundary is set, so the common
 * edit inside the boundary costs one bun start instead of python3 plus a shell path walk. It decides nothing by
 * itself and prints no hook decision; check-freeze.sh stays the hook and writes every allow and deny.
 *
 *   stdin: the hook payload   argv[2]: the boundary check-freeze.sh read   stdout:
 *     gstack-freeze-pre-v1 inside|unknown
 *     <the hook-fields frame for file_path notebook_path, lib/hook-payload.ts>
 *
 * "inside" is printed only for the plainest case: a POSIX host, an absolute path and boundary made of printable ASCII
 * with no empty, "." or ".." part, where lib/freeze-path.ts (the Codex hook's resolver) finds no symlink on either
 * and both its physical and lexical readings give the path back unchanged. Everything else is "unknown" and
 * check-freeze.sh walks the path itself. A payload this cannot read the way python3 would prints nothing and exits 1,
 * and check-freeze.sh reads the payload itself.
 */
import { isInsideFreeze, resolveBoundaryPath } from '../../../lib/freeze-path';
import { hookFields, parseHookPayload } from '../../../lib/hook-payload';

export const FREEZE_PRE_MAGIC = 'gstack-freeze-pre-v1';
const MAX_PATH_LENGTH = 4096;
const PLAIN_PATH = /^(\/[\x20-\x2e\x30-\x5b\x5d-\x7e]+)+$/;

function plainAbsolute(p: string): boolean {
  return p.length <= MAX_PATH_LENGTH && PLAIN_PATH.test(p) && !p.split('/').some((part) => part === '.' || part === '..');
}

/** True when both hosts' readings of the path are the path itself and it sits inside the boundary. */
export function plainlyInside(file: string, boundary: string): boolean {
  if (!plainAbsolute(file) || !plainAbsolute(boundary)) return false;
  if (resolveBoundaryPath(boundary, 'physical', false, false) !== boundary) return false;
  if (resolveBoundaryPath(file, 'physical', false, false) !== file) return false;
  if (resolveBoundaryPath(file, 'lexical', false, false) !== file) return false;
  return isInsideFreeze(file, boundary, false);
}

/** The text check-freeze.sh reads, or null when it must read the payload itself. */
export function freezePrecheck(bytes: Uint8Array, boundary: string, platform: NodeJS.Platform = process.platform): string | null {
  if (platform === 'win32') return null;
  const payload = parseHookPayload(bytes);
  const fields = payload ? hookFields(payload, ['file_path', 'notebook_path']) : null;
  if (!fields) return null;
  const inside = fields.value !== '' && plainlyInside(fields.value, boundary);
  return `${FREEZE_PRE_MAGIC} ${inside ? 'inside' : 'unknown'}\n${fields.frame}`;
}

if (import.meta.main) {
  let out: string | null = null;
  try {
    out = freezePrecheck(await Bun.stdin.bytes(), process.argv[2] ?? '');
  } catch {
    out = null;
  }
  if (out === null) process.exit(1);
  await Bun.write(Bun.stdout, out + '\n');
  process.exit(0);
}
