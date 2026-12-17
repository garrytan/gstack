---
bump: minor
---
- **Opt-in owner emergency-ship approvals (`gstack-approvals emergency-ship`, `gstack-ship-receipt write --emergency-approval`, `gstack-ship-queue land|verify --pin --accept-emergency-approval`)**: adds a default-OFF, single-use emergency-ship approval path for repository owners that enforces exact repo/PR/head/tree/base pinning, short TTLs (<=30 minutes) with atomic single-use nonce consumption, path allowlist and line-count caps, strict denylists for workflow/policy/emergency-ship files, required GitHub checks, open-CRITICAL refusal, targeted risk-class review floors, and append-only audit receipts.
