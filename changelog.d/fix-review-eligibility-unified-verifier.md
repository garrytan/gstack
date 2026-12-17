### Fixed
- Unified episode and output verification in `lib/review-ledger.ts` so `evaluateReviewRun` reuses the shared verifier to accept cleanly retried or later-pass-superseded `review: false` collect attempts while failing closed on unreplaced, same-family, malformed, or cross-tree outputs.
