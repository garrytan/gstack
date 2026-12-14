---
important: blocker
---

- Fix the two-round branch review gate falsely refusing Step 11 adversarial and outside-voice continuation at round 2/2 when Step 9 and Step 11 share the same pass manifest on an unchanged reviewed tree, and stop Pass 1 post-fix review-log rows from being double-counted as two rounds when fixes commit before the pass finishes.
