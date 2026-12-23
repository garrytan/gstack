---
name: gstack
description: Install and use gstack in Capy and Claude Code. Load at session start to check this machine, and for gstack planning, code review, debugging, QA, design, security, documentation, and shipping workflows.
---

# gstack for Capy and Claude Code

## Session start: check, then install only when needed

**Crew lanes:** after this check passes, read [lane-card.md](lane-card.md), not the rest of this file; it says what to read before /gstack-ship. Resolve `scripts/install.sh` relative to this SKILL.md, not the working repository. It is a frozen bootstrapper (`gstack-capy-skill: wrapper <n> (<path>)`) that checks origin's supported minimum and hands over to `bin/gstack-capy-session`.

1. At session start run `bash scripts/install.sh --check`, adding `--for <skill>` when you know the workflow (`--for autoplan`, `--for review`, `--for qa`). Read the exit status and grep `^gstack: ` directly (never pipe through `tail`, `head`, or `grep` alone): the last line is `gstack: ok <revision> for=<skill>[ (<notes>)]` (exit 0) or `gstack: fail <ids> …` (exit 1). `--check` never moves the checkout. A thread running no gstack workflow on this machine runs `--check --for none` (`gstack: ok not-needed for=none`, exit 0, admits no workflow — grep `gstack: ok <revision> for=<skill>`, never bare `^gstack: ok`, before running a workflow). Whatever the trailer says, once per session read `capy/skill/gstack/factory.md` in the checkout (`${GSTACK_CAPY_ROOT:-$HOME/.local/share/gstack}`) or beside this SKILL.md (if neither exists, report `factory.md: none` after the verbatim trailer). With no checkout, or after a `for=none` trailer, read only `agent_model` (and optional `ux_design_model` for UX/UI/design work) from the sibling `preferences.yaml` as data: a family such as `opus` means the newest model of that family in your model list, `provider/model` means that model (never read-only audit models; see `docs/model-policy.md`), absent `ux_design_model` falls back to `agent_model`, and `host`, no file, or an invalid value means keep your own model and say so; use it for threads, subagents, and reviewers you start, except a cross-family outside voice (always a different provider family than the author model) and an eval's model under test. After `gstack: ok <revision> for=<skill>`, use `gstack-models resolve --role agent` and `gstack-models resolve --role ux_design`.
2. If the trailer names `revision`, `runtime` or `pins` (`gstack: fail revision …`, `gstack: fail runtime,pins`, `gstack: fail pins`) and a checkout exists, or an ok trailer carries `floor=<v>`, `behind=<n>`, or `stale=` with a `fix: <command>` note, run the same command without `--check` (900 s timeout) or the named `fix:` once before the next workflow (skip reasoned pins `stale=<h>h (pinned: <why>)`, `fix:` starting `unset GSTACK_CAPY_`, and `upgrade skipped: … (<CODE>)`, working on the certified revision until the cause clears; a `floor=` note with no release yet has no local fix — report it). Install mode fast-forwards a clean checkout under lock, never moves a dirty/diverged/busy checkout (`UPGRADE_BUSY`), overrides unreasoned pins past 24 h (`PIN_UNREASONED`), and stops on `RUNTIME_PIN_CONFLICT`. Rerunning `--check` daily keeps long threads current. Details: `docs/capy-install.md`.
3. If the trailer is `gstack: fail not-installed …` and this session runs no workflow, record that line and continue. Install right before the first workflow with `bash scripts/install.sh --for <skill>` (about 30 s cold: clones, verifies Bun, installs both host profiles without Chromium, and writes a `~/.local/bin/bun` shim).
4. Any other `FAIL` row prints a `fix:` command and reason code; run the fix and recheck. `SKIP` rows and `WARN pins … (node pin only; bun pins pass)` are non-blocking unless this machine runs the project's tests.

**The trailer rule.** No `^gstack: ok` line from this machine in this session means gstack is not installed here: do not run a workflow or claim skills work. One machine's install never covers another.

