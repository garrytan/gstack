---
bump: patch
---

- **Pre-gate diff guard now warns when a pull request runs a subprocess once per item in a loop:** New or edited loops and concurrent `Promise.all` / worker-pool batches that invoke a subprocess sink directly, through a 1–2 hop same-file wrapper, or via an injected `git`/`gh` runner now surface an advisory warning naming the line, call chain, and a batching alternative (such as `git cat-file --batch --buffer`) without blocking merge. Small fixed-length or retry loops, test files, batched single invocations, and lines waived with `diff-guard-ok: <reason>` pass without warnings.
