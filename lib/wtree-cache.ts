/**
 * Deterministic tool and OS cache paths excluded when UNTRACKED from
 * working-tree content fingerprints (bin/gstack-wtree, lib/worktree-fingerprint.ts),
 * pre-ship snapshots (bin/gstack-docs-candidate), and live review collection
 * (lib/review-collect.ts).
 *
 * Python bytecode is excluded only inside __pycache__/ (never bare *.pyc/*.pyo
 * outside __pycache__/, which CPython can import as sourceless modules).
 * Paths must be Git's forward-slash repo-relative paths (never rewrite literal
 * POSIX backslashes). Tracked files under any of these paths still count.
 */
export const WTREE_CACHE_DIRS = ['__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache'] as const;
export const WTREE_CACHE_FILES = ['.DS_Store', 'Thumbs.db'] as const;

const CACHE_DIR = /(?:^|\/)(?:__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache)\/[\s\S]+/;
const CACHE_FILE = /(?:^|\/)(?:\.DS_Store|Thumbs\.db)$/;

export function isWtreeCachePath(relPath: string): boolean {
  return relPath === '.bun' || relPath.startsWith('.bun/') || CACHE_DIR.test(relPath) || CACHE_FILE.test(relPath);
}
