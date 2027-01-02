# Skill routing and skill contracts

Three Claude Code hooks that help a model actually run gstack's skills (GST-1088, GST-3110); all three also run on Codex ([Codex](#codex)). The destructive-command check is on by default; skill routing and skill contracts are off by default (opt in with `./setup --skill-contracts` or `./setup --skill-routing` on Claude Code, or `./setup --host codex --skill-contracts` / `--skill-routing` on Codex; see [Turn them on or off](#turn-them-on-or-off)). Each has one default, `SWITCH_DEFAULT` in `lib/skill-route.ts`; `gstack-config defaults` prints it. With all three off nothing changes. The opt-in gates that hold one skill rule mid-run (the /plan-ceo-review and /autoplan gates) are in [skill-gates.md](skill-gates.md).

- **Skill routing** (`skill_routing`, a UserPromptSubmit hook, off by default). When enabled and a prompt matches an installed skill's `triggers:`, the hook adds one line of context naming that skill, for example "this request fits /build-check. Run /build-check with the Skill tool before you start".
- **Skill contracts** (`skill_contracts`, a Stop hook, off by default). A skill can declare the outputs that must exist before it is done. When enabled and the model tries to stop without them, the hook blocks once and names what is missing. Offline verification (`gstack-skill-contract check|report`) works whether the Stop hook is registered or not.
- **Destructive-command check** (`destructive_guard`, a PreToolUse hook on Bash and PowerShell, on by default). It asks nothing and refuses only a wipe of a disk, the home folder, or a system or personal folder; set to `on` it runs every /careful check in every session: see [below](#destructive-command-check).

## Turn them on or off

Each switch resolves in this order, and the first one set wins:

1. The `./setup` flag: `--skill-routing` / `--no-skill-routing`, `--skill-contracts` / `--no-skill-contracts` and `--destructive-guard` / `--no-destructive-guard` (also `--skill-routing=on|off` and `--destructive-guard=wipes`). A flag is saved to config, so it survives upgrades.
2. The environment: `GSTACK_SKILL_ROUTING`, `GSTACK_SKILL_CONTRACTS` and `GSTACK_DESTRUCTIVE_GUARD` (`on` or `off`; the last also `wipes`). Not saved.
3. Config: `gstack-config set skill_routing on|off`, `gstack-config set skill_contracts on|off` and `gstack-config set destructive_guard wipes|on|off`.
4. The default: `SWITCH_DEFAULT` in `lib/skill-route.ts`, the only place it is written. Setup, the hooks, `gstack-config get|list|defaults` and `gstack-skill-route --default <switch>` all read it.

`on` also accepts yes, true and 1; `off` accepts no, false and 0. Setup warns about any other value, uses the default for that run, and does not save it; the hooks also use the default for such a value. A config file that exists but cannot be read turns all three hooks off in setup and in the hooks, whatever the default, because it may hold an `off` you set.

Setup registers a hook only when its switch is on, prints one line the first time it registers it, and removes the registration when the switch is off (or with `--no-team`).

- **Turning a registered hook off** takes effect on the next prompt without re-running setup, because every registered hook reads its switch at run time:

      gstack-config set skill_contracts off
      gstack-config set destructive_guard off
      gstack-config set skill_routing off

- **Turning an off-by-default hook (`skill_contracts` or `skill_routing`) on from a default install** requires two steps — setting config AND registering the hook via setup (a config or environment value alone has no registered hook to read it yet; `gstack-config set skill_contracts on` reminds you if the Stop hook is not registered):
  - **Claude Code:** `./setup --skill-contracts` (or `gstack-config set skill_contracts on && ./setup`), and similarly `./setup --skill-routing`.
  - **Codex:** `./setup --host codex --skill-contracts` (or `--skill-routing`), then trust the hook in Codex's `/hooks` prompt.
  - **Environment-only override** without saving to config: pass `GSTACK_SKILL_CONTRACTS=on` (or `GSTACK_SKILL_ROUTING=on`) both when running setup and in the host session's environment.

**Upgrading.** Each switch's default applies only when you never set it in config. Running `./setup` (or `/gstack-upgrade`) registers `destructive_guard` unless you turned it off, and removes any previously default-installed `skill_contracts` or `skill_routing` hook unless you explicitly opted in (printing a one-time notice the first time a default-installed `skill_contracts` hook is removed). Any explicit `skill_contracts: on` you saved earlier, by flag, `gstack-config`, or the environment, is read before the default and kept.

The off switch is for people. The text the Stop hook shows the model never mentions it.

## Host support

| Host | Routing hook | Contract Stop hook | Destructive-command check | Notes |
|---|---|---|---|---|
| Claude Code | yes | yes | yes | Registered in `~/.claude/settings.json` by `./setup` |
| Codex | yes | yes | yes, with a deny where Claude Code asks (only with every check on) | Registered in `${CODEX_HOME:-~/.codex}/hooks.json` by `./setup --host codex` (Codex 0.170 or newer). Codex runs them only after you trust them: see [Codex](#codex) |
| OpenCode, Cursor and other hosts | no | no | no | gstack registers no hooks on these hosts. `gstack-skill-contract check` still works on a Claude Code transcript or a Codex rollout |

## Routing

The hook scores the prompt against the `triggers:` list in each installed `SKILL.md` (`~/.claude/skills/*/SKILL.md`, or `$CLAUDE_CONFIG_DIR/skills`). It makes no model call and no network request, and the same prompt always gets the same answer.

- A trigger scores 1 when its whole phrase appears within one sentence of the prompt. Otherwise it scores the share of its content words (common words dropped, light stemming, so "failing" matches "fails") that appear together within 8 words inside a single clause (not separated by sentence punctuation, newlines, or clause breaks such as ", then", ", while", or ", because"). For scoring, "pull request", "pull requests", and their hyphenated forms count as "PR". A trigger whose content words collapse to one word ("make it green", "is it green") counts only on its whole phrase (#4971).
- A bug report is full of everyday words (find, test, run, site) and defect words, so they never add up to a request by themselves. A trigger only partly present needs one of its five-letter-or-longer words, other than the defect word, among the words it shares: "pip cannot find the package and the install fails" no longer matches "find bugs on site". Defect triggers on a bug report still match across sentences; every other non-phrase match needs its words within 8 words in one clause, so scattered "run ... check" or "call site ... regression tests" prompts no longer route (GST-3123, #4971).
- Of gstack's own skills, only /review, /build-check, and opt-in /digital-twin (when installed) route (/investigate and /qa did too until they were cut). In the d7 check (PR #3912), scoring every gstack skill's triggers sent 17 of 32 non-fit Terminal-Bench prompts to some skill at 0.66; routing only the four routed skills of that time sent 4. The other gstack skills wait for their own trigger review.
- Any other installed skill that lists `triggers:` in its own SKILL.md routes too (GST-3123). No host but gstack reads that field, so writing it is how a skill asks gstack to route it. A skill is gstack's own when its directory holds `.gstack-owned`, its SKILL.md links into gstack's checkout, or its name is one gstack generates or installs as an alias. A skill built from a gstack-style template, with the same generated-file banner, is not gstack's own.
- An installed skill's triggers are used only when its name is letters, digits, `_`, `:` and `-`, it lists at most 12 triggers of at most 200 characters, and every trigger is letters, digits, spaces and `. , ' ? ! / -`. Otherwise the whole skill is skipped and named in `gstack-skill-route --explain` and the routing log, so trigger text cannot leave its quotes or add markup or shell characters to the hook's line. The quoted trigger is still the skill author's own words, so install only skills you trust.
- Another installed skill's trigger needs at least two content words; a defect word counts as one word however it is spelled, so "error", "the crash" and "error exception" are each one. Shorter triggers are skipped and named the same way, and the skill keeps its others (GST-3142): a lone defect word would otherwise claim most bug reports.
- The skills that reach the threshold, 0.66 (both words of a two-word trigger, or two of three), are ranked by score; at the same score gstack's own skill comes first, then read-only review skills ahead of edit-making skills such as /build-check, then the trigger with more matched words, then the name. The line names the top skill, or the top two different skills: "this request fits /build-check or /notes. Run the one that fits better ...".
- No installed skill is named for a bug report because it fixes bugs: another installed skill's trigger that names the defect and fixing it, and nothing else ("fix this bug", "reproduce the bug in a test"), routes nothing, while a trigger that names its own target ("fix lint errors", "fix postgres bugs") still routes that kind of fix. Such a trigger is dropped quietly: `gstack-skill-route --explain` and the routing log do not list it as a problem, and the skill keeps its other triggers. Until gstack-evals#426 the hook named such a bug-fix skill (prove-it and the like) alone on every bug report (GST-3237), and first when it reached the threshold beside a gstack skill. In that preregistered test on 183 real Python bugs across Opus 5.5, GPT-6.2 Sol and particle-1, the bug-fix skill's steps were followed in 80% of sessions against 3%, but no more bugs were fixed (-1.5 points, 95% interval -3.8 to +0.9), so gstack dropped the rule. With prove-it installed, every prompt in the router's fixtures now routes as it does without it.
- A report of a defect still routes on triggers, but never to /review unless it holds one of its triggers' words in the same order, with other small words in place of the trigger's, and does not ask for a fix ("review my PR, the login page is broken" keeps /review; "the site crashes during the smoke test" and "a PR review page throws TypeError" don't name it) (GSTA-759).
- A prompt reads as a bug report on one strong sign: a word for what went wrong (bug, crash, hang, stuck, leak, wrong, incorrect, unexpected, regression and the like), an exception name such as `ValueError`, the verb fix, an issue template's expected or actual heading ("expected behavior", "steps to reproduce", "correct output"), a failure verb ("fails", "failed to", "doesn't work"), a "should X, not Y" or "should X, but Y" correction, a regression ("started with 0.19", "used to work", "no longer"), a security hole or lost data. Feature requests use error, exception and failure as nouns ("add error handling", "a custom exception class"), so those words, a negated verb or "never", "should" or "must", "instead of" and a word for an unwanted outcome (lost, ignored, dropped, twice) are weak signs, and it takes two different ones. A request whose title (its first line, or the first line inside its first tag such as `<task>` when nothing outside that tag names a defect, standing alone) starts with a word that asks for something new ("[Feature]", "feat:", "Enhancement", "Add", "Support", "Allow", "Implement", "Introduce", "Provide", "Expose", "New") is not a bug report, whatever errors its body mentions, unless the title itself names a defect (any strong or weak sign, the verb fix, or an error status such as "returns 404"), the body asks for a fix, or the body follows an issue template (steps to reproduce, expected or actual behavior). A title whose feature word leads a noun phrase and a verb that says what happens ("Support page shows a blank screen", "New users see a blank dashboard", "New tab is empty") states a symptom, so it is no feature title. That is how gstack-evals draws its non-fit tasks (GEVA-558). On the 34 probes in `test/fixtures/skill-route-feature-title-probes.json`, fixed before the rule was written, all 18 bug reports read as bug reports and 15 of the 16 feature requests do not; the miss, a feature title that says "no longer", is listed in the test. None of the 60 plain prompts in `test/fixtures/skill-route-plain-prompts.txt` reads as a bug report. On the 60 first-draft synthetic prompts (`test/fixtures/skill-route-synthetic-first-draft.json`, held in: the rules above were written after reading them), 42 of the 46 bug reports read as one, and 1 of the 14 feature requests does. Reading a prompt as a bug report names no skill by itself: it keeps the report from /review (above) and decides whether the defect word counts as everyday.
- Words a bug report uses for the defect (error, exception, traceback, crash, fails, failure, broken, regression, incorrect, wrong, defect, and exception names such as `ValueError`) score as "bug", so "parse_one raises ValueError, please fix" matches a "fix this bug" trigger. Paths and identifiers stay whole (`site-packages`, `src/review.ts`, `max_retries`), so a traceback's paths never match a trigger's words.
- Trigger scoring and the check for an explicit fix request use the user's request prose. Before routing, the hook strips host-injected system wrappers (`<system_instruction>`, `<system-instruction>`, `<system-reminder>`, `<system_reminder>`, `<side-sessions-event>`, `<side_sessions_event>`) while preserving all user text outside them (#4971, #4990). It also skips recognized PR titles and descriptions, diffs, commit logs, and quoted blocks so phrases such as "make the tests pass" in a PR body do not count as instructions. A follow-up request to fix the bug or run checks still counts. Markdown code (inline code in backticks and fenced code blocks as CommonMark reads them) is also skipped for scoring (#4564): "Run `gh pr review 123`" doesn't match "review this pr", but "run the checks, then `git push`" can still match "run the checks". An exception name in the request's code (`KeyError`, `NullPointerException`) can still count as a defect sign.
- When a trigger ties with another of the same skill on score and words, a whole-phrase match wins.
- After the router strips system wrappers, code, and recognized pasted content, it scores up to the first 4,000 and last 1,000 characters of request prose when that prose exceeds 5,000 characters. Until GST-3110 long prompts (over 8,000 characters) were never routed.
- Prompts that start with `/` (you already picked a skill) are never routed.
- Messages no person typed are never routed: Claude Code also runs the hook on a message from another session (`<cross-session-message …>`), on a background agent's or command's hand-back (`<task-notification>`) and on a subagent's hand-back (the line `Another Claude session sent a message:` and an `<agent-message …>` block), and a peer's report full of "tests" and "review" would otherwise route to /build-check or /review (#4423, #4801). Its payload has no field that marks such a turn, so the hook reads the wrapper at the start of the text and logs `reason=agent-message`.
- Mentioning or reporting a trigger in the past tense is not asking for it (#4802, #4971, #4990). A trigger that is only a noun phrase ("code review", "pre-landing review"), a trigger whose words appear only out of order ("pr review", "the checks already run"), a non-bug trigger whose leading imperative word is a stopword ("make the tests pass") without a live literal phrase, a non-bug match whose action verb appears only in past-tense or inflected form ("load test (65 of 65) passed", "I reviewed my changes", "CI runs a check"), or any non-bug match in a prompt with more than 4,000 characters of prose routes only when the clause holding a live (non-past-tense) match asks for the work: it says please, "can you", "let's" or "I need" in the same segment, starts with a request verb ("do a code review", "run a code review on my branch"), starts with the trigger itself as a command ("fix lint errors in src", "run the checks"), or uses a bare noun-phrase shorthand ("code review", "pr review?"). Passive causative requests ("Can you get this PR reviewed?") still route, while past-tense result reports and explanatory clauses ("Please explain why a helper's load test (65 of 65) passed against the wrong list") route nowhere and log `reason=mention`. Short imperative prompts ("review my changes", "look over my diff", "make the tests pass") route as before. If routing still gets in your way, `gstack-config set skill_routing off` turns it off.
- The injected line names its source and its off switch, and asks the model to tell you in one sentence that gstack routed the request.

The hook replaces the `## Skill routing` section gstack used to offer for your project's CLAUDE.md. In a preregistered test on Claude Opus 5.5 (gstack-evals#415), the hook alone got the bug-fix skill loaded in 45 of 60 and 48 of 60 unattended sessions, past the 39 of 60 the CLAUDE.md section managed, so gstack stopped offering the section. That result doesn't describe today's hook: since 1.103.0.0 it no longer names a bug-fix skill, and no test with real sessions has measured how often today's routing picks the right skill. A section an older gstack added keeps working; gstack never edits it, and you can delete it.

### Dry run

`gstack-skill-route --explain` shows what the hook would do, with the switch on or off. It never injects anything.

    $ gstack-skill-route --explain "run the checks and make it green"
    switch: skill_routing off (default)
    threshold: 0.66
    skills: 63 scanned in /home/you/.claude/skills
    candidates:
      1.00  /build-check  "run the checks" (2 words, gstack)
      0.50  /review  "review my changes" (1 words, gstack)
    route: /build-check
    hint: gstack skill routing (UserPromptSubmit hook; ...

Add `--json` for a machine-readable answer, or `--threshold <n>` to see another cutoff. `GSTACK_SKILL_ROUTE_HINT=name|step|contract` picks the hint wording the d6 pilot compares: the skill name only (default), plus the skill's first step, or plus its contract. The step and contract styles quote only gstack's own skills, whose text ships in gstack's checkout; for any other skill the line is the default one, so an installed skill's body or contract text never reaches the model unchecked (GST-3142).

### Routing log

Every decision is one line in `$GSTACK_STATE_ROOT/hooks/skill-route.log`: the session, the event (`routed`, `no-route` with its reason, or an error), for a route the skill, its score, the `trigger` that matched (the skill's own phrase, never your words) and its `source` (`gstack`, or the installed SKILL.md's path) plus `also=` for a second skill, for a route or a `no-route` the prompt's length (`chars=`) and its `kind` (`typed`, or the wrapper an agent's message came in: `agent-message`, `cross-session-message` or `task-notification`), and, for errors, `failures=<n>` for that session. The log never holds prompt text (#4805). On any error the hook prints nothing and exits 0; it never blocks a prompt.

<a id="destructive-command-check"></a>
## Destructive-command check

`./setup` registers `hosts/claude/hooks/destructive-guard-hook` as a PreToolUse hook on `Bash|PowerShell`. It runs `careful/bin/check-careful.sh`, the same check /careful and /guard load, so it works even when the model never loads /careful. `destructive_guard` says how much of it:

| `destructive_guard` | What happens before a command |
|---|---|
| `wipes` (the default) | Never asks and never warns. It refuses only a wipe of a disk, the home folder, or a system or personal folder such as `/etc` or `~/Documents`. Everything else runs: `rm -rf` in a project, a force-push to `main`, `DROP TABLE`, `git reset --hard`. A command it can't check runs too. Only rules you wrote yourself in `careful-patterns.txt` still ask. |
| `on` | Every /careful check, in every session. |
| `off` | Nothing. |

    gstack-config set destructive_guard on

A refusal says that nobody can bring the files back and that you can run the command in your own terminal.

**/careful and /guard run every check in their session, whatever the default.** In Claude Code their own hooks do that. For Codex and for Claude Code subagents, where a skill's hooks don't run, their first step is `careful/bin/careful-session.sh on`, which puts an empty file named after the session in `careful-sessions/` under the state root, and the every-session hook then runs every check there. With `destructive_guard` off, that hook stays off and only /careful's own hooks check.

**Your own setting is kept.** `on` keeps every check and `off` keeps none, over an upgrade too. The default counts only when you never set it.

**With every check on,** the decisions are the check's own: `ask` before the destructive families (`rm -rf`, `DROP TABLE`, `TRUNCATE`, SQL `DELETE` with or without a `WHERE`, force-push, `git reset --hard`, `kubectl delete` and the rest in /careful's table), which you can always approve, and `deny` for three catastrophic shapes in any command shape (a recursive delete of `/`, your home directory or a system or personal folder; a force-push to `main`, `master` or the default branch; a raw write or wipe of a whole disk). An ask's reason, which you read, adds `(gstack's destructive-command check; off: gstack-config set destructive_guard off)`; a deny's reason, which the model reads, never names the off switch. In a session nobody is watching (`claude -p`, which Claude Code marks `CLAUDE_CODE_ENTRYPOINT=sdk-cli`; an Agent SDK program, marked `sdk-py` or `sdk-ts`; or a session `gstack-session-kind` reports as headless), an ask would wait for an answer that never comes, so the hook prints the same reason as a warning and lets the command run, which is what happens when the check is off; a deny stays a deny. If the hook runtime or classifier is unavailable, fails, or cannot finish verifying a command (including the 64-folder disk-redirect probe cap), it fails to an `ask` interactively (a block-to-ask on Codex) and fails closed (`deny`) in unattended, headless, or spawned sessions rather than allowing the command through.

**At `wipes` it answers without Bun,** on macOS and Linux, which is faster, also on a busy machine: `bin/gstack-guard-fast.sh` reads the command with awk and runs the same `check-careful.sh`, so the answers are the same. It goes on to Bun for every check on, a question from your own `careful-patterns.txt`, a command over about 100 KB, or anything it isn't sure to read right.

**What it costs.** At `wipes`, about half of what starting Bun takes, so a few hundredths of a second per Bash call. Otherwise about a tenth of a second, and less than half that for a plain read-only command such as `git status` or `ls -la`: when a command has no quote, pipe, variable or other shell syntax, starts with a listed read-only program, holds no word the check looks for, and no `careful-patterns.txt` exists, the hook answers "nothing to check" itself without starting the check (`lib/careful-prefilter.ts`). The hook passes nothing that way if `check-careful.sh` differs from the version those rules were checked against.

**When Bun is not on PATH.** The hook runs on Bun, and a CI job or container often has a shorter PATH than the terminal you ran `./setup` in. When `bun` is not on PATH, or is there but does not start, the hook:

1. **Looks for another Bun:** the one `./setup` last ran with (its full path is saved in `.gstack-bun-path` in the gstack checkout), then `$BUN_INSTALL/bin`, `~/.bun/bin` and `~/.local/bin`. Each has to run before the hook uses it, so a path saved in one image and copied to another is passed over. With a Bun found, everything works as above, with two exceptions (below).
2. **Checks the command without Bun**: always at `wipes`, and with every check on only in a headless, unattended or spawned session. `check-careful.sh` is a shell script that needs only python3 or node, and the answers are the same as with Bun, with the same two exceptions: harmless commands run, the three catastrophic shapes are denied, and anything it would ask about runs with a warning.
3. **Lets the command run** at `wipes`, or **blocks it** with every check on, when that cannot run either (no python3 or node, a script that fails or takes too long), or when a program the check needs, such as `grep` or `sort`, is missing or broken. The message says how to fix it: put Bun on PATH or run `./setup` again, or turn the check off with `gstack-config set destructive_guard off`.

With every check on, in both of the first two steps, a `git push --force` the check would only warn about counts as not checked, so a session with nobody to answer blocks it: the check reads the default branch from the checkout, and a CI checkout often does not have it. `git push --force-with-lease` still runs with a warning. A command that hides what it does (`${IFS}`, or base64 piped to a shell) is blocked there too.

With every check on, an interactive session with no Bun anywhere asks about every command (on Codex, blocks it and tells the model to ask you).

**Agent SDK programs, with every check on.** An ask with no permission callback is denied outright (checked with a real SDK run), which is why SDK sessions get the warning. An SDK host where a person does answer asks, through a permission callback, should set `GSTACK_SESSION_KIND=interactive` to keep them, which wins even when `CI=1` is set; Conductor is recognized on its own. A harness that drives Claude Code some other way with nobody to answer (a CI job, an eval runner) should set `GSTACK_SESSION_KIND=unattended`, so the hook turns its asks into warnings the same way.

**What it does not see.** The matcher is `Bash|PowerShell` (`Bash` on Codex), so a delete sent through an MCP database tool never reaches this hook, and neither does SQL inside a file (`psql -f cleanup.sql`). It reads the command, not what a script file or a program does when it runs, and a plain `rm` inside the session folder passes; [the full list](skills.md#careful). /careful's instructions tell the agent to ask there too, but nothing enforces it.

The hook reads `destructive_guard` every time it runs, so `gstack-config set destructive_guard off` takes effect on the next command. With it off, /careful and /guard still load their own session hooks.

<a id="codex"></a>
## Codex

`./setup --host codex` (or `./setup --host auto` when `codex` is on your PATH) registers two hooks by default in `${CODEX_HOME:-~/.codex}/hooks.json`, each in its own matcher group: the destructive-command check on `PreToolUse` for `Bash` with a 10-second timeout, and the `/freeze` edit-boundary hook on `PreToolUse` for `apply_patch` with a 10-second timeout; turning `skill_contracts` on adds the contract hook on `Stop` with a 10-second timeout (as on Claude Code), and turning `skill_routing` on adds routing on `UserPromptSubmit` with a 5-second timeout. The same three switches, in the same order, turn routing, contracts, and destructive-command checks on and off on both hosts; the `/freeze` hook is a no-op until you set a boundary with `/freeze` (and stops as soon as you run `/unfreeze`). Codex adds its own two controls: a hook's toggle in `/hooks` and `[features] hooks = false` in `config.toml` for every hook at once. On native Windows, Codex runs `commandWindows` overrides through the session PowerShell (`pwsh.exe` or `powershell.exe -NoProfile -Command`), so setup writes a plain, readable PowerShell call to Git Bash (`& '<git-bash>' --noprofile --norc -- '<hook>'`, prepending Bun's directory and any needed shell bin directory to `$env:PATH` using single-quoted literals with no encoded payload), and copied Windows runtime roots follow `.source-path` so routing and contract hooks find gstack's skill metadata. Re-running setup updates older bare-script registrations in place; review and trust the updated hooks at Codex's startup prompt or in `/hooks` before relying on them.

**You trust them once.** Codex runs a hook only after you trust it, and skips an untrusted one without saying so. Setup never writes that trust. It prints one line naming the count of untrusted hooks added (for example, "gstack added 2 Codex hook(s); trust them at Codex's startup prompt or in /hooks" with defaults, 3 when either `skill_contracts` or `skill_routing` is enabled, or 4 when both are enabled), and the next time you start Codex it shows "Hooks need review": pick "Trust all and continue", or review them one by one in `/hooks`. `gstack-doctor` has a `codex hooks` row saying whether `config.toml` holds a trust entry for each of gstack's hooks. It only checks that an entry exists; it never computes Codex's hash. Codex asks again when a hook's command or timeout changes, so the commands point at the stable runtime root (`${CODEX_HOME:-~/.codex}/skills/gstack/hosts/codex/hooks/`), and an upgrade that only changes the scripts behind them asks nothing. Codex also keys trust by a group's position in the file, so setup adds gstack's groups after yours and never reorders them. Evals and CI that run `codex exec` pass `--dangerously-bypass-hook-trust`.

**Your own hooks stay as they are.** Codex 0.170 skips the whole `hooks.json` when it holds a key it does not know, your hooks included. So gstack adds no marker keys (it recognizes its groups by their command path), checks the new file against Codex's schema before moving it into place, and keeps the lock, the `hooks.json.bak.<ts>` backup and `gstack-settings-hook rollback` that `settings.json` has (`GSTACK_HOOKS_FORMAT=codex gstack-settings-hook rollback`). Setup leaves the file alone, prints why and carries on when the file does not parse or already fails Codex's schema, when `config.toml` does not parse, or when `config.toml` already declares one of gstack's hooks under `[hooks]` (Codex would run it twice). It also skips the hooks, saying why, when `codex` is missing or older than 0.170. `./setup --host codex --no-team` (plain `./setup --no-team` installs for Claude Code only, so it leaves the Codex hooks alone; `--host auto` with `codex` on your PATH also reaches them) and `gstack-uninstall` remove gstack's groups and nothing else. Codex keys trust by position, so removing a group that your own groups come after would shift yours and Codex would stop trusting them (`codex exec` skips an untrusted hook without asking). So gstack leaves an empty group, `{ "hooks": [] }`, where its own was, and your hooks keep their positions; an emptied group at the end of an event is dropped. If one of your own handlers comes after gstack's inside the same group, gstack leaves the file unchanged and names the gstack handler to delete by hand; then re-trust your hooks in `/hooks`.

**Routing on Codex** scans `${CODEX_HOME:-~/.codex}/skills`, names each of gstack's skills by the `name:` in its installed `SKILL.md`, which is the name Codex lists and you mention with `$` (the `gstack-review` folder holds `name: review`, so `$review`), and takes their triggers from the same skill in gstack's checkout, because Codex's copies keep only a name and a description. A skill whose `name:` is missing or unreadable is named by its folder. The line reads "this request fits the review skill. Read and follow the review skill before you start". A prompt that starts with `$` (a Codex skill mention) or `/` is never routed.

**The destructive-command check on Codex** runs the same `check-careful.sh`, but Codex has no "ask": its hook parser rejects `permissionDecision: "ask"` and lets the command run. At `wipes`, the default, it never asks, so nothing changes there. With every check on, or after `$careful` or `$guard`, every command the check would ask about in an interactive Codex session is blocked instead, and the reason tells the model to stop and ask you. If you want it, run it yourself by typing `!` and the command in Codex (Codex runs `!` commands without hooks), or turn the check off. In `codex exec`, and any session `gstack-session-kind` reports as headless, unattended, or spawned, normal medium-tier asks become a warning (`systemMessage`) as on Claude Code, while catastrophic deny shapes and guard-runtime unavailability errors stay hard-blocked (`deny`) everywhere. Codex already refuses some `rm -rf` commands by itself, before any hook runs.

**`/freeze` on Codex** registers `hosts/codex/hooks/codex-freeze-hook` as a `PreToolUse` hook on `apply_patch` (supported on Codex 0.170+). `/freeze` keeps a boundary in `freeze-sessions/<session id>.txt` under `$GSTACK_STATE_ROOT` when the tool gives it a session id (Claude Code 2.1.132 and later, and Codex), and that file restricts only that session, its subagents and any Codex session it starts, whose own boundary then applies on top. A Claude Code session it starts needs its own `/freeze`: the Claude Code hook runs only once `/freeze` or `/guard` has run in that session. Started from a frozen Codex session, both boundaries then apply; started from Claude Code, only its own. `freeze-dir.txt` is shared: it restricts every session without a boundary of its own, and it is used when no session id is available, when Claude Code and Codex run inside each other (there it applies beside any other boundary), and by boundaries set before this split. A forked Codex session has a new id and starts without a boundary. When neither applies, the hook exits without output and allows every patch. While a boundary applies, the hook parses every target path in the patch (`Add File`, `Update File`, `Move to`, and `Delete File`), resolves relative paths against the payload's `cwd`, and checks each path in-process with the same fail-closed symlink, lexical/physical `..`, tilde, and Windows canonicalization rules as `freeze/bin/check-freeze.sh` (plus an unfollowed leaf check for unlinking `Delete File` and `Move to` source paths) within a shared 7-second budget under Codex's 10-second hook timeout. Any file outside the boundary, any unparseable or oversized patch while frozen, or a payload with no readable `session_id` while any session has a boundary, returns `permissionDecision: "deny"` and blocks `apply_patch` before files change. As on Claude Code, `/freeze` checks file-edit tools only (`apply_patch`), not arbitrary `Bash` shell commands.

**Contracts on Codex** use the same Stop hook, with the same one block per skill run, records and fail-open rules; Codex sends it the same `stop_hook_active` and `last_assistant_message` keys and takes the same block answer. The transcript is Codex's rollout file (`~/.codex/sessions/<yyyy>/<mm>/<dd>/rollout-*.jsonl`), and the checker tells it from a Claude Code transcript by what the file holds (a rollout starts with a `session_meta` record), never by its path. On Codex:

- A **load** is Codex injecting a `gstack-*` skill into the conversation as a `<skill>` message (the app server's skill input does this), or the model reading one with a shell command such as `cat ~/.codex/skills/gstack-review/SKILL.md`. `codex exec '$review ...'` also injects the skill as a `<skill>` message (codex-cli 0.170); a mention of the folder name instead of the listed name is plain text, so then the skill loads only when the model reads it.
- A **dispatch** is a call to Codex's own `spawn_agent` that started an agent: its result names an `agent_id` (the `multi_agent_v1` tools) or, when Codex serves the tool in its `collaboration` namespace (as it does for gpt-6.1-sol), a `task_name`. One that failed (its result names neither), or a tool of the same name from another namespace, doesn't count. For OpenAI models Codex encrypts the message of a `collaboration` spawn (openai/codex#26210), so the brief's text is in neither rollout; an item with a `task_name` then counts a started spawn whose message is ciphertext and whose agent has that name (/review's is `cross-cutting`; an older /review's `edge-case-audit` and `adversarial` stay accepted). A plaintext message is still held to `match`.
- **The contract** comes from gstack's own copy of the skill (`<gstack>/review/SKILL.md`), because Codex's installed `SKILL.md` keeps only its name and description.
- **An installed /review from before it dropped its contract** is still checked as on Claude Code; the block text names `spawn_agent` and `wait_agent` where Claude Code's names an Agent dispatch. An older installed /review still declares `specialists-dispatched`, which Codex skips.
- **A subagent's own rollout is never checked**: its first record names the parent thread.

**Reasoning effort.** gstack's workflows do best at high reasoning effort. Setup leaves your `config.toml` alone and prints a reminder; start Codex with `codex -c model_reasoning_effort=high` when you run them.

## Contracts

### Schema (version 1)

A skill declares its contract in its `SKILL.md` frontmatter:

    contract: { version: 1, items: [ { id, kind, ... } ] }

Every item has an `id` (lowercase letters, digits, `.`, `_`, `-`) and a `kind`, plus optional `fix` (the action the block text names) and `summary` (the phrase the routing hint's contract variant uses). At most 20 items.

| kind | Fields | Met when |
|---|---|---|
| `report_labels` | `heading`, `labels[]`, optional `precision_gate` (boolean) | The last assistant message containing the heading has a `Label: value` line for every label, and no value is empty or a placeholder (`[...]`, `<...>`, TBD, TODO, `...`, or a template like `DONE \| BLOCKED`). For `/review` (`review-report`), when no `Pre-Landing Review` prose heading was emitted (for example after `/learn` or a follow-up task reply), an unconditionally executed non-error `gstack-review-log` completion record for `"skill":"review"` (`status`, `critical`, and `completed` absent or `true`) also satisfies the item when all of the following hold: the transcript proves the logger exited 0 (it is the call's last command or runs under `set -e`; or, in a straight-line command, the very next statement is an unredirected `echo` of `$?` whose output line shows 0; or its `2>&1` output is piped through a bare `tail -N`, `head -N` (`N` of 2 or more, all a successful finish prints) or `cat` and the call prints nothing but the logger's own success notices, so any other output line blocks; a logger that follows `&&` or `||` is never proven this way); if `--start review` ran, it supersedes any earlier log and requires a matching, unconsumed non-placeholder `--finish <token>`; nothing in the repository changed after that finish (see [Changes after a logged review](#changes-after-a-logged-review)); and when `gstack-gate-diff` ran, it was neither `UNAVAILABLE` nor partial (`unread > 0`, both requiring the prose `Pre-Landing Review` `Gate edits:` line) and every inspected gate edit has a logged `gate`/`gate_id`/`action` disposition. When `precision_gate: true` and either the prose report or the review-log record emits any `CRITICAL` finding (`CRITICAL >= 1`), a non-error Bash run of `gstack-review-precision gate` printing its `Pre-Landing Review:` or JSON gate output is still required (not required when `CRITICAL == 0`) |
| `selected_specialists_dispatched` | optional `marker`, `empty_marker` | The selection line was printed in an assistant message or a Bash result (never a fetched page or file), its names are plain (letters, digits, spaces, `_`, `.`, `-`, at most 40 characters), and each specialist it names has an Agent dispatch that mentions it. The marker is literal text in which a whole-word N stands for a number; the default is `Dispatching N specialists:` (and accepts singular/variant selection phrasings, direct specialist Agent dispatches, diff-size skips under 50 lines, and equivalent skip phrasings so announcement phrasing/order never causes a false block). N = 0 (`Dispatching 0 specialists: (small diff)`) or a "specialists skipped" line means zero specialists were selected, which passes. Text in parentheses is not a name (`Dispatching 1 specialists: State Machines (small diff)` selects State Machines). Optional `large_diff: { marker, over, names[] }`: when a Bash result prints `marker` (a whole-word N for the number) with N over `over`, each of `names` needs an Agent dispatch too, named on the line or not; /review uses it for `red-team` on diffs over 200 lines (`DIFF_LINES: N`). When a `/review` stop block fires, the block message also instructs the agent to preserve and re-emit the complete final review summary and any requested structured findings/JSON block |
| `agent_dispatch` | `match` (regular expression, case-insensitive), optional `task_name`, optional `inline_under: { marker, under, total_marker?, total_under? }` | An Agent dispatch's description or prompt matches `match`. On Codex only, a started `spawn_agent` whose message Codex encrypted counts when its agent is named `task_name` (lowercase letters, digits, `_`, `-`). When `inline_under` is set, a small low-risk diff whose non-diff Bash output prints `marker` with N `< under` (and optional `total_marker` with N `< total_under`, falling back to verified `prodDiffLines` / `totalDiffLines` from a repo-backed `gstack-review-precision select --diff-base <rev>` JSON output when shell markers are absent, or to total lines when `marker` is absent and total `< under`), has positive path/repo-backed-select risk verification (`smallLowRisk: true` and `edgeCaseAuditMode: "inline"` when `select` ran; manual `--diff-lines`/`--paths` runs still enforce stricter vetoes but require independent shell markers to qualify) with zero high-risk triggers (auth/security/secret/money/gate/migration/API/state-machine/concurrency/perf hot-path), and has no explicit deep/override flag is also satisfied by an inline pass (`EDGE-CASE AUDIT (inline):` or `gstack-review-log` `source: "in-host"`). A `marker` is rejected until the checker can bind it to the dispatch it names (GST-1242) |
| `outside_voice` | `pass` (lowercase name) | The Codex second-model review ran or was legitimately skipped, read only from a tool's own output: a Bash call running `gstack-outside-voice --pass <pass>` printed `OUTSIDE_STATUS: <status> ... pass=<pass>` (any status: completed, unavailable, timeout and the rest are all records), or the latest Bash call running `gstack-codex-probe` printed a mode other than `ready` or `unverified` (`CODEX_MODE: not_installed`, `CODEX_MODE: offline`, optionally followed by a parenthesized reason using lowercase letters and `_`, `CODEX_MODE: <mode> (<reason>)`). When the item is still unmet, the Stop hook waives it on its own (reason recorded in the contract check result) if the prompt that loaded the skill passed `--no-voice` or `CODEX_MODE=disabled` in command-option position, if `GSTACK_NO_VOICE` is `1` or `true` or `CODEX_MODE` is `disabled` in its environment, or if the stored `codex_reviews` is `disabled`. Assistant text never counts, and neither does an unconditional line the command spells out itself (`echo 'OUTSIDE_STATUS: ...'` or bare `echo 'CODEX_MODE: ...'`); `gstack-codex-probe preflight` honors `GSTACK_OFFLINE`, `GSTACK_NO_VOICE`, `CODEX_MODE=disabled`, and stored `codex_reviews` (failing closed to `disabled` if `gstack-config` fails or returns an unrecognized value) before probing and prints `CODEX_MODE: <mode>` directly; conditional probe branches that genuinely gate an `echo "CODEX_MODE: <mode>"` on the matching `gstack-codex-probe` check (such as `if ! "$P" check-auth; then echo "CODEX_MODE: not_authed"; fi`, `$?` / `case` bound directly to an unnegated immediately preceding probe, `GSTACK_NO_VOICE` strictly `1`/`true`, or `case` wildcard `*` after both `enabled` and `unset`/`""`) are accepted while bare, defaulted, inverted, wrong-polarity, heredoc-injected, or stale-`$?` echoes are rejected. The check keeps an honest model from skipping the pass; it is not proof against a model set on faking the line. A Codex-hosted run skips it, because its outside voice is Claude Code |

There is no item for "run a test after your last edit". /build-check asks for that in its text, and Opus 5.5 and GPT-6.1 Sol already did it in 96% and 89% of runs; a Stop-hook item for it added no measurable gain (gstack-evals#356), so it was removed. A contract that still lists `check_after_last_edit` keeps its other items. The checker skips that item and prints `SKILL_CONTRACT_SKIPPED <SKILL.md>: <item id>: ...` on stderr each time it reads the contract (the Stop hook and `check`). A contract whose only items use that kind is invalid.

A run the skill ended early counts as met: a final `STATUS: BLOCKED` (or `Status: BLOCKED` in the skill's report) or a final message with a line that starts "Nothing to review" (/review's early exit).

The checker's default marker strings live in one table, `DEFAULT_MATCHERS` in `lib/skill-contract.ts`; a skill's own `marker`, `empty_marker` or `match` overrides them.

Items are checked against one run of the skill: from its last load to the end of the session, or to its next load when `report` re-checks an earlier run. A load is a Skill tool call, a typed `/name` command, or a Read of its `SKILL.md` under a `skills/` directory (reading the source in a gstack checkout is not a load). A run recorded `met`, `met_waived` or `met_after_block` stays that way, so a later unrelated turn in the same session is never blocked by it.

### Changes after a logged review

A logged /review stands in for the printed report only while the repository still holds what the review logged. There are two ways to tell.

**From the disk (the Stop hook).** `gstack-review-log --finish <token>` fingerprints the checkout and stores the result in the row as `finish_wtree` and under `review-finishes/<token>.json` in the state root. It does this only for a finish that consumed its own `--start`, it works the fingerprint out itself, and it drops any `finish_wtree` the caller sends. At Stop time the hook fingerprints the same checkout again:

- Equal: nothing changed, so the item is met whatever commands ran after the finish (scratch folders, agent memory, `git add -N` and `git reset` on a path, background jobs).
- Different: something changed, so the item is missing whatever the commands looked like (`python3 -c`, `node -e`, a rename, a write through a symlink, a commit).
- The record is damaged, or the checkout can no longer be fingerprinted: missing.
- No record for the token this run's `--start review` printed, the checkout is gone, or the session did not start inside it: the transcript reading below decides.

The fingerprint (`lib/worktree-fingerprint.ts`) covers HEAD and the branch it points at; the bytes, kind and executable bit of every path that is in HEAD, in the index, or untracked and not ignored, read from disk; nested repositories; staged content that matches neither HEAD nor the file on disk; a merge, cherry-pick, revert or rebase left in progress; and the local ignore files. It leaves out files git ignores, deterministic untracked tool/OS caches (root `.bun/`, `__pycache__/`, `.pytest_cache/`, `.mypy_cache/`, `.ruff_cache/`, `.DS_Store`, `Thumbs.db`), and staging that only mirrors the disk. A fix made between `--start` and `--finish` is part of what the finish recorded, as long as the record reports an issue; a pass that changes the files and reports nothing records no fingerprint, so the transcript reading below decides. The hook reads the same global ignore file the finish read, so a session whose hook runs with a different `HOME` or `XDG_CONFIG_HOME` still gets the same answer. Recording is skipped when it would take over a second, when the checkout holds more than 50,000 paths or 512 MiB, or when the state root sits inside the checkout unignored; the transcript reading then applies.

**From the transcript (`check`, `report`, and the hook when there is no record).** The checker reads each later command for a repository edit: a file-edit tool outside the agent state folders, a mutating `git` command, and common shell writes, moves, copies and deletes outside temp and state paths. It cannot see an arbitrary script or formatter, and it cannot tell a scratch file under `/tmp` from a checkout under `/tmp`. Three rules keep it from flagging harmless commands:

- Edits between `--start review` and its `--finish` belong to the pass when the record lists a finding or reports a finite count of 1 or more in `issues_found`, `auto_fixed`, `fixed`, `informational`, or `critical`. Edits after the finish, and edits in a pass that reports nothing, still count.
- `git reset` counts only when it could move HEAD or rewrite files. Bare, `HEAD`, paths after `--`, and a path this run passed to `git add -N` do not.
- `sed -i` counts unless every file it names is a scratch or state file and each script is one plain substitution with no option beyond `-i`, `-e`, `-E`, `-r`, `-n`.

`check` and `report` replay a transcript later, when the disk has moved on, so they never use the fingerprint and can report `review-report` missing for a session the hook let through.

### Worked example

    contract:
      version: 1
      items:
        - id: debug-report
          kind: report_labels
          heading: DEBUG REPORT
          labels: [Symptom, Root cause, Fix, Evidence]

A skill you wrote, `bugfix`, declares that contract. A session loads it, edits `src/auth.ts` and answers "Fixed: the null check was missing." with no report. The Stop hook blocks once with:

    SKILL_CONTRACT_UNMET bugfix (contract v1): missing debug-report. Fix: debug-report: print the DEBUG REPORT with real values for Symptom, Root cause, Fix, Evidence. If an item truly does not apply, run '<gstack>/bin/gstack-skill-contract' waive <item> --reason "<why>" (this session only; counted as a miss for follow). This blocks once.

The model prints the DEBUG REPORT and stops. The record reads `met_after_block`.

### When the Stop hook checks

The hook checks the most recently loaded skill that declares a contract, and only when the turn is a final one:

- the last assistant message has a STATUS line (`STATUS: DONE`, `Status: DONE_WITH_CONCERNS`, `**Status:** BLOCKED` and the like), or
- the session is headless or unattended (`gstack-session-kind`), or
- the turn does not end on a question to the user (a last paragraph ending in "?", an AskUserQuestion call, or `NEEDS_CONTEXT`).

So an interactive session that pauses to ask a question is never blocked. When Claude Code says a Stop hook already continued this turn (`stop_hook_active`), the hook never blocks: after its own block it records the result (`met_after_block` or `miss`). On a final turn it also allows the stop while Agent dispatches are still running (no result yet, or launched in the background with no completion notice naming that agent), because their outputs may still arrive, and records the run as `deferred`. Once the same agents have been running for 10 minutes since the stop that first saw them, they count as stalled and the contract is checked at the next stop. In a headless or unattended session (no one answers, so ending the turn ends the session and the agents' results never arrive) the hook blocks that stop instead, with `SKILL_CONTRACT_AGENTS_RUNNING` naming the running agents, on every stop until they report back or stall. Because Claude Code can fire Stop before the turn's last lines reach the transcript file (about 200 ms late in a smoke run), the hook re-reads the file until it holds the payload's `last_assistant_message`, for at most 2 seconds (`readSettledTranscript` in `lib/skill-gates.ts`, the loop the skill gates share). If the message never shows up, it counts that message as the turn's final text. A single read could miss the final report and block a finished run, or miss the skill load and let an unfinished one through.

It blocks at most once per skill run. If the model stops again with the contract still unmet, the stop is allowed and the run is recorded as a miss.

### Records

Each session has one record, `$GSTACK_STATE_ROOT/skill-contracts/<session id>.json`, written atomically (mode 0600) before any block. Each skill run in it has an outcome: `met`, `met_waived`, `blocked`, `met_after_block`, `miss` or `deferred` (stopped while its agents were still running, not yet checked; `report` re-checks it against its transcript). The hook's decisions also go to `$GSTACK_STATE_ROOT/hooks/skill-contract.log`.

## Commands

### check

    gstack-skill-contract check --transcript <path> --skill <name> [--skill-file <SKILL.md>] [--json]

A pure function of a Claude Code transcript or a Codex rollout (the JSONL a hook payload's `transcript_path` names, under `~/.claude/projects/` or `~/.codex/sessions/`). The contract comes from the installed skill's frontmatter (on Codex, gstack's own copy of the skill), or from `--skill-file`. It prints each item as met, missing or waived. The model never records anything itself, so evals can run the same check on their own transcripts.

### report

    gstack-skill-contract report [--json] [--session <id>]

Lists misses by skill and item, then each missed run. A miss is a run that was blocked and never fixed, stopped again unmet, or met only through a waiver. A run still marked `blocked` is re-checked against its transcript when the file is still there, so a run fixed after its block reads `fixed_after_block`, not a miss.

### waive

    gstack-skill-contract waive <item> --reason "<why>" [--skill <name>]

The escape for an item that truly does not apply (a docs-only change has nothing to test). It is stateless: it checks its arguments and prints an acknowledgement. `check` finds the waiver by reading this Bash call in the transcript, for this session only, and a waived item still counts as a miss for follow. A waive call that failed, has no reason, or names another skill does not count.

## Exit codes and errors

`gstack-skill-contract` exit codes are stable.

<a id="exit-0-met"></a>
### 0: met (SKILL_CONTRACT_MET)

`check`: every item is met or waived. `report` and `waive`: done.

<a id="exit-1-unmet"></a>
### 1: unmet (SKILL_CONTRACT_UNMET)

At least one item is missing. Text output starts with the same line the Stop hook would block with. Do what each item's Fix says, or waive an item that does not apply.

<a id="exit-2-usage"></a>
### 2: usage (SKILL_CONTRACT_USAGE)

A missing or malformed argument: `check` without `--transcript` and `--skill`, `waive` without an item id or `--reason`, or an item the named skill's contract does not have. `gstack-skill-route` uses 2 the same way (SKILL_ROUTE_USAGE).

<a id="state-error"></a>
<a id="exit-3-state-error"></a>
### 3: state error (SKILL_CONTRACT_STATE_ERROR)

A file could not be read or written: the transcript is missing or over 32 MiB, the session record is corrupt, or the state root is not writable. The Stop hook fails open on these and prints one stderr line:

    gstack-skill-contract: SKILL_CONTRACT_STATE_ERROR <path>: <cause>; stop allowed, miss not recorded (see docs/skill-routing-and-contracts.md#state-error)

The stop goes through and nothing is recorded. Fix the named path: make `$GSTACK_STATE_ROOT` writable, or delete a corrupt `skill-contracts/<session>.json` (it only holds this session's outcomes). An invalid contract block in a skill's frontmatter is reported the same way, naming that `SKILL.md`. A hook that runs past its 5 second deadline also fails open here.

<a id="exit-4-unknown-shape"></a>
### 4: unknown transcript shape (SKILL_CONTRACT_UNKNOWN_SHAPE)

The file is not a transcript this checker understands: a Claude Code transcript with no user or assistant records, or message content that is neither text nor a block list, or a Codex rollout with no message records or a record shaped in a way the reader doesn't know. That usually means Claude Code or Codex changed its format. The Stop hook fails open with a state error line and adds one to `$GSTACK_STATE_ROOT/hooks/skill-contract.canary.json`. A rising canary count means the parser needs an update.

<a id="exit-5-no-contract"></a>
### 5: no contract (SKILL_CONTRACT_NO_CONTRACT)

No installed skill has that name, its `SKILL.md` declares no contract, or the contract block is invalid (the message names the problem, such as an unsupported version or an unknown kind).

<a id="exit-6-not-loaded"></a>
### 6: not loaded (SKILL_CONTRACT_NOT_LOADED)

The transcript never loads the skill, so there is nothing to check.
