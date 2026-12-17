### Improved
- **OpenSSF Scorecard trigger cleanup:** Removed the redundant `push` to `main` trigger from `.github/workflows/scorecard.yml`, keeping the weekly Tuesday schedule, `branch_protection_rule`, manual `workflow_dispatch`, and all SARIF publishing invariants intact.
