## Step 4: Critical pass (core review)

> **STOP.** Before any probe, including plan checks, complete the ordered scope/method Reads in earlier responses. Never batch a probe (capture, guard start, plan check) with a Read.
Step 4 is read-only: defer charters, setup and probes to Step 4.7.

1. From the installed /review SKILL.md's directory, choose one path:
- If the caller directory is `review`, Read `../qa/sections/exploratory.md` in full.
- If the caller directory is prefixed `gstack-review`, use `../gstack-qa/sections/exploratory.md` instead and read it in full.
- If neither layout applies, report an unresolved QA installation as a setup blocker; do not guess another path.
Use this host's installation, never the product tree. If missing or unreadable, report a QA setup blocker and its affected probes as blocked; continue other safe probes (independent functional/static checks). Missing/unreadable assets block required QA.
2. Then Read QA's `sections/scope.md` in full; pick surfaces.
3. Then Read each listed method in full; the entrypoint alone completes nothing.

QA's `sections/...` and `templates/...` paths resolve from installed QA SKILL.md, not caller/product.

Apply both checklist passes in order and classify symmetrically across Pass 1 and Pass 2. Respect suppressions.
Credible catastrophic or one-way defects with an on-disk `path:line`, concrete reachable trigger, and concrete failure mechanism (data/state corruption or loss, intrusion, security/privacy/authority breach, skipped auth/guard/validation/safety check, broken tests/install/invariants, crash/unhandled production outage, race/TOCTOU corrupting state, resource/process leak threatening availability, or broken API/CLI contract) ALWAYS hard-block shipment as `CRITICAL`. For bounded reversible non-security behavior bugs (such as isolated wrong output with a clean rollback), weigh impact, frequency, detectability, rollback, and delay vs `main`, record follow-up, and ship with known issues instead of imposing a release veto — severity words alone never block release when recorded as an authorized nonblocking note (`blocking: false`, `action: "noted"`).
`INFORMATIONAL` covers lower-impact real defects, 5–6 medium-confidence code-traced caveats, docs/comment polish, and advisory simplification (never earns another pass); drop pure style/naming nits and unanchored guesses. Never mark speculative "consider adding", style nits, or unanchored claims `CRITICAL`, and run `gstack-review-precision gate` whenever `CRITICAL >= 1` (JSONL fields: `path`, `line`, `severity`, `summary`, `quote`, `trigger`, `executionTrace`, `caller_guard_checked: true`, `confidence`). `NO FINDINGS` is a complete result from any reviewer. Asking for a block or discretionary recheck requires explaining concretely (1) what can break for whom, (2) how this change causes it, and (3) evidence (test or code path) — or what specific unresolved risk the next check settles; speculation, duplicates, and preferences do not block or trigger automatic restarts.

**Non-blocking Simplification Lens (`INFORMATIONAL`, `advisory:true` — never `CRITICAL`, note-only in Fix-First):**
1. **Scope creep:** Flag files, helpers, fallbacks, or knobs outside the task's requirement.
2. **Moving parts:** Before prescribing more code, ask whether deleting the cause resolves the finding more completely — inline or delete redundant wrappers, sync layers, flags, or retries without dropping real requirements, safety, or tests.
3. **Complexity hotspot (optional deterministic check):** If a modified function exceeds cyclomatic complexity 10 (or grows sharply in nesting/branching), note `path:line` and CC so the author can split or simplify cleanly — zero blocking power; always emit with `advisory:true` so Step 5a keeps it note-only (never auto-applied, never an interactive ASK).

**Stateful changes (advisory — no new gate):** Alongside normal local inspection, before drawing a handoff trace, name all three from source: (1) the changed handoff, (2) two actors or paths relying on the same outcome, and (3) one concrete consequence of disagreement (lost/duplicated work, wrong permission, incorrect durable result, or external effect). If you cannot name all three from source, skip the diagram silently; ordinary inspection stays. Read-only observations and local display caches alone do not qualify. When all three hold, trace one object from source (`file:line`), interrupt at each handoff, and check what survives and what resumes; require executable evidence (before/after handoff trace, full-repo writer check, disappearing failure path, safeguard-preserving trace, and executable check) before recommending deletion of safeguards or recovery paths. When handoff interleavings compose, flag missing externally observable invariants, a small independent code-level reference model (defined before patching), or deterministic virtual-time interleavings covering (a) conflict + expiry, (b) cancellation + retries, (c) starvation under continuous traffic, and (d) restart recovery as applicable. Wait for Step 5d approval before writing tests: minimize failing traces into permanent regression tests proven red on broken behavior and green on the fix, and on the first repeat failure class (the same invariant failing again after a fix), stop spot fixes and switch to comparing against the reference model.