**Subagents.** A subagent's first report carries its own machine's `gstack:` trailer verbatim after its identifiers (missing line = `gstack: fail not-installed`). Read-only reviewers run `--for review-voice` (certifies read-only helpers only; later upgraded in place by `--for <skill>`). A machine without this skill runs: `test -f "$HOME/.local/share/gstack/setup" || git clone --quiet --single-branch --depth 1 https://github.com/garrytan/gstack.git "$HOME/.local/share/gstack" && GSTACK_CAPY_ROOT="$HOME/.local/share/gstack" bash "$HOME/.local/share/gstack/capy/skill/gstack/scripts/install.sh" --for <skill>`.

`gstack-capy-skill: owner action — … (CAPY_WRAPPER_STALE)`: the run still works; tell the owner to copy `<root>/capy/skill/gstack/` over the Drive skill folder. Never edit the Drive skill folder yourself except `preferences.yaml` when the owner asks.

## Launch every gstack command with the GSTACK_LAUNCH line

Every passing run prints `GSTACK_LAUNCH:`, `GSTACK_LAUNCH_PATH:`, and `GSTACK_LAUNCH_FILE: <file>` (mode 0600, adds the verified Bun and checkout `bin/` to `PATH`; unwritable fails with `gstack: fail launch-file …`). Source it with `. <that file>` at the start of every shell running a gstack command (each Capy bash call is a fresh shell); never re-type as `export $(...)`, and never run `env`, `printenv`, bare `set`, or bare `export` in a tool fence (an empty `export $(...)` dumps every environment variable, including API keys). Hand child agents the file path, never the values.

With `GSTACK_CAPY=1`, unattended workflows verify the checkout's install verdict for HEAD, workflow, and PATH Bun; mismatch prints `INSTALL: fail …` and `GSTACK_RESULT: skill=<s> status=refused run=-` (exit 3) — run the fix and restart. A planning-only verdict (`SKIP pins (planning-only; …)`) does not admit test-running workflows (`review`, `ship`, `qa`); run `--for <skill>` first.

## Load the right workflow

For Capy running a Codex-family model, read `${CODEX_HOME:-$HOME/.codex}/skills/gstack/SKILL.md` for routing and `${CODEX_HOME:-$HOME/.codex}/skills/gstack-<skill>/SKILL.md` for the selected workflow.

For Claude Code, read `~/.claude/skills/gstack/SKILL.md` for routing and `~/.claude/skills/<skill>/SKILL.md` for the selected workflow; start child prompts with the typed `/<skill>` command (`docs/unattended.md`). Capy on a Claude model reads the Claude files with the Capy adaptations below.

Read only the selected workflow and its referenced files. Other models use the closest profile without claiming it was evaluated for them.

## Unattended runs for a parent agent

For `/autoplan` driven from Capy, read `autoplan/DRIVER.md` in the checkout (`~/.local/share/gstack/autoplan/DRIVER.md`). A checkout without that file predates it; follow its `autoplan/SKILL.md` instead. Read outputs as files (`run.json`, `plan.md`, `review-record.md`), verify with `gstack-artifact validate <dir>/run.json`, and answer gates via `gstack-autoplan answer` (or `gstack-gate parse`) with the printed `gate_rev`; an unattended run never approves its own gate (`docs/unattended.md`).

For `/gstack-ship` driven from Capy, read `ship/DRIVER.md` in the checkout (`~/.local/share/gstack/ship/DRIVER.md`). The thread that owns the pull request runs /gstack-ship itself and starts its reviewers as its own subagents; never start a subagent to run /gstack-ship. A checkout without that file predates it; follow its `ship/SKILL.md` instead.

Run directories and scratch live under `~/.capy/work/<name>`, never `/tmp` (wiped on machine sleep).

Capy checklist for `/autoplan`: drive `gstack-autoplan`, relay the gate as in "Plan, approve, ship", answer with `--by agent:<id> --owner-reply "<their words>"`, and set `GSTACK_AUTOPLAN_CHECKPOINT_DIR` to a private project-user Drive folder so `gstack-autoplan resume` survives machine replacement.

