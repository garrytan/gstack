---
important: blocker
---
**A macOS or Windows check now clears when CI skipped it on purpose.** When a manually started CI run's own path check decided a change cannot affect a platform job and skipped every job that check needed (for example, a TypeScript-only change on a macOS-only workflow), clearing the check from that run refused it three times over: no test record, no runner OS, and zero tests. It now accepts that run, but only when the run tested the exact commit being shipped, the workflow and the files that decide the skip match the base branch, the deciding job passed and logged the skip for each job, and no newer run failed. The record says the tests were skipped by CI's own check. The main test gate, and any check where even one job ran, still need real test results.
