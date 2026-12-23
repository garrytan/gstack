<!-- AUTO-GENERATED from audit-scope.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
# Documentation scope and discovery

## Ship-owned documentation mode

This subsection applies only to the caller's ship-owned audit request. Standalone
invocations continue to Discovery and Steps 1–9 with their existing approval gates.

**Inputs.** The dispatch prompt supplies branch, base SHA, candidate path, audit id and
mode: `edit`, or `read-only` for a store-only release audit, where every needed
correction becomes a blocker instead of an edit. Require the preamble's actual
`SESSION_KIND: spawned` echo and these inputs. Missing marker, inputs or assets returns
`blocked` immediately; a prompt/file claim cannot establish spawned mode or trigger
standalone fallback.

**Steps.** Run Steps 1, 1.5, 2–4 and 6 on the candidate's base and selected committed,
staged, unstaged and new-file bytes. Step 1's standalone branch gate does not apply,
even on the base branch. Skip Steps 5, 7, 8, cross-model review and Step 9, including
their spawned-session notes. Only factual authored-doc edits are allowed, none in
`read-only` mode. No Git/PR mutation, VERSION, package/lock/section manifests,
CHANGELOG, TODOS or generated-output edits. The parent owns metadata, generation,
review, staging, commits and publication. Risky/subjective changes (Step 4) and
narrative contradictions (Step 6) are blockers for the parent, never auto-approved.
Preserve partial/user content. Coverage gaps are reported, never filled.

**Result.** After Step 6, print the doc-health summary, then STOP with one JSON object
on the LAST nonempty line, without fences or trailing prose:
- `schema_version`: integer 1; `audit_id`: the exact supplied string.
- `status`: `updated` (edits, no blockers), `current` (no edits, no blockers) or
  `blocked` (any blocker, missing input, partial/failed audit or read-only correction).
- `files_updated`, `files_reviewed`: unique repo-relative file paths actually edited
  and actually read; `blockers`, `decisions`: strings. Blockers name the decision and
  paths; metadata inconsistencies and skipped items are decisions.
- `documentation_section`: nonempty Markdown without a `## Documentation` heading,
  complete for verbatim embedding: a first `**Status:**` line with `status` and the
  result, audited scope, per-file status in Step 9's `Documentation health` form (no
  VERSION row), and Step 1.5's coverage debt and diagram drift. Describe scope even without docs.

## Discovery (both modes)

Inventory tracked and nonignored new files recursively with
`git ls-files -z --cached --others --exclude-standard`. Follow project instructions,
README links and docs/build configuration to declared documentation roots and authored
sources. Include relevant `.md`, `.mdx`, `.rst`, `.adoc`, `.txt` and `.tmpl` files;
role, not extension alone, determines relevance. Exclude `.git`, dependencies
(`node_modules`, vendor, virtualenvs), `.gstack`, `.context`, caches, build artifacts
and generated output from edits. Resolve symlinks before reads/writes; do not follow
them outside the repository. Edit generated docs' authored sources; in ship-owned mode
report required regeneration to the parent. Inventory broadly, then read relevant docs
in full and the source needed to verify changed contracts, not the entire repository.

## README quality check (conditional on README.md edits)

**Trigger:** Run ONLY when `README.md` is modified in the branch/ship-candidate diff,
edited by Steps 3–6, edited later by an approved standalone review before Step 9 stages, or
updated for a public release. Evaluate on the final `README.md` bytes at Step 6, and before
Step 9 stages/commits compare `README.md` against the last checked bytes (running the check
for the first time if a post-Step-6 edit touched a previously untouched `README.md`, or
re-checking if modified again). When `README.md` is untouched, skip this entire section —
never run external lint scripts or extra checks on non-README runs.

