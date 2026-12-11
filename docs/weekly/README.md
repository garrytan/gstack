# Weekly "Three things that changed" notes

A short, plain-English digest of the three biggest user-visible changes in gstack each week — written for people using gstack, without wading through daily version tags or the full [CHANGELOG.md](../../CHANGELOG.md).

## How it works

- **One file per week:** `docs/weekly/YYYY-MM-DD.md`, dated for the Monday (or window end date) of that week. A standalone PR adding or updating a dated note (leaving this README untouched) runs in the fast docs-only CI lane.
- **Drafted by `/retro`:** Step 14.5 of `/retro` picks 1 to 3 highest-impact user-visible changes from the week's merged PRs and CHANGELOG entries and writes `docs/weekly/YYYY-MM-DD.md`.
- **Optional social draft, never auto-posted:** `/retro` can also save a short social post draft outside the repository (`$GSTACK_STATE_ROOT/projects/<slug>/weekly-social-YYYY-MM-DD-<n>.md`, never overwriting existing drafts) for owner review. It never posts to X or any other platform on anyone's behalf.

## Format rules

1. **1 to 3 user-visible bullets.** Lead each bullet with what someone using gstack can now do or what stopped breaking. On quiet weeks, list only what shipped (never pad); skip writing a file when 0 user-visible changes shipped.
2. **Plain English, zero raw plumbing.** Skip internal refactors, CI churn, test-harness details, and issue tracker codes.
3. **Verified PR links.** Every bullet links directly to the merged GitHub PR(s) verified from `git log` or `gh pr list`.

## Template

```markdown
# Week of YYYY-MM-DD: Three things that changed

User-visible highlights from the week ending YYYY-MM-DD.

1. **Short user-visible headline** ([PR #1234](https://github.com/garrytan/gstack/pull/1234)) — One to three plain sentences explaining how to use it or what stopped breaking.
2. **Short user-visible headline** ([PR #1235](https://github.com/garrytan/gstack/pull/1235)) — One to three plain sentences explaining how to use it or what stopped breaking.
3. **Short user-visible headline** ([PR #1236](https://github.com/garrytan/gstack/pull/1236)) — One to three plain sentences explaining how to use it or what stopped breaking.

For every change and version tag, see [CHANGELOG.md](../../CHANGELOG.md) and [docs/releases.md](../releases.md).
```

## Notes

- [2026-11-30](2026-11-30.md) — `/qa worst-case`, live interactive variants in `/design-shotgun`, and `browse --public-only`
