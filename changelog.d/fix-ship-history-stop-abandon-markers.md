---
important: blocker
---

- **Allow clean reruns to ship after stopped or abandoned runs**: Match multi-line `abandoned`, `stop`, and `voided` shipping history entries by non-empty run ID so earlier closed or superseded runs no longer block a later clean commit, while keeping unclosed runs, missing IDs, same-commit stops, incomplete reviews, and malformed history entries blocked.
