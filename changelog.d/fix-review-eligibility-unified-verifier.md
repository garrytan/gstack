### Fixed
- Unified episode and output verification in `lib/review-ledger.ts` so `evaluateReviewRun` reuses the shared verifier to accept cleanly retried or later-pass-covered (full reader or complete slice set) `review: false` collect attempts while failing closed on unreplaced final-pass refusals and dirty, malformed, post-quarantine, same-family, or cross-tree ledger episodes.
