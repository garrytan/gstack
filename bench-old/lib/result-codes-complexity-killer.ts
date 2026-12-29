/**
 * Result codes for /complexity-killer (bin/gstack-complexity-killer,
 * lib/complexity-killer/*). Kept beside lib/result-codes.ts (which spreads
 * this table into RESULT_CODES) so each owner module stays within the
 * module-size ratchet. Every code maps to a stable anchor in
 * docs/troubleshooting.md.
 */
import type { ResultCode } from './result-codes';

export const COMPLEXITY_KILLER_RESULT_CODES = {
  COMPLEXITY_KILLER_USAGE: {
    anchor: 'complexity-killer-usage',
    summary: 'invalid CLI arguments, conflicting flags, or unknown option for gstack-complexity-killer',
    fix: 'run gstack-complexity-killer --help to see supported options and valid ranges',
  },
  COMPLEXITY_KILLER_NOT_A_REPO: {
    anchor: 'complexity-killer-not-a-repo',
    summary: 'the target --root path does not exist or is not a readable directory',
    fix: 'pass --root <path to repository directory> and rerun',
  },
  COMPLEXITY_KILLER_UNSAFE_OUTPUT_PATH: {
    anchor: 'complexity-killer-unsafe-output-path',
    summary: 'the requested --out path traversed a symlink or could not be written atomically',
    fix: 'write reports to a regular file path inside a private directory without symlinks, then rerun',
  },
  COMPLEXITY_KILLER_GH_MISSING: {
    anchor: 'complexity-killer-gh-missing',
    summary: 'GitHub authentication (gh CLI, GH_TOKEN, or GITHUB_TOKEN) is unavailable for --live history',
    fix: 'run `gh auth login` or export `GH_TOKEN` with read-only actions:read + contents:read, or omit --live to run offline',
  },
  COMPLEXITY_KILLER_GH_UNAUTHENTICATED: {
    anchor: 'complexity-killer-gh-unauthenticated',
    summary: 'GitHub API credentials were rejected or expired during live CI history collection',
    fix: 'refresh credentials with `gh auth login` or a valid read-only `GH_TOKEN`, or rerun with `--offline`',
  },
  COMPLEXITY_KILLER_REPO_NOT_FOUND: {
    anchor: 'complexity-killer-repo-not-found',
    summary: 'the target GitHub repository could not be read with the active token',
    fix: 'verify --repo owner/name spelling and ensure the token has actions:read and contents:read, or rerun with `--offline`',
  },
  COMPLEXITY_KILLER_RATE_LIMIT: {
    anchor: 'complexity-killer-rate-limit',
    summary: 'GitHub API rate-limit quota was too low for the requested live history window',
    fix: 'wait for the rate-limit reset and retry once (disk cache is reused), narrow `--days`, or pass `--offline`',
  },
  COMPLEXITY_KILLER_GH_API_ERROR: {
    anchor: 'complexity-killer-gh-api-error',
    summary: 'the GitHub API returned a non-retryable error during live CI history collection',
    fix: 'inspect the HTTP status in stderr, verify token scopes, and retry once (cached job pages are reused) or run `--offline`',
  },
  COMPLEXITY_KILLER_PARTIAL: {
    anchor: 'complexity-killer-partial',
    summary: 'live CI history collection hit a call cap or deadline before covering the full window',
    fix: 'rerun once with higher `--max-list-calls`, `--max-job-calls`, or `--deadline-s` (cache is reused), or accept with `--allow-partial`',
  },
  COMPLEXITY_KILLER_REDACTION_FAILED: {
    anchor: 'complexity-killer-redaction-failed',
    summary: 'output still matched a secret pattern that could not be safely redacted, so payload emission was withheld',
    fix: 'inspect the target repository for raw private keys or credentials in workflows/docs before rerunning',
  },
  COMPLEXITY_KILLER_INTERNAL: {
    anchor: 'complexity-killer-internal',
    summary: 'gstack-complexity-killer hit an unexpected internal error and wrote a redacted trace log under the state root',
    fix: 'inspect the redacted error log path printed to stderr (or rerun with --verbose) and file a bug report if reproducible',
  },
} as const satisfies Record<string, ResultCode>;

export type ComplexityKillerResultCode = keyof typeof COMPLEXITY_KILLER_RESULT_CODES;