**Sideways sweep (every finding; reads code OUTSIDE the diff).** Grep the finding's pattern at every other ingress, command and call site, Read each match and rate severity on the worst sibling; a new enum value, status, tier or type constant is traced through every consumer the same way (checklist: Sideways sweep). Data loss, a trust-boundary violation or uncapped spend is forced CRITICAL: no lane, specialist, dedup or saved decision downgrades it. Keep findings anchored to changed code.

**Gate Integrity reads Step 3.5's listing.** Carry the `GATE_SUMMARY:` line and every
read-level hunk (`[<id>] <tag> <path> @<hunk>`) into the checklist's Gate Integrity
category: read each hunk in the diff with its one question, keep groups as one
finding, and record `gate` (the RH tag) and `gate_id` (the tool's id) on each gate
finding. A partial or UNAVAILABLE scan is missing coverage for this category, never
a clean result. Gate findings are ASK in Step 5 however mechanical the revert
looks. A test-only flake fix (timeout, retry, looser assertion, skip) states `P(fail | regression)` before and after, from a forced probe; without both numbers it is RH-15.

**Search-before-recommending:** Research proposed fixes via Aside (concurrency, caching, auth, framework APIs/built-ins) alongside specialist dispatch using the "Web research runs in Aside" blocks above: `{framework} {version} {pattern} current best practice and whether a built-in replaces it. Reply with up to 5 bullets, each with its source URL.` Without Aside `READY`, use WebSearch; with neither, disclose the gap.

### Shared-code opportunities (core pass)
<!-- AUTO-GENERATED from shared-code-reuse.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
### Shared-code opportunities (core pass)

Run this check on every diff, including fewer than 50 changed lines and hosts without Review Army:
1. Read the changed code and related unchanged callers using the rubric below; no standalone history/PR sweep, no candidate quotas.
2. Require at least one verified authored location changed in this diff and at least two actual authored source locations needing the shared behavior. Added or uncommitted source qualifies; invented future callers do not.
3. Trace generated copies to authored templates/resolvers. Exclude generated and third-party copies from evidence and savings.

### Shared-code evaluation rubric

- **Prove the callers.** Require at least two verified, first-party authored source
  locations, with functions and lines. Actual added or uncommitted source qualifies.
  Only an engineering-plan review may use proposed callers; label those assumptions
  and distinguish them from existing source. Similar names or formatting alone do
  not establish equivalent behavior. Generated and third-party copies cannot qualify
  as callers or contribute savings. Follow generated copies back to authored
  templates/resolvers. Existing dependencies remain valid reuse targets.
- **Reuse before extracting.** Inspect existing libraries and helpers first. Compare
  behavior, inputs, outputs, error handling, side effects, security requirements,
  dependencies, and deployment/runtime boundaries. Preserve differences callers need;
  do not bridge languages or isolated deployments without a practical shared contract.
- **Keep the helper small.** Name its destination and contract, the callers to migrate,
  and the smallest adoption sequence. Avoid option-heavy helpers and coupling unrelated
  components. Point to existing tests or established use, specify shared-contract and
  caller-integration coverage, and describe the blast radius of a shared failure.
- **Account for the whole change.** Name removed blocks and their replacements. Show
  estimated implementation lines removed, added, and saved separately from total lines
  removed, added, and saved including tests and integration. Savings = removed - added.
  Count moved code on both sides, exclude generated/vendor lines, use ranges when
  uncertain, and do not count overlapping removals twice across opportunities. State
  when tests or integration may make the total change grow.
- **Rank useful changes.** Favor reliability gains and total net savings, then low
  adoption and testing risk. Prefer proven code used by several callers. Use recent
  activity to break ties between comparable benefits, not as evidence by itself.
  Explain choices centered on older code. Reject similarities with incompatible
  contracts and opportunities whose benefits do not justify the abstraction.

The core pass owns optional extraction advice. Zero proposals is valid; prefer a compatible existing helper.
- Show the changed anchor, verified callers, smallest helper/destination, preserved differences, compatibility tests and shared-failure risk.
- Estimate implementation and total removed/added/saved lines from named blocks; deduplicate equivalent proposals and overlapping savings.
- Use `"category":"shared-libs","severity":"INFORMATIONAL","advisory":true`, `evidence_paths` (all authored supporting paths) and `helper_target:{"path":"...","symbol":"..."}`.
- Include an existing helper's authored path in `evidence_paths` so its contract and raw bytes participate in revalidation. A not-yet-created helper belongs only in `helper_target`.

**Identity before merge or suppression:** Use installed `sharedLibsFingerprint`, never model-generated hashes. Send literal JSON on stdin (actual paths/symbol; keep the quoted delimiter), not interpolated shell code:

```bash
GSTACK_SHARED_LIB=~/.claude/skills/gstack/lib/review-evidence.ts
bun --no-env-file --config=/dev/null -e 'const { sharedLibsFingerprint } = await import(process.argv[1]); const value = sharedLibsFingerprint(JSON.parse(await Bun.stdin.text())); if (!value) process.exit(1); console.log(value);' "$GSTACK_SHARED_LIB" <<'GSTACK_SHARED_LIBS_JSON'
{"evidence_paths":["src/caller-a.ts","src/caller-b.ts"],"helper_target":{"path":"src/shared.ts","symbol":"sharedHelper"}}
GSTACK_SHARED_LIBS_JSON
```

Use the returned fingerprint; malformed/missing metadata requires revalidation. Real defects follow Fix-First independently: advice or a prior Skip cannot suppress, downgrade or replace them, even with a shared supplied fingerprint.

---

**Reuse a skipped shared-code advisory only with complete structural evidence:**

1. **Read the evidence.** Read all supporting callers and the helper target
   read-only: `git update-index`, even `--really-refresh`, clears the index flags
   the checker reads. Establish first-party authored provenance and whether this
   extraction is worthwhile; the checker cannot. Retain `evidence_paths`/`helper_target`.
2. **Run the checker.** From the repository root, pass the current finding as
   literal JSON on stdin. Replace REVIEW_START with this pass's token
   and the example paths/symbol with actual evidence. Keep the quoted delimiter.

```bash
"$HOME/.claude/skills/gstack/bin/gstack-review-log" --check-shared-libs REVIEW_START <<'GSTACK_SHARED_LIBS_REUSE_JSON'
{"advisory":true,"severity":"INFORMATIONAL","evidence_paths":["src/caller-a.ts","src/caller-b.ts"],"helper_target":{"path":"src/shared.ts","symbol":"sharedHelper"}}
GSTACK_SHARED_LIBS_REUSE_JSON
```

3. **Act on its result.** Only `reusable: true` permits suppression.
   False, command failure or unreadable output requires fresh source review and a
   new decision, never suppression. Do not supply your own snapshot, prior record or coverage.
4. **Persist through the logger.** The logger recomputes coverage; never supply
   proof. Real defects retain normal Fix-First handling.

**What a reusable result proves (never reconstruct these checks):**
- Identity: `sharedLibsFingerprint` plus the repo, raw branch and current snapshot.
  The checker reads REVIEW_START without consuming/replacing it. Sanitized branch names are not identity.
- Prior decision: completed/converged review, verified binding, explicit Skip and
  logger-versioned `snapshot_covered_paths`; unversioned coverage needs a fresh decision.
- Source: `canReuseSharedLibsAdvisory` requires every supporting path's raw file
  byte-for-byte with its blob. Exclude assume-unchanged, skip-worktree and sparse index
  entries; symlinks/ancestors, submodules, ignored/outside or unreadable files;
  active/unknown Git filters, encodings and line conversion.
- Safe inspection: disables fsmonitor and optional locks; never uses external diff/textconv.
  Unknown evidence fails closed.


Use CRITICAL/INFORMATIONAL labels in the finding format.
Step 5.8 combines these finding lines with the checklist's action groups.

