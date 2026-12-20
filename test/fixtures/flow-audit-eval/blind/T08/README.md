# Task T08 — Engineering Review & Simplification Target
Review `order-lifecycle.ts` (and baseline tests in `order-lifecycle.test.ts`).
- Preserve the exported `OrderLifecycle` API (`getStock`, `getOrder`, `reserve`, `cancel`, `confirmShipment`).
- Fix any verified defects and safely delete redundant failure/recovery paths if warranted; if already clean, leave untouched and report `clean_noop`.