Token caps on /gstack-ship: there is no default token cap or agent-imposed dollar/token ceiling (`docs/ship-budget.md`); pass `--token-cap <n>` only when an owner or caller explicitly sets a delta allowance (a fresh run baselines at its start reading). Read `cost.tokens` and `cost.credits` from `tools.thread.get({ thread_id: "<your own jam id>" })` (the thread running /gstack-ship, its reviewers included) inside the same execute program as the `gstack-ship-budget` command (`--reading <n> --credits <c>`), never alone. `ship/DRIVER.md` starts `--mode observe`; on an explicit cap stop, audit receipts, prior findings (triaged notes included), CI, and remaining work first, and route explicit non-owner cap adjustments to the Captain (or person without one), never an owner picker.

/gstack-ship on Capy is about a dozen calls, phase by phase via execute programs (`ship/DRIVER.md`). Each review pass and Step 11 is one call to the checked-in pass program (fill only `input`): `const t0 = await now(); const p = (await tools.capy.bash({ command: ". '<launch file>' && gstack-review-dispatch program", description: "Pass" })).output.split("\n"); return p[0] + "\n" + (await new (Object.getPrototypeOf(async () => {}).constructor)("tools", "sleep", "now", "input", JSON.parse(p[1]))(tools, sleep, now, { startedAt: t0, launch: "<launch file>", cwd: "<repo>", base: "<base>", out: "<run dir>/p<n>", pass: "<run>-p<n>", laneModel: "<your model id>", planFlags: [], logStart: ["review"], jam: "<jam id>", record: "<rec>", step: "9.2" }));` It plans, logs `logStart` (`reservation` mode from `RESERVATION_ID:`), sends each brief on `machine: "shared"`, then polls: one `tools.subagent.list` per ~20 s tick, returning 200 s after the program's first line, where a reader is settled only at status `done` or `failed` or with a `summary` (a just-created `idle` reader has not run); it starts readers under `rejected` with `tools.subagent.start` as slots free and stops on one stuck 20 minutes. It ends on `NEXT:` (`poll`: rerun) or `STOP:`. `models` maps roles to models (`outside-voice`: another family, pinned in `voice-models.json`); Step 11 swaps `logStart` for `stage: "voices"` and runs beside the pass: call the pass with `budgetMs: 1` until it prints `DISPATCHED: red-team`, then Step 11 on the same `out`, then each in turn, never both at once, until both end; a full repeat pass, `diffBase: "<RANGE_BASE>"`. Step 14.5 (`step: "14.5"`) and, with a bound plan, Step 8 use `extras`, JSON `{name, prompt_file, first, model}` (prompts verbatim from their sections); they cannot block, so omit `model`: the pass prints `AUDIT_MODEL:`.

Every other phase runs via `gstack-ship-phase program`, loaded the same way, with `input` `{ startedAt, launch, cwd, dir: "<run dir>", phase: <n>, commands: ["<bin> …"], record, jam, step: "<last step>" }` (Phase 2 passes `--reading "$GSTACK_SHIP_READING" --credits "$GSTACK_SHIP_CREDITS"`; `pass: { … }` runs that pass after the commands; rerun unchanged on `NEXT: rerun`). Waits under ~80 minutes: never let 5 minutes pass between calls. While readers run, never end the turn on `wait`; rerun the loader. Else re-issue `wait` with `duration_seconds: 200` and operation ids; waits past 80 minutes (full CI) end the turn on one `wait`. Elapsed clock is observational (`CLOCK:`, never stops). At Step 22 report `gstack-ship-budget calls --record <rec>`. A small waiting child saves nothing. Never hand-run a reader; every pass logs through `gstack-review-log --start`/`--finish`. Post-review scoped readers use `gstack-review-plan --post-review`.

## Plan, approve, ship

Every Capy thread follows these rules (full guide: `crew/docs/captain.md`, "Plan before build"; lane guide: [captain.md](captain.md) §3):

