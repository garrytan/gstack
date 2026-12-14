---
bump: patch
---

- **Route trusted Linux `free-suite` shards back to `ubicloud-standard-8` with fail-closed fork protection.** Restores `FREE_SUITE_RUNNER: ubicloud-standard-8` (at `FREE_SUITE_JOBS: '4'`) for trusted same-repository pull requests and `main` pushes in `.github/workflows/free-tests.yml`, resolves the runner before `actions/checkout` with a matching guard in `free-suite`'s `runs-on` expression so unmodified untrusted or fork pull requests (including deleted/empty head repositories, unknown events, or PR-edited planning scripts) fail closed onto free GitHub-hosted `ubuntu-24.04`, keeps the diagnostic `workflow_dispatch` `free_runner: ubuntu-24.04` override (marked `sizing_experiment`; change `FREE_SUITE_RUNNER` for shipping fallback), and keeps all lightweight jobs and other workflows on `ubuntu-24.04`.
