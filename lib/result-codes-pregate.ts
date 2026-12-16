/**
 * Result codes for the pregate policy file and its secrets allowlist (lib/pregate/config.ts,
 * lib/pregate/checks/secrets.ts, gstack-pregate pin; GST-4446). Kept beside lib/result-codes.ts
 * (which spreads this table into RESULT_CODES) so the owner module stays within the module-size
 * ratchet; the same rules apply: one stable docs/troubleshooting.md anchor, a summary and a fix
 * clause each.
 */
import type { ResultCode } from './result-codes';

export const PREGATE_POLICY_RESULT_CODES = {
  PREGATE_CONFIG_INVALID: {
    anchor: 'pregate-config-invalid', doc: 'crew/docs/troubleshooting.md',
    summary: 'the pregate policy (.gstack/pregate.json, or the user-owned copy) has an unknown key, a wrong type, a non-downgradable check in `warn`, or an uncontained glob',
    fix: 'run `gstack-pregate validate` and fix the file on the base branch (secrets and required lanes cannot be downgraded)',
  },
  PREGATE_SECRETS: {
    anchor: 'pregate-secrets', doc: 'crew/docs/troubleshooting.md',
    summary: 'gstack-redact found a HIGH or MEDIUM finding in the branch’s added lines',
    fix: 'rotate the credential, remove it from the added lines (git history included), then rerun; `secrets` cannot be downgraded',
  },
  PREGATE_PIN_REFUSED: {
    anchor: 'pregate-pin-refused', doc: 'crew/docs/troubleshooting.md',
    summary: 'no pin entry was printed',
    fix: 'fix what the detail names (commit the file, clear its flag or conversion, remove a real credential, or add --accept <id> for a placeholder key you have read), then rerun gstack-pregate pin',
  },
  ISOLATION_UNSUPPORTED: {
    anchor: 'isolation-unsupported', doc: 'crew/docs/troubleshooting.md',
    summary: 'isolated test execution was requested on an unsupported platform, with an invalid GSTACK_PREGATE_ISOLATE value, combined with --remote, or on an in-place mutating command (regen write, finish --build, or clear release_tool)',
    fix: 'run on Linux with GSTACK_PREGATE_ISOLATE=1 (or --isolate-tests without --remote / in-place mutators), or omit --isolate-tests and unset GSTACK_PREGATE_ISOLATE',
  },
  ISOLATION_UNAVAILABLE: {
    anchor: 'isolation-unavailable', doc: 'crew/docs/troubleshooting.md',
    summary: 'isolated test execution could not start because required Linux isolation binaries, non-interactive sudo, or repo traversal for uid 65534 are unavailable',
    fix: 'ensure sudo, unshare, setpriv, ip, timeout, chown, chmod, rm, env, and non-interactive sudo work for a 0755 checkout on this Linux host, or run without --isolate-tests',
  },
  ISOLATION_PROOF: {
    anchor: 'isolation-proof', doc: 'crew/docs/troubleshooting.md',
    summary: 'the isolated sandbox self-proof failed a required kernel or secret-boundary invariant before running repo commands',
    fix: 'verify sudoers permits unshare/setpriv without user-namespace uid remapping (uid/gid 65534, CapEff=0, NoNewPrivs=1, /=0:0, lo-only) and host state/drive directories stay 0700/0750',
  },
  ISOLATION_EXIT: {
    anchor: 'isolation-exit', doc: 'crew/docs/troubleshooting.md',
    summary: 'an isolated pregate or sandbox invocation exited non-zero or failed sandbox setup and was refused fail-closed',
    fix: 'inspect the pregate stderr and sandbox logs; never treat a non-zero isolated run as passing even if stdout contained a pass line',
  },
} as const satisfies Record<string, ResultCode>;
