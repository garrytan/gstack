### Added
- `gstack-design-lint --before <path-or-url> --kept [--intent <intent.json>]`: deterministic redesign task-preservation guard (`lib/design-lint/redesign-kept.ts`) that verifies interactive controls, forms, submit wiring, and primary navigation destinations survive a redesign via 1-to-1 outcome-aware bipartite matching (blocking duplicate-label swallowing and surviving-label traps) and exits `3` (`inconclusive`) on blank or unhydrated DOM shells.
- Consolidated live-page runtime DOM probes under `--render`: inheritance-guarded `render-clickable-non-control` (skipping inherited `cursor: pointer` on descendants and native controls) and scoped `duplicate-accessible-name` (flagging same-container controls with matching accessible names and distinct outcomes).

### Changed
- `text-clipped` under `--scope app --full-house` now recognizes accessible disclosure controls (`<details>`/`<summary>`, `aria-expanded`, `aria-haspopup`, and `aria-controls`/co-located disclosure buttons) so intentionally truncated text with an accessible disclosure button is not flagged as a false positive.
