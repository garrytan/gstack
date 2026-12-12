/**
 * ship-policy-keys — the gstack release that introduced each .gstack/ship-policy.json key, moved out of lib/ship-policy.ts
 * (which re-exports every name here) so that file stays under its size ratchet and the line every key-adding PR edits
 * lives in its own file. This file is in .gstack/ship-policy.json stamp_paths beside lib/ship-policy.ts.
 */
import type { PolicyKey } from './ship-policy';

/**
 * The gstack release that introduced each key. Keys newer than
 * POLICY_COMPAT_FLOOR need `min_gstack_version` before they take a
 * non-default value, so a crew on mixed gstack versions sees one named
 * refusal instead of a policy each version reads differently. Unknown top-level
 * keys always fail closed; unknown keys under land and docs_only are warnings
 * this gstack ignores (docs/ship-policy.md#schema-v1).
 */
export const POLICY_COMPAT_FLOOR = '1.91.98.0';
export const SHIP_QUEUE_KEYS_VERSION = '1.91.108.0';
export const TRAIN_KEYS_VERSION = '1.91.146.0';
// Each constant is the release that first reads its key: a policy declaring the key must name at least
// that version as min_gstack_version, so an older gstack refuses the policy by name instead of failing on
// an unknown key. review_scope shipped in 1.91.256.0 (#3481), docs.caps in 1.91.270.0 (#3487). A new key's
// constant is written as a tentative future version clear of main's pace (the next minor, never the next patch,
// which main takes first and the released-key test below then reds at the pin), in this exact
// `_KEY_VERSION = '<version>'` form: this file is in .gstack/ship-policy.json stamp_paths with that form as a
// stamp_patterns template, so the slot stamp's gstack-restamp stamp_paths stage moves the tentative value to the
// allocated version. The stage reads lines the branch added: a tentative value newer than the fork version moves,
// an untouched released constant stays, and a branch-added line naming the base's own version is re-read as a
// stale stamp and moves too, so never rewrite a released constant's line. Until the tree receipt accepts a
// stamp-form move whose old value is not the base version (#3512), the train's stamp-only check passes such a
// move only when the tentative value equals the base version at the slot, which a next-minor value never does:
// a PR that adds a key cannot clear the train until #3512 lands. test/gstack-ship-policy.test.ts holds
// an unreleased constant newer than every CHANGELOG heading and a released one on a heading whose entry names
// its key, so a value a stamp did not move fails there.
export const REVIEW_SCOPE_KEY_VERSION = '1.91.256.0';
export const DOCS_CAPS_KEY_VERSION = '1.91.270.0';
export const CHANGELOG_FRAGMENTS_KEY_VERSION = '1.91.336.0';
/** `bump: never` is a value of an older key, so the per-key floor check misses it; compatErrors checks it by value. */
export const BUMP_NEVER_KEY_VERSION = '1.91.353.0';
export const BASE_RED_KEY_VERSION = '1.91.374.0';
/** `train.gates` and `train.land` are values of the older train key, so compatErrors checks them by value, as for bump: never. */
export const TRAIN_GATES_KEY_VERSION = '1.92.0.0';
export const STAMP_PLACEHOLDERS_KEY_VERSION = '1.94.16.0';
export const REVIEW_EXCLUDE_KEY_VERSION = '1.93.33.0';
export const RELEASE_GATE_KEY_VERSION = '1.96.0.0';
export const REVIEW_POLICY_KEY_VERSION = '1.94.30.0';
export const MERGE_KEY_VERSION = '1.95.0.0';
export const LAND_KEY_VERSION = '1.96.0.0';
export const READERS_KEY_VERSION = '1.96.0.0';
export const BOOKKEEPING_KEY_VERSION = '1.96.0.0';
export const MECHANICAL_RETAKE_KEY_VERSION = '1.97.0.0';
export const TEST_CODE_KEY_VERSION = '1.97.0.0';
export const CI_RECORD_TIMEOUT_KEY_VERSION = '1.97.0.0';
export const PLAN_RECORD_KEY_VERSION = '1.98.0.0';
export const DOCS_ONLY_KEY_VERSION = '1.99.0.0';
/** `land.docs_only_skip` is a field of the older land key, so compatErrors and minimumReader check it by value, as for bump: never. */
export const LAND_DOCS_ONLY_SKIP_KEY_VERSION = '1.99.0.0';
/** `history: no-rewrite` and `land.merge_commit_paths` are a value and a field of older keys, checked by value like bump: never. */
export const HISTORY_NO_REWRITE_KEY_VERSION = '1.100.0.0';
export const LAND_MERGE_COMMIT_PATHS_KEY_VERSION = '1.100.0.0';
export const REVIEW_CONTENT_KEY_VERSION = '1.102.0.0';
export const REVIEW_VENDORED_KEY_VERSION = '1.103.0.0';
export const REVIEW_BUILT_KEY_VERSION = '1.109.1.0';
/** Prospective release floor for verified ship-receipt review-loop enforcement (stamped to the allocated version on release via stamp_paths). */
export const REVIEW_LOOP_ENFORCE_KEY_VERSION = '1.112.0.0';
/**
 * The most review_exclude_paths patterns one policy may list (64, the cap on every other list, until GST-4003: harness-evals' results
 * PRs needed more), and the most argument bytes their `:(top,exclude,glob)` pathspecs may take together, shell-quoted: every reader's
 * one `git diff` carries all of them, so the sum stays under KEEP_ARG_MAX_BYTES (lib/review-exclude.ts) and Windows' command line.
 * The byte cap binds only a list over the old 64, so every list gstack accepted before still validates.
 * An older gstack reads a list over 64 as invalid and sets the key aside, which reviews every file.
 */
