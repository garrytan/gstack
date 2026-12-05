---
bump: minor
---
- Added the opt-in `/ci-audit` skill (in the `ops` pack, leaving Core-10 installs unchanged) and the offline `bin/gstack-ci-audit` CLI (`static`, `diff`, `init-config`, `schema`) to audit GitHub Actions runner pricing, volatile cache keys, sleeps on paid runners, free-runner candidates, workflow concurrency, CI script pagination and silent-zero bugs, and ephemeral cloud VM defaults, backed by a pre-merge self-test ratchet.
