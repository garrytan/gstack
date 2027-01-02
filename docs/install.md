# Install details

The README leads with the plain-English install prompt. This page holds the full
reference: installing by asking your agent, manual shell commands for Capy,
Claude Code, and Codex CLI, the core default install and opt-in skill packs,
which updates you get, what setup needs and how long it takes, team mode, the
hooks setup registers in Claude Code, agent harness registration, platform notes,
what to do when something is wrong, and how to remove gstack.

## Install by asking your agent

Open [Capy](https://capy.ai), [Claude Code](https://docs.anthropic.com/en/docs/claude-code), or Codex CLI and say:

```text
Install gstack from https://github.com/garrytan/gstack
```

Your agent reads the setup recipe from `README.md` and runs the matching installer for your host:

- **Capy:** runs the one-shot Drive + machine bootstrapper (`capy/bootstrap.sh`), which auto-detects your Drive, installs `capy/skill/gstack/` without overwriting `preferences.yaml`, writes a safe ask-before-merge `AGENTS.md` loader, and verifies `gstack: ok`:
  ```bash
  git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git /tmp/gstack-bootstrap && bash /tmp/gstack-bootstrap/capy/bootstrap.sh
  ```
- **Claude Code:** clones into `~/.claude/skills/gstack` and runs `./setup` (core skills plus `/gstack-upgrade` by default; pass `--yes` in non-interactive shells if Bun is missing or below 1.3.3). Claude Code lists installed skills itself, so `CLAUDE.md` needs no skill list — add the `/browse` rule only if you opt into the `browser` pack (`./setup --pack browser` or `./setup --add-include browse`):
  ```bash
  git clone --branch stable --single-branch --depth 1 https://github.com/garrytan/gstack.git ~/.claude/skills/gstack && cd ~/.claude/skills/gstack && GSTACK_UPDATE_CHANNEL=stable ./setup
  ```
  Or install the [Claude Code plugin](claude-plugin.md) with `/plugin marketplace add garrytan/gstack` and `/plugin install gstack@gstack` (or `/plugin install gstack --marketplace garrytan/gstack` on Claude Code 2.1.275+), then run `/gstack:gstack-setup`.
- **OpenAI Codex CLI:** clones and runs `./setup --host codex` (or `~/.claude/skills/gstack/setup --host codex` if already installed for Claude Code), then invokes skills with `$` mentions (`$review`, `$gstack-ship`, `$office-hours`):
  ```bash
  git clone --branch stable --single-branch --depth 1 https://github.com/garrytan/gstack.git ~/gstack && cd ~/gstack && GSTACK_UPDATE_CHANNEL=stable ./setup --host codex
  ```

## Skill packs (core default and opt-in packs)

Bare `./setup` installs the **core** pack plus the always-enabled `/gstack-upgrade` updater (14 skills total), keeping startup context small and focused: `office-hours`, `autoplan`, `plan-ceo-review`, `plan-eng-review`, `review`, `ship` (`/gstack-ship`), `land-and-deploy`, `captain`, `benchmark`, `ci-audit`, `careful`, `freeze`, `unfreeze`, and `gstack-upgrade`.

Every other skill stays in the repository, listed in [`packs/skill-packs.json`](../packs/skill-packs.json), and is installed only when you opt in:

| Pack | Skills | What it adds |
|------|--------|--------------|
| `core` (default) | 13 (+ `gstack-upgrade`) | Core engineering loop: `office-hours`, `autoplan`, `plan-ceo-review`, `plan-eng-review`, `review`, `ship`, `land-and-deploy`, `captain`, `benchmark`, `ci-audit`, `careful`, `freeze`, `unfreeze` |
| `design` | 6 | `design-consultation`, `design-html`, `design-motion`, `design-shotgun`, `design-taste`, `plan-design-review` |
| `ios` | 6 | `ios-clean`, `ios-design-guidelines`, `ios-design-review`, `ios-fix`, `ios-qa`, `ios-sync` |
| `browser` | 6 | `browse`, `open-gstack-browser`, `pair-agent`, `scrape`, `setup-browser-cookies`, `skillify` |
| `release` | 8 | `build-check`, `canary`, `document-release`, `gstack-upgrade` (always enabled), `landing-report`, `merge-queue`, `modernize`, `setup-deploy` |
| `ops` | 11 | `benchmark-models`, `complexity-killer`, `context-restore`, `context-save`, `eval-plan`, `health`, `learn`, `product-funnel`, `retro`, `runaway-stopper`, `ubicloud` |
| `dev-tools` | 15 | `claude-code`, `codex`, `deslop-shared-libs`, `devex-review`, `diagram`, `digital-twin`, `document-generate`, `guard`, `make-pdf`, `plan-devex-review`, `plan-tune`, `port`, `spec`, `test-audit`, `write-skill` |
| `gbrain` | 2 | `setup-gbrain`, `sync-gbrain` |
| `full` | all of them | `core` plus every opt-in pack above |

```bash
~/.claude/skills/gstack/setup                            # default core + /gstack-upgrade
~/.claude/skills/gstack/setup --add-include digital-twin # add opt-in skills without replacing saved packs/includes
~/.claude/skills/gstack/setup --pack design,browser      # set the complete saved opt-in pack list (replaces skill_packs)
~/.claude/skills/gstack/setup --pack full                # enable every pack in the registry
~/.claude/skills/gstack/setup --include codex,retro      # replace saved single-skill includes ("" clears)
GSTACK_SKILL_PACKS=design ~/.claude/skills/gstack/setup  # one-shot override without changing saved config
```

`--pack` replaces the saved `skill_packs` list (include every opt-in pack you want active together, or use `--add-include` to add skills incrementally without dropping existing packs). Both flags work with `--host codex` and other supported hosts, and `bin/gstack-relink` respects saved `skill_packs` and `skill_includes`. Re-running `~/.claude/skills/gstack/setup --pack core` drops saved opt-in packs while keeping saved single-skill includes; add `--include ""` (`~/.claude/skills/gstack/setup --pack core --include ""`) to clear saved includes too and restore a core-only install (user-owned skills are left untouched). See [docs/skills.md](skills.md#default-install-core-and-opt-in-packs) for skill descriptions.

### What an upgrade keeps

The core default is for new installs. An upgrade never takes skills away on its own:

- **An install from before skill packs (older than 1.106.4.0) keeps every skill it has.** The first upgrade saves those skills in `skill_includes` and its summary says how many it kept. A skill you turned off with `disabled_skills` stays off.
- **Packs you chose stay your choice,** whether you pass `--pack` during the upgrade or saved `skill_packs` before it.
- **Whatever an upgrade does remove is named** in that host's summary row, with the reason: gstack retired it, it has a new name, you turned it off, or it isn't in the packs you chose. After an unattended upgrade, the next interactive gstack skill you run tells you once.
- **If an upgrade to 1.106.4.0 through 1.114.0.0 already removed skills you had,** gstack tells you once which ones and reinstalls nothing. This brings every skill back:

  ```bash
  cd ~/.claude/skills/gstack && ./setup --refresh-registered --pack full
  ```

To go down to the default set, run `./setup --refresh-registered --pack core --include ""`. Skills of your own, including ones with the same name as a gstack skill, are never touched.

## Which updates you get

A new install follows the `stable` channel, the tagged release (Monday and Thursday at most once every 72 hours, an important fix within about a day, never more than a week stale, plus verified security and regression fixes), instead of every merge to main. `./setup` records this the first time it runs on a machine and prints it. The Claude Code and Codex commands above clone the release itself. A clone of `main` starts at main's latest commit, and the updater never moves a checkout backwards, so it moves onto releases at the next cut that passes it (within a few days). If you had gstack before and `~/.gstack` is still there, your old channel stays. Should `/gstack-upgrade` then stop with `origin/main does not name a commit`, run `gstack-config set update_channel stable` as below and upgrade again. A gstack contributor's checkout (marked by `bin/dev-setup`, on a branch other than origin's default `main`, or carrying local commits) and a Capy crew machine (its installer records `main`) follow `main` instead, and an install set up before stable became the default keeps following `main`. To switch, run `~/.claude/skills/gstack/bin/gstack-config set update_channel main` (every merge) or `~/.claude/skills/gstack/bin/gstack-config set update_channel stable` (releases only). Details: [docs/releases.md](releases.md#channels).

## How long setup takes

`./setup` took 31 seconds after the clone on a 4-vCPU Linux cloud machine (v1.91.13.0, clean HOME, including the binary build and the Chromium download). Slower networks and laptops take longer.

## Requirements, in detail

**Requirements:** [Git](https://git-scm.com/), [Bun](https://bun.sh/) v1.4.2+ (the tested version; setup refuses Bun older than 1.3.3, which would let compiled tools read a project's `.env`, warns in between, and auto-installs a pinned, checksum-verified build when you pass `--yes`, set `GSTACK_INSTALL_BUN=1`, or confirm its interactive prompt), and [Node.js](https://nodejs.org/) (Windows only), plus your coding agent ([Capy](https://capy.ai), [Claude Code](https://docs.anthropic.com/en/docs/claude-code), Codex CLI, or another host in [docs/hosts.md](hosts.md)). **Recommended on macOS:** the [Aside](https://aside.com) browser (macOS 15+) — browser skills, `/make-pdf`, and `/diagram` drive it first, with your real logged-in sessions. Without it, `./setup` builds gstack's own bundled browser and the same skills use that.

## Team mode

From inside your repo, paste this. Switches you to team mode, bootstraps the repo so teammates get gstack automatically, and commits the change:

```bash
(cd ~/.claude/skills/gstack && ./setup --team) && ~/.claude/skills/gstack/bin/gstack-team-init required && git add .claude/ CLAUDE.md && git commit -m "require gstack for AI-assisted work"
```

No vendored files in your repo, no version drift, no manual upgrades. Every Claude Code session starts with a fast auto-update check (throttled to once/hour, network-failure-safe, completely silent). Team mode follows the same `stable` update channel by default (see [Which updates you get](#which-updates-you-get)).

Swap `required` for `optional` if you'd rather nudge teammates than block them.

`required` blocks skills with a hook that runs on [Node.js](https://nodejs.org/), so every teammate needs Node.js on PATH, on every OS. With Claude Code 2.1.295 or later the hook also blocks when it can't run (no Node.js, or a missing `.claude/hooks/check-gstack.cjs`); older Claude Code lets skills through in that case.

## Hooks that `./setup` registers

`./setup` registers the hooks below in `~/.claude/settings.json`, every one pointing at the canonical install. In team mode it registers the `SessionStart` auto-update hook (`gstack-session-update`; `./setup --no-team` skips it). It asks before registering the AskUserQuestion `PreToolUse` (preference enforcement) and `PostToolUse` (deterministic answer capture) hooks that `/plan-tune` uses at runtime; `./setup` never writes them silently (`--plan-tune-hooks` says yes and `--no-plan-tune-hooks` says no without the question). `docs/uninstall.md` lists the same families when telling you what to remove by hand.

`./setup` also registers one default-on Stop hook:
`gstack-timeline-stop` (closes dangling session-timeline entries when a session
is interrupted; fail-open — 2s internal budget, always exits 0, can never block
a session). Opt out persistently with `./setup --no-timeline-stop-hook` — the
choice lands in the `timeline_stop_hook` config key, survives upgrades, and an
explicit "no" removes a live registration. `GSTACK_TIMELINE_STOP_HOOK=no` and
`gstack-config set timeline_stop_hook no` work too (flag > env > config).
`./setup --no-team` skips it for that run, `gstack-settings-hook remove-source
--source gstack-timeline-stop` removes it by hand, and `gstack-uninstall`
removes it too.

One more hook is on by default: the destructive-command check (a `PreToolUse`
hook on every Bash and PowerShell command). It asks nothing and only refuses a
wipe of a disk, the home folder, or a system or personal folder. For every
/careful check in every session, run `gstack-config set destructive_guard on`;
turn it off with `./setup --no-destructive-guard` or `gstack-config set destructive_guard off`.
Skill contracts (a `Stop` hook that blocks once when a contract skill ends
without its required outputs) and skill routing (a `UserPromptSubmit` hook that
names the gstack skill a prompt fits) are off by default; turn either on with
`./setup --skill-contracts` / `./setup --skill-routing` (or `./setup --host codex --skill-contracts`
/ `--skill-routing` on Codex, plus trusting the hook in `/hooks`),
`gstack-config set <name> on` followed by `./setup` (or `./setup --host codex`),
or `GSTACK_SKILL_CONTRACTS=on` / `GSTACK_SKILL_ROUTING=on` in both setup and the host session. See
[skill-routing-and-contracts.md](skill-routing-and-contracts.md). The
opt-in skill gate (`./setup --ceo-review-gate`)
register their own hooks the same way; see [skill-gates.md](skill-gates.md).

Hook registration is canonical-only: every hook command points at the stable
`~/.claude/skills/gstack` install, never the tree setup ran from, so deleting
a worktree or Conductor workspace can't leave dead hooks erroring in your
sessions. Every `./setup` run also heals first: `gstack-settings-hook
prune-stale --repoint` removes dead gstack hook entries, re-points stale ones
at the stable install, and collapses duplicates, printing one line (and
writing a backup beside the file) only when it changed something.

## Agent harnesses

Run inside OpenClaw, Hermes or a Dot, `./setup` also registers gstack's skills
with that harness, in the harness's own skills folder, and prints every path
it wrote. It never does this when `--host` names another host or with
`--local`. Turn it off with `./setup --no-harness-auto` or
`GSTACK_HARNESS_AUTO=0`. Per-harness details, any other harness, and why QM is not available yet: [hosts.md](hosts.md#agent-harnesses).

## Platform notes

macOS and Linux get full support. Windows and Gemini models get minimal support: install and the core skills work, and nothing more is promised. See [support tiers](support-tiers.md).

**macOS:** everything runs. With the [Aside](https://aside.com) browser (macOS 15+) open and signed in, the browser skills, `/make-pdf` and `/diagram` use it and your real sessions; otherwise they use the bundled browser `./setup` builds. gstack never installs Aside.

**Linux:** everything runs on the bundled browser; Aside is macOS-only, so the readiness probe says `NEEDS_ASIDE: Linux` once and the skills use gstack's own Chromium. If Chromium installs but cannot launch because the host blocks unprivileged user namespaces (Ubuntu 24.04+ AppArmor default), set `GSTACK_CHROMIUM_NO_SANDBOX=1`.

**Windows users:** gstack works on Windows 11 via Git Bash or WSL. Aside is macOS-only, so on Windows (and Linux) the browser skills, `/make-pdf`, and `/diagram` always use gstack's bundled browser. Node.js is required in addition to Bun — Bun has a known bug with Playwright's pipe transport on Windows ([bun#4253](https://github.com/oven-sh/bun/issues/4253)). The browse server automatically falls back to Node.js. Make sure both `bun` and `node` are on your PATH.

**Known issue: Windows Smart App Control** ([#2595](https://github.com/garrytan/gstack/issues/2595)). gstack's compiled binaries (`browse`, `find-browse`, `design`, `pdf`, `gstack-global-discover`) are built on your machine and unsigned, so Windows 11 with Smart App Control on refuses to start them; Git Bash shows `Permission denied`. setup detects this, names the blocked binaries and the skills that need them, and `gstack-doctor` reports them as `blocked`. Today's workarounds are running gstack inside WSL, or turning Smart App Control off. Details: [troubleshooting](troubleshooting.md#windows-smart-app-control). The sidebar terminal uses Consolas on Windows, so its text no longer renders spaced out.

From PowerShell, `.\setup.ps1` (same arguments as `./setup`) checks that Git for Windows, Bun and Node.js are on PATH, prints the `winget` command for any that are missing, and otherwise runs `./setup` in Git Bash.

On Windows without Developer Mode (MSYS2 / Git Bash), `setup` falls back to file copies instead of symlinks because `ln -snf` produces frozen copies that don't refresh on `git pull`. **Re-run `cd ~/.claude/skills/gstack && ./setup` after every `git pull`** so your skill files match the repo. `setup` prints a one-line note reminding you. Unix and WSL keep symlinks and don't need the re-run.

## When something is wrong

**Not sure what's wrong?** Run the doctor: `~/.claude/skills/gstack/bin/gstack-doctor`
(on other hosts, `./setup --status` in your gstack checkout ends with the
doctor's absolute path). Without starting a skill or spending anything, it
prints one row per check (install, state root, Bun, hooks, Codex and its cached
model probe, artifacts sync, the browse bundle, the other compiled binaries,
Claude Code, your largest session journal and recent
/autoplan guard codes), each `ok`, `warn`,
`not configured` or `fail` with the command that fixes it. It exits non-zero
only on `fail`. `--live` also runs the paid Codex model check (one short call).
Paste its output into bug reports.

**A message says `not run`, `unavailable` or names a fix?** Look it up in
[docs/troubleshooting.md](troubleshooting.md): every gate message gstack
prints, what it means, what was kept, and the command that fixes it.

**Claude says it can't see the skills?** Check that they are installed (`ls ~/.claude/skills`) and restart Claude Code; it lists every installed skill with its description, so CLAUDE.md does not need to enumerate them (a pasted list goes stale with each release). If a specific skill is missing, check whether it lives in an opt-in pack (`./setup` installs core plus `/gstack-upgrade` by default; add packs with `~/.claude/skills/gstack/setup --pack <name>` or a single skill with `~/.claude/skills/gstack/setup --add-include <skill>`). Your project's `CLAUDE.md` needs no `## gstack` section unless you install the opt-in `browser` pack (`~/.claude/skills/gstack/setup --pack browser` or `~/.claude/skills/gstack/setup --add-include browse`), in which case it only needs the browsing rule:

```
## gstack
Use /browse from gstack for all web browsing. Never use mcp__claude-in-chrome__* tools.
```

If an older install prompt left an "Available skills:" line in your CLAUDE.md, delete it.

Skill not showing up, stale install, Codex skill descriptions, prefix modes, disabling skills, Chromium install problems: [quick answers](troubleshooting.md#quick-answers).

## Plain Markdown notes and Owner Card

`./setup` also creates non-destructive starter files under your state root (`~/.gstack/owner.md` — a 10-line Owner Card template — and `~/.gstack/notes/README.md`) if they do not already exist. Existing files and directories are never overwritten, and bare `./setup` never writes into your project repository or edits `CLAUDE.md` / `AGENTS.md`. To scaffold a `notes/` folder in a specific project directory and print the `CLAUDE.md` / `AGENTS.md` instruction snippet, run `./setup --init-notes /path/to/project`. See [docs/plain-notes.md](plain-notes.md).

## Uninstall

See [uninstall.md](uninstall.md).
