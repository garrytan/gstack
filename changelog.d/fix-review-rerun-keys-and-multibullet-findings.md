---
important: blocker
---

- **Match quarantined review reruns and multi-bullet non-blocking notes**: Fix review stage tracking so quarantined rerun readers (`<reader>#2`) match completed attempt-2 results without accepting voided, quarantined, or missing runs; and fix multi-bullet finding parsing so non-blocking `FIXABLE` notes with `Severity: Low` and `Blocks: no` stay a single non-blocking item (including safe hash-verified reconciliation for already-saved review runs) while keeping genuine blocking findings strictly enforced.