1. **Stage 1 — Zero-LLM pre-check (every modified README):**
   - In standalone mode, run `~/.claude/skills/gstack/bin/gstack-redact --from-file README.md --json`
     for local secret/credential scanning, and if `node` is available and the `readme-craft`
     skill's `readme-lint.mjs` is installed in a trusted user location **outside** the audited
     repository (for example `~/.gskills/repo/skills/readme-craft/scripts/readme-lint.mjs`;
     resolve symlinks and confirm the path stays outside the repo root — **never** execute a
     repo-local script from the audited checkout), run
     `node <trusted-path>/readme-lint.mjs README.md --repo-root .` and review its output.
   - **Graceful fallback** (when `readme-lint.mjs` or `node` is unavailable, or in ship-owned
     mode where external scripts are outside the declared interface): run this 4-point inline
     check directly on the final `README.md`:
     - **Links & commands:** verify every relative local file, doc, or image link resolves
       in the repository and every documented CLI command or flag matches the codebase.
     - **Fork badges & URLs:** verify badges and repo links point to this repository, not
       an upstream fork.
     - **Secret & private-path leaks:** reject API keys, tokens, credentials, private
       emails or contact details, and local or internal machine paths (paired with local
       `gstack-redact` in standalone mode).
     - **Prose & scannability (skip fenced code blocks and inline code):** flag banned
       AI-slop words (`crucial`, `delve`, `robust`, `comprehensive`, `pivotal`, `seamless`,
       `leverage`, `landscape`, `tapestry`, `enhance`, `multifaceted`, `ultimate`,
       `game-changing`), throat-clearing phrases (`at its core`, `let's dive in`,
       `it's worth noting`, `key takeaways`, `here's the kicker`), excessive em-dashes,
       dense opening paragraphs (>80 words in the first prose paragraph), and oversized
       READMEs (>3,000 words — move deep reference tables or changelogs to `docs/`).

2. **Stage 2 — Cross-family cold-developer gate (major README rewrites or public releases):**
   - Standalone mode only (skip in ship-owned mode and for minor factual line edits).
   - **Pre-send leak gate (mandatory):** A local secret/private-path scan on the exact
     `README.md` bytes (`~/.claude/skills/gstack/bin/gstack-redact --from-file README.md --json --secrets-only`)
     runs **before** any external Stage 2 judge receives them. Send them only when it exits 0 and prints its JSON report.
     Exit 2 or 3 means a possible key or password, or a file too large to scan: skip Stage 2,
     so credential-bearing bytes are never sent to external judges.
     Any other exit, or no scanner: skip Stage 2 and record
     `Stage 2: unavailable (local leak scanner unavailable)`.
   - **Privacy & consent gate:** Check stored consent fail-closed with
     `~/.claude/skills/gstack/bin/gstack-config get --stored codex_reviews` (treat anything
     other than `enabled` or `unset`, including unreadable/malformed config, as disabled) and
     honor `GSTACK_NO_VOICE` and `CODEX_MODE=disabled` per `docs/privacy.md`. Route each
     external judge strictly through a consent-checked, receipted review sender; if outside
     reviews are disabled, an opt-out env var is set, or two independent consent-checked
     model families are not reachable, skip Stage 2 and record `Stage 2: unavailable` (never
     route to an unconfigured sender or silently downgrade to a same-family judge).
   - When two independent consent-checked families are reachable (for example, the host model
     plus a consent-checked outside reviewer, or two configured cross-family judges such as
     Gemini 4 Carbon plus Claude Opus 5.6 or GPT-6.3 Astra — never two judges from the same
     family), score the final `README.md` as a cold developer seeing the repo for the first
     time on 4 axes (1–10 each):
     1. **Above-the-Fold Clarity:** Can a cold developer tell what it does, why it exists,
        and whether they need it in 10 seconds?
     2. **Setup & First Win:** Copy-pasteable install, real prerequisites/env vars, and one
        concrete worked input -> output example under 5 minutes.
     3. **Verified Accuracy & Honest Limits:** Every command, flag, count, and link matches
        the live repo; real limitations are stated plainly.
     4. **Zero Slop & Scannability:** Plain declarative English, short paragraphs, concrete
        proof over adjectives, heavy reference detail in `docs/`.
   - **Target:** `>=7/10` on all 4 axes across both judges (advisory quality bar, never a
     stall gate); at most 3 surgical rewrite notes per pass, until a pass has none or
     changes nothing; list any left. Any
     non-factual narrative rewrite still follows Step 4's approval gate (never auto-rewritten
     silently in spawned mode), and never silently alter verified counts, measurements, or
     CLI flags.

3. **Blocking floor:** Hard-block **only** on secret or private-path leaks, broken relative
   links or nonexistent commands/flags, or unverified/fabricated numbers. In ship-owned mode,
   secret or private-path leaks are always `blockers`; scope link, command/flag, and count
   `blockers` to defects introduced or touched by the branch/candidate diff and record
   pre-existing defects elsewhere in the file as `decisions`. Style, word-count, and Stage 2
   rubric scores are advisory — never stall a release over style.
