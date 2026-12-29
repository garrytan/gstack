/**
 * Result codes for the headless E2E digital twin receipt CLI
 * (lib/e2e-receipt.ts, bin/gstack-e2e-receipt). Kept beside lib/result-codes.ts
 * (which spreads this table into RESULT_CODES) so each owner module stays well
 * within the module-size ratchet. Every code maps to a stable anchor in
 * docs/troubleshooting.md.
 */
import type { ResultCode } from './result-codes';

export const E2E_RESULT_CODES = {
  E2E_USAGE: {
    anchor: 'e2e-usage',
    summary: 'invalid CLI arguments or missing required flags for gstack-e2e-receipt',
    fix: 'run gstack-e2e-receipt --help to see supported subcommands and required flags',
  },
  E2E_INPUT_VERSION: {
    anchor: 'e2e-input-version',
    summary: 'unsupported schema_version in .gstack/e2e.json or an E2E receipt file',
    fix: 'use schema_version: 1 and regenerate the receipt with gstack-e2e-receipt run',
  },
  E2E_SECRET_DETECTED: {
    anchor: 'e2e-secret-detected',
    summary: 'a high-severity secret or live credential appeared in captured output or receipt metadata before persistence; no logs were written',
    fix: 'replace real credentials with synthetic test tokens (for example sk_test_*), strip secret logging, and rerun gstack-e2e-receipt run',
  },
  E2E_INTERNAL: {
    anchor: 'e2e-internal',
    summary: 'unexpected internal CLI, process spawn, or filesystem error during E2E receipt handling',
    fix: 'inspect stderr for the underlying system error, confirm the suite command exists, and rerun',
  },
  E2E_SCENARIO_FAILED: {
    anchor: 'e2e-scenario-failed',
    summary: 'the E2E driver exited non-zero, reported a failed or errored scenario, or emitted contradictory or duplicate scenario rows',
    fix: 'inspect the failing scenario output in the run directory, fix the defect, and rerun gstack-e2e-receipt run',
  },
  E2E_TIMEOUT: {
    anchor: 'e2e-timeout',
    summary: 'the E2E suite hit its configured hard timeout deadline and was terminated',
    fix: 'fix hanging twin/driver processes (bind ephemeral 127.0.0.1:0 ports and add idle-exit deadlines) or raise timeout_ms in .gstack/e2e.json',
  },
  E2E_ZERO_RUN: {
    anchor: 'e2e-zero-run',
    summary: 'the E2E suite exited without recording any executed scenario',
    fix: 'verify test selectors and emit scenario records into $GSTACK_E2E_OBS_DIR so at least one scenario executes',
  },
  E2E_CONTRACT_VIOLATION: {
    anchor: 'e2e-contract-violation',
    summary: 'a digital twin recorded one or more wire-contract validation violations during the run',
    fix: 'inspect the RFC 9457 JSON pointer and detail on the failing request, align the client payload or pinned contract, and rerun',
  },
  E2E_UNMATCHED_ROUTE: {
    anchor: 'e2e-unmatched-route',
    summary: 'a digital twin received an HTTP request for an undeclared route',
    fix: 'add the missing operation to the pinned contract and twin router, or fix the client endpoint path, then rerun',
  },
  E2E_TWIN_UNUSED: {
    anchor: 'e2e-twin-unused',
    summary: 'a required or declared digital twin observed zero requests without expected_requests: 0',
    fix: 'confirm the app routes external calls through the twin BASE_URL environment variable and exercises that service in the suite',
  },
  E2E_NON_LOOPBACK_TWIN: {
    anchor: 'e2e-non-loopback-twin',
    summary: 'a digital twin URL is not an http:// loopback origin (127.0.0.1, localhost, or [::1])',
    fix: 'bind the local twin to http://127.0.0.1:0 and reject non-loopback BASE_URL overrides before sending any request',
  },
  E2E_LIVE_PARITY_STALE: {
    anchor: 'e2e-live-parity-stale',
    summary: 'per-service contract_parity checked_at timestamp is older than max_parity_age_days or set in the future',
    fix: 'run the sandbox contract-refresh or Pact provider verification check and pass the fresh parity file via --parity',
  },
  E2E_LIVE_PARITY_UNVERIFIED: {
    anchor: 'e2e-live-parity-unverified',
    summary: 'required live contract parity is local-only or lacks verified operations, source, and evidence_sha256',
    fix: 'verify the pinned contract against a real sandbox, Pact broker, or spec diff and record its contract_parity evidence',
  },
  E2E_MISSING_RUN: {
    anchor: 'e2e-missing-run',
    summary: 'a declared E2E suite has no verified observed or CI receipt for the current tree',
    fix: 'run gstack-e2e-receipt run --suite <name> on the clean target tree before verifying or shipping',
  },
  E2E_SELF_REPORTED: {
    anchor: 'e2e-self-reported',
    summary: 'the receipt was created via import (execution_mode: self-reported) and cannot pass as verified execution',
    fix: 'run the suite directly under gstack-e2e-receipt run --suite <name> -- <cmd> to record observed execution',
  },
  E2E_TREE_DIRTY: {
    anchor: 'e2e-tree-dirty',
    summary: 'the git working tree had uncommitted tracked changes when the E2E receipt was recorded',
    fix: 'commit or discard tracked working-tree edits and rerun gstack-e2e-receipt run on the clean tree',
  },
  E2E_STALE_RECEIPT: {
    anchor: 'e2e-stale-receipt',
    summary: 'the receipt tree_sha does not match the target tree or its consistency digest (artifact_sha256) failed verification',
    fix: 'rerun gstack-e2e-receipt run on the current target commit; never edit a receipt by hand',
  },
  E2E_CONTRACT_PIN_CHANGED: {
    anchor: 'e2e-contract-pin-changed',
    summary: 'a pinned contract file on disk changed, went missing, or escaped the repository root after the receipt was recorded',
    fix: 'keep contract files repo-relative without symlinks and rerun gstack-e2e-receipt run after updating any pinned contract',
  },
  E2E_CONTRACT_UNVERIFIED: {
    anchor: 'e2e-contract-unverified',
    summary: 'a twin has an empty or unverified contract_manifest, disabled strict_contract_validation, or an empty no_claim scope statement',
    fix: 'pin bundled contract files with strict_contract_validation: true and document uncovered provider behavior in no_claim',
  },
  E2E_PARTIAL_SKIP: {
    anchor: 'e2e-partial-skip',
    summary: 'one or more scenarios were skipped or expected scenarios from .gstack/e2e.json did not execute',
    fix: 'remove unplanned skips and ensure every scenario declared in expected_scenarios executes and passes',
  },
  E2E_LOG_OVERSIZE: {
    anchor: 'e2e-log-oversize',
    summary: 'captured suite output exceeded the bounded secret-scan byte limit and could not be safely verified',
    fix: 'reduce verbose debug output in the E2E suite so stdout/stderr stays within the bounded scan limit, then rerun',
  },
} as const satisfies Record<string, ResultCode>;

export type E2eResultCode = keyof typeof E2E_RESULT_CODES;
