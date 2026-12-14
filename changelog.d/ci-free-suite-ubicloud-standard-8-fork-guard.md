---
bump: patch
---

- **Route trusted Linux `free-suite` shards back to `ubicloud-standard-8` with fail-closed fork protection.** Restores `FREE_SUITE_RUNNER: ubicloud-standard-8` (at `FREE_SUITE_JOBS: '4'`) for trusted same-repository pull requests and `main` pushes in `.github/workflows/free-tests.yml`, forces untrusted or fork pull requests (including deleted/empty head repositories and unknown events) onto free GitHub-hosted `ubuntu-24.04`, retains the `workflow_dispatch` `free_runner: ubuntu-24.04` fallback, and keeps all lightweight jobs and other workflows on `ubuntu-24.04`.
