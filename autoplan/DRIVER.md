<!-- AUTO-GENERATED from autoplan/DRIVER.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
# /autoplan driver: run a plan to its approval step from a parent agent

Read this file instead of `autoplan/SKILL.md` when you (a parent agent on any host) drive an unattended /autoplan run through `gstack-autoplan`, which keeps the state. By default no model reviews the plan: you write it in one pass and the run goes straight to the owner's approval step. The commands live in `<root>/bin/`, where `<root>` is the folder that holds this `autoplan/` directory; `gstack-autoplan --help` and the first `next` print `DRIVER: <root>/autoplan/DRIVER.md`.
Run every command with the `GSTACK_LAUNCH` assignments your installer printed: `. <the GSTACK_LAUNCH_FILE it printed>` in the shell that runs the command, never `export $(...)`, `env`, `printenv` or a bare `set` in a tool fence (a bare `export` prints every variable, credentials included). Read printed lines and files, never prose: every workflow command ends with `GSTACK_RESULT: skill=autoplan status=<s> run=<dir>`, and every error line ends with `(<CODE>)`.

## The default run

1. **Write the plan, once.** You think it through yourself: is this the right problem, what already exists, the smallest version that does what was asked, what can fail, which tests prove it, and what people or developers will see. No subagent, no outside model, no second round. It carries `## ELI5` (5 to 10 plain sentences), `## Before → after`, `## Why it matters`, `## What caused this work`, `## Big decisions`, one `## Implementation plan`, one `## Review record`, and these four sections, which the approval step always shows:

```markdown
### Alternatives
<each other way you considered, and why this one>
### Trade-offs
<what this choice costs>
### What can't be undone
<"Nothing: <why>", or what stays done after a revert. A harm if the plan is wrong gets its own line: "- Harm (data lost for good | private data exposed | access widened | outside effect): <what happens>">
### What's still uncertain
<what you do not know yet, or "Nothing: <why>">
```

   A plan that leaves one out is refused before anything is written (`PLAN_DISCLOSURES_MISSING`). **The one exception.** For each thing that would stay done if this plan turned out to be wrong, write its own line under "What can't be undone": `- Harm (<kind>): <what happens>`, where the kind is `data lost for good`, `private data exposed`, `access widened`, `outside effect` (money spent, a message sent, a release or a number published). Judge what happens if the plan is wrong, not whether the code can be reverted. Each new harm line starts one reader, on that harm only. A bug a later fix repairs is not a harm; neither is a file type, a size or a label. With no harm, write `Nothing: <why>`.