export const MAX_EXCLUDE_PATTERNS = 256;
const UNCAPPED_EXCLUDE_PATTERNS = 64;
export const EXCLUDE_SPEC_MAX_BYTES = 24_000;
/** The shell-quoted argument bytes of the exclude pathspecs `patterns` become on a reader's command, one separator each. */
export const excludeSpecBytes = (patterns: readonly string[]) => patterns.reduce((n, p) => n + Buffer.byteLength(`':(top,exclude,glob)${p.replace(/'/g, "'\\''")}'`) + 1, 0);
/** Why `patterns` cannot be a review_exclude_paths list for being too many or too long together, or null when they fit. */
export const excludeListTooLarge = (patterns: readonly string[]) => patterns.length > MAX_EXCLUDE_PATTERNS ? `more than ${MAX_EXCLUDE_PATTERNS} patterns`
  : patterns.length > UNCAPPED_EXCLUDE_PATTERNS && excludeSpecBytes(patterns) > EXCLUDE_SPEC_MAX_BYTES ? `its patterns take ${excludeSpecBytes(patterns)} argument bytes as exclude pathspecs, more than ${EXCLUDE_SPEC_MAX_BYTES}; merge patterns under a shared folder glob` : null;

export const POLICY_KEY_INTRODUCED: Record<PolicyKey, string> = {
  bump: '1.91.73.0', queue_mode: '1.91.73.0', release_tool: '1.91.73.0', release_outputs: '1.91.73.0', stamp_paths: '1.91.73.0',
  changelog: '1.91.73.0', mirror: '1.91.73.0', history: '1.91.73.0', preregistration_shas: '1.91.73.0', stamp_sensitive_gates: '1.91.73.0',
  pr_count: '1.91.73.0', maintainers: '1.91.73.0', stamp_files: '1.91.98.0', stamp_patterns: '1.91.98.0', restamp_command: '1.91.98.0',
  migrations: '1.91.98.0', gate_command: SHIP_QUEUE_KEYS_VERSION, full_e2e: SHIP_QUEUE_KEYS_VERSION, min_gstack_version: SHIP_QUEUE_KEYS_VERSION,
  train: TRAIN_KEYS_VERSION, review_scope: REVIEW_SCOPE_KEY_VERSION, docs: DOCS_CAPS_KEY_VERSION,
  changelog_fragments: CHANGELOG_FRAGMENTS_KEY_VERSION,
  base_red: BASE_RED_KEY_VERSION, review_exclude_paths: REVIEW_EXCLUDE_KEY_VERSION, review_content_patterns: REVIEW_CONTENT_KEY_VERSION, review: REVIEW_POLICY_KEY_VERSION, release_gate: RELEASE_GATE_KEY_VERSION,
  stamp_placeholders: STAMP_PLACEHOLDERS_KEY_VERSION, merge: MERGE_KEY_VERSION, land: LAND_KEY_VERSION, readers: READERS_KEY_VERSION,
  bookkeeping: BOOKKEEPING_KEY_VERSION, mechanical_retake: MECHANICAL_RETAKE_KEY_VERSION, test_code: TEST_CODE_KEY_VERSION, ci_record_timeout_s: CI_RECORD_TIMEOUT_KEY_VERSION,
  plan_record: PLAN_RECORD_KEY_VERSION, docs_only: DOCS_ONLY_KEY_VERSION, review_vendored: REVIEW_VENDORED_KEY_VERSION, review_built: REVIEW_BUILT_KEY_VERSION,
};
