---
important: blocker
---

- Fix Pass 2 review dispatch on open and draft pull requests falsely tripping the two-round review cap when open-PR history hydration feeds local current-run rounds back as `--prior-rounds`, and let branches recover automatically from historical zero-blocker `cap-refusal` stops once reconciled rounds are below the cap or a valid round is subsequently dispatched at the same revision.
