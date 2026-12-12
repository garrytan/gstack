# Check a first version before its owner tries it

When an agent builds the first version of something for a person, every review can pass and the first thing the owner tries can still be broken, or do less than they asked. Early builds often fail on the very first step a reviewer tries when nobody walked through the exact try-it steps on the delivered build first. Three things close that gap.

1. **The plan and the try-it message start from the owner's own words.** A first version's plan quotes each message from the owner that states the job, with its time, and gives each one a line: it does it, it leaves it as a lettered choice, or it follows the owner's own ruling against it. Nothing their words asked for sits under "What it won't do yet": on any plan, first version or not, something they asked for that the plan leaves out is its own lettered choice, with a recommendation and what building it costs. The five things they'll do on day one cite those quotes.
2. **A brand-new app proves a small working slice first.** Before a new app fans out into a big build across many threads, one slice of it works end to end for at most $250 and at most 3 threads: the owner's most-used day-one action, on the build they will actually get. Only then does the rest start.
3. **An agent runs the exact try-it steps on the delivered build first.** Before a build reaches its owner as "ready to try", a fresh agent from a **different model family** than the one that built it follows the exact message you're about to send, step by step, on the exact build they will get, starting from the install or invite link they will use, and finishes one real task with it start to finish. It records a verdict and one line per step. A local copy never stands in: a link, step or target that points at the machine running the check (localhost, 127.0.0.1) is refused. Only when nothing is broken, wrong or asks the owner for something an agent could look up does `gstack-first-use` print the message.

It gates two things: the message that asks the owner to try a build, and any "v1 is ready" report. It does not gate `/gstack-ship`: code review and the first-use check answer different questions. Any report of a passing test on a build the owner doesn't hold yet also names the build they do hold and its known defects.

## The owner's words and the day-one table

