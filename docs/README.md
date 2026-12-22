# gstack docs

Every Markdown page in `docs/` is grouped by reader (**Use gstack**, **Run a crew**, **Maintain gstack**) and labeled by [Diataxis](explanation-diataxis-in-gstack.md) type (`tutorial`, `how-to`, `reference`, `explanation`). The [README](../README.md) is the short front door, and [skills.md](skills.md#skills-by-tier) lists every skill by tier.

Existing file paths stay in place so inbound links and CLI troubleshooting anchors never break. When adding a new top-level `docs/*.md` page, add one row to the matching reader table below (checked by `test/docs-index.test.ts`).

## Use gstack

Install gstack, run skills, configure hosts, test browsers and iOS apps, connect memory, and troubleshoot messages.

| Page | Type | What it covers |
|---|---|---|
| [Tutorial: your first sprint with gstack](tutorial-first-sprint.md) | tutorial | End-to-end walkthrough from `./setup` (Core-10 default) through `/office-hours` → `/review` → `/qa` → `/gstack-ship`. |
| [Tutorial: generate docs for a feature in 90 seconds](tutorial-document-generate.md) | tutorial | Guided walkthrough of `/document-generate` to produce a four-quadrant doc set and coverage map. |
| [Why gstack, and how it works](why-gstack.md) | explanation | The story behind gstack, measured results with caveats, and how the skills map onto engineering failure modes. |
| [Skills we deleted because a plain prompt beat them](cut-skills.md) | reference | Skills removed on eval evidence (`/cso`, `/investigate`), what the tests found with caveats, and what to use instead. |
| [On the LOC controversy](ON_THE_LOC_CONTROVERSY.md) | explanation | Essay unpacking the lines-of-code debate in AI-assisted engineering and what the numbers actually measure. |
| [AI research and audits](research/README.md) | explanation | Public multi-agent engineering trace compendiums, factory audits, and empirical LLM harness surveys under `docs/research/`. |
| [Install details](install.md) | reference | Setup requirements, timing, team mode, hooks registered by `./setup`, agent harness registration, and install help. |
| [Claude Code plugin](claude-plugin.md) | how-to | Install gstack from the Claude Code plugin marketplace, keep state pinned to your normal root, and see why native plugin packaging stays deferred. |
| [Running gstack on other agents](hosts.md) | how-to | Use gstack across Codex, Cursor, OpenCode, OpenClaw, Hermes, and other coding agents, with per-host notes and model tiers. |
| [Support tiers](support-tiers.md) | reference | Full support (macOS, Linux, Claude, OpenAI) vs minimal support (Windows, Gemini) and what each tier promises. |
| [Skill deep dives](skills.md) | reference | Philosophy, workflows, and examples for every gstack skill, including review-bot triage. |
| [Per-skill context bill](context-bill.md) | reference | Passive frontmatter, invoked body, full-run tokens (entry plus every section and in-skill reference), 10-turn and 25-turn cached re-read tokens, and counted eval deltas vs plain Opus for every shipped top-level skill. |
| [Repo agent-prose bill (gstack-prose-bill)](prose-bill.md) | reference | Measure any repository's always-on, scoped, on-demand, and optional reference-doc agent prose footprint, flag static bloat, and enforce CI token budgets. |
| [Releases and update channels](releases.md) | reference | Choose between `stable` and `main`, switch update channels, and upgrade gstack across hosts (maintainer release-cut runbook lives in [`crew/docs/release-cut.md`](../crew/docs/release-cut.md)). |
| [Opt-in experimental lab mode (`gstack-lab`)](lab.md) | how-to | Create push-locked standalone lab clones, run isolated experiments with zero `eval`, roll back without losing work, and package upstream patches manually. |
| [Weekly "Three things that changed" digest](weekly/README.md) | reference | Plain-English weekly highlights of user-visible gstack changes and format rules for `docs/weekly/`. |
| [Troubleshooting gstack messages](troubleshooting.md) | reference | Quick answers, doctor checks, setup, browser, Windows, and everyday skill messages (crew, pre-gate, ship-queue, and field-wave codes live in [`crew/docs/troubleshooting.md`](../crew/docs/troubleshooting.md)). |
| [/autoplan publication guard troubleshooting](autoplan-guard-troubleshooting.md) | how-to | Diagnose and recover from `/autoplan` publication-guard warnings, denials, and fallback paths. |
| [Proactive skill suggestions](proactive.md) | explanation | How gstack detects workflow stages and suggests matching skills, and how the `proactive` setting controls it. |
| [Voice input aliases](voice-input.md) | reference | Speech-to-text aliases (`voice-triggers:`) across skills and how Claude Code vs other hosts match them. |
| [Skill gates](skill-gates.md) | how-to | Enable opt-in Claude Code enforcement hooks for `/plan-ceo-review` and `/autoplan`, and inspect their markers. |
| [Skill routing and contracts](skill-routing-and-contracts.md) | reference | How opt-in skill-routing and skill-contract hooks and the default destructive-command hook work on Claude Code and Codex. |
| [Where gstack keeps its state](state-root.md) | reference | State-root precedence (`GSTACK_HOME`, `~/.gstack`), what files live there, and how to move state safely. |
| [Privacy and telemetry](privacy.md) | reference | What network traffic gstack sends (telemetry, update checks, outside reviews), how each switch works, and what stays local. |
| [Model policy](model-policy.md) | reference | Recommended model tiers by workflow role, reasoning effort settings, and configuration precedence. |
| [Standalone binaries](standalone-binaries.md) | reference | Standalone `gstack-*` CLIs outside slash commands (`gstack-pr-wait`, egress auditor, context bill, model benchmark, ledgers, iOS daemon). |
| [design-lint](design-lint.md) | reference | Free, deterministic static and rendered design lint (`gstack-design-lint`), CLI flags, tiers, rules, and waivers. |
| [Build something new (UI loop)](howto-build-something-new.md) | how-to | Five-step UI workflow: explore live variants, add motion, stress-test worst-case data, check motion, and save taste rules. |
| [Preview a frontend for /design-review --build](howto-preview-a-frontend.md) | how-to | Run a loopback preview with canned API fixtures and record a `gstack-design-build` receipt. |
| [Diagrams and document formats](howto-diagrams-and-formats.md) | how-to | Embed offline Mermaid and Excalidraw diagrams in `/make-pdf` and `/diagram`, and export to PDF, HTML, or DOCX. |
| [Document a feature before it ships](howto-document-a-shipped-feature.md) | how-to | Audit doc coverage with `/document-release` and fill Diataxis gaps with `/document-generate` before merging. |
| [Bring up your first production deploy](howto-bring-up-a-first-deploy.md) | how-to | Walk through a first production deployment when `/setup-deploy` finds nothing deployed yet. |
| [Test iOS apps with GStack iOS](howto-ios-testing-with-gstack.md) | how-to | Install the Swift debug bridge, connect an iPhone over USB, and run `/ios-qa` and the iOS companion CLIs. |
| [Land a fix in someone else's repository](howto-land-a-fix-in-someone-elses-repo.md) | how-to | Follow a maintainer's rules, run their CI checks locally, keep diffs small, and respond cleanly to review comments. |
| [Run a human playtest](howto-run-human-playtests.md) | how-to | Design and run human playtests for games and first-run app screens without order bias. |
| [QA without a webpage](qa-without-a-webpage.md) | how-to | Run `/qa` and `/qa-only` against CLIs, APIs, background jobs, workers, and webhooks with no browser. |
| [Headless E2E & local digital twins](digital-twin.md) | how-to | Build contract-checked local API fakes with `/digital-twin`, run `bin/gstack-e2e-receipt` with loopback-only URL guards, and opt into `.gstack/e2e.json`. |
| [CI & GitHub Actions audit](ci-audit.md) | how-to | Run offline GitHub Actions workflow, runner pricing, concurrency, CI script, and VM default audits with `/ci-audit` and `bin/gstack-ci-audit`. |
| [Complexity Killer (`/complexity-killer`)](complexity-killer.md) | how-to | Audit CI workflows, hooks, rules, and instructions read-only and rank safe simplifications in four crisp parts with code-enforced safety locks via `/complexity-killer` and `bin/gstack-complexity-killer`. |
| [Incremental porting & rewrite orchestration](port.md) | how-to | Plan capped migration slices, gate slice PRs, track trunk drift, verify base syncs, and run isolated mutation audits with `/port` and `bin/gstack-port`. |
| [Merge readiness, dry-run drain preview, and wait times (`/merge-queue`)](merge-queue.md) | how-to | Rank open pull requests by what can land and who can unblock the rest, preview a read-only drain order, and measure handoff-to-landing wait times with `/merge-queue` and `bin/gstack-merge-queue`. |
| [QA deadlines](reference-qa-deadlines.md) | reference | Command interface, time budgets, and exit behavior for bounded exploratory QA (`gstack-qa-deadline`). |
| [Domain skills (fallback browser)](domain-skills.md) | how-to | Save and reuse per-site markdown notes and raw CDP escape hatches in gstack's fallback `$B` browser engine across sessions. |
| [Remote browser access](REMOTE_BROWSER_ACCESS.md) | how-to | Pair a remote agent with a live GStack Browser session via `/pair-agent`, including connection flow and scopes. |
| [gstack and OpenClaw integration](OPENCLAW.md) | how-to | Integrate gstack skills and dispatch routing with OpenClaw's ACP runtime. |
| [GBrain with gstack: quick tour](gbrain-quick-tour.md) | how-to | Overview of connecting GBrain persistent memory with `/setup-gbrain`, trust tiers, and memory sync. |
| [Cross-machine memory with GBrain sync](gbrain-sync.md) | how-to | Sync curated `~/.gstack/` learnings, plans, and retros across machines through a private git repository. |
| [gbrain-sync error lookup](gbrain-sync-errors.md) | reference | Lookup of every `gstack-brain-*` error message with cause and fix. |
| [GBrain write surfaces](gbrain-write-surfaces.md) | reference | Which GBrain pages gstack reads and writes, and how to verify each surface. |
| [Plain Markdown notes and Owner Card](plain-notes.md) | how-to | Set up the 10-line Owner Card and plain `notes/` starter scaffold for cross-session memory without a memory server. |
| [Workflow memory with Memorable](memorable-workflow-memory.md) | how-to | Connect the optional third-party Memorable recall bridge, consent model, and removal steps. |
| [Shipped with gstack PR receipt footer](pr-receipt.md) | reference | Opt-in, head-bound PR footer (`pr_receipt_footer`), what each check badge proves, and leak guards. |
| [Uninstall](uninstall.md) | how-to | Remove gstack cleanly with the uninstall script or manual removal without losing unsaved git work. |

Also at the repository root: [README](../README.md) · [Browser guide and `$B` reference](../BROWSER.md) · [Using GBrain with gstack (full guide)](../USING_GBRAIN_WITH_GSTACK.md) · [Builder ethos](../ETHOS.md) · [Changelog](../CHANGELOG.md).

## Run a crew

Operate multi-agent workflows, ship policies, review convergence, pre-gates, release channels, spend caps, and unattended runs.

| Page | Type | What it covers |
|---|---|---|
| [Running a Captain crew](captain.md) | reference | Pointer to the full Captain manual in [`crew/docs/captain.md`](../crew/docs/captain.md) and [`crew/`](../crew/README.md). |
| [Running parallel agent workers locally without Capy](captain-without-capy.md) | how-to | Install and run `crew/bin/gstack-crew` locally with Claude Code or Codex CLI in git worktrees, with permission, spend, timeout, crash-recovery, and merge-queue bounds. |
| [The recommended harness](recommended-harness.md) | reference | Pointer to the zero-to-merge-train Capy harness guide in [`crew/docs/recommended-harness.md`](../crew/docs/recommended-harness.md). |
| [Installing gstack on a Capy cloud machine](capy-install.md) | reference | Three-layer bootstrapper, wrapper, and installer architecture for cloud worker machines. |
| [Repo ship policy (`.gstack/ship-policy.json`)](ship-policy.md) | reference | Schema and operations for merge queues, merge trains, changelog fragments, and release stamps. |
| [Review policy](review-policy.md) | reference | Canonical blocking floor, review depth by diff class, convergence rules, and ship receipts. |
| [The small review path](simple-review.md) | reference | `gstack-simple-review`: one independent review of the final diff, one record per branch, and what may ship. Off by default. |
| [The pre-gate (`.gstack/pregate.json`)](pregate.md) | reference | Free pre-gate checks: generated-file freshness, docs-only lanes, CI carry, and credential scanning. |
| [Crew troubleshooting](../crew/docs/troubleshooting.md) | reference | Lookup table for Capy crew, pre-gate, ship-queue, receipt, token-budget, unattended-artifact, and field-wave result codes. |
| [Release-cut runbook](../crew/docs/release-cut.md) | reference | Maintainer runbook for direct merges, `changelog.d/` fragments, release PRs, the daily check, the one-a-day gap, security/regression cuts, weekly benchmark holds, and rollbacks. |
| [/gstack-ship token budget and handoffs](ship-budget.md) | reference | Token caps (`--token-cap`), observe-mode metering, and fresh-context segment handoffs. |
| [Unattended runs: artifact contract](unattended.md) | reference | Contract for `GSTACK_SESSION_KIND=unattended` runs driven by a parent agent or CI workflow. |
| [Working across agent systems](working-across-agent-systems.md) | how-to | Coordinate multiple agent platforms on one repository using one sender per boundary and PR-based replies. |
| [Check a first version before its owner tries it](first-use-check.md) | how-to | Verify a first build with a second model family on the exact delivered target (`gstack-first-use`), and clear the pre-handoff visual & taste gate on UI platforms (`gstack-first-use visual-gate`), before handoff. |
| [Choice pages and choice IDs](choice-pages.md) | reference | Build and parse self-contained decision pickers (`gstack-choice-page`, `gstack-owner-brief render --html`) bound to choice IDs. |
| [Writing pull requests and commits](writing-prs.md) | how-to | Plain-English rules for PR titles, three-line above-the-fold summaries, commits, and release notes. |
| [Issue triage](triage.md) | how-to | Open, parked, and closed issue states, reporter expectations, and bot-identity commenting boundaries. |
| [Flaky tests (`gstack-flaky`)](flaky.md) | how-to | Rerun failed JUnit tests once, record flaky passes to a ledger, and quarantine persistent flakes. |
| [Vendored upstream code](vendored-code.md) | how-to | Pin and verify byte-identical third-party files (`review_vendored`) so code review skips vendored code safely. |
| [Write it up before you shelve it](shelved-attempt.md) | how-to | Short write-up template required before closing a failed, null, or shelved attempt. |
| [Eval call plans](eval-calls.md) | reference | Commit and price paid-gate call plans (`gstack-eval-plan price-gate`) before approving spend. |
| [Eval model rules (`.gstack/eval-models.json`)](eval-models.md) | reference | Repository allow/deny and model-family rules enforced across paid eval commands. |

Also in `crew/` and `capy/`: [gstack + Capy: the software factory](../capy/README.md) · [gstack on Capy overview](../crew/README.md) · [Running a Captain crew](../crew/docs/captain.md) · [The recommended harness](../crew/docs/recommended-harness.md) · [Crew troubleshooting](../crew/docs/troubleshooting.md) · [Release-cut runbook](../crew/docs/release-cut.md).

## Maintain gstack

Contribute to gstack itself: repository layout, host configs, browser internals, testing infrastructure, evals, loadouts, and documentation architecture.

| Page | Type | What it covers |
|---|---|---|
| [Project structure](PROJECT_STRUCTURE.md) | reference | Annotated directory tree of the entire gstack repository. |
| [Contributor reference](CONTRIBUTOR_REFERENCE.md) | reference | Skill size budgets, egress receipts, skill linking and ownership, and redaction guard rules. |
| [CHANGELOG and VERSION style](CHANGELOG_STYLE.md) | how-to | Versioning invariants, `changelog.d/<branch-slug>.md` fragment rules, and user-facing release-note style. |
| [Adding a new host](ADDING_A_HOST.md) | how-to | Add and certify a new AI coding agent host using the declarative `hosts/` config system. |
| [Browser, sidebar, and server internals](BROWSER_INTERNALS.md) | reference | Internals of gstack's fallback `browse` daemon, GStack Browser, and Chrome sidebar extension. |
| [Testing internals](TESTING_INTERNALS.md) | reference | Hermetic E2E environment keys, sharded test runners, flake ledger, mutation reports, and remote runners. |
| [Test portfolio](TEST_PORTFOLIO.md) | reference | Coverage ownership map across unit, integration, detector, and E2E suites. |
| [Test value bar](test-value-bar.md) | explanation | Authoring gate and value bar defining when a test earns its place and what counts as a prompt-byte contract. |
| [Test impact (traced reuse keys)](test-impact.md) | reference | Traced reuse keys (`scripts/test-impact.ts`) for skipping unchanged free tests safely. |
| [Overlay benchmark behavior contract](OVERLAY_BENCHMARK_CONTRACT.md) | reference | Behavior contract v4 for paid model-overlay benchmark fixtures and comparative reporting rules. |
| [gstack inventory](inventory.md) | reference | Generated inventory of every skill and shared part, its per-run token load, and its evidence status. |
| [Module loadouts](loadouts.md) | reference | Module loadout definitions (`modules/loadouts.json`), model rungs, and commands for leaner skill renders. |
| [Slop-scan guidance](SLOP_SCAN.md) | how-to | Which `slop-scan` findings to fix and which intentional patterns to leave alone. |
| [Agent-ready error messages](agent-ready-errors.md) | reference | Error-message rubric (`agent-ready-v1`) scored by DX reviews so unattended agents can act on failures directly. |
| [AskUserQuestion split rule](askuserquestion-split.md) | reference | Full specification and worked examples for splitting questions with more than four options cleanly. |
| [AskUserQuestion non-ASCII / CJK characters](askuserquestion-cjk.md) | explanation | Why non-ASCII and CJK text in question JSON must stay literal UTF-8 instead of `\uXXXX` escapes. |
| [Why gstack uses Diataxis (and docs site assessment)](explanation-diataxis-in-gstack.md) | explanation | Why `/document-release` and `/document-generate` use Diataxis, plus the assessment of a hosted docs site vs indexed GitHub docs. |

Also at the repository root: [Architecture](../ARCHITECTURE.md) · [Contributing](../CONTRIBUTING.md).

### Subdirectories and archives

Five subdirectories under `docs/` hold public AI research ([`docs/research/`](research/README.md)), eval records, technical spikes, design documents, and historical archives (none of these are required by `test/docs-index.test.ts` to keep wave archives and future subdirectories low-friction):

<details><summary><code>docs/evals/</code> — eval preregistrations, replay results, and detector records (15 pages)</summary>

| Page | Type | What it covers |
|---|---|---|
| [A census went red](evals/census-red.md) | how-to | Runbook for diagnosing and resolving a red eval census. |
| [E2E detector inventory](evals/detector-inventory.md) | reference | Phrase checks and structured event sources used across E2E detectors. |
| [Headroom diagnosis (2026-10)](evals/headroom-diagnosis-2026-10.md) | reference | October 2026 baseline-ceiling and headroom diagnosis across eval tasks. |
| [Workflow-judge control bundles (2026-10)](evals/judge-controls-2026-10.md) | reference | Preregistered control bundles for workflow judges. |
| [Workflow-judge low samples (2026-10)](evals/judge-low-samples-2026-10.md) | reference | Low-sample analysis for workflow judges. |
| [particle-1 model panel (2026-10)](evals/particle-1-2026-10.md) | reference | October 2026 model-panel evaluation notes for `particle-1`. |
| [PR round count preregistration](evals/pr-round-count-prereg.md) | reference | Preregistration comparing a scoped re-check reader against a full review round. |
| [PR round count results](evals/pr-round-count-results.md) | reference | Replay results for per-PR review rounds. |
| [Runaway stopper preregistration](evals/runaway-stopper-prereg.md) | reference | Preregistration draft testing whether `/runaway-stopper` reduces runaway spend. |
| [Ship conductor fold preregistration](evals/ship-conductor-fold-prereg.md) | reference | Preregistration testing whether `/gstack-ship` needs its conductor subagent. |
| [Ship conductor fold results](evals/ship-conductor-fold-results.md) | reference | Results from the `/gstack-ship` conductor subagent evaluation. |
| [Ship panel vs plain reads preregistration](evals/ship-panel-plain-reads-prereg.md) | reference | Preregistration comparing the `/gstack-ship` review panel against plain reads at equal spend. |
| [Ship panel vs plain reads results](evals/ship-panel-plain-reads-results.md) | reference | Results comparing the review panel against two plain reads and a second-model review. |
| [Verdict-line replay preregistration](evals/verdict-line-replay-prereg.md) | reference | Preregistration for the reviewer verdict-line no-loss and compliance replay. |
| [Verdict-line replay results](evals/verdict-line-replay-results.md) | reference | Results from the reviewer verdict-line replay. |

</details>

<details><summary><code>docs/spikes/</code> — technical spikes (2 pages)</summary>

| Page | Type | What it covers |
|---|---|---|
| [Claude Code hook mutation spike](spikes/claude-code-hook-mutation.md) | explanation | Investigation of Claude Code hook mutation for plan tuning. |
| [Codex session format spike](spikes/codex-session-format.md) | explanation | Investigation of Codex session storage format for plan tuning. |

</details>

<details><summary><code>docs/designs/</code> — architecture and feature design documents (27 pages)</summary>

| Page | Type | What it covers |
|---|---|---|
| [Browser-Skills v1](designs/BROWSER_SKILLS_V1.md) | explanation | Design for codifying repeated browser flows. |
| [Bun-Native Prompt Injection Classifier](designs/BUN_NATIVE_INFERENCE.md) | explanation | Research plan for local prompt-injection classification in Bun. |
| [Chrome vs Chromium Exploration](designs/CHROME_VS_CHROMIUM_EXPLORATION.md) | explanation | Why gstack's fallback browser uses Playwright's bundled Chromium. |
| [Code-Intelligence Provider Contract](designs/CODE_INTELLIGENCE_PROVIDER_CONTRACT.md) | reference | Provider interface contract for code-intelligence lookups. |
| [Chrome Sidebar + Conductor Integration](designs/CONDUCTOR_CHROME_SIDEBAR_INTEGRATION.md) | explanation | Integration design between the Chrome sidebar and Conductor. |
| [Conductor Session Streaming API Proposal](designs/CONDUCTOR_SESSION_API.md) | explanation | API proposal for streaming session state in Conductor. |
| [Design Shotgun](designs/DESIGN_SHOTGUN.md) | explanation | Design for the browser-to-agent visual exploration loop. |
| [Design Tools v1](designs/DESIGN_TOOLS_V1.md) | explanation | Design for the `design` binary and visual generation workflow. |
| [Fix #1671 Profile Migration](designs/FIX_1671_PROFILE_MIGRATION.md) | explanation | Root cause and migration design for `/office-hours` session counting. |
| [GCompaction (tabled)](designs/GCOMPACTION.md) | explanation | Tabled compaction design and architecture exploration. |
| [GStack Browser v0](designs/GSTACK_BROWSER_V0.md) | explanation | Initial architecture for the AI-native development browser. |
| [gstack on Capy (Phase 2 switch)](designs/GSTACK_ON_CAPY.md) | explanation | Cost analysis and Phase 2 switch design for crew pull requests on Capy. |
| [Honest Work and Gate Integrity](designs/HONEST_WORK_GATE_INTEGRITY.md) | explanation | Design for honest reporting and gate integrity across base skills. |
| [Impeccable Interop](designs/IMPECCABLE_INTEROP.md) | explanation | Interop record for the design anti-pattern catalog, detector, and open `DESIGN.md` format. |
| [ML Prompt Injection Killer](designs/ML_PROMPT_INJECTION_KILLER.md) | explanation | Design for layered ML prompt-injection detection. |
| [Pacing Updates v0](designs/PACING_UPDATES_V0.md) | explanation | Design for progress pacing updates during long runs. |
| [Plan Tuning v0](designs/PLAN_TUNING_V0.md) | explanation | Initial design for `/plan-tune`. |
| [Plan Tuning v1](designs/PLAN_TUNING_V1.md) | explanation | Revised design for `/plan-tune`. |
| [Self-Learning Infrastructure v0](designs/SELF_LEARNING_V0.md) | explanation | Architecture for cross-session project learnings. |
| [Session Intelligence Layer](designs/SESSION_INTELLIGENCE.md) | explanation | Design for session intelligence and telemetry summarization. |
| [Sidebar Message Flow](designs/SIDEBAR_MESSAGE_FLOW.md) | reference | Message flow architecture for the Chrome sidebar extension. |
| [Skill Eval Contract](designs/SKILL_EVAL_CONTRACT.md) | reference | Requirements contract between gstack and the shared skill eval harness. |
| [Slate Host Integration](designs/SLATE_HOST.md) | explanation | Research and design doc for Slate host support. |
| [Slop-Scan for Review and Ship](designs/SLOP_SCAN_FOR_REVIEW_SHIP.md) | explanation | Design for integrating `slop-scan` checks into `/review` and `/gstack-ship`. |
| [/sync-gbrain Batch Ingest Migration](designs/SYNC_GBRAIN_BATCH_INGEST.md) | explanation | Migration design for batch ingest in `/sync-gbrain`. |
| [Gate-Diff Calibration](designs/gate-diff-calibration.md) | reference | Tool inventory and calibration over 50 merged PRs. |
| [gstack v2 Plan](designs/v2_PLAN.md) | explanation | Architecture plan for keeping gstack lightweight as an opinionated skill pack. |

</details>

<details><summary><code>docs/archive/</code> — historical wave plans, review transcripts, and test audits (20 pages)</summary>

| Page | Type | What it covers |
|---|---|---|
| [Test audit 2026-09](archive/test-audit-2026-09.md) | reference | Evidence log for the September 2026 test-reduction and consolidation pass. |
| [Test, eval, and CI audit — October 2026](archive/test-audit-2026-10.md) | reference | Evidence log and decision memo for the October 2026 test, eval, and CI audit. |
| [Fix Wave 2026-10-06](archive/FIX_WAVE_2026_10_06.md) | reference | October 6, 2026 fix wave: macOS Codex fixes, shell safety, and honest failures. |
| [Fix Wave 2026-10-12](archive/FIX_WAVE_2026_10_12.md) | reference | October 12, 2026 fix wave: install honesty, unattended autoplan, and queue-aware shipping. |
| [Fix Wave 2026-10-15](archive/FIX_WAVE_2026_10_15.md) | reference | October 15, 2026 prioritized open PR and issue fix wave. |
| [Follow-up Wave 2026-10-07](archive/FOLLOWUP_WAVE_2026_10_07.md) | reference | October 7, 2026 follow-up wave: autoplan compatibility, long sessions, quieter guards. |
| [Field Wave 2026-10-12](archive/GSTACK_FIELD_WAVE_2026_10_12.md) | reference | October 12, 2026 field wave: upgrades, closable unattended runs, and plan-to-gate obligations. |
| [Multi-Agent Wave 2026-10-10](archive/MULTI_AGENT_WAVE_2026_10_10.md) | reference | October 10, 2026 multi-agent reliability and cheap-first gate wave. |
| [Reliability Follow-ups 2026-10](archive/RELIABILITY_FOLLOWUPS_2026_10.md) | reference | October 4, 2026 reliability wave covering headroom, eval verdicts, and host gaps. |
| [Severe Fix Wave 2026-10](archive/SEVERE_FIX_WAVE_2026_10.md) | reference | October 3, 2026 severe fix wave: no silent failures and full host coverage. |
| [Field List 2 Plan (2026-10-16)](archive/field-list-2-2026-10-16/PLAN.md) | reference | October 16, 2026 cross-repo requirements plan. |
| [Field List 2 Round-2 Obligations](archive/field-list-2-2026-10-16/ROUND2-OBLIGATIONS.md) | reference | Round-2 review findings and build obligations for Field List 2. |
| [Fork-Port Residual Report (2026-09)](archive/fork-port-residual-2026-09/REPORT.md) | reference | Evaluation report of residual upstream fork commits. |
| [Fork-Port Residual Provenance (2026-09)](archive/fork-port-residual-2026-09/SHAS.md) | reference | Commit SHA provenance table for the fork-port residual audit. |
| [Multi-Agent Wave Review: CEO Native](archive/multi-agent-wave-2026-10-10/ceo-native.md) | reference | Archived native CEO review transcript from the October 10, 2026 wave. |
| [Multi-Agent Wave Review: CEO Outside](archive/multi-agent-wave-2026-10-10/ceo-outside.md) | reference | Archived outside-voice CEO review transcript from the October 10, 2026 wave. |
| [Multi-Agent Wave Review: DX Native](archive/multi-agent-wave-2026-10-10/dx-native.md) | reference | Archived native DX review transcript from the October 10, 2026 wave. |
| [Multi-Agent Wave Review: DX Outside](archive/multi-agent-wave-2026-10-10/dx-outside.md) | reference | Archived outside-voice DX review transcript from the October 10, 2026 wave. |
| [Multi-Agent Wave Review: Eng Native](archive/multi-agent-wave-2026-10-10/eng-native.md) | reference | Archived native engineering review transcript from the October 10, 2026 wave. |
| [Multi-Agent Wave Review: Eng Outside](archive/multi-agent-wave-2026-10-10/eng-outside.md) | reference | Archived outside-voice engineering review transcript from the October 10, 2026 wave. |

</details>

## GBrain — persistent knowledge for your coding agent

[GBrain](https://github.com/garrytan/gbrain) is a persistent knowledge base for AI agents — the memory your agent keeps between sessions. Run `/setup-gbrain` for a one-command setup path, read the [quick tour](gbrain-quick-tour.md) for the four setup paths and trust tiers, or open [USING_GBRAIN_WITH_GSTACK.md](../USING_GBRAIN_WITH_GSTACK.md) for every flag, helper, and troubleshooting step. Sync and error details live in [gbrain-sync.md](gbrain-sync.md) and [gbrain-sync-errors.md](gbrain-sync-errors.md).

## gstack on Capy

On a [Capy](https://capy.ai) machine, `./setup` also loads gstack's crew tools: `/captain` to run multiple agent threads from one controller, a merge queue that lands verified pull requests, receipts tied to the reviewed and tested head commit, and spend caps for `/gstack-ship` and `/autoplan`. They live in [crew/](../crew/README.md) and load only on Capy, leaving every other install unchanged.
