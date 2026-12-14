---
bump: patch
---
- **Decoupled scheduled release gates and release cuts from concurrent main merges.** Reconcile open release gates before selecting new work (even with `--sha`), gate only positively verified release-stamp commits when `changelog_fragments` is configured, validate and check out pinned `expected_sha` revisions across every `evals.yml` job, and reject unstamped release candidates carrying `changelog.d/*.md` fragments fail-closed in `release-cut`.
