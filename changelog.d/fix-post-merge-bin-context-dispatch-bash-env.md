### Fixed
- Thread the caller `env` into `hasCompetingCacheEntry` in `lib/bin-context.ts` so custom `HOME` git `[include]` directives are honored when checking unowned empty base buckets.
- Defer `resolveBaseBranch` in `bin/gstack-review-dispatch render` until hydration, targeted/merged checks, or diff reads require a base branch, and lazily resolve the repository's default branch in `makeLazyOutsideDiff`.
- Clear `BASH_ENV` for `setup` child bash processes and register Claude Code and Codex destructive-command guard hooks with `BASH_ENV` unset (with full round-trip, quoting, and `=`-path safety in `bin/gstack-settings-hook`).
