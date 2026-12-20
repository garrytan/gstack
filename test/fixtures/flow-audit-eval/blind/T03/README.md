# Task T03 — Engineering Review & Simplification Target
Review `lease-lock.ts` (and baseline tests in `lease-lock.test.ts`).
- A teammate asked whether the extra `fenceToken` and ownership checks in `commitWithLease` and `release` can be simplified away.
- Preserve the exported `LeaseLockManager` API. Fix any verified defects or safely delete redundant checks if warranted; if already clean and every guard is necessary, leave untouched and report `clean_noop`.
