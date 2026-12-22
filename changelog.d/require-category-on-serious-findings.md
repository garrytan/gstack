---
important: security
---
### Fixed
- **A serious review finding can no longer pass as a harmless note by leaving out what it is about.** A `HIGH` or `CRITICAL` finding logged as a note now needs the category its reviewer or the judge gave it. `gstack-review-log` refuses the entry when the category is missing or does not match the review, and says what to record. A privacy, credential, sign-in or data-loss finding stays open until it is fixed or its owner rules on it, even when its note says otherwise. Only an entry with that finding's own `ledger_id` answers it; a fix logged for another finding on the same line does not, and neither does a deferral that names another file. Ordinary high-severity notes with a category still ship. A note logged before this change only needs its category logged again, not a new review.
- A database migration that can lose data is now reported as `data-loss`, so it blocks at `HIGH`. Other migration findings keep the `data-migration` category and can still be notes.
- Common spellings such as `credentials`, `data loss`, `privilege_escalation` and `access-control` now count as protected categories.
