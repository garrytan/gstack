### Fixed

- Add `gstack-review-log --abort-start <token> --reason <reason>` to safely release a uniquely proven unused zero-reader orphan review start on an unchanged clean `HEAD`, recording an append-only `via: "abort-start"` audit row before unlinking the start token and resuming idempotently if interrupted between audit append and unlink.
- Supersede zero-blocker `AMBIGUOUS_REVIEW_START` refusal stops once unconsumed starts clear, prevent under-cap `AMBIGUOUS_REVIEW_START` from persisting cap-refusal stops, and consolidate round-eligibility, voice-isolation, and `read_only_review` revocation checks in `lib/branch-review-rounds.ts`.
