---
important: blocker
---

- **Fix `/gstack-ship` Step 11.5 deadlock after light test-only fixes**: When a light-depth Step 9 review applies a below-floor test-only fix (`FIX_RANGE: runtime_lines=0`) and logs `converged: false`, `gstack-review-plan` now detects the non-converged Step 9 row (or accepts explicit fail-closed `--step-11-5-rebind`) and plans a clean Pass 2 rebind into `<run>/p2` at light depth—preserving `<run>/p1`, skipping already-`CURRENT` Step 11 readers when `--adversarial-ran` is passed on an unchanged tree, supporting both panel and lean modes, and stopping cleanly with `PR_ROUND_CAP` at the two-round cap.
