### Fixed
- Kept unfixed `--blocking-open` queries in `gstack-review-plan` and `gstack-review-dispatch` on `NEXT: stop` across both stateful convergence and stateless runs without polluting branch stop ledgers, while preserving unrelated unresolved findings cleanly across follow-up passes.
