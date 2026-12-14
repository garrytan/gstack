---
important: regression
---
**Keep finished reviews valid after clean base merges and plain documentation updates.**

### Fixed
- **Post-review stage verification across base merges and plain docs**: When all mandatory review stages verified clean on a committed tree and the branch later adds only a clean base merge (byte-identical PR diff) and/or plain human-facing documentation edits classified as `plain` by the shared `lib/ship-receipt-depth.ts` delta classifier, `gstack-review-scope summary` and `gstack-ship-receipt write` now accept the bound stages instead of refusing with `STAGE_RESUME_STALE_TREE`. Runtime code, tests, scripts, prompt/agent Markdown (`SKILL.md`, `AGENTS.md`, `*.tmpl`), configs, executable or symlinked docs, merge conflict resolutions that alter product code, docs edits with numeric/security/money/secret claims or bookkeeping tables, incomplete stages, open blockers, dirty working trees, unrelated branch trees, and single-stage `gstack-review-dispatch resume` all continue to fail closed.
