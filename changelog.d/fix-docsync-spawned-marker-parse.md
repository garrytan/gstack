---
important: blocker
---

- **Accept inline and backticked `SESSION_KIND: spawned` echoes in Step 14.5 broad-cap checks**: `broadCompletionBlockReason` now recognizes genuine non-JSON prose echoes of `SESSION_KIND: spawned` (such as backticked standalone lines and inline start-echo summaries) while still rejecting missing, JSON-only, non-spawned, and negated markers, preventing valid Attempt-1 documentation audits from falsely triggering redundant Attempt-2 retries and hitting `error_max_turns`. Also clarifies the Step 14.5 subagent prompt to echo `SESSION_KIND: spawned` on its own line, notes Prepare snapshot slot accounting, and fixes `gstack-docs-candidate result`'s retry hint when the 2-attempt failure cap is already reached.
