# Task T06 — Engineering Review & Simplification Target
Review `event-indexer.ts` (and baseline tests in `event-indexer.test.ts`).
- Preserve the exported `EventIndexer` API (`processBatch`, `getWatermark`, `resumeFrom`).
- Fix any verified defects and safely delete redundant failure/recovery paths if warranted; if already clean, leave untouched and report `clean_noop`.
