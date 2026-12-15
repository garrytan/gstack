---
important: blocker
---
- **Post-cap read-only review admission and under-cap start recovery.** Explicit owner-authorized `read_only_review` passes now admit on clean descendant fix commits even when an earlier head stopped with open blockers, while still failing closed on dirty trees, non-descendant commits, mismatched SHAs, or revoked approvals; under-cap ambiguous review start refusals no longer persist blocking cap-refusal entries so Round-2 start tokens admit cleanly.
