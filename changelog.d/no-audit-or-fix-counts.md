<!-- important -->
### Removed
- **`/gstack-ship`'s documentation audit no longer stops after two attempts or one full audit per branch.** A finished audit is reused while nothing has changed. If something changed after it, only that part is checked again, as often as needed. An audit that failed or was stopped can run again. Counts an older gstack saved are ignored. `gstack-docs-candidate` loses its `attempt` and `broad-cap` commands and gains `prior`, which says what to audit.
- **Fix loops no longer stop at a number.** `/qa`, `/design-review`, `/design-html`, `/design-motion`, `/design-shotgun`, `/ios-fix`, `/document-release`, `/skillify` and `/spec` now go on until nothing is left to fix, a fix changes nothing, or you decide. `/qa` and `/design-review` still stop and ask when fixes keep getting reverted or touch unrelated files. A run that stops with serious findings open lists them and doesn't report success.
- **`/gstack-ship` writes tests until no gap is left** or a pass adds none, instead of stopping after two passes.

### Changed
- **Long unattended runs can now cost more,** because nothing stops them at a fixed count. To limit one, tell the agent when you start it, for example "stop after 10 fixes".
