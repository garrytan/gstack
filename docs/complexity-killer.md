# Complexity Killer (`/complexity-killer`)

`/complexity-killer` is a standalone, optional, read-only `ops`-pack skill that inspects a repository's real execution history and ranks candidate simplifications in four crisp parts:

1. **What costs money or time** — runner dollars and minutes (via `lib/ci-audit` pricing and runtime adapters), avoidable retry/cancel waste, local review churn, always-loaded instruction tokens (via `lib/agent-prose-bill`, frontmatter-only for skills), and git edit churn. Units are never summed together.
2. **What harm it uniquely prevents** — fail-closed harm tier (`tier1_irreversible`, `tier2_reversible`, or `unknown`), failure class, observed catch vs flake signal, and verified independent backstops.
3. **What can be removed safely** — concrete reversible cut recipes ONLY for positively verified Tier-2 items. Unique protections against data loss, privacy/PII leaks, security/secret exposure, destructive operations, and explicit human stops are locked in code (`keep_protected`). Sparse or unmeasured checks stay locked (`keep_unknown` — `unknown != harmless`).
4. **How to reverse the change** — focused regression check, pre-commit `git restore --source=<audited-sha> -- <paths>`, post-commit `git revert COMMIT_SHA`, and a branch-protection reminder for workflow status checks.

Install on demand without changing the default Core-10 install:

```bash
./setup --add-include complexity-killer
# or install the full ops pack:
./setup --pack ops
```

## Usage

```bash
# Fast offline audit (zero credentials, zero API calls, <2s)
bin/gstack-complexity-killer --offline

# Include live GitHub Actions run/cost/flake history (requires gh auth or GH_TOKEN)
bin/gstack-complexity-killer --live --days 14

# JSON schema v1 or Markdown output, scrubbed for public sharing
bin/gstack-complexity-killer --offline --format markdown --public-safe --out report.md
bin/gstack-complexity-killer --live --repo owner/repo --json --allow-partial
```

## Guardrails

- **No automatic deletion:** strictly read-only CLI and skill (`allowed-tools: Bash, Read, Grep, Glob`).
- **No new shipping gate:** purely on-demand; never hooked into `/gstack-ship`, `/review`, `pregate`, or required CI checks.
- **Zero extra LLM spend:** all collection, classification, safety locking, redaction, and ranking run deterministically in Bun/TypeScript.
- **Always-on fail-closed secret redaction:** every stdout, stderr, and `--out` emission runs through `lib/redact-engine.ts`; unredactable patterns withhold payload and exit `2` (`COMPLEXITY_KILLER_REDACTION_FAILED`).
- **Shallow-clone honesty:** shallow git clones mark git churn and origin metrics `unknown` (`shallow_clone`) instead of fabricating zero churn.

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Clean audit completed (or truncated with `--allow-partial`). |
| `2` | Invalid flags, unreadable `--root`, unsafe `--out` path, or fail-closed redaction refusal. |
| `3` | Explicit `--live` / `--repo` GitHub authentication, repository access, rate-limit, or API error. |
| `4` | Live GitHub history hit a call cap or deadline (`--max-list-calls`, `--max-job-calls`, `--deadline-s`); report is still rendered and cache is preserved. |
| `70` | Unexpected internal error (redacted `0600` trace written under `$GSTACK_STATE_ROOT`). |

See [docs/troubleshooting.md](troubleshooting.md#complexity-killer-usage) for every `COMPLEXITY_KILLER_*` recovery code.
