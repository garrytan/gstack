---
important: security
---
### Fixed
- **A high-severity security, privacy or data-loss finding can no longer be filed as a harmless note.** Before, a review finding rated `HIGH` or `P1` about leaked credentials, privacy, data loss, sign-in, privileges or branch permissions could be recorded as "noted, nonblocking" and the review still counted as clean; only `CRITICAL` ones were stopped. Now it blocks shipping until it is fixed, ruled on by the owner, or verified as outside the change. Ordinary high-severity bugs can still ship as visible notes, and medium, low and informational findings work as before.
