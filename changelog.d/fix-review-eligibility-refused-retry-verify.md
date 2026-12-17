### Fixed
- Allow `evaluateReviewRun` to accept superseded refused `review: false` collect attempts by sharing output verification from `lib/review-ledger.ts` and checking cross-pass coverage, while continuing to fail closed on unreplaced refusals, malformed outputs, and tree mismatches.
