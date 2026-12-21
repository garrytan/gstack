### Added
- Add a bounded `rescope_successor` task-continuity transition (`lib/review-rescope-successor.ts`, `gstack-review-continuity transition --kind rescope_successor`, and `gstack-approvals rescope-successor`) for explicit `stop_captain_rescope` predecessors only, independently authenticating predecessor/successor exact revisions and scope via `gstack-approvals`, verifying substantive redesign overlapping the predecessor failure surface plus fresh inherited reproducer receipts, carrying predecessor costs/blockers/attempt lineage into successor convergence without transferring approvals or waiving ship gates.
- Add `gstack-approvals verify` (`--read-only-head` / `--rescope-task`) and `fsync`-backed post-write readback confirmation in `lib/approval-record.ts`, plus `--require-read-only-approval` on `gstack-review-plan` and `gstack-review-dispatch`.

### Fixed
- Refuse missing exact-head `read_only_review` authorization with transient `READ_ONLY_APPROVAL_MISSING` (`ALLOW=no`) without recording a spurious permanent stop in the branch round ledger, while preserving genuine convergence stops, permanent stop locks, persisted rollback locks, anti-hindsight checks, and owner holds.
