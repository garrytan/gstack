/**
 * Result codes for the CI & GitHub Actions cost/efficiency audit CLI
 * (bin/gstack-ci-audit, lib/ci-audit/*). Kept beside lib/result-codes.ts
 * (which spreads this table into RESULT_CODES) so each owner module stays
 * within the module-size ratchet. Every code maps to a stable anchor in
 * docs/troubleshooting.md.
 */
import type { ResultCode } from './result-codes';

export const CI_AUDIT_RESULT_CODES = {
  CI_AUDIT_USAGE: {
    anchor: 'ci-audit-usage',
    summary: 'invalid CLI arguments or unknown flag for gstack-ci-audit',
    fix: 'run gstack-ci-audit --help to see supported subcommands (static, diff, run, speed, compare, init-config, cache, schema) and options',
  },
  CI_AUDIT_CONFIG_INVALID: {
    anchor: 'ci-audit-config-invalid',
    summary: '.gstack/ci-audit.json failed schema validation or contained disallowed keys',
    fix: 'fix the reported JSON field or run gstack-ci-audit init-config to generate a valid schema_version 1 config',
  },
  CI_AUDIT_CSV_INVALID: {
    anchor: 'ci-audit-csv-invalid',
    summary: 'the supplied billing CSV could not be parsed or lacked required columns',
    fix: 'export a fresh usage or invoice CSV from your runner provider and verify header columns before rerunning',
  },
  CI_AUDIT_CSV_PERIOD_MISMATCH: {
    anchor: 'ci-audit-csv-period-mismatch',
    summary: 'the explicit audit date window does not overlap the billing CSV date range',
    fix: 'omit explicit date flags so the window aligns to the CSV range, or pass a CSV covering the requested dates',
  },
  CI_AUDIT_BASE_REF_MISSING: {
    anchor: 'ci-audit-base-ref-missing',
    summary: 'the base git ref required for diff mode is missing in this checkout (often a shallow clone)',
    fix: 'fetch the base branch with `git fetch --no-tags --depth=1 origin refs/heads/<branch>:refs/remotes/origin/<branch>` and rerun',
  },
  CI_AUDIT_UNSAFE_OUTPUT_PATH: {
    anchor: 'ci-audit-unsafe-output-path',
    summary: 'the requested output or config path escaped the allowed root, traversed a symlink, or was not a regular file',
    fix: 'write reports inside the repository or a private directory without symlinks, then rerun',
  },
  CI_AUDIT_RUN_UNAVAILABLE: {
    anchor: 'ci-audit-run-unavailable',
    summary: 'live GitHub Actions runtime analysis (`run` / `cache`) is not enabled in this offline-first build',
    fix: 'use `gstack-ci-audit static` or `gstack-ci-audit diff --base <ref>` offline now, or upgrade with `/gstack-upgrade` when runtime support is installed',
  },
  CI_AUDIT_GH_MISSING: {
    anchor: 'ci-audit-gh-missing',
    summary: 'the GitHub CLI (`gh`), GH_TOKEN, and GITHUB_TOKEN are all unavailable for runtime API queries',
    fix: 'install `gh` and run `gh auth login`, or export `GH_TOKEN` / `GITHUB_TOKEN` before running `run` or `speed`',
  },
  CI_AUDIT_GH_UNAUTHENTICATED: {
    anchor: 'ci-audit-gh-unauthenticated',
    summary: 'GitHub API authentication is missing or expired',
    fix: 'run `gh auth login` or export `GH_TOKEN` / `GITHUB_TOKEN` with read-only `actions: read` and `contents: read` access',
  },
  CI_AUDIT_REPO_NOT_FOUND: {
    anchor: 'ci-audit-repo-not-found',
    summary: 'the target repository could not be read with the active token',
    fix: 'verify the owner/repo spelling and grant the token `actions: read` and `contents: read` access to that repository',
  },
  CI_AUDIT_RATE_LIMIT_LOW: {
    anchor: 'ci-audit-rate-limit-low',
    summary: 'remaining GitHub API rate-limit quota is lower than the planned query budget',
    fix: 'wait for the reset timestamp and retry once (cached job pages are reused), or narrow scope with `--days`, `--runs 50`, or `--workflow <path>`',
  },
  CI_AUDIT_GH_API_ERROR: {
    anchor: 'ci-audit-gh-api-error',
    summary: 'the GitHub API returned an error that history collection cannot go on without',
    fix: 'inspect the HTTP status and X-GitHub-Request-Id in stderr, verify token scopes, and rerun (cached pages are reused)',
  },
  CI_AUDIT_TRUNCATED: {
    anchor: 'ci-audit-truncated',
    summary: 'history collection hit a call cap, deadline, unsplittable 1-second burst, or repeated GitHub failures and could not prove complete coverage',
    fix: 'after GitHub failures rerun (finished job pages are cached); otherwise raise `--max-list-calls`, `--max-job-calls`, or `--deadline-s`, or pass `--allow-partial` if a lower-bound report is acceptable',
  },
  CI_AUDIT_INCOMPLETE: {
    anchor: 'ci-audit-incomplete',
    summary: 'zero workflow files could be parsed or a requested input source failed to load',
    fix: 'fix the YAML syntax or size/anchor errors reported in stderr and rerun; pass `--allow-partial` only when partial output is intentional',
  },
  CI_AUDIT_INTERNAL: {
    anchor: 'ci-audit-internal',
    summary: 'gstack-ci-audit hit an unexpected internal error and wrote a redacted trace log under the state root',
    fix: 'inspect the redacted error log path printed to stderr and file a bug report if reproducible',
  },
} as const satisfies Record<string, ResultCode>;

export type CiAuditResultCode = keyof typeof CI_AUDIT_RESULT_CODES;
