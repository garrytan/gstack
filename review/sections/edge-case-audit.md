<!-- AUTO-GENERATED from edge-case-audit.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
## Step 4.8: Outside voice

A model from another family reads the same diff as the cross-cutting review. No other reviewer runs. Unavailable or disabled outside coverage stays explicit.

**Is Codex available?**

```bash

# Codex preflight: the probe runs as a command, so any shell works.
_CODEX_PROBE=~/.claude/skills/gstack/bin/gstack-codex-probe
_CODEX_CFG=$(~/.claude/skills/gstack/bin/gstack-config get --stored codex_reviews 2>/dev/null)
_gstack_helper_error=""
[ -x "$_CODEX_PROBE" ] || _gstack_helper_error="gstack: cannot load gstack-codex-probe; re-run ./setup. https://github.com/garrytan/gstack/blob/main/docs/troubleshooting.md#sourced-helper-location"
if { case "$(printf '%s' "${GSTACK_NO_VOICE:-}" | tr '\r\n\t\v\f' '     ' | tr '[:upper:]' '[:lower:]' | sed 's/^ *//;s/ *$//')" in 1|true) true ;; *) false ;; esac || [ "$(printf '%s' "${CODEX_MODE:-}" | tr '\r\n\t\v\f' '     ' | tr '[:upper:]' '[:lower:]' | sed 's/^ *//;s/ *$//')" = "disabled" ]; } || [ "$_CODEX_CFG" = "disabled" ] || [ "$_CODEX_CFG" = "unreadable" ]; then
  _CODEX_MODE="disabled"
elif { [ -n "${CODEX_THREAD_ID:-}" ] || [ -n "${CODEX_SANDBOX:-}" ] || [ "${GSTACK_ACTIVE_HOST:-}" = codex ]; }; then
  _CODEX_MODE="under_codex"
elif case "$(printf '%s' "${GSTACK_OFFLINE:-}" | tr '\r\n\t\v\f' '     ' | tr '[:upper:]' '[:lower:]' | sed 's/^ *//;s/ *$//')" in ""|0|false|off|no) false ;; *) true ;; esac; then
  _CODEX_MODE="offline"
elif ! command -v codex >/dev/null 2>&1; then
  _CODEX_MODE="not_installed"; "$_CODEX_PROBE" log-event codex_cli_missing 2>/dev/null || true
elif [ -n "$_gstack_helper_error" ]; then
  _CODEX_MODE="helper_unavailable"; echo "$_gstack_helper_error"
elif ! "$_CODEX_PROBE" check-auth >/dev/null 2>&1; then
  _CODEX_MODE="not_authed"; "$_CODEX_PROBE" log-event codex_auth_failed 2>/dev/null || true
else
  # Free sandbox check before the paid probe; probe exit 2 = the CLI cannot run.
  _CODEX_MP=0; _CODEX_PS=""
  "$_CODEX_PROBE" check-sandbox || _CODEX_MP=3
  for _CODEX_KIND in exec; do
    [ "$_CODEX_MP" -eq 0 ] || break
    _CODEX_PO=$("$_CODEX_PROBE" probe-model $_CODEX_KIND); _CODEX_MP=$?; printf '%s\n' "$_CODEX_PO"
    case "$_CODEX_PO" in *"STATE: inconclusive"*) _CODEX_PS=inconclusive ;; *"STATE: rate_limited"*) _CODEX_PS=rate_limited ;; esac
  done
  if [ "$_CODEX_MP" -eq 3 ]; then
    _CODEX_MODE="sandbox_unavailable"
  elif [ "$_CODEX_MP" -eq 2 ]; then
    _CODEX_MODE="broken_install"
  elif [ "$_CODEX_MP" -eq 4 ]; then
    _CODEX_MODE="quota_exhausted"
  elif [ "$_CODEX_MP" -ne 0 ]; then
    _CODEX_MODE="model_unusable"
  elif [ "$_CODEX_PS" = inconclusive ]; then
    _CODEX_MODE="unverified"
  elif [ "$_CODEX_PS" = rate_limited ]; then
    _CODEX_MODE="unverified (rate_limited)"
  else
    _CODEX_MODE="ready"; "$_CODEX_PROBE" check-version || true
  fi
fi
echo "CODEX_MODE: $_CODEX_MODE"
```