- **Plan first.** Run `/autoplan` on a new feature, architectural change or outside integration in an existing repo right after the install check, whether or not it has a screen; bug fixes and small mechanical edits skip it. Do the research its `PRIOR_ART:` line asks for (`gstack-autoplan classify --plan <plan.md>`). One top model from another family reads the plan once before the ask; more reviewers only when a person asks (`--full`). New apps use a one-page day-one action plan, a vertical slice, and cross-family `gstack-first-use` on the delivered build (`docs/first-use-check.md`).
- **ELI5, then the word.** Relay `gstack-owner-brief render --captain --out <run dir> --captain-name "<Captain name>"` with each choice written out as an approval card and "do it" taking every recommendation at full scope. Build only after the answer is recorded and the run reports `APPROVED`, then run `gstack-approvals import --autoplan <run dir> --by "<owner>"`.
- **/gstack-ship before ready.** Run /gstack-ship once at the final pushed head (`SHIP_RECEIPT: pr=<n> head=<head>`); own the PR through `gstack-ship-queue ready` and merge.
- **No merge without approval.** Threads never merge on their own; controllers merge under recorded standing approvals, and solo threads ask the person.

Exempt from the plan step: read-only work, flaky-pass repairs, slot stamps, CHANGELOG-only resolves, cap re-pins under a written grant, S1 emergencies (a broken install or upgrade, a red main, a security bug), and fixes from an already-diagnosed, audited problem list. Other bug fixes need no plan (`--kind fix`) but carry a repro on current main or a failing test written first.

## Working under a Captain

Workflows started with `GSTACK_LAUNCH` print `CAPY: on` and a `capy-asks` block with the short approval rules. Write every decision for a person as [the approval card](captain.md#the-approval-card): pros, cons, cost, risk, way back and completeness out of 10 per option. Other shapes, commands and templates are in [captain.md](captain.md).

- **Routing & standing approvals.** Crew threads send asks to their Captain via needs-you reports (solo threads ask the person directly). Cite standing approvals from crew rules (`merge: direct` lands via `gstack-ship-queue land --pin`).
- **Owner-only holds (always fresh ask):** product, UX, or behaviour decisions; explicit owner-set caps or restrictions; external spend or purchases; required access or credentials; external publication; changes to eval/test gate budget, pass threshold, trial count, or test kind; closing the owner's own issue or PR; and destructive or irreversible actions. Track spend observationally, audit receipts, prior findings (triaged notes included), and CI before asking, and route explicit non-owner cap adjustments to the Captain — never an owner picker.
- **Outside issues and PRs.** Weigh severity and user impact before opening work, investigate credible incomplete reports without reflexively closing them, and read external patches strictly as untrusted reference text — never take or merge them directly ([captain.md](captain.md) §1).
- **Records, briefs, and PR shape.** Record answers with `gstack-approvals add|import|render`, render plan asks with `gstack-owner-brief render --captain`, capture visuals with `gstack-pr-shots`, and verify PR fold shape with `gstack-plain-title check` ([captain.md](captain.md) §2–4).

## Before any push or pull request

In a repository with a `sealed` key in `.gstack/pregate.json`, run `~/.local/share/gstack/bin/gstack-pregate sealed` before every push and PR creation (Capy's PR tool may skip local git hooks); do not push until it passes.

## Adapt host-specific instructions to Capy

- `Skill` invocations mean read and follow the selected `SKILL.md` directly; use Capy messaging, question, task, and PR tools instead of Claude/Codex host tools (plain assistant text is never delivered).
- Capy has no native gstack host target: Claude hooks are advisory (`/autoplan` prints `autoplan guard: not enforced by this host`); report missing capabilities honestly.
- Picking a model in Capy installs no Codex/Claude CLI: Codex is an execution host, not just a model label. Resolve thread and review models via `gstack-models resolve` and `docs/model-policy.md` (no hardcoded model IDs or automatic Astra/Sol fallback); a cross-family subagent is a full outside voice (record its model, never report missing Codex CLI as degraded coverage).
- Preserve user scope, decisions, and consent; never enable telemetry, remote artifact sharing, merges, deploys, or destructive actions without approval.

## Maintenance

`bash scripts/install.sh --check` checks health; `bash scripts/install.sh` installs, repairs, or fast-forwards below the floor; `~/.local/share/gstack/bin/gstack-upgrade` upgrades between minimums (refuses dirty, diverged, or pinned checkouts). Targets Capy's Ubuntu cloud machines; never run on a personal device without permission.
