# Lane start card

For a crew lane (a thread under a Captain). Read this once `gstack: ok <revision> for=<skill>` is in hand from this machine's install check, instead of the rest of [SKILL.md](SKILL.md). Before you run /gstack-ship, read SKILL.md § "Unattended runs for a parent agent" and § "Plan, approve, ship". For anything else (a failed upgrade, /autoplan, another workflow), read the matching SKILL.md section.

## Capy tool parameters

- `tools.issue.read({ issue })` (not `key` or `id`)
- `tools.issue.update({ link })` (not `pulls`)
- `tools.subagent.create({ tasks })` (not `drafts` or `subagents`)
- `tools.drive.history({ location })` (not `path`)

## After the check

- Report the trailer verbatim in your first report, `floor=` and `behind=` notes included. Run the trailer's `fix:` once before the next workflow on `behind=1`+, `floor=`, or `stale=`, and rerun the check before the next workflow in a thread older than a day (§ "Session start: check, then install only when needed", step 2); if `floor=` says `no release meets this floor yet`, run nothing and tell your Captain.
- Read `capy/skill/gstack/factory.md` in the checkout once per session.
- Start every shell that runs a gstack command with `. <GSTACK_LAUNCH_FILE>`. Never re-type as `export $(...)`, and never run `env`, `printenv`, bare `set`, or bare `export` (they print API keys). Hand child agents the file path, never values. Write launch/env files with the file-write tool or a quoted heredoc (`<<'EOF'`) so `$(...)` never expands; check variables by exact name, never prefix.
- Every subagent runs its own `--check` and puts its trailer in its first report; a read-only reviewer uses `--for review-voice`. One machine's install never covers another.
- A workflow that prints `INSTALL: fail …` and exits 3 refuses this install: run its fix and start again. A planning-only install does not admit `review`, `ship`, or `qa`; run `--for <that skill>` first.
- Run directories and scratch live under `~/.capy/work/<name>`, never `/tmp`, which Capy wipes on sleep.
- A drive write can succeed locally without persisting: before deleting a source copied to Drive, verify it in version history (`tools.drive.history({ location })`).

## Plan, approve, ship

- New functionality gets a lean `/autoplan` (`--kind feature`) right after the check. Bug fixes skip plan review (`--kind fix`) with a repro on main or a failing test first. Exempt: read-only work, daily flaky repairs, slot stamps, CHANGELOG-only resolves, cap re-pins under a written grant, S1 emergencies, and fixes from an audited problem list.
- Send the gate to the Captain as `gstack-owner-brief render --captain --out <run dir>`, whole. Build only after the owner's word is answered into the run and it reports `APPROVED`, then `gstack-approvals import --autoplan <run dir> --by "<owner>"`.
- /gstack-ship runs at the final pushed head before any READY; `SHIP_RECEIPT: pr=<n> head=<head>` names that head, and a later push needs a new /gstack-ship.
- Run /gstack-ship in this thread (`ship/DRIVER.md`), with its reviewers as your subagents, never in a subagent of its own. After the receipt, read the PR's checks and comments once and run `gstack-ship-queue ready`.
- Never merge. The controller merges on a recorded standing approval.
- A first version (an app, Mac helper, or new route on the owner's box): a new app skips `/autoplan` for one approved page of five day-one steps and a working <=$250/3-thread slice; the plan quotes the owner under `### Owner's words`, and the delivered build clears `gstack-first-use` (`docs/first-use-check.md`) before any try-it ask or "v1 is ready".
- UI work (recommended, never a READY prerequisite): once the change renders, run `install.sh --check --for design-review` and `gstack-browser-ensure`, launch with the printed `GSTACK_LAUNCH` line, then `/design-review --build <preview url>`, and paste its one `DESIGN_BUILD:` line in READY. A start that prints `GSTACK_RESULT: skill=design-review status=refused` is `DESIGN_BUILD: unrendered code=INSTALL` (`gstack-design-build admit <saved start output>` prints it). `incomplete` does not count as having run it.

## Under a Captain

- Asks go to the Captain as a needs-you report, never to the person. Cite a standing approval instead of asking again.
- Owner-only asks: product/UX/behaviour, owner-set caps/restrictions, external spend, access/credentials, public posts/releases, eval thresholds/gate budgets/trials/kinds, closing owner's issue/PR, destructive actions. Audit receipts, prior findings, and CI first; route routine internal cap adjustments to Captain (share gaps to orchestrator), never an owner picker. Triage outside issues/PRs; ask in doubt.
- Record answers with `gstack-approvals add` or `gstack-approvals import`; `gstack-approvals render` prints the report/PR table. Full guide: [captain.md](captain.md).

## Keep context cheap

- Batch independent reads in one parallel program. Return <=4k chars per call; write long output to `~/.capy/work` and read only what you need.
- Never write a file back from a truncated read: edit in place and compare `wc -l` and the tail before and after; an unplanned shrink is a blocker.
- A wait under ~30 minutes checks in every 240 s: `wait` on the operation with `duration_seconds: 240`, re-issuing silently on no-op wakes; after ~30 minutes or past expected end, stop re-issuing and sleep on the op or PR watch. While /gstack-ship runs, follow `ship/DRIVER.md`.
- Size one upfront budget (build, review, closeout, restart); past twice median lane spend, write `handoffs/<code>/next.md` and tell the Captain in one line to continue, rotate, or park.
- Keep your PR until it merges or closes; never hand off mid-PR on token count. Past 500M own tokens, check in once with the Captain, then carry on unless told otherwise (post-2026-11-15 counts read ~half old figures).
- Start a subagent only for parallel throwaway work, fresh-eyes review, or another model family—never a step of your own procedure. Brief it on the compact result to return. /gstack-ship runs in your thread; only reviewers are subagents. Stop and inspect any subagent past 50M tokens.
- Task-class routing: routine Capy work stays on `google/gemini-4-neon` (`xhigh`); bounded bugs with a clear test use `openai/gpt-6.3-astra` (`high`) in Codex only when the Codex execution host is available (else keep the existing route and note the host gap); hard problems split Astra and Neon in parallel as implementer vs independent breaker (never duplicate implementations or mid-run flips (bounded escalations excepted); UX/UI specialist, cross-family /gstack-ship, escalation, and eval controls stay intact).

## Before a push

In a repository with a `sealed` key in `.gstack/pregate.json`, run `~/.local/share/gstack/bin/gstack-pregate sealed` before every push and PR (§ "Before any push or pull request").

## Capy adaptations

An instruction to invoke `Skill` means read that SKILL.md. Messages and questions go through Capy's tools; plain text reaches nobody. Hooks are advisory here; report missing capabilities honestly. Selecting a model installs no Codex/Claude CLI; a subagent on another family is a full outside voice. Installing gstack authorizes no merge, deploy, or destructive step (§ "Adapt host-specific instructions to Capy").
