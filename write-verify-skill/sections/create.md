<!-- AUTO-GENERATED from create.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
<!-- The create pass derives from pstack's create-verification-skill (Lauren Tan, MIT), rewritten for gstack and joined to its evidence tools. See NOTICE.md. -->
## Create: ask the repo, write the skill, seed the map, run it once

The reader of what you write is the next agent. It has never seen this app, it is in the middle of another task, and it takes every line literally. Write for that reader.

### 1. Ask the repo first

Answer five questions from the code, the scripts and the docs. Ask the user only what the repo cannot tell you, and say which question you asked.

| Question | Where the answer lives | What to write down |
|---|---|---|
| **Surface** | routes, commands, menus, the README | what a person touches. A repo can have several. Pick the main one and list the rest. |
| **Start** | package scripts, a Makefile, the quickstart | the command, the port, the env vars, the seed data, how sign-in works |
| **Drive** | harnesses that already exist | the repo's own browser specs, expect scripts, PTY or tmux helpers, endpoints, a debug port |
| **Observe** | what the app can show | screens, terminal output, API responses, logs, exit codes, changed records |
| **Isolate** | ports, data folders, profiles | whether two instances can run side by side |

Use an existing harness before writing a recipe. Only when the repo has none, pick a generic one: `/browse` for a web or desktop UI, a PTY or tmux session for a CLI or TUI, plain HTTP for a service.

Two runs that cannot be kept apart (one shared port, one shared profile) are a fact for the generated skill to state. It refuses to share one instance between two runs. A refused run costs a minute. A corrupted session costs the user's work.

**If the checkout does not build or start, stop here.** Fix the start, or report exactly what failed, before writing a skill. A skill written on a base that cannot start records the wrong steps. One exception: a missing file that nothing serves (an empty static folder, a sample config) may be created. Mark it as verification scaffolding in a comment and remove it at cleanup.

### 2. Write the skill

Write `.claude/skills/verify-<app>/SKILL.md`. Its frontmatter has `name: verify-<app>`. Its `description` says which app it covers, which surface, and the moment an agent should reach for it. Without frontmatter the host never registers the skill. Six sections follow, each filled from what step 1 found, with no placeholder left:

- **Launch.** The exact command, and the line or prompt that says the app is usable rather than merely running. A database can answer its health check while its migrations are still going. Launch works from an empty data folder and includes migrations and seed data. A CLI or TUI has nothing to keep alive: build it up front, and give each drive a PTY or tmux session of its own.
- **Doctor.** One read-only check that says whether this instance is worth driving: process up, expected build, port owned by this run, sign-in valid. An agent runs it first whenever something looks off, so give it one command that other skills can call too.
- **Drive.** The recipe, built from selectors and commands that exist in this repo today. Copied examples are worse than nothing. Handles that survive a redesign come first: accessible names, `data-*` attributes, prompt text, route paths. Screen coordinates last.
- **Evidence.** Which artifacts count as proof, and the folder they land in. No cleanup step touches that folder.
- **Cleanup.** How to stop what the run started, by the process id or port recorded at launch.
- **Helpers.** Each script the skill ships, marked executable, and the exact line that calls it. A script whose call the reader has to dig out of the source is not a helper.

#### The proof standard the Evidence section states

- Take the path a person takes, not a test-only endpoint or an internal setter.
- Capture two things: what was done, and what the app looked like afterwards. The last screen by itself proves little.
- Check the side effect: the file written, the row inserted, the message sent.
- A stand-in for an outside system belongs only where production code already draws that boundary.
- Trust a dry run or test mode for what it skips only after watching what it touches: files, network, git refs. Some dry runs still open a browser or call the network.

### 3. Start the feature map

Follow the feature map section: a `features/README.md` beside the `SKILL.md`, and a file for each of the three to five main user-facing features you can identify from routes, commands, menus or docs. A journey that needs a record the seed does not create has failed. The reason goes into that feature's traps. The journey is not loosened to pass.

### 4. Run it once before you hand it over

Do what the generated skill says, from Launch through Cleanup, and drive **one** mapped feature while doing it. That single feature is what shows the skill works. The rest of the map is for the runs that follow. Then look for the evidence at the path the skill names. If cleanup removed it, the skill has failed this step.

Fix what failed and run again. Each failed attempt gets the generated cleanup too. Otherwise a broken try leaves a process or a port behind.

The real target is sometimes out of reach, and the skill gets proved somewhere else: a container instead of a fresh machine, a local stack instead of a remote one. In that case list what the stand-in set up that the real target will not have. Nobody has proved those steps. They stay open until the skill runs on the real target.

### 5. Wire it to the rest of gstack

Write these into the generated skill only where gstack is installed here. The skill has to run without them.

- **One command for the whole proof.** Make the proof a single helper command (launch, Doctor, one feature, capture, cleanup) and name it in the Evidence section. Then record the run: `~/.claude/skills/gstack/bin/gstack-evidence run --label verify-<app> -- <that command>`. The label keeps the run's exit code and the tree it ran on, and `gstack-evidence check --label verify-<app> --expect-cmd '<that command>'` says whether that record still stands for the current tree. The record is bound to the exact command text, so a changed command needs a new run.
- **A headless suite that already exists.** When the repo declares one in `.gstack/e2e.json`, the Drive section calls it with `gstack-e2e-receipt run --suite <name> -- <command>` and the feature map says which features that suite covers. Do not write a second harness for them.
- **A bug.** A failed drive goes to the user as a finding, or gets fixed when they asked for fixes, with a failing test first. It never becomes a workaround inside the verify skill.

### 6. Hand it over

Tell the user:

- the skill's path and its one command;
- the feature you drove and where its evidence is;
- which questions the repo could not answer and you had to ask;
- which mapped features have not been driven yet.

Point them at `/write-verify-skill maintain` for keeping the map current as the app changes. Leave cadence to them, and say how often to run it only when they ask.
