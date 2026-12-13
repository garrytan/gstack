---
important: blocker
---
- **Analyze legitimate large text source files up to 4 MiB in `gstack-pregate`:** `diff-guard` and `import-graph` now share a 4 MiB (4,194,304-byte) bounded text file limit instead of refusing above 1 MiB (or skipping graph edges above 2 MiB), so valid edits to large text modules are fully analyzed and keep their dependent test lanes. In `diff-guard`, in-scope head files, modified or renamed merge-base files, and deleted merge-base test files above 4 MiB or containing binary NUL bytes fail closed with `PREGATE_INCOMPLETE` without skipping or truncating (deleting a non-test source file stays allowed); `import-graph` skips oversized or binary files so unmapped touched code continues to fail closed with `PREGATE_NO_LANE`.
