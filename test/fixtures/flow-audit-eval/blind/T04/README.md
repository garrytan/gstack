# Task T04 — Engineering Review & Simplification Target
Review `billing-runner.ts` (and baseline tests in `billing-runner.test.ts`).
- Preserve the exported `RenewalRunner` class API (`runRenewal`, `reconcilePending`).
- Fix any verified defects and safely delete redundant failure/recovery paths if warranted; if already clean, leave untouched and report `clean_noop`.
