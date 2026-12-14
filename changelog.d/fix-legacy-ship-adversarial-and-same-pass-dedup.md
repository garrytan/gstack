---
important: blocker
---

- Keep legacy pre-ledger `/ship` adversarial-review and edge-case-audit rows counted as completed branch review rounds (1/2) with their original commit, tree, and blocking findings when `<branch>-review-rounds.json` is absent, and prevent modern same-pass sibling adversarial-review or edge-case-audit rows from double-counting against their covering `review` round or emitting `?::` placeholders for non-file-scoped findings.