2. **`gstack-autoplan next --out <dir> --plan <plan.md>`.** It prints `REVIEW: none` and stops at `status=gate_pending`. Only a named harm prints one `ATTEMPT: … phase=harm voice=native`: dispatch that prompt to one reader, on another model family when you have one, `submit` its result, and the run goes to the gate. When no reader can run, `close --phase harm --deferred "<why>" --by agent:<id>`; the owner then decides whether to go ahead unread. A bug fix needs no plan: `next --kind fix` ends `status=skipped run=-`, and the PR still carries the bug's proof.
3. **Relay the ask.** Send the printed `RELAY: gstack-owner-brief render --captain` output (or that command's, off Capy). It says no model reviewed the plan, or that one reader checked the named harm and nothing else. Never call the plan reviewed.
4. **The gate, unattended.** Never approve it on your own judgment: with no owner reply, the run stops at `status=gate_pending`. Record an owner's reply relayed to you yourself, never handing them the command: `gstack-autoplan answer --out <dir> --gate-rev <n> --reply "<reply>" --by agent:<id> --owner-reply-file <file of their words>`. `--by human` means the owner typed the tokens and needs no words file; without `--by` an unattended run refuses (`ANSWER_BY_REQUIRED`). Nothing is built before that answer.
5. **Changes.** An `APPLY: <id> <title> -> <change>` line is a change the owner accepted: edit the plan, then `revise --incorporates <ids>` applies it and approves with no model reading the edit. The owner asks for something else: edit the plan, `revise --out <dir> --plan <plan v2>`, and relay the new gate. Only a harm nobody read yet starts a reader.
6. **`export`**, then `gstack-artifact validate <dir>/run.json`, then build. `NOT REVIEWED` is the honest state of a default plan: it needs no review row, and none is written.

**First versions** (a `### Day one` section or `--first-version`): the plan quotes the owner under `### Owner's words`, one bullet each, `- <who>, <when>: "<words>" → does it | choice[; size: <n>][; leave out: <reason>] | ruled out <date>: "<ruling>"` (`<date>` cites the one recorded owner reply by its id, its time `YYYY-MM-DD HH:MMZ`, or its day when it was his only reply that day; the ruling stands against a reviewer only when that reply holds it, otherwise the gate asks him, recommending it); the gate letters each quote this version doesn't fully do and every cut, the five day-one rows cite `owner words <n>`, and the delivered build clears `gstack-first-use` from the install link the owner will use, with one real task finished and no local copy standing in, before he is asked to try it ([docs/first-use-check.md](../docs/first-use-check.md)); a brand-new app first proves a working slice for at most $250 and 3 threads before a big multi-thread build. **On any plan**, write something the owner asked for that the plan leaves out as `- Asked for: <what>[; size: <n>][; leave out: <reason>]` under `### What it won't do yet` (or cite `owner words <n>` in the cut): the gate makes it its own lettered choice, recommending the build unless the line gives a reason, and the captain brief refuses a gate that misses one.

## When a person asks for reviewers

`--full` (every phase that applies, native and outside voices), `--ceo-only`, or `--crossfire 1|2|3` on the first `next`. Never add one yourself. A run keeps the mode it started with, and a run an older gstack started keeps its reviewers and finishes the same way.

Order: ceo → design → dx → eng. Design runs only with UI scope, DX only with DX scope, Eng always and last.
Scope flags on the first `next`: `--ui`, `--no-ui`, `--no-dx`, `--developer-tool`, `--agent-primary`, `--docs-only`, `--first-version`. `--developer-tool` and `--agent-primary` only enable DX.
The first `next` prints `SCOPE: ui=… (terms; visual; files) dx=… (detected) docs_only=yes|no (<s>) source=ui:<s>,dx:<s>` (each is `flag`, `marker` or `detected`). Docs-only (`--docs-only`, or every Implementation-plan path is README*, CHANGELOG*, TODOS*, docs/** but not docs/*-policy.md, or other markdown outside a skill dir) runs CEO on the native voice only, then Eng. UI needs a rendered file path (including a named non-test `.ts`/`.js` file that holds a tagged `html`, `css` or `svg` template, such as Lit or htm) or a UI term next to a visual noun in the Implementation plan. To keep flags for later runs on the same plan, add the `SCOPE_PIN:` marker it prints (`<!-- gstack-autoplan-scope: … -->`) as the plan's first line yourself; gstack never writes the plan.

1. `next` prints `CROSSFIRE_PLAN:` (1 seat small reversible, 2 parallel distinct families standard/large narrow with anti-scope-creep, 3 parallel distinct families upfront for irreversible risk regardless of diff size; `--ambition` orthogonal) and one `ATTEMPT: <id> phase=<p> voice=native|outside|seat-2 prompt=<file> result=<file>` per voice. Dispatch the native prompt to a subagent on your model and the outside prompt to another model family (and `seat-2` to a third distinct family when printed) in parallel — never stack a separate Outside Voice pass on top of Crossfire. Each writes `result=`. The first `next` also prints `REVIEW_ESTIMATE:`. **Outside voice, unattended.** A stored `codex_reviews: enabled` is the owner's standing consent to send each phase's review input to the outside model (`next` prints `OUTSIDE_CONSENT: given by codex_reviews=enabled`), so run the outside attempt: the preamble's unattended consent rule does not cover it, and you never close it `--unavailable` over consent or data leaving the machine. The runner itself enforces `disabled` or an unreadable config (`OUTSIDE: <phase> not_run reason=consent_missing`, no outside attempt); an unset `codex_reviews` keeps its existing handling. Run the voice in the foreground, inside this turn: `gstack-outside-voice run ... --timeout-ms 540000` with the tool's own timeout above it (Claude Code Bash `timeout: 600000`), or a subagent you await. Never `run_in_background`, never a monitor, never end the turn to wait for it: an unattended session ends with its turn. When the voice fails, `submit --voice outside --unavailable "<line>"` with the matching line and carry on in the same turn, the native voice still counting: **Auth failure:** If stderr contains "auth", "login", "unauthorized", or "API key": "Codex authentication failed. Run `codex login` to authenticate." **Timeout:** "Codex timed out after 9 minutes and was terminated; this pass produced NO findings." A timed-out pass is MISSING COVERAGE, not a clean bill — say so explicitly rather than continuing as if Codex had reviewed. **Empty response:** "Codex returned no response. Stderr: <paste relevant error>."
2. Submit each seat exactly once (`BOUND:`, `--voice` or `--seat`). All planned seats terminal closes the phase (`PHASE_CLOSED:` + `CROSSFIRE_COVERAGE:`; verified evidence outranks unverified dissent; missing seats warn honestly and never fake consensus).
3. Repeat `next` until `status=gate_pending` (`GATE: gate_rev=<n>`); render it with `gstack-gate render <dir>/gate.json --all` and relay every page with the two cost lines printed under `GATE:`: `GATE_SPEND:` (spent, worst case, cap, headroom, attempts; host-subagent attempts are priced unknown and counted at their reservation, so quote their real figure from the host's cost view) and `GATE_REC_COST:` (the phases `rec` can reopen and the estimate for them, an upper bound; `gate_cost` in `--json`).
   Offer `rec` (every recommendation, plan changes included) as the default. `GATE_WILL_REOPEN_REVIEW: yes` means answering reopens phases with a round left, so relaying now can ask the owner twice: fold the fixes that need no owner into draft 2, run `revise --out <dir> --plan <draft 2>` while the gate is pending, loop `next`, then relay that gate. Relay early (`gstack-owner-brief render --captain --allow-reopen`) only for a real product fork that makes the round throwaway work, or when that revise prints `reopened=none` or nothing needs no owner.
4. Answer the gate as in the default run. `APPLY: <id> <title> -> <change>` lines are accepted plan changes (status `amend_pending`): edit the plan, then `revise` (the printed `NEXT:` names it), or `revise --settle <id>` when the line says no plan edit is needed. Until then `next` refuses with `PLAN_AMEND_PENDING` and `export` will not mark the run complete.
5. `REOPENED: <phases>` means loop `next` again (Eng last). `APPROVED:` means `export` (`DISPATCHES: <n> est_input_tokens=<k>`, relative).
6. Rounds: one by default; a second only for High or Critical findings; cap 2 (`--max-rounds`). A `revise` whose decisions all resolve below High prints `APPLIED: <ids> without re-review (below High)`. At the cap with High open, `ESCALATE: evidence sufficient, decision needed`: relay it, never ask for another round.
7. Carry-forward ([docs/unattended.md#carry-forward](../docs/unattended.md#carry-forward); `--no-carry-forward` on the first `next` opts out): a later gate that asks nothing new takes the owner's words from the gate before it (`CARRIED:`, then `APPROVED:`); a plan edit that only adds plain ELI5 lines carries as K1's `autoplan-regate` no-stop (`NO_STOP:`; before /gstack-ship run `gstack-no-stop import --from <dir>/no-stop.json`); `CARRY: no (<why>)` leaves it for the owner; `CARRY_CHECK:` means one reviewer from another model family reads the printed delta prompt, then `check --out <dir> --attempt <id> --result <file> --model <id>` (or `--unavailable "<reason>"`).

## On Capy

- Always drive `gstack-autoplan`; never hand-adapt `autoplan/SKILL.md`.
- **Auto-escalation preflight:** inside `/autoplan`, run no `audit_models` pass (a default run has no reviewer, and Adaptive Crossfire already covers a run that asked for them); outside `/autoplan`, run `gstack-models classify --paths <planned files>` (plus `--tag`/`--hops <n>`/`--eval-subject`); when `escalate: true`, run only the read-only `audit_models` audit (under 5 USD in `spend_cap_usd`; skip outside providers when `--no-outside` or `codex_reviews: disabled`) and record `build_model_id`/`parallel_slice_model_id`/`review_model_id` (`carbon` audit-only), `cap_usd`, `next_hops` (pass `--hops <next_hops>` on handoff, `max_hops: 2`), and `tag` for post-approval build (opt in: `auto_escalate on`; default `off`).
- In a run that asked for reviewers, every prompt ends with a `GSTACK TRAILER` block: the reviewer runs the `--for review-voice` install on its own machine (no ./setup, no skills; seconds when warm) and starts its reply with the `gstack:` line. Never tell a reviewer that no install is needed; relay each reviewer's line with its result, and treat a missing line as `gstack: fail not-installed`.
- Set `GSTACK_AUTOPLAN_CHECKPOINT_DIR` to the private project-user Drive folder (or opt every run in with `gstack-config set autoplan_checkpoint drive`) so a run survives machine replacement: a generation is published at rest, after each bound voice and after each phase transition; restore with `resume --out <new dir> --from <dir>/<run>`, which never redispatches a bound voice.
- Relay to your Captain (or the person), then `gstack-approvals import --autoplan <dir>` after `answer` (`--stack <b1,b2,...>` for a stack; `capy/skill/gstack/captain.md`).
- **Restrictions and recommended defaults:** Never invent scope, data, or compliance restrictions without a concrete named harm (such as public exposure, unauthorized third-party external send, credential/secret leak, auth/authz/injection/DoS, data loss or destructive/irreversible action, spend, or account-ban risk; vague caution or unconfirmed policy is not harm). Authorized analysis sending the operator's or user's own internal records to already-configured AI model endpoints is not public exposure and never blocks or gates work; still enforce explicit user opt-outs/disable flags, product-code end-user data protection, public commits/posts, unauthorized external sends, credential leaks, destructive actions, and personal-account risks. Any gate option that narrows requested scope or drops data sources must state what it costs in results or coverage and never be the default recommended pick (or placed in a `leave out:` line) unless a concrete named harm is stated right beside that pick (so a bulk `rec`/`do it` approval never adopts silent cuts or invented governance holds).

## Commands

- `gstack-autoplan next --out <dir> --plan <plan.md> [--full] [--base <ref>] [scope flags] [--ambition narrow|standard|ambitious] [--crossfire auto|1|2|3|off] [--light] [--spend-cap <usd>] [--max-rounds <n>] [--estimate-usd <n>] [--scaffold] [--ceo-only]`
  first call: init the run and print SCOPE:, REVIEW: and DRIVER:; the default run goes to the gate, with one ATTEMPT: only for a named harm. --full, --ceo-only and --crossfire 1|2|3 ask for reviewers and print PHASE: and one ATTEMPT: per voice; `next --kind fix` alone (no --out or --plan) plans nothing and ends `status=skipped run=-`; --max-rounds caps review rounds per phase (default 2 unattended); a run with --spend-cap, in any session kind (or any unattended Capy run), reserves 5.00 per voice for each attempt, so the cap binds; --estimate-usd <n> sets that reservation and the run keeps it for later phases; --ceo-only (command line only, never a scope marker) reviews CEO alone and ends `status=reviewed` with `<dir>/ceo-review.md` (`REVIEWED:`): no gate, and the gate verbs refuse it (`CEO_ONLY_NO_GATE`).
- `gstack-autoplan run --out <dir> --plan <plan.md> [--full] --native-model <id> --outside-model <id> --native-runner api --runner api [--max-tokens <n>] [--spend-cap <usd>]`
  hosts without subagents: one command that loops next/submit to the gate. A default run needs no model; a named harm needs --native-model, and a run that asked for reviewers needs both. It calls the models directly (ANTHROPIC_API_KEY, OPENAI_API_KEY); a response cut off at the output limit is reported truncated, so raise --max-tokens (default 16384 for both providers; OpenAI counts reasoning tokens toward it); each api call reserves its priced worst case (a model with no price reserves the per-voice default under a cap), a native call that went out but bound no result settles at its usage, or its full reservation when the usage is unknown, and a failed outside call stays counted at its reservation.
- `gstack-autoplan next --out <dir> [--redispatch <attempt>]`
  later calls: open the next phase or reprint open attempts; never redispatches on its own.
- `gstack-autoplan submit --out <dir> --phase <p> --voice native|outside --record <file.md> --model <id> [--attempt <id>]`
  bind a free-form review record (canonical fence, one findings table or list, or `No findings.`).
- `gstack-autoplan submit ... --record <file.md> --attest "<reason>" --attempt <id>`
  bind a record with no INPUT: line as receipt: attested (a wrong INPUT: always refuses).
- `gstack-autoplan submit --out <dir> --phase <p> --voice native|outside --result <file> --model <id> --attempt <id> [--seat seat-0|seat-1|seat-2] [--usage-usd <n>] [--reconcile <jsonl>]`
  bind a canonical result (the RESULT FORMAT below); `--usage-usd` settles the attempt at what the reviewer actually cost (else it stays priced unknown at its reservation); on the submit that closes the phase, `--reconcile` takes your own pairing of findings both voices raised, one `{"outside_id","native_id","disposition","resolution"}` row each, over the structural one.
- `gstack-autoplan submit --out <dir> --phase <p> --voice outside --unavailable|--failed "<reason>"`
  close the phase native-only when no outside voice can run.
- `gstack-autoplan answer --out <dir> --gate-rev <n> --reply "<reply>" --by human|agent:<id> [--owner-reply <text>|-] [--words-by agent:<id>] [--rec-hash <h>]`
  answer the gate with the reply grammar below; an agent answer stores the owner's words verbatim, and passes --words-by agent:<id> whenever the words are its own (the default is owner).
- `gstack-autoplan recommend --out <dir> --gate-rev <n> --item <id> --option <k> --basis "<why>"`
  change one recommendation before relay; then render and relay again (a `rec` needs the new `--rec-hash`).
- `gstack-autoplan revise --out <dir> --plan <plan v2> --incorporates <decision ids>`
  bind the amended plan. A default run applies it with no re-read; a run with reviewers reopens every phase whose reviewed plan changed, Eng last.
- `gstack-autoplan revise --out <dir> --settle <decision id|d4> | --withdraw <decision id>`
  --settle discharges a packaging or ordering change with no plan edit and reopens nothing; --withdraw drops a pending amendment instead of applying it.
- `gstack-autoplan close --out <dir> --phase <p> --deferred "<reason>" --by human|agent:<id>`
  close a phase accepted-with-findings: its open findings go to tasks.jsonl, and Critical, urgent or user-challenge findings become gate items; also the recovery from `STOP: reason=budget_exhausted`.
- `gstack-autoplan budget --out <dir> [--spend-cap <usd>] [--max-rounds <n>] --by human|agent:<id>`
  the owner's journaled cap raise; after a budget stop, `resume` continues the run.
- `gstack-autoplan export --out <dir>`
  write the artifact set; then `gstack-artifact validate <dir>/run.json`.
- `gstack-autoplan export --out <dir> --public <pub>`
  a machine-path-free copy to commit or share (recorded roots rewritten, plan.md code kept, provenance digests) without the owner's own words (every owner_reply the run recorded, carried words and a human's deferral reason dropped, quotes and gstack's renderings of them redacted; refused when one sits in plan.md code); the private run is not touched; then `gstack-artifact validate --public <pub> --private <dir>/run.json` on this machine.
- `gstack-autoplan classify --plan <plan.md> [--full] [--base <ref>] [--ambition narrow|standard|ambitious] [--crossfire auto|1|2|3|off] [--json]`
  say what `next` would start, without creating a run directory: no reviewer, one harm reader, or with --full the Adaptive Crossfire seats (size/risk, ambition, signals).
- `gstack-autoplan status|resume --out <dir>`
  read the manifest (PENDING: lines name open attempts); take ownership after a crash (EXECUTION_UNKNOWN lists unfinished attempts).
- `gstack-autoplan resume --out <new dir> --from <checkpoint>`
  restore the newest valid checkpoint generation (GSTACK_AUTOPLAN_CHECKPOINT_DIR) into an empty directory and take ownership; `checkpoints --from <dir>` lists them.

## Reviewer result format

Every prompt ends with this contract; `submit --result` enforces it, `submit --record` accepts the looser shapes above.

RESULT FORMAT (required by gstack-autoplan; the parent binds your file by this contract):
1. The first line of your result is exactly: INPUT: <phase> <snapshot sha256>
2. Write the complete review as prose, then END with one fenced block of canonical findings, one JSON object per line:
```gstack-findings
{"id":"F1","severity":"High","title":"<one line>","file":"<path or omit>","line":12,"fix":"<the fix>"}
```
   severity is Critical | High | Medium | Low | Informational. Any finding that recommends changing the plan's scope, cost or direction adds "changes": "scope" | "cost" | "direction", or "packaging" | "ordering" when only its delivery packaging or build order changes, with no Implementation-plan edit; that holds at any severity. Only the owner's own words are the plan's direction: add "user_challenge": true and "owner_quote": <n> only when the change goes against bullet n (from 1) of the plan's "Owner's words" section. Scope, order or features the planning agent wrote are proposals, so a change to them is an ordinary finding with "changes" and no user_challenge. Check every "What it won't do yet" cut and every "does it" line against each quoted owner bullet and any owner answer under DECIDED AT THE GATE: a cut or line that does less than bullet n asked is a finding with "narrows_quote": <n> and "changes": "scope" (no user_challenge), even when the two share no words. A plan with no "Owner's words" section: add "user_challenge": true (no owner_quote) when you recommend changing its stated direction. Naming and other reversible choices are ordinary findings with no "changes". Add "urgent": true and "suggested_owner": "<who>" for a security or data-loss finding this plan does not own. Never invent scope, data, or compliance restrictions without a concrete named harm (such as public data exposure, unauthorized third-party external send, credential/secret leak, auth/authz/injection/DoS, data loss or irreversible/destructive change, spend, or account-ban risk); authorized analysis sending the operator's or user's own internal records to already-configured AI model endpoints is not public exposure and never blocks work (still flag explicit opt-outs/disable flags or product code routing end-user personal data to unauthorized third parties). When evaluating whether an existing working capability needs a rewrite/refactor and verification shows it passes its contract and tests with zero demonstrated failure, zero source edits (a strict no-op) is a complete outcome — do not put speculative defensive hardening or extra tests on untouched working modules into the gstack-findings fence (mention genuinely valuable optional hardening in prose only and emit an empty fence when nothing is broken; when verification demonstrates a real bug, failing test, or violated contract, file the defect, root cause, and focused regression test in the fence). An empty fence means no findings; a missing fence is refused.
3. Write the whole result to this file: <result file>

## Gate replies

A reply binds to the `gate_rev` you read (`--gate-rev`). Bare `yes`/`no` is unparsed, never guessed.

- `rec`: every item takes its recommendation, plan changes included (each prints APPLY:); `all` and `do it` are aliases.
- `as-is`: keep every direction; no plan change.
- `d3b uc1a`: one <id><option> token per item you set; unanswered auto items take their default (a finding item keeps the plan as written; `p1b` applies it).
- `rec except d3b`: recommendations, with the listed overrides.

## Run directory

Runner state: `run.json`, `attempts.jsonl`, `run.lock`, `spend.json`, `plan-active.md`, `restore.md`, `plan-source.md`. Reviewer files: `<phase>-native-prompt.md`, `<phase>-outside-prompt.md`, `<phase>-<voice>.<attempt>.md` (the reviewer writes it), its sealed `<phase>-<voice>.<attempt>.bound.md` (what submit bound), `<phase>-consensus.{json,md}`, `gate.json`, `decisions.jsonl`. `export` writes `plan.md`, `review-record.md`, `findings.jsonl`, `tasks.jsonl`, `timing.json` and rehashes `run.json`; `gstack-artifact validate <dir>/run.json` is the completion check. Copy the whole directory, never single files.

## Result codes

- `RUN_NOT_INITIALIZED`: start with `gstack-autoplan next --plan <file> --out <dir>` (the first call initializes the run)
- `PLAN_SECTIONS_INVALID`: add the missing heading, or rerun the first `gstack-autoplan next` with --scaffold to review a scaffolded copy (your plan file is never edited); duplicate, reversed or empty sections are fixed by hand
- `PLAN_DISCLOSURES_MISSING`: write the section the error names in the plan (a harm line reads "- Harm (<kind>): <what happens>"), then run the same command again
- `RUN_LOCKED`: wait for it to exit, or if its pid is gone run `gstack-autoplan resume --out <dir>` to take ownership
- `EXECUTION_UNKNOWN`: submit the result file if the reviewer finished (`gstack-autoplan submit ... --attempt <id>`), or redispatch explicitly with `gstack-autoplan next --redispatch <id>`; nothing is redispatched automatically
- `SPEND_CAP_EXCEEDED`: raise `--spend-cap`, settle or release unsettled attempts, or stop; unknown charges count as their reservation
- `PHASE_NOT_AWAITING`: run `gstack-autoplan status --out <dir>` and submit for the attempt `next` printed
- `ATTEMPT_MISMATCH`: pass the attempt id `next` printed for this voice; a result is bound exactly once
- `RESULT_RECEIPT_MISSING`: the reviewer must read the prompt file through EOF and begin its result with the INPUT line the prompt names; a result for another snapshot is refused
- `RESULT_FINDINGS_MISSING`: end the review with one ```gstack-findings fence, one JSON object per line with at least severity and title; `[]` rows are not findings, an empty fence means no findings
- `MODEL_FAMILY_CONFLICT`: pass `--model <id>` of a different family (anthropic, openai, google, xai, deepseek, qwen, zai, moonshot, meta, mistral); a same-family result is not an outside voice
- `CONSENSUS_MISSING`: resume the run so the phase closes through reconciliation; the Eng prompt is never sent without every prior phase summary
- `GATE_REV_STALE`: render the current gate list, read it, and reply with its gate_rev
- `GATE_REPLY_UNPARSED`: reply with `rec`, `as-is`, `<id><option>` tokens (for example `d3b uc1a`), or `rec except <tokens>`; bare yes/no is ambiguous
- `GATE_REC_STALE`: render the gate again (`gstack-gate render <dir>/gate.json --all`), relay it, and answer with the printed `--rec-hash`
- `OWNER_REPLY_REQUIRED`: pass the owner's words exactly with `--owner-reply "<text>"`, `--owner-reply -` (stdin) or `--owner-reply-file <path>`
- `GATE_OWNER_REPLY_MISMATCH`: relay exactly what the owner chose (or their reply itself, e.g. `--reply rec`); ask the owner when their words and the tokens disagree
- `PLAN_AMEND_PENDING`: edit the plan, then `gstack-autoplan revise --out <dir> --plan <file> --incorporates <decision id,...>`; settle a packaging or ordering change with `gstack-autoplan revise --out <dir> --settle <id>`; or drop one with `gstack-autoplan revise --out <dir> --withdraw <decision id>`
- `AMENDMENT_NOT_SETTLEABLE`: edit the plan, then `gstack-autoplan revise --out <dir> --plan <file> --incorporates <decision id>` (add `--settle <id>` to settle packaging/ordering changes in the same call); settle alone only on the plan the run already reviews
- `CHECKPOINT_INVALID`: run `gstack-autoplan checkpoints --from <dir>` to see each generation's hash status and restore an intact one; nothing was written to --out
- `GSTACK_VERSION_CHANGED`: nothing to do for an older run (journaled forward migrations ran); a run written by a newer gstack needs that gstack: upgrade with bin/gstack-upgrade

## Coordinator contract (inherited by every lane)

Merge conditions. A lane's PR merges only when: the required gate lanes are green on the stamped tree or the tree receipt says `gate-reuse: eligible`; `gstack-lane-check` reports `clear` for its planned files against every other open lane; the PR body carries the `gstack-ship-receipt` block in its Agent notes section; and the coordinator, not the lane, says merge. A lane never merges, rebases another lane, or force-pushes.

Behavior-change notices. Every user-visible behavior change outside the plan's own items is listed in the PR body under `## Behavior changes` with the file, the old behavior and the new one, before the review starts. An omitted change found in review is a CRITICAL finding, whatever its size.

Spend caps. Each lane runs under the `--spend-cap` the coordinator names; a lane that reaches it stops `incomplete` (`STOP: reason=budget_exhausted`) and reports spent, reserved and unknown charges. Paid evals are never retried to change a verdict; a rerun needs a named repair. Host-subagent spend is reported as `unknown`, never zero.

Before done. A lane pushes a WIP commit to its branch after each step and gates a pushed SHA. It is done only when `gstack-pregate run --allow-repo-commands` passes; `requires-remote` needs `--stage tests --remote --spend-cap <cap>`. Where `.gstack/pregate.json` has a `sealed` key, it runs `gstack-pregate sealed` before any push or PR creation; a refusal stops the push.

Handoff format. A lane reports in this order, identifiers first: PR URL (or `no PR` with branch and SHA), `GSTACK_RESULT` line, the `gstack: ok|fail <rev>` line, the `PREGATE:` line, gate summary (lanes passed/failed/skipped), behavior changes (or `none`), spend (spent/reserved/unknown), then what it could not verify. Full thread ids (`jam_…`), never short codes, in every cross-thread message. Prose after the identifiers may be truncated; nothing before them may be.

Decision trail. A lane keeps `<run dir>/decisions.tsv` through `gstack-decision-trail <file> <phase> <decision> <why> <evidence> <result>` (one row per fork, unit, revert or blocker; evidence a pointer that resolves) and opens it with `gstack-decision-trail start <file> <run id>` when another run wrote it first. Before done it audits the trail against the transcript, superseding a wrong row with a new one rather than editing it, and ends its report with an `Attention` section (the flags for the owner, or `No flags`). The full rule is [docs/unattended.md](../docs/unattended.md#the-decision-trail).