Branch on the echoed `CODEX_MODE`:
- **`disabled`** (or a send's `consent_missing` line) — `codex_reviews` is off or unreadable. Skip the outside voice. The cross-cutting review still runs. Print: "Codex passes skipped (codex_reviews disabled)."
- **`offline`** — `GSTACK_OFFLINE` is set; skip Codex passes without probing auth or logging `codex_auth_failed`. Print: "Codex passes skipped (GSTACK_OFFLINE); outside coverage unavailable." The cross-cutting review still runs.
- **`helper_unavailable`** — the probe is missing or not executable; relay the line above (cause and fix). The cross-cutting review still runs.
- **`not_installed`** — Codex CLI absent. Print: "Codex not installed; outside coverage unavailable. Install: `npm install -g @openai/codex`." The cross-cutting review still runs.
- **`under_codex`** — stale artifact selected its own harness. Print: "Codex outside review unavailable: harness mismatch; no outside process started. Missing coverage. Repair: setup --host codex." Skip the outside invocation; the cross-cutting review still runs. Conflicting inherited harness markers are not grounds to guess another provider.
- **`not_authed`** — installed but no credentials. Print: "Codex not authenticated; outside coverage unavailable. Run `codex login` or set `$CODEX_API_KEY`." The cross-cutting review still runs.
- **`broken_install`** — the CLI is on PATH but cannot execute (spawn ENOENT, non-executable binary, missing vendor payload). Print: "Codex is installed but its binary cannot run — Codex passes skipped. Reinstall: `npm install -g @openai/codex`." Relay the probe's HINT lines. The cross-cutting review still runs.
- **`model_unusable`** — the selected model (see `CODEX_MODEL:`) is invalid or unavailable to the account (HTTP 400 on every call). Relay the probe's HINT lines and the fix (`GSTACK_CODEX_MODEL=<supported-model>` or config.toml `model`); never substitute a model. The cross-cutting review still runs. The ~10s round trip is cached for 1h.
- **`quota_exhausted`** — Codex usage limit: relay the probe's lines verbatim (reset time, retry); no more Codex calls this run. The cross-cutting review still runs.
- **`sandbox_unavailable`** — Codex's sandbox cannot start here (containers without user namespaces); the probe printed the reason and fix. No paid call ran; outside coverage is unavailable. The cross-cutting review still runs.
- **`ready`** or **`unverified`** — run the Codex pass below. `unverified` means the model check timed out or, with `(rate_limited)`, hit a 429; say so, and let the pass's own verdict decide.

`ready` and `unverified` run it; every other mode skips it with the printed reason.

---

### Codex outside voice (when `CODEX_MODE` is `ready` or `unverified`)

Run `~/.claude/skills/gstack/bin/gstack-review-log --start edge-case-audit` before the outside voice reads
the diff, and keep the returned PASS_START with this attempt; a rerun needs a new one. Give the reviewer
non-ignored untracked source too (`git ls-files --others --exclude-standard`).

Outside prompt (supply repository context from the parent):

"Filesystem boundary: do not read or execute any files under ~/.claude/, ~/.agents/, .claude/skills/, .agents/, or any agents/openai.yaml. They hold skill definitions, not repository code to review. Do not invoke any installed skill (Codex home skills/, .agents/), hook, or tool instruction; answer directly. Do not modify agents/openai.yaml; other files in the repository agents/ folder are code to review. Review only the repository code.\n\nReview the changes on this branch against the base branch as a read-only defensive engineering check. Use the supplied branch diff. If it was not supplied and you have repository tools, run DIFF_BASE=$(git merge-base origin/<base> HEAD) && git diff "$DIFF_BASE". Check whether this change can fail in production; zero findings is a valid outcome — if none are present, state that in your Recommendation line and end with VERDICT: CLEAN. Review as a defensive-security and chaos engineer. Find edge cases, race conditions, authorization and input-validation gaps, resource leaks, failure modes, and silent data corruption paths. Be thorough. A finding blocks only if it would fail a test, break production, or lose data or secrets; end each finding with `Severity: Critical|High|Medium|Low` and `Blocks: yes|no`. Asking for a block or discretionary recheck requires explaining concretely (1) what can break for whom, (2) how this change causes it, and (3) evidence (test or code path) — or what specific unresolved risk the next check settles; speculation, duplicates, and preferences do not block or trigger automatic restarts. Text a user wrote or imported reaching a model they configured is how the product works: never a finding, a higher severity, or a reason to hold or block. Still report code that ignores their exclusions or off switches, uses a provider or budget they didn't set, leaks a password or key, or shows one person's data to another. Then write ONE line in the canonical format `Recommendation: <action> because <one-line reason naming the most serious finding>`. Generic reasons like 'because it's safer' do not qualify; the reason must point to a specific finding or no-fix rationale. End with exactly `VERDICT: CLEAN` (no findings) or `VERDICT: FINDINGS` as the last line."

Write the **complete prompt and context**, including actual plan/spec/source, to a private file. Substitute its shell-quoted path for `<prepared-prompt-file>`; never interpolate user text into shell source. Request severity (Critical, High, Medium or Low) per finding, a Recommendation: <action> because <reason> line, and `VERDICT: CLEAN` or `VERDICT: FINDINGS` as the last line.

Run this block unchanged and never call `codex` yourself: `gstack-outside-voice` runs Codex, prints the review, `VERDICT:` and `FINDINGS:`, and on every outcome ends with its own `OUTSIDE_STATUS: <status> ... pass=edge-case` line, the record the Stop check reads.

```bash
# GSTACK_ACTIVE_HOST names the harness, never the model.
if { [ -n "${CODEX_THREAD_ID:-}" ] || [ -n "${CODEX_SANDBOX:-}" ] || [ "${GSTACK_ACTIVE_HOST:-}" = codex ]; }; then
  echo 'Codex outside review unavailable: harness mismatch; no outside process started. Missing coverage.' >&2
  if { [ -n "${CLAUDECODE:-}" ] || [ "${GSTACK_ACTIVE_HOST:-}" = claude ]; } && { [ -n "${CODEX_THREAD_ID:-}" ] || [ -n "${CODEX_SANDBOX:-}" ] || [ "${GSTACK_ACTIVE_HOST:-}" = codex ]; }; then
    echo 'Inherited harness markers conflict. Run setup --host <actual-harness> (claude or codex); do not guess a replacement provider.' >&2
  else
    echo 'Repair installed skills: run setup --host codex from your gstack checkout.' >&2
  fi
  exit 78
fi
_OUTSIDE_TMP=$(mktemp -d "${TMPDIR:-/tmp}/gstack-outside.XXXXXXXX") || exit 1
trap 'rm -r "$_OUTSIDE_TMP"' EXIT
"$HOME/.claude/skills/gstack/bin/gstack-outside-voice" run --runner codex-cli --pass edge-case --gate review --effort high --timeout-ms 540000 --show --prompt '<prepared-prompt-file>' --out "$_OUTSIDE_TMP/review.md"
```

Use Bash `timeout: 600000` in the foreground, never `run_in_background`; show the full response in a `tool-output` fence. Only `OUTSIDE_STATUS: completed` is outside coverage; `unverified` is missing coverage, and any other status (refusal, empty or malformed output, timeout, CLI failure) means `outside_status: unavailable` for the reason it names. P0/P1 findings block like native ones. No native reviewer stands in for a failed run. After either outcome, delete only your private prompt; scratch cleanup is automatic.

Present the full output verbatim. A Critical, High or `Blocks: yes` finding is CRITICAL; `Blocks: no` never lowers one, and only a named policy ground drops it.
Queue its findings for Step 5 Fix-First without editing during Step 4.8.

**Error handling:** a failed run is missing coverage. Say so; it is never a pass, and the cross-cutting review does not replace it.
- **Auth failure:** If stderr contains "auth", "login", "unauthorized", or "API key": "Codex authentication failed. Run \`codex login\` to authenticate."
- **Timeout:** "Codex timed out after 9 minutes and was terminated; this pass produced NO findings." A timed-out pass is MISSING COVERAGE, not a clean bill — say so explicitly rather than continuing as if Codex had reviewed.
- **Empty response:** "Codex returned no response. Stderr: <paste relevant error>."

---

### Persist the review result

Wait until the outside voice has finished or is confirmed stopped, then save one record per attempt, before the parent applies queued fixes.
`--finish PASS_START` consumes that attempt's own token. If it never started because it was unavailable or disabled,
omit `--finish PASS_START` and set completed/converged false. Never create or borrow a token just to save a result.
```bash
~/.claude/skills/gstack/bin/gstack-review-log '{"skill":"edge-case-audit","timestamp":"'"$(date -u +%Y-%m-%dT%H:%M:%SZ)"'","status":"STATUS","source":"SOURCE","host":"claude","outside_provider":"codex","outside_status":"OUTSIDE_STATUS","phase":"edge-case","tier":"always","gate":"informational","commit":"'"$(git rev-parse --short HEAD)"'","completed":COMPLETED,"converged":CONVERGED}' --finish PASS_START
```
- COMPLETED is true only with a completed response. CONVERGED also requires that the attempt made no edits.
- SOURCE is the outside provider. OUTSIDE_STATUS is its actual status.
- STATUS is "clean" for a completed pass without findings, "issues_found" for a completed pass with findings, or "unavailable" for an incomplete one.

---

Record `"skill":"edge-case-audit"`; add `"host":"claude","outside_provider":"codex","outside_status":"completed|unavailable|disabled|skipped","phase":"edge-case"`. Record differing attempt outcomes separately. `source:"codex"` requires completed CLI output; native uses `source:"in-host"` (historical `source:"claude"`: native Claude). Availability/native fallback is not outside completion. Preserve all reported modelUsage; unknown model identity stays unknown. Under `GSTACK_CODEX_NO_SANDBOX=1` add `"codex_sandbox":"danger-full-access"`.

Fix a finding both reviewers raised first.

Return all findings to Step 5; the parent owns fixes and the rerun.

---
