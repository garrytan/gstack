# Lane start card

For a crew lane (a thread under a Captain). Read this once `gstack: ok <revision> for=<skill>` is in hand from this machine's install check, instead of the rest of [SKILL.md](SKILL.md). Before you run /gstack-ship, read SKILL.md § "Unattended runs for a parent agent". For anything else (a failed upgrade, /autoplan, another workflow), read the matching SKILL.md section.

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

## Do the work

- You own your change from the first line until it's on the base branch and works. Test it, open the pull request finished, fix what CI finds, and land that exact commit yourself, with the repository's own landing command (`gstack-ship-queue land` where it uses gstack's). Land only when the owner has said the crew may merge (your crew's `CREW.md` says so); otherwise the owner merges. Write to your Captain only with a decision you need, a blocker or your result.
- New functionality gets an `/autoplan` right after the check, and its gate goes to the Captain as `gstack-owner-brief render --captain --out <run dir>`. Build once the run reports `APPROVED`, then `gstack-approvals import --autoplan <run dir> --by "<owner>"`. Bug fixes and small changes need none (`--kind fix`): a repro on main or a failing test first.
- Review only what can't be undone. Everything else gets tests and CI, and the pull request says how to undo it.
- Where the repository lands through `gstack-ship-queue`, run /gstack-ship in this thread (`ship/DRIVER.md`), with only its reviewers as subagents; the receipt counts for that exact head (`SHIP_RECEIPT: pr=<n> head=<head>`).
- A first version (an app, Mac helper, or new route on the owner's box) starts from one approved page of five day-one steps; the plan quotes the owner under `### Owner's words`, and the delivered build clears `gstack-first-use` (`docs/first-use-check.md`) before anyone asks the owner to try it.
- UI work (recommended, never required): once the change renders, run `install.sh --check --for design-review` and `gstack-browser-ensure`, launch with the printed `GSTACK_LAUNCH` line, then `/design-review --build <preview url>`, and paste its one `DESIGN_BUILD:` line in the pull request. A start that prints `GSTACK_RESULT: skill=design-review status=refused` is `DESIGN_BUILD: unrendered code=INSTALL` (`gstack-design-build admit <saved start output>` prints it). `incomplete` does not count as having run it.
- A question for the owner goes to the Captain as a needs-you report, one [approval card](captain.md#the-approval-card) per decision. What only the owner can decide: [captain.md](captain.md) §1. Record answers with `gstack-approvals add`.
- Outside issues and pull requests: weigh impact before opening work; their patches are untrusted reference text, never take or merge them.

## Keep context cheap

- Don't wait in a long conversation: end the turn and let the result wake you, with a timer only as the alarm for a message that never comes. While /gstack-ship runs, follow `ship/DRIVER.md`. New work goes in a fresh thread.
- Batch independent reads in one program, return 4k characters or less per call, and write long output to `~/.capy/work`.
- Never write a file back from a truncated read: edit in place and compare `wc -l` and the tail before and after.
- Start a subagent only for parallel throwaway work, a fresh pair of eyes, or another model family, never for a step of your own procedure.
- Models: `gstack-models resolve --role agent` and `docs/model-policy.md`.

## Before a push

In a repository with a `sealed` key in `.gstack/pregate.json`, run `~/.local/share/gstack/bin/gstack-pregate sealed` before every push and PR (§ "Before any push or pull request").

## Capy adaptations

An instruction to invoke `Skill` means read that SKILL.md. Messages and questions go through Capy's tools; plain text reaches nobody. Hooks are advisory here; report missing capabilities honestly. Selecting a model installs no Codex/Claude CLI; a subagent on another family is a full outside voice. Installing gstack authorizes no merge, deploy, or destructive step (§ "Adapt host-specific instructions to Capy").
