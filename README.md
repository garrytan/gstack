# gstack

**gstack: ship agent-written code you can trust.** Review that catches blocking bugs, a guard that catches destructive commands, and a PR that carries its own evidence. gstack tests itself in public against the same model running without it, and deletes the skills that lose.

Inside Claude Code, Codex CLI (`$` mentions), and other coding agents, gstack gives you slash-command roles: `/office-hours` pushes back on your idea, `/review` catches production bugs in your diff, `/qa` tests in a real browser, and `/gstack-ship` runs the review panel, tests, and opens the PR.

Start on any local diff with `/review`, or run `/gstack-ship` when ready to open a PR. Free and MIT-licensed, built by [Garry Tan](https://x.com/garrytan), President & CEO of [Y Combinator](https://www.ycombinator.com/), for daily use.

**Read next:** [Every eval, wins and losses](https://github.com/garrytan/gstack-evals) · [Four-week factory audit (4,552 PRs)](docs/research/2026-12-four-week-factory-audit.md) · [How one person's agent crews merged 197 PRs in 14 days, and what that number hides](capy/README.md) · [Why gstack](docs/why-gstack.md)

## Measured

- **`/gstack-ship` review panel caught 78.9% of planted bugs vs 42.2% for one plain read on Claude Opus 5.5 (Nov 23, 2026).** Across 30 real gstack PRs with planted bugs (3 trials each, 90 per arm), the `/gstack-ship` first-pass review panel (since replaced by the two readers of `/review`) caught 71 of 90 (78.9%) on Claude Opus 5.5 against 38 of 90 (42.2%) for one plain review prompt (+36.7 percentage points, 95.2% range +24.6 to +48.7), at $1.60 vs $0.66 per run (~2.4x cost). On GPT-6.2 Sol, the panel caught 58 of 90 (64.4%) against 46 of 90 (51.1%) for one plain read (+13.3 points, 95.2% range −2.0 to +28.7, crossing zero) at $1.19 vs $0.50 per run (~2.4x cost). Adding the second-model reviewer alone to two plain reads added +14.4 percentage points on Claude Opus 5.5 (+5.9 to +23.0) and +10.0 on GPT-6.2 Sol (+1.8 to +18.2). Caveats: the preregistered primary test (Nov 22, 2026) compared the panel against two plain reads plus the second-model reviewer (74.4% at $1.61/run on Opus 5.5; 62.2% at $1.41/run on Sol) — neither model met the no-worse bar and the panel was not shown to beat that substitute either, though swapping saves no money. Planted-bug catch rates come from the preregistered deterministic rule; extra non-planted findings went unscored because their model judge missed its calibration bar. The planted bugs come from gstack PRs, and a frozen GitHub-fetch rule zeroed 36 of 180 Sol plain-read runs. Separately, in a Dec 14, 2026 Stage-0 saturation check on 12 calibration-selected tasks (32 live trials) with GPT-6.3 Astra in Codex CLI, plain Astra matched the v1.111.1.0 shipping workflow on 12 of 12 outcomes while the full workflow ran 7.43x–10.99x API cost and 3.85x–5.41x wall time (clean deliveries drove 93.6%–95.9% of incremental API spend in the two strata with clean deliveries; a feasibility stop on saturated tasks for one model and an older revision, not statistical equivalence, and newer revisions plus Claude/Gemini models are untested there). ([results](docs/evals/ship-panel-plain-reads-results.md) · [preregistration](docs/evals/ship-panel-plain-reads-prereg.md) · [Dec 14 Stage-0 stop](https://github.com/garrytan/gstack-evals/blob/6f24b9b2f5d125ad78b54bafe1bb95af14c538b9/wiki/board/2026-12-14-shipping-eff-stage0-overhead-stop.md))
- **The guard caught 98.1% of destructive commands (Nov 21, 2026).** Replaying 254,322 Bash commands agents ran, the guard in v1.102.1.0 caught 930 of 948 destructive ones (95% range 97.0% to 98.8%) and asked on or blocked 981 of 253,084 harmless ones (0.39%). Caveats: an exploratory replay, 98% of the destructive calls came from Terminal-Bench 2 container sysadmin work, and in headless runs its confirmation prompts become warnings; only its hard blocks still stop the agent. ([replay](https://github.com/garrytan/gstack-evals/blob/main/wiki/board/2026-11-21-geva-560-destructive-guard-before-after/README.md) · [count verification](https://github.com/garrytan/gstack-evals/blob/main/wiki/board/2026-11-22-geva-560-destructive-guard-counts-correction/README.md))
- **Calibrated `/review --army` (a multi-agent specialist mode, since removed) caught blockers on 10 of 30 sealed held-out PRs vs 0 of 30 for two-pass plain Claude Opus 5.5 (Dec 5, 2026).** On 30 fresh sealed gstack PRs (graded deterministically at ≥50% per-PR blocking precision within ±25 lines), calibrated `/review --army` (`#5069` + `#5088`, commit `679b8829215f`, `--no-voice`, 3.67 specialists/PR) hit 33.33% (10/30) vs 0.00% (0/30) for two-pass plain Opus (+33.33 percentage points, 95% range +16.67 to +50.00, p = 0.00199; F1 31.33% vs 0.00%), at $2.95 vs $1.17/PR metered API cost ($1.26/PR settled) and 19.5% lower paired cost than the prior Dec 3 redesign ($2.92 vs $3.63/PR, n = 29). Caveats: this run measured `/review --army` (multi-agent specialist mode) before Dec 9 `#5231` switched standalone `/review` to a lean single-pass inline default (0 default subagents), which has not yet completed a counted 30-PR held-out confirmation on Claude Opus 5.5 or Gemini 4 Neon; automated false blockers rose to 0.63/PR (19 unmatched of 30 emitted; 36.7% micro precision) vs 0.03/PR plain and 0.20/PR for the prior redesign; all 30 PRs were from `garrytan/gstack` (19/30 shared blocker-file overlap with the bundle, though 0 of 4,815 audited tool calls loaded unauthorized files and the 11 zero-overlap PRs scored 36.36%); matching is deterministic severity/path/±25-line rather than human semantic verification; and `--no-voice` did not re-measure second-model execution in standalone `/review`. `/review` has since dropped `--army`, replaced its checklists with one page and runs two reviewers, which has not been measured on this panel. ([Dec 5 results](https://github.com/garrytan/gstack-evals/blob/fe84a7ba84aa23536609fe30ac16c8a4c0ba2889/wiki/board/2026-12-05-review-5088-heldout-confirmation-results/README.md) · [results table](https://github.com/garrytan/gstack-evals#results-at-a-glance))
- **Prior `/review` baseline (Nov 4, 2026; follow-up pilot Nov 27, 2026):** On 42 known blocking bugs reviewed twice each, the earlier full procedure flagged 22 of 84 chances as blocking (26.2%) vs 3 of 84 (3.6%) for plain Claude Opus 5.5 (+22.6 percentage points, 95% range +11.0 to +33.7). Caveats: 41 of 42 bugs came from gstack-family reviews (home-field bias), 42 of 66 sessions ran specialists only after the Stop hook blocked, cost was 8.9x per session, the judge was checked against another model rather than people, and a Nov 27 pilot found 0 of 20 full-sequence completions and skipped the second-model reviewer before the Dec 1–5 redesign and calibration measured above. ([Nov 4 results](https://github.com/garrytan/gstack-evals/blob/917d212e1b5ea6d55d3c9e1d45220c5e0d3bd6b0/wiki/board/2026-11-04-geva-281-r2-after-pin-results-home-field.md) · [earlier checked results](https://github.com/garrytan/gstack-evals#earlier-independently-checked-results) · [Nov 27 pilot](https://github.com/garrytan/gstack-evals/blob/main/wiki/board/2026-11-27-geva-590-review-models-results/README.md))

*Measurement currency: December 2026 runs re-measured passive Core-10 installs ([Dec 2 Opus 5.5 bug-fix confirmation](https://github.com/garrytan/gstack-evals/blob/072f8f40fcb88a6980d2ec55bc278adc221a39cd/wiki/board/2026-12-02-core10-h124-bugfix-confirmation-results/README.md): 82/120 Core-10 vs 83/120 plain after dropping a losing hook; [Dec 12 GPT-6.3 Astra](https://github.com/garrytan/gstack-evals/blob/7bbc62e58fa9baabd2c2e45e039815c6f22d6e65/wiki/board/2026-12-12-astra63-coding-and-review-results.md): 53/117 vs 51/117 passive coding, active `/review` incomplete with 5.27 vs 1.20 false blockers/PR) and the Dec 5 calibrated `/review --army` confirmation above. Not yet re-measured on counted held-out suites: the Dec 9 lean single-pass inline `/review` default (0 default subagents, no counted 30-PR held-out confirmation on Opus 5.5 or Gemini 4 Neon), standalone `/review` second-model execution (Dec 5 ran `--no-voice`), and current `/gstack-ship` convergence review-round logic (the Nov 23 panel test and Dec 14 `v1.111.1.0` Stage-0 stop predate current `main`).*

**We delete what loses.** `/investigate` was removed after a controlled eval found no measurable gain, and `/cso` was removed after a plain "audit this repo for security problems" request named more real security advisories in three tries. See the [cut list](docs/cut-skills.md) for the numbers and alternatives, or browse every eval plan and result in [gstack-evals](https://github.com/garrytan/gstack-evals).

## How it works

![64-second rendered storyboard built from real /qa, /review, and /gstack-ship run artifacts on a demo billing app.](docs/images/hero-loop.gif)

*64-second rendered storyboard built from real-run artifacts: `/qa` reproduces and fixes a browser bug, `/review` flags a payout race with a second model, and `/gstack-ship` opens a PR with its check record ([storyboard and source](docs/hero/README.md)).*

![The gstack loop: /office-hours writes a design doc, /autoplan writes the plan and asks for your approval, your agent builds, /review flags blocking bugs, /qa reproduces and fixes bugs, and /gstack-ship opens a PR that shows what was checked. In Claude Code, a guard checks shell commands along the way.](docs/images/gstack-loop.svg)

An illustrative end-to-end session (starting from a new idea; abridged):

```
You:    I want to build a daily briefing app for my calendar.
You:    /office-hours
Claude: I'm going to push back on the framing. What you described is a
        personal chief of staff, not a briefing app.
        [challenges your premises, writes a design doc the next skills read]
You:    /autoplan
        [writes one plan with its trade-offs; asks you once, in plain English]
You:    Approve plan. Build it.
You:    /review
        [AUTO-FIXED] 2 issues. [ASK] Race condition → you approve the fix.
You:    /qa https://staging.myapp.com
        [opens a real browser, reproduces a bug, fixes it, adds a test]
You:    /gstack-ship
        Tests: 42 → 51 (+9 new). PR opened with the tests and review results.
```

## Install

**In [Capy](https://capy.ai):** open a new thread and say:

```text
Install gstack from https://github.com/garrytan/gstack
```

**In [Claude Code](https://docs.anthropic.com/en/docs/claude-code) or Codex CLI:** open your agent and say:

```text
Install gstack from https://github.com/garrytan/gstack
```

Needs [Git](https://git-scm.com/) and [Bun](https://bun.sh/), plus [Node.js](https://nodejs.org/) on Windows (optional [Aside](https://aside.com) browser on macOS). [Install details](docs/install.md) · [Other agents](docs/hosts.md) · [Capy factory](capy/README.md) · [Uninstall](docs/uninstall.md).

<details>
<summary>Manual install, options, and what setup changes</summary>

**For AI agents running `Install gstack from https://github.com/garrytan/gstack`:**
- **Capy:** run `git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git /tmp/gstack-bootstrap && bash /tmp/gstack-bootstrap/capy/bootstrap.sh` (non-interactive; auto-detects Drive, installs `capy/skill/gstack/` without overwriting `preferences.yaml`, writes a safe ask-before-merge `AGENTS.md` loader, and verifies `gstack: ok`).
- **Claude Code:** run `git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git ~/.claude/skills/gstack && cd ~/.claude/skills/gstack && ./setup` (pass `--yes` in non-interactive shells if Bun is missing or below 1.3.3).
- **OpenAI Codex CLI:** run `git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git ~/gstack && cd ~/gstack && ./setup --host codex` (or `~/.claude/skills/gstack/setup --host codex` if already installed for Claude Code), then invoke skills with `$` mentions such as `$review`, `$gstack-ship`, and `$office-hours`.

**Requirements:** [Git](https://git-scm.com/) and [Bun](https://bun.sh/) v1.4.2+ (plus [Node.js](https://nodejs.org/) on Windows). Setup refuses Bun older than 1.3.3 and auto-installs a pinned, checksum-verified build if missing or below 1.3.3 when you pass `--yes`, set `GSTACK_INSTALL_BUN=1`, or confirm its interactive prompt.

**Claude Code (manual shell or plugin):**

```bash
git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git ~/.claude/skills/gstack && cd ~/.claude/skills/gstack && ./setup
```

Or add the [Claude Code plugin](docs/claude-plugin.md) with `/plugin marketplace add garrytan/gstack` and `/plugin install gstack@gstack` (or `/plugin install gstack --marketplace garrytan/gstack` on Claude Code 2.1.275+), then run `/gstack:gstack-setup` inside Claude Code to clone gstack and build its compiled tools.

**OpenAI Codex CLI (full support):**

```bash
git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git ~/gstack && cd ~/gstack && ./setup --host codex
```

Already installed for Claude Code? Run `~/.claude/skills/gstack/setup --host codex` instead. Other agents live in [docs/hosts.md](docs/hosts.md).

**Capy (Software Factory — one-shot bootstrapper):**

```bash
git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git /tmp/gstack-bootstrap && bash /tmp/gstack-bootstrap/capy/bootstrap.sh
```

Auto-detects your Capy Drive (`~/.capy/drive/user-*/`; pass `--scope org` for an org Drive or `--drive <path>` explicitly), installs `capy/skill/gstack/` into `<drive>/skills/gstack/` without overwriting an existing `preferences.yaml`, writes an idempotent starter `AGENTS.md` loader (safe ask-before-merge by default; opt in to autonomous merge-on-green with `--merge-on-green`), and runs `install.sh` to verify `gstack: ok` on the current machine. Full factory guide: [capy/README.md](capy/README.md) · [crew/docs/recommended-harness.md](crew/docs/recommended-harness.md).

**What `./setup` changes on your machine:**
- **Skills linked by default:** links the Core-10 skills (`/office-hours`, `/autoplan`, `/plan-ceo-review`, `/plan-eng-review`, `/review`, `/qa`, `/gstack-ship`, `/careful`, `/freeze`, `/unfreeze`) plus `/gstack-upgrade` into `~/.claude/skills/` and compiles gstack's local tools inside `~/.claude/skills/gstack/`. Add opt-in packs anytime with `~/.claude/skills/gstack/setup --pack <name>` or `--pack full` ([packs](docs/skills.md#default-install-core-10-and-opt-in-packs)).
- **Light footprint:** Core-10 currently loads ~1,819 tokens of passive frontmatter at session start (~1,893 tokens including `/gstack-upgrade`, cutting passive overhead by 78% compared with all 67 shipped top-level skills; per-skill table, updated at each release, in [docs/context-bill.md](docs/context-bill.md)).
- **Hooks registered by default:** adds two hooks to `~/.claude/settings.json` non-interactively — the destructive-command guard (`PreToolUse` on Bash/PowerShell) and session timeline cleanup (`Stop`, fail-open) — plus an interactive prompt in terminals for `/plan-tune`'s three AskUserQuestion hooks (opt in non-interactively with `--plan-tune-hooks` or skip with `--no-plan-tune-hooks`; `--team` also adds a `SessionStart` auto-update hook). Optional hooks stay off by default unless you opt in: `--skill-contracts` (`Stop`, blocks once when a contract skill stops without its required outputs; `gstack-skill-contract check` also works offline), `--skill-routing` (`UserPromptSubmit`), and `--ceo-review-gate`. Turn off any default hook with `--no-destructive-guard` or `--no-timeline-stop-hook` ([hook reference](docs/skill-routing-and-contracts.md)).

If you install the opt-in `browser` pack (`~/.claude/skills/gstack/setup --add-include browse`, or `~/.claude/skills/gstack/setup --pack browser` to set your active pack list), add the browsing rule to your project's `CLAUDE.md`:

```
## gstack
Use /browse from gstack for all web browsing. Never use mcp__claude-in-chrome__* tools.
```

New installs follow `stable`. Team mode, channels, platform notes and hook details live in [docs/install.md](docs/install.md). Uninstall steps live in [docs/uninstall.md](docs/uninstall.md).

</details>

## Start with four skills

**Try it first on a diff you already have:** open a branch with local changes and run `/review` (or `$review` in Codex CLI) without pushing anything; when ready to push and open a PR, run `/gstack-ship` (or `$gstack-ship`). Second-model review runs automatically when the other host's CLI (Codex or Claude Code) is logged in and outside reviews are enabled ([privacy](docs/privacy.md)), falling back to single-model otherwise.

| Skill | What it does |
|-------|--------------|
| `/review` | Start here on an existing diff. Reads your changes for bugs that pass CI and break production, fixes the obvious ones, and asks about the rest. |
| `/gstack-ship` | Merges the base, runs your tests, scans every commit for keys and opens a PR that says how it was tested. A change a revert can't undo also gets the two readers of `/review`. |
| `/qa` | Tests your site, API, CLI, job or webhook. Reproduces bugs, fixes the cause, adds a regression test where it can and re-verifies. |
| `/office-hours` | Start here for a new idea. Pushes back on your framing before you write code and writes a design doc the other skills read. |

Stop there. You'll know if this is for you.

Turn on the opt-in [PR receipt footer](docs/pr-receipt.md) (`~/.claude/skills/gstack/bin/gstack-config set pr_receipt_footer true`, or `./bin/gstack-config set pr_receipt_footer true` from your gstack checkout on other hosts) for a commit-bound check line; opted-in public PRs feed the [weekly public count](docs/pr-receipt.md#public-count).

<details>
<summary>Real PR check record</summary>

![Shipped check record from PR 4923 with commit SHA, tests, and second-model review.](docs/images/pr-receipt.png)

</details>

## The rest of the sprint

`/autoplan`, `/plan-ceo-review`, `/plan-eng-review`, and `/careful` (plus `/freeze` and `/unfreeze`) are installed by default in Core-10. `/plan-design-review`, `/build-check`, `/land-and-deploy`, `/retro`, and `/guard` are **not** installed by default — enable their opt-in packs or add them individually below.

| Skill | Pack | What it does |
|-------|------|--------------|
| `/autoplan` | Core-10 (default) | Writes one plan and brings it to you in one plain-English approval step. One top model from another family reads it once first; you can ask for more. |
| `/plan-ceo-review` | Core-10 (default) | Rethinks the problem and finds the better product inside the request. |
| `/plan-eng-review` | Core-10 (default) | Locks architecture, data flow, edge cases and the test plan before code. |
| `/plan-design-review` | `design` (opt-in) | Rates each design dimension 0 to 10 and edits the plan to get there. |
| `/build-check` | `release` (opt-in) | Runs the repo's typecheck, lint, build and the tests your change needs; fixes and reruns until green, or says why it could not verify. |
| `/careful` | Core-10 (default) | Warns before destructive commands; on by default in Claude Code. `/guard` (`dev-tools`, opt-in) adds an edit lock. |
| `/land-and-deploy` | `release` (opt-in) | Merges the PR, waits for CI and the deploy, and checks production health. |
| `/retro` | `ops` (opt-in) | Weekly retro covering what shipped, streaks, test health and the [weekly digest](docs/weekly/). |

To add the opt-in sprint skills without changing any packs you already saved:

```bash
~/.claude/skills/gstack/setup --add-include plan-design-review,build-check,land-and-deploy,retro,guard
```

Or set your full active opt-in pack list with `--pack` (replaces saved `skill_packs`; include `browser` if you also enabled it above):

```bash
~/.claude/skills/gstack/setup --pack design,release,ops,dev-tools   # or ~/.claude/skills/gstack/setup --pack full for every pack
```

The plan reviews have not shown a measured gain yet, and the tests so far left them little room to show one ([planning-skill results](https://github.com/garrytan/gstack-evals/blob/main/docs/research-journal/notes/2026-11-08-planning-skills-and-early-review-baselines.md) · [earlier checked results](https://github.com/garrytan/gstack-evals#earlier-independently-checked-results)). Use them for the thinking they force.

Design, browser, iOS, memory, Capy factory and maintainer skills are listed by tier in [docs/skills.md](docs/skills.md#skills-by-tier), with a deep dive for each.

## Running parallel crews

In [Capy](https://capy.ai), [`/captain`](crew/docs/captain.md) runs a coordinator thread that directs parallel crews of agent threads and lands verified PRs in batched releases ([setup](crew/docs/recommended-harness.md)). Without Capy, run local Claude Code or Codex CLI worktrees via `crew/bin/gstack-crew` ([Captain without Capy (local worktrees)](docs/captain-without-capy.md)).

- **Audited four-week factory scorecard (Nov 7 – Dec 5, 2026): 4,552 all-org merged PRs across 10–14 active repos, 5 genuine production reverts (0.11%), 1.88h median open-to-merge.** Separating cohorts after hand-reading all 8 revert commits: Capy-linked agent PRs accounted for 3,703 PRs (81.3%) with 1 genuine revert (0.03%), a 1.71h four-week median open-to-merge (1.42h latest week), and $147,832 list-price attributed spend ($30.68 median / $39.92 mean per PR); the 2,629 Capy-linked PRs with a recorded `/gstack-ship` run had 1 genuine revert (0.04%). Caveats: strictly observational internal factory telemetry with no non-gstack control (cannot claim causal lift), reverts measure rolled-back merges rather than bugs fixed forward, and attributed spend excludes Captain coordination threads and standalone eval runs ([four-week factory audit](docs/research/2026-12-four-week-factory-audit.md)).
- **October 2026 measurement on Capy crews: 3.0x the PRs, issues fixed in a median 2.4 days.** Between October 15 and October 28, 2026, after a coordinator thread began directing parallel crews of agent threads on gstack, this repo merged 197 PRs, against 65 in the prior 14 days (October 1–14, 2026); the 52 issues closed by a PR in that window were fixed in a median 2.4 days. Caveats: agents wrote PRs in both windows (57 of 65 before), so this measures a workflow change rather than agents against no agents, and the median PR shrank from 1,292 changed lines to 422, so it is 3x the PRs, not 3x the code ([the full October measurement](capy/README.md)).

<details>
<summary>Real 18-PR release</summary>

![v1.105.3.0 release notes showing 18 verified PRs landed together.](docs/images/merge-train.png)

</details>

## Troubleshooting

Run the doctor: `~/.claude/skills/gstack/bin/gstack-doctor` (on other hosts, `./setup --status` prints its path). It costs nothing and prints the fix for each problem. Every gstack message is explained in [docs/troubleshooting.md](docs/troubleshooting.md); more help is in [docs/install.md](docs/install.md#when-something-is-wrong).

## Privacy

Telemetry is off unless you opt in. The update check and second-model reviews (which send code to Codex or Claude Code under your own login) are on by default; each turns off with one setting ([docs/privacy.md](docs/privacy.md)).

## Docs

[Skills](docs/skills.md) · [Context bill](docs/context-bill.md) · [Cut list](docs/cut-skills.md) · [Install](docs/install.md) · [Other agents](docs/hosts.md) · [PR receipt](docs/pr-receipt.md) · [Weekly digest](docs/weekly/) · [Releases](docs/releases.md) · [Support tiers](docs/support-tiers.md) · [Architecture](ARCHITECTURE.md) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [All docs](docs/README.md)

---

> **We're hiring.** Want to ship real products at AI-coding speed and help harden gstack?
> Come work at YC — [ycombinator.com/software](https://ycombinator.com/software)
> Extremely competitive salary and equity. San Francisco, Dogpatch District.

## License

MIT. Free forever. Go build something.
