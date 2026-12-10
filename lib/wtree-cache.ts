/**
 * Deterministic tool and OS cache paths excluded when UNTRACKED from
 * working-tree content fingerprints (bin/gstack-wtree, lib/worktree-fingerprint.ts),
 * pre-ship snapshots (bin/gstack-docs-candidate), and live review collection
 * (lib/review-collect.ts).
 *
 * Tracked files under any of these paths still count. Matches bin/gstack-wtree's
 * untracked cache filter verbatim.
 */
export const WTREE_CACHE_DIRS = ['__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache'] as const;
export const WTREE_CACHE_FILES = ['.DS_Store', 'Thumbs.db'] as const;

const CACHE_DIR = /(?:^|\/)(?:__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache)\//;
const CACHE_FILE = /(?:^|\/)(?:\.DS_Store|Thumbs\.db)$|\.py[co]$/;

export function isWtreeCachePath(relPath: string): boolean {
  const p = relPath.replace(/\\/g, '/');
  return p === '.bun' || p.startsWith('.bun/') || CACHE_DIR.test(p) || CACHE_FILE.test(p);
}
