### Fixed
- A hold typed after one of gstack's own refusal codes, such as `gstack-ship-receipt stop --reason "PR_ROUND_CAP: owner hold"`, now blocks review and shipping like any other hold. It used to be read as gstack's own refusal and stopped applying after the next commit. Stops saved by older versions are read the same way, without changing them. gstack's own refusals still clear as before.
