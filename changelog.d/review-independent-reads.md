`/review` now has four readers go through your change without seeing each other's findings (two for a small change), then fixes the serious bugs in one pass, each with a test that failed first. Once, at the end, Codex reads the change and the repair; without Codex a fresh reader does, and the report says so. A repair that broke something is taken back. Every serious bug that's left is named as open, and a bug that's repaired in only some places counts as open too.

It's faster, because it repairs once instead of going around again, and it loads much less text before it starts. In our last test it had "a small lead over plain Opus 5.6, not a proven one" ([result](https://github.com/garrytan/gstack-evals/blob/main/wiki/board/2026-12-29-capy-review-new-pull-requests-results/README.md)). The text has changed slightly since.

- In Codex, `$gstack-review` on its own now repairs what it finds. Say "change nothing" if you only want a review.
- Weak password hashing and guessable tokens or secrets now count as serious. Thanks to @HazemKhaled for the proposal.
- When Codex declines the security question, `/review` no longer counts it as answered. Another reader takes just that question, and a pull request that can't be undone stays blocked until someone has answered it.
- A complete Codex reading is no longer reported as "unavailable".