A plan is a first version when it has a `Day one` section or the run passes `--first-version` (on `gstack-autoplan next` or in the plan's scope marker). Both kinds of plan use the same two sections: the plan `/autoplan` puts on its approval page, and the one-page list of the first five things the owner does on day one.

```markdown
### Owner's words

- Ada Example, 2026-11-18 09:12Z: "I keep forgetting which plant needs water" → does it
- Ada Example, 2026-11-18 09:14Z: "and tell my partner when I'm away" → choice; size: two days; leave out: needs a second account
- Ada Example, 2026-11-18 09:20Z: "and maybe post my streak" → ruled out 2026-11-18 09:31Z: "no posting anywhere, ever"
```

Each bullet is who, when, the words in quotes, then an arrow (`→` or `->`) and the line:

| Line | Meaning | At the gate |
|---|---|---|
| `does it` | this version does what the words ask | a reviewer who finds it does less files a `narrows_quote` finding, and the gate asks |
| `choice` | this version doesn't fully do it yet | one lettered choice quoting the words: a) build it in this version, b) leave it out. It recommends a, unless the line says `leave out: <reason>`, shown on the choice. `size: <n>` is shown as the cost |
| `ruled out <date>: "<ruling>"` | the owner ruled it out explicitly | `<date>` names the one recorded reply the ruling came from: its record id, its time (`2026-11-18 09:20Z`), or just its day when they sent only one reply that day. When that one reply holds the ruling, it beats a reviewer. A finding that says the plan falls short of these words becomes one item recommending that ruling, a cut of them stays a cut, and keeping the ruling leaves no build task for the fix they turned down. When the citation names no reply or more than one, or the reply it names doesn't hold the ruling, the gate asks the owner once, with the ruling and any finding side by side and the ruling recommended |

A public export (`gstack-autoplan export --public`) drops the owner's words: every quote and every ruling, however short, wherever it appears in quote marks, and every `leave out:` reason, wherever the gate shows it. A quote of three or more words is also caught where it is repeated without quote marks.

A cut under `### What it won't do yet` that drops a quoted line, by its words or by citing `owner words <n>`, becomes that quote's choice and leaves the list. Something the owner asked for that isn't quoted is written there as `- Asked for: <what>[; size: <n>][; leave out: <reason>]`; on any plan it becomes its own lettered choice (build it in this version, or leave it out), recommending the build unless the line gives a reason to leave it out, and the brief lists it under "What you asked for that this plan leaves out", never under "What it won't do yet". On a first version every other cut gets its own letter. The owner brief shows the quotes and their lines first, then the day-one table, then what they asked for that the plan leaves out, then the remaining cuts. A captain brief whose gate has no lettered choice for one of these (the plan changed after the gate, or the gate was written by hand) says it is not ready for approval and exits `CAPTAIN_BRIEF_INCOMPLETE`.

<a id="new-app-slice"></a>
## A new app: one working slice before the big build

A brand-new app skips `/autoplan`'s review chain for its one-page day-one list, but it doesn't skip proof that it works. Before fanning out into a multi-thread build, the first build is a vertical slice: the most-used day-one action working end to end, on the build and install route the owner will use, for **at most $250 and at most 3 threads**. The slice clears `gstack-first-use` like any other build. A slice that can't fit that budget is a sign the plan is too big for a first version: cut it down and ask the owner (each cut of something they asked for as a lettered choice) rather than spend more.

The day-one table needs a heading named `Day one` (any level; `Day-one page` also works) followed by a table with these seven columns, in any order:

| action | frequency | source | feature | route | first build | check |
|---|---|---|---|---|---|---|
| sees which plant needs water today | daily | owner words 1 | Today list | root screen | build 1 | the plant due today is at the top, marked due |

The table needs at least five rows, and every cell of the first five needs a value; the check freezes those five in table order. Each of the five cites a quote with `owner words <n>`. A row whose source starts with `assumed` must be confirmed with the owner first; once they confirm it, add their answer to Owner's words and cite it. `test/first-use.test.ts` pins this format, so a change to the parser fails that test instead of quietly changing what gets checked.

## The steps

Run these from the thread that owns the build (on Capy, a Captain or the agent building it).

1. **Freeze the steps, the build and what the owner holds now.**

   ```bash
   gstack-first-use start --app plantpal --plan plan.md --play play.json \
     --platform ios --commit <full commit sha> --testflight 17 --phone-build <mobile build id> \
     --holding "TestFlight build 16" --holding-defects "the care card shows yesterday's date" \
     --builder anthropic/claude-opus-5-5 --checker openai/gpt-6.2-sol
   ```

   Platforms are `ios`, `android`, `web`, `macos` (a Mac app or helper) and `server` (software on the owner's box); give `--deploy <version>` for anything not on TestFlight. Pass `--ui-builder <model>` when a dedicated UX/UI builder (for example `anthropic/claude-fable-5-2`) authored the views separately from the default backend `--builder` so visual judges exclude the UI builder's provider family. An ios or android check also needs `--phone-build <id>`: the 26-character id of Capy's mobile build (`tools.mobile.build`) of the same commit. The cloud phone installs only that kind of build, never a TestFlight or store number, so `start` refuses a phone build without it. gstack can't check that this build is the same code TestFlight ships. The builder names it, and the brief records which one the checker installed. `--holding none --holding-defects none` marks a first build. `start` freezes the owner's quotes, the play spec's numbered steps followed by the five day-one actions and then the one user task, and the try-it text into a write-once `manifest.json`, with a hash over the rows and the text of every quote, and prints `FIRST_USE_RUN: <dir>`. It refuses a plan whose table or quotes are missing or malformed, a play spec that misses a part, has no single install link or points at the machine running the check, and a checker from the builder's (or UI builder's) model family.

2. **Measure the crowded screens (web builds).** `gstack-first-use layout --run <dir>` opens each state in the play spec's `full_house` state file and runs gstack-design-lint's app profile under `--full-house`, with no model: it reports text that is cut off (`text-clipped`) or painted on top of other text (`text-overlap`) inside `within`, at each viewport (1440x900 and 375x812 unless the play spec names others). It prints `FIRST_USE_LAYOUT: <clean|open|incomplete> …`, one `LAYOUT_FINDING:` per finding and one `LAYOUT_INCOMPLETE:` per state it couldn't measure, with the fix, and writes a write-once receipt under `layout/` bound to the build and to the state and waiver files as `start` froze them. Exit 0 clean, 1 open, 4 incomplete, 3 when the run has no crowded screens to measure. Only those two rules decide the receipt; the app profile's spacing rules are left to the builder's own lint runs. Fix the screen and rerun `layout`; the newest receipt counts.

   A checker playing with three friends never sees eight players with long names and a big negative score, so the builder declares the app's limits and seeds them. Give the app a fixture route (for example `?fixture=full-house`) that fills the screen to those limits: the most players, the longest names, a mix of wide and narrow numbers (one widest number alone can wrap and hide an overlap), and every badge that can show at once. The state file is the app profile's (`{"version":1,"states":[{"name":"eight players","url":"http://127.0.0.1:3000/?fixture=full-house"}]}`, [design-lint](design-lint.md#app-profile---scope-app)), and `wait_for` is a selector that matches only once the last item has rendered.

3. **Clear the pre-handoff visual & taste gate (UI platforms: `ios`, `android`, `web`, `macos`).** Before handing the owner any first build or major UI/UX milestone on a UI platform, record a schema-versioned visual-gate receipt explicitly bound to the run's `build_fingerprint` with `gstack-first-use visual-gate --run <dir> --spec <visual-gate.json>` (or inline `--build-fingerprint`, `--screenshot`, `--form-factor`, `--benchmark`, `--judge`, and `--defect` flags). `server` builds are exempt unless opted in via `"visual_gate": true` in the play spec or by recording a visual-gate receipt. The gate enforces four requirements and fails closed on any gap:
   - **Real target-form-factor screenshots:** at least one valid decodable raster image file (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.heic`, or `.heif`, minimum `64x64` pixels, regular non-symlink file) captured from the actual built UI on the target form factor (for example `iPhone 17 Pro (393x852)`, `iPad Pro 13-inch`, `macOS 1440x900`, or `web desktop 1440x900`). Each image is verified for container structure and dimensions, copied into a non-symlink `visual-evidence/` directory, and SHA-256 hashed.
   - **Visual benchmark against real reference apps:** at least one structured benchmark entry citing a real top-grossing reference app (`source: "appllama"` via the Appllama MCP where mobile/UI reference screens exist, or `source: "live-reference"` for documented live reference apps/screenshots), naming the `app`, `reference` (URLs and IDs preserved intact), and concrete comparison `notes`.
   - **Non-same-family cross-modal visual evaluation:** independent visual evaluation by at least two distinct recognized non-builder model families — recommended `google/gemini-4-carbon` + `openai/gpt-6.3-astra` when an Anthropic model (such as `anthropic/claude-fable-5-2`) authored the UI — with every judge explicitly citing `screenshot_sha256s` matching all captured screenshots of this build. Fails closed if **any** visual judge belongs to the UI builder's provider family (never Anthropic grading Anthropic/Fable UI), uses an unrecognized model family, omits a screenshot digest, has fewer than two distinct recognized non-builder families, or reports `fail`.
   - **Zero open P0/P1 visual, layout, truncation, or taste defects:** record defects in `findings` (`id`, `severity: P0|P1|P2|P3`, `category: visual|layout|truncation|taste`, `status: open|resolved`, `summary`, plus `resolution` when resolved). When any P0 or P1 defect remains `open`, `visual-gate` writes the receipt with `verdict: "open"` and exits `1`, and `check` / `message` fail closed until every open P0/P1 defect from this build is explicitly marked `resolved` with a `resolution` (earlier open P0/P1 IDs carry forward across receipts for the same build and cannot be silently dropped). Exit codes: `0` pass, `1` open P0/P1 defects / failing judge / invalid input, `2` usage, `3` refused (same-family, unrecognized, or insufficient judge families).

   ```json
   {
     "build_fingerprint": "fe08f7c9c76864d2",
     "screenshots": [
       { "path": "today-iphone.png", "form_factor": "iPhone 17 Pro (393x852)", "screen": "Today list" }
     ],
     "benchmarks": [
       { "source": "appllama", "app": "Things 3", "reference": "https://appllama.io/apps/things-3/today", "notes": "Matched typographic hierarchy and 44pt targets" }
     ],
     "judges": [
       { "model": "google/gemini-4-carbon", "verdict": "pass", "summary": "Strong hierarchy, balanced spacing, zero clipping", "screenshot_sha256s": ["<sha256 of today-iphone.png>"] },
       { "model": "openai/gpt-6.3-astra", "verdict": "pass", "summary": "Matches reference craft with zero layout or taste defects", "screenshot_sha256s": ["<sha256 of today-iphone.png>"] }
     ],
     "findings": []
   }
   ```

4. **Hand the checker its brief.** `gstack-first-use brief --run <dir>` prints everything the checker gets: the target and its rules, the exact try-it message, and each step with what it writes and the commands to record it. Give it to one fresh agent on the `--checker` model and nothing else about the build: no plan, no code, no notes. On Capy, start a subagent with that model on `machine: "fresh"`. For a phone build it attaches a cloud phone (`tools.capy.phone`), installs the `--phone-build` build on it and points it at the target; for a Mac build on the owner's own Mac it drives Aside over Tailscale; for a server build it works over the box's shell. It runs its own gstack install check first.

5. **The checker records each step and predicts the score.**

   ```bash
   gstack-first-use record --run <dir> --step 3 --verdict useful --line "three plants show with their names" \
     --evidence today.png --device "iPhone 17 Pro (cloud)" --account "a fresh Apple ID" \
     --target "the Plantpal test account" --by openai/gpt-6.2-sol
   gstack-first-use predict --run <dir> --score 6 --why "reminders work, adding plants is slow" --by openai/gpt-6.2-sol
   ```

   A verdict is `useful` (does what was asked, well), `thin` (works but does little), `wrong` (does something other than what was asked) or `broken` (fails). `--needs-lookup <what>` marks a step that asks the owner for something an agent could look up or do; `--notice <text>` marks a system notice or prompt the message doesn't warn about. Evidence is a screenshot, short video or terminal capture (PNG, JPEG, GIF, WebP, HEIC, MP4, MOV, WebM, TXT or LOG, up to 100 MB), copied into the run with its hash. Only the checker's family may record, and `--account` and `--target` must match the play spec exactly. The checker's text is kept to one plain line. Replaying a step adds a new result; the newest one counts.

6. **Check the links right before sending.** `gstack-first-use links --run <dir> --account "<the play spec's account>" --device-class ios` opens every link and writes a dated receipt bound to that audience. A link passes on a 2xx or 3xx answer; a 401 or 403 passes only when the play spec marks it `"login_gated": true`. Private `https://github.com/...` links return 404 to unauthenticated requests, so when a `"login_gated": true` GitHub link gets a 404, `links` verifies the repository, release, release asset, commit, issue, pull request, file, or folder with authenticated `gh api` (falling back to `git ls-remote` for repository links when `gh` is unavailable or not signed in) and still marks missing targets, unknown paths, public links, and non-GitHub 404s down. That probe confirms the target exists under the local `gh` or `git` account, not that the owner's account has access to the private repository.

7. **Print the message.** `gstack-first-use message --run <dir> --platform ios --commit <sha> --testflight 17` prints the try-it message only when every check below passes, and refuses otherwise, printing nothing on stdout. It opens with the owner's quotes and what this version does with each, then the ten play parts with the numbered steps, then "What you'll notice" (every thin step and notice), "The build on your device now" (its known defects, or that this is their first build) and one verdict line per step. Send it as it is. For a "v1 is ready" report, run `gstack-first-use check` with the same flags and paste its `FIRST_USE: pass …` line.

8. **Save the owner's reaction.** When the owner replies, `gstack-first-use score --run <dir> --score 4 --words "4, Talk is slow" --by "<who relayed it>"`. `gstack-first-use show --run <dir>` prints each step's verdict, the predicted score, the owner's score and words, and the gap between them.

## What the gate refuses

`check` and `message` pass only when all of these hold. Each failure is listed in the `FIRST_USE_REFUSED` line ([troubleshooting](../crew/docs/troubleshooting.md#first-use-refused)).

- The build you're about to send is the one that was checked (`build_mismatch`).
- The first five day-one rows and the owner's quotes haven't changed since `start` (`source_changed`, `source_missing`), and neither has the frozen try-it text (`try_text_changed`). An edit elsewhere in the plan doesn't count.
- Every step's newest result, from the checker's family on the owner-equivalent account and the play spec's target, has intact evidence (`step_<n>_not_played`, `step_<n>_evidence_stale`) and is not `wrong` or `broken` (`step_<n>_wrong`, `step_<n>_broken`).
- No step asks the owner for something an agent could look up or do (`step_<n>_needs_lookup`).
- No day-one action is `thin` (`step_<n>_thin`): each one comes from the owner's words. Nor is the one user task: it must finish start to finish. A thin play step passes and is named in the message.
- Every link has a live receipt from the last 15 minutes (`link_unchecked`, `link_down`, `link_stale`).
- The checker predicted a score (`no_predicted_score`).
- When the play spec names crowded screens, the newest layout receipt for this build and these frozen files exists (`full_house_unchecked`), measured every state at every viewport (`full_house_incomplete`) and found no cut-off or overlapping text a waiver didn't answer (`full_house_open`). The try-it message then says the limits were checked, and lists each waived cut under "What you'll notice".
- On UI platforms (`ios`, `android`, `web`, `macos`) — and on `server` builds that opt in — the newest visual-gate receipt exists for this exact `build_fingerprint` (`visual_gate_unchecked`, `visual_gate_stale_build`), carries intact target-form-factor image screenshots (`visual_gate_screenshots_missing`, `visual_gate_evidence_stale`), cites at least one real reference app benchmark (`visual_gate_benchmark_missing`), passes independent cross-modal visual evaluation from at least two distinct non-builder model families with zero same-family judges (`visual_gate_same_family_judge`, `visual_gate_insufficient_judges`, `visual_gate_judge_failed`), and leaves zero open P0/P1 visual, layout, truncation, or taste defects (`visual_gate_open_defects`, `visual_gate_invalid`).

The message never shows the predicted score, so it can't anchor the owner's own.

<a id="play-spec"></a>
## Play-message requirements

Every ask to play or try a build carries full play instructions in the same message. The play spec is a JSON file with one field per part, and `start` refuses one that's missing any:

| Part | Field | Notes |
|---|---|---|
| 1. The links | `links`: `[{ "label", "url", "login_gated"?, "install"? }]` | http or https; each checked live within 15 minutes of sending. Exactly one is `"install": true`: the route the owner gets this exact build from (the TestFlight or store invite, the invite link or the deployed URL). The try-it message tells the reviewer to start there |
| 2. Device and setup | `device`, `setup`, `account`, `target` | `target` is `{ "kind": "realistic-copy", "name", "data" }` (the default kind: a copy loaded with realistic data, named) or `{ "kind": "real", "name" }` for the owner's own setup |
| 3. What it is, in a sentence | `what` | |
| 4. How to start | `start`, `steps`, `task` | `task` is `{ "text", "writes", "approved_write"? }`: one real task the owner finishes start to finish on the delivered build, checked as the last step and refused if only `thin`. `steps` is `[{ "text", "writes", "approved_write"? }]`: what the owner does, and what it writes (`"none"` or what). A step that writes on a `real` target needs `approved_write` naming the owner's lettered approval for that write. On a `real` target `action_writes` is also required: five `{ "writes", "approved_write"? }` entries, one per day-one row in table order, under the same rule; on a copy an action without one is briefed as `unknown, so treat it as a write` |
| 5. Controls | `controls` | |
| 6. How long to play | `minutes` | a whole number from 1 to 240 |
| 7. What we want to learn | `learn` | |
| 8. How to report back | `report` | the message adds "a score from 1 to 10 and one line" |
| 9. Known quirks | `quirks` | "none" is fine; empty isn't |
| 10. Reply word | `reply_word` | one word |
| Crowded screens | `full_house` | required on a `web` build, optional elsewhere. Either `"none: <reason>"` (a single static page, say) or `{ "states", "within", "wait_for", "limits", "viewports"?, "waivers"? }`: `states` and `waivers` are file paths relative to the play spec, in the app profile's formats; `limits` says the limits in words ("8 players, 12-character names, scores to -$99,999"). `start` reads, checks and hashes both files, and refuses a missing or malformed one |
| Visual & taste gate | `visual_gate` | optional boolean. Always required on UI platforms (`ios`, `android`, `web`, `macos`); setting `false` on a UI platform is refused. On `server`, omitted or `false` keeps the visual gate exempt, while `true` opts the server run into the gate |

No part of the spec may point at the machine running the check: `start` refuses a link, the setup, how to start, a step, the task or the target that names `localhost`, a `.localhost` name, `127.x.x.x` (or a link's short `127.1`), `0.0.0.0`, `[::1]` (or its full `[0:0:0:0:0:0:0:1]`) or `host.docker.internal`, and a `--deploy` that does. Other spellings of a local address (`[::]`, a decimal address such as `2130706433`, or the hex IPv4-mapped `[::ffff:7f00:1]`) are not caught yet. Those only reach the builder's own copy, never what the owner gets. Software on the owner's own box is reached by the name they use for it (its tailnet name, say).

On the owner's real setup the checker only reads: the brief forbids sending anything as the owner, writing to their setup except an approved write, and raising a prompt on their machine while they are using it. It also tells the checker that what it reads goes to its model provider.

## Where the record lives

The record holds the owner's own scores and words, so it stays private. On Capy it lives in the owner's user-level Capy Drive folder (`~/.capy/drive/user-*/first-use/<app>/<run>/`), which every thread the owner has opened can read and nobody else's can. If none or several such folders are mounted, the tool refuses rather than fall back to the machine's throwaway folder. Off Capy it lives under the gstack state root (`first-use/`). `GSTACK_FIRST_USE_DIR` overrides both. Nothing from a run belongs in a public repository or a PR body.

A run directory holds `manifest.json`, `results/`, `evidence/`, `links/`, `layout/`, `visual-gate/`, `visual-evidence/`, `prediction.json` and `owner/`. Every file is written once; to check again (a new build, changed day-one rows or quotes, a new prediction), start a new run. Runs started before the try-it steps were checked (schema 1) or before the install link and the one user task were (schema 2), and ios or android runs started without `--phone-build`, refuse with a line saying to start a new one.

## How we'll know it helps

With a handful of builds, this is a case series, not an eval. For each first version, keep the step verdicts, the owner's score and their first words, the predicted score, and any escape: a step that failed or disappointed them after the check passed it, or a first reply that names something their quoted words asked for. The targets are zero escapes and a median owner score of 7 or more across the next three first versions, tracked in a weekly first-use log. If two of the next three still draw a complaint about something the check passed or the quotes covered, the check goes back for a "Why null?" review.

## What it doesn't do yet

- It doesn't prove the target is real: the checker declares it, as it declares the account, and the record names it. It refuses only loopback addresses as local substitutes; a private network address, or a dev build deployed to a real host, passes on the builder's word.
- It doesn't dispatch the checker by itself; the thread that owns the build starts it with the brief.
- It doesn't check the wording of other messages sent to the owner.
- The crowded-screen check measures only horizontal cuts and overlapping text on web pages. It doesn't catch text cut off vertically, a `line-clamp` that hides lines, a number that wraps onto a second line, a screen the fixture doesn't seed, or native iOS, Android and Mac screens.
- The crowded-screen measurement trusts the fixture URL: it doesn't check that the server there runs the build being sent (the record lists the origins it opened). It measures only text that paints on screen, so text marked `aria-hidden` still counts when it is visible. It waits for `wait_for` once before measuring each viewport rather than at each one, and checks at most 2000 line boxes per screen; a screen with more is reported as not measured (`TOO_MUCH_TEXT`).
- It doesn't push a build through rough play (idling past a timer, a wrong answer, a dropped player). A pilot of that check caught the bug it was aimed at in 1 of 3 tries, so it was left out.
