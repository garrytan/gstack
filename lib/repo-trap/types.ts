/**
 * Shared types and safety bounds for the static repository trap scanner
 * (`bin/gstack-doctor --scan-repo`).
 *
 * Strictly static and read-only: no code in this scanner executes files or
 * spawns subprocesses against the target repository.
 */

export type TrapSeverity = 'high' | 'medium';

export type TrapCategory =
  | 'git'
  | 'ide'
  | 'devcontainer'
  | 'agent-config'
  | 'unicode'
  | 'filesystem';

export interface TrapFinding {
  id: string;
  severity: TrapSeverity;
  category: TrapCategory;
  path: string;
  line?: number;
  detail: string;
  remediation: string;
}

export interface RepoTrapScanResult {
  ok: boolean;
  root: string;
  scanned_files: number;
  findings: TrapFinding[];
  warnings: string[];
}

export interface RepoTrapScanOptions {
  /** Max bytes read from structured config files before truncating and failing closed. */
  maxConfigBytes?: number;
  /** Max bytes read from walked text files before truncating and failing closed. */
  maxTextFileBytes?: number;
  /** Max total walked files before stopping and failing closed. */
  maxWalkFiles?: number;
  /** Max total directory entries inspected across walk before stopping and failing closed. */
  maxWalkEntries?: number;
  /** Max cumulative bytes read across all config and walked files before stopping and failing closed. */
  maxTotalWalkBytes?: number;
  /** Max directory nesting depth during walk before stopping and failing closed. */
  maxDirDepth?: number;
}

export const DEFAULT_MAX_CONFIG_BYTES = 1024 * 1024; // 1 MiB
export const DEFAULT_MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const DEFAULT_MAX_WALK_FILES = 10_000;
export const DEFAULT_MAX_WALK_ENTRIES = 50_000;
export const DEFAULT_MAX_TOTAL_WALK_BYTES = 64 * 1024 * 1024; // 64 MiB
export const DEFAULT_MAX_DIR_DEPTH = 64;

export type SafeReadOutcome =
  | { kind: 'ok'; text: string; truncated: boolean; realPath: string; mode: number }
  | { kind: 'missing' }
  | { kind: 'binary' }
  | { kind: 'escaped'; target: string }
  | { kind: 'special'; fileType: string }
  | { kind: 'dangling-symlink' }
  | { kind: 'not-file' }
  | { kind: 'unreadable'; error: string };

export interface BoundedDirListing {
  names: string[];
  truncated: boolean;
}

export interface ScanContext {
  readonly rootReal: string;
  readonly maxConfigBytes: number;
  readonly maxTextFileBytes: number;
  readonly scannedPaths: Set<string>;
  readonly findings: TrapFinding[];
  readonly warnings: string[];
  addFinding(finding: TrapFinding): void;
  addWarning(message: string): void;
  readConfigFile(absPath: string, relPath: string): SafeReadOutcome;
  inspectPath(absPath: string, relPath: string, redactPathLabel?: string): PathInspectOutcome;
  listDirBounded(dirReal: string, relDir: string): BoundedDirListing | null;
}

export type PathInspectOutcome =
  | { kind: 'missing' }
  | { kind: 'escaped'; target: string }
  | { kind: 'dangling-symlink' }
  | { kind: 'special'; fileType: string }
  | { kind: 'dir'; realPath: string; isSymlink: boolean }
  | { kind: 'file'; realPath: string; isSymlink: boolean; mode: number; dev: number; ino: number }
  | { kind: 'unreadable'; error: string };
