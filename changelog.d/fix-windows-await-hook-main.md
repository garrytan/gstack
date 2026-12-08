---
important: security
---

- Fixed a Windows safety bug where the every-session destructive-command hook (`hosts/claude/hooks/destructive-guard-hook.ts`) exited before its un-awaited `Bun.stdin.bytes()` read resolved, printing nothing and silently failing open on destructive commands such as `git push --force`, `rm -rf`, and `DROP TABLE` (#5199; thanks @Riteesh-2k6 and @zdraveski).
- Audited every Claude Code and Codex TypeScript hook entrypoint under `hosts/claude/hooks/` and `hosts/codex/hooks/` so all 17 hook entrypoints guard execution under `if (import.meta.main)` and top-level `await` their async pipeline, and flushed stdout before exiting in the destructive-guard, AUQ fallback, and question-preference hooks, backed by a static and live regression test (`test/hook-entrypoint-await.test.ts`).
