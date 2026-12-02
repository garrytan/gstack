---
important: security
---
**Browse now wraps `cookies` output in untrusted page content markers, and `/setup-gbrain` keeps MCP and Supabase bearer tokens off `curl` command lines.**

- **Browse `cookies` envelope:** Added `cookies` to `PAGE_CONTENT_COMMANDS` so cookie names and values controlled by visited pages cross the same untrusted-content boundary and scoped-token content filters as `tabs`, `network`, `storage`, and `inspect`. Sensitive cookie redaction still runs before wrapping, while `url`, `status`, `js`, and `eval` remain unwrapped.
- **No bearer tokens on `curl` argv:** `bin/gstack-gbrain-mcp-verify` now rejects control characters in `GBRAIN_MCP_TOKEN` and sends the `Authorization` header through a private `0600` `--config` temp file cleaned up on exit instead of `curl -H`. `/setup-gbrain --cleanup-orphans` now calls `gstack-gbrain-supabase-provision list-orphans` and `delete-project` (reading `SUPABASE_ACCESS_TOKEN` from the environment) instead of passing the token to raw `curl`.
