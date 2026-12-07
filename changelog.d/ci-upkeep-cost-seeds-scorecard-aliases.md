**CI cost, duration seeds, factory scorecard, and model-family alias fixes.**

- Mapped `crew/docs/**` and `.gstack/ci-audit.json` as non-behavior paths in `scripts/test-pr-profile.ts` so doc-only edits do not trigger full paid fallback runs, and recorded actual API cost in bisect prefix artifacts and `gstack-factory-scorecard`.
- Refreshed the Linux and Windows free-suite duration seeds and allowlist so shard packing stays accurate.
- Lowered the remote test-runner default VM size in `scripts/ubicloud/pregate-remote.sh` from `standard-16` to `standard-4`, added `.gstack/ci-audit.json` waiving the dormant append-only PR eval cache key, and raised the weekly CI audit call and deadline budgets.
- Updated `gstack-factory-scorecard --plumbing-paths` to ignore neutral release-bookkeeping paths (`changelog.d/**`, `docs/**`) when non-neutral paths exist while keeping neutral-only PRs non-plumbing, and documented default plumbing globs including `bin/gstack-pregate*` and `bin/gstack-review-*`.
- Bumped the `trunk-io/dynamic-ci` action pin in workflows from `v0.1.12` to `v0.1.13`.
- Wired `modelFamily()` in `lib/outside-voice-runner.ts` and `lib/first-use.ts` to recognize canonical short model-family aliases (`astra`/`sol`/`luna`/`terra` as OpenAI, `carbon`/`neon`/`argon`/`hydrogen` as one Google family, and `fable`/`opus`/`sonnet`/`haiku` as Anthropic).
