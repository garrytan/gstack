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
    summary: 'gstack-redact found a HIGH or MEDIUM finding in the branch’s added lines, or in a commit it would publish',
    fix: 'take the credential out of every commit that holds it (a new commit that deletes it is not enough), rotate it if one of them was ever pushed, then rerun; `secrets` cannot be downgraded',
  },
  PREGATE_PIN_REFUSED: {
    anchor: 'pregate-pin-refused', doc: 'crew/docs/troubleshooting.md',
    summary: 'no pin entry was printed',
    fix: 'fix what the detail names (commit the file, clear its flag or conversion, remove a real credential, or add --accept <id> for a placeholder key you have read), then rerun gstack-pregate pin',
  },
} as const satisfies Record<string, ResultCode>;
