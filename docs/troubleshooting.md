# Troubleshooting gstack messages

Find the message you saw, then follow its fix. Every check gstack runs ends in
one of three states:

- **ran**: the check executed. It may still have found problems.
- **not run**: gstack chose not to run it (you turned it off, or nothing applied).
- **unavailable**: gstack tried and could not run it. This is missing coverage,
  never a pass.

A message that is not `ran` has this shape:

```
<check>: not run (<reason>). Fix: <command>
<check> unavailable: <reason> (<detail>). No review ran; this is missing coverage, not a pass. Fix: <command>
<check>: ran, verdict unverified (<reason>). Fix: read the output above
```

Search this page for the words after `unavailable:` or `not run (`. Each
section has a stable link anchor; the reason codes and anchors come from
`lib/gate-outcomes.ts` and `lib/result-codes.ts`, and a free test verifies every
emitted anchor resolves to its target file.

> **Running a Capy crew, pre-gate, merge queue, or eval wave?** Crew, pre-gate,
> ship-queue, receipt, token-budget, unattended-artifact, and field-wave codes
> live in [crew/docs/troubleshooting.md](../crew/docs/troubleshooting.md).

<a id="gstack-doctor"></a>
### Check readiness before a skill runs

Run `~/.claude/skills/gstack/bin/gstack-doctor` (other hosts: `./setup --status`
in your gstack checkout prints the doctor's absolute path). It prints one row
each for the install, state root, Bun, hooks, Codex, the cached Codex model
check, artifacts sync, the browse bundle, the other compiled binaries,
Claude Code, the largest session journal and recent
/autoplan guard codes. Each row is `ok`, `warn`,
`not configured` or `fail` with its fix; only `fail` exits non-zero. It makes
no paid call: the Codex rows report the cached model check and its age, and
`--live` runs that check once. Paste its output into bug reports.

<a id="doctor-scan-repo"></a>
### Scan an untrusted repository before opening it (`gstack-doctor --scan-repo`)

Run `~/.claude/skills/gstack/bin/gstack-doctor --scan-repo [path] [--json]`
before opening or running Git, an IDE, a Dev Container, or an agent inside an
untrusted repository (omitting `path` scans the current directory). The scan is
strictly static and read-only in pure TypeScript: it never runs `git`, shells,
or files from the target repository, refuses symlinks that point outside the
repository root, and fails closed if a config file is unreadable, oversized, or
malformed. It is designed for quiescent untrusted checkouts prior to opening
(using component-wise symlink containment, `O_NOFOLLOW | O_NONBLOCK` opens,
Linux `/proc/self/fd` verification, and POSIX inode checks rather than native
FFI against concurrent local filesystem mutators).

It checks five threat classes:

- **Git config, hooks, and attributes** — `.git/config`, `config.worktree`,
  bare-repository `config`/`hooks/`, `.gitmodules`, `.gitconfig`,
  `.git/hooks/*` (non-`.sample` files), `.gitattributes` (root and nested),
  and `.git` worktree `gitdir:` / `commondir` pointers for execution hooks,
  shell aliases, credential helpers, `ext::` transports, custom
  filter/diff/merge drivers, or out-of-root redirects.
- **IDE auto-run and executable overrides** — `.vscode/tasks.json` (JSONC and
  Unicode-escape aware) for `runOptions.runOn: folderOpen` or custom shell
  overrides, plus `.vscode/settings.json` (including language override blocks)
  and root or subdirectory `*.code-workspace` files (including `path` and
  `file://` member folders) for executable and terminal environment overrides.
- **Dev Containers** — `.devcontainer.json`, `.devcontainer/*/devcontainer.json`,
  and structurally parsed `dockerComposeFile` YAML files for host-side
  `initializeCommand`, `privileged` flags, unconfined capabilities, and
  sensitive host mounts (`mounts`, `workspaceMount`, and `runArgs` touching
  `docker.sock`, `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, bare `$HOME`
  or `/home/<user>` / `/Users/<user>`, `/run`, `/etc`, or `/`).
- **Repo-local agent and MCP configs** — `.mcp.json`, `.cursor/mcp.json`,
  `.vscode/mcp.json`, `.claude/settings*.json`, `.codex/config.toml`, and
  `.codex/hooks.json` for local commands, lifecycle hooks, environment
  overrides, or disabled sandboxes.
- **Invisible Unicode and bidirectional spoofing** — Unicode Tags
  (`U+E0000..U+E007F`), bidirectional overrides/isolates/marks (Trojan Source),
  and zero-width or variation-selector smuggling clusters in agent instructions.

Exit codes: `0` clean, `1` findings or fail-closed warnings, `2` usage error.
Pass `--json` for machine-readable output (`{ ok, root, scanned_files, findings, warnings }`).

---

## Quick answers

Fast fixes for the most common setup, skill, and browser issues. The sections below cover every status, warning, and error message in depth.

**Skill not showing up?** Run `./setup --status` from your gstack checkout. It
prints every install (host, scope, version, skills directory, source checkout)
and, for a `stale`, `missing` or `unregistered` row, the exact command that fixes
it. The usual fix is to re-run setup from that row's source for that host, e.g.
`cd ~/.claude/skills/gstack && ./setup` (Claude) or `cd ~/gstack && ./setup --host codex`.
A project install lives in the project's `.claude/skills/gstack` or
`.agents/skills/gstack`; run its `setup` from inside the project.

**Cursor freezes on load, or an agent's gstack skills went missing after an upgrade?** Each checkout now renders skills only for the agents installed from it (#1694). `./setup --status` lists them; `./setup --host <name>` adds one back. Pruned copies are in `~/.gstack/backups/host-renders/<time>-<id>/`, with every path in its `prune.log` ([host renders pruned](#host-renders-pruned)).

**`/browse` (or `/qa`, `/design-review`) says `NEEDS_ASIDE` or `ASIDE_NOT_RUNNING`?** That's the probe telling you it's about to use the fallback browser. Want Aside? Open the app and sign in — `aside --version` should print a version and `aside repl 'console.log("ok")'` should print `ok` — then re-run. gstack never installs it for you. Want the fallback on purpose while Aside is open? `GSTACK_SKIP_ASIDE=1` makes every skill, the renderer, and `./setup` treat Aside as absent. When Aside is absent the probe prints `NEEDS_ASIDE: <OS>` and skills trust that line for the macOS-only download pitch; `GSTACK_PLATFORM` overrides the OS it names, for tests and unusual hosts (set it in your shell — gstack never reads it from a project `.env`).

**`/browse` missing or fails on the fallback browser?** `/browse` lives in the opt-in `browser` pack — install it with `cd ~/.claude/skills/gstack && ./setup --pack browser` (or `./setup --add-include browse`). If it is already installed and the fallback browser fails, rebuild it with `cd ~/.claude/skills/gstack && bun install --production --frozen-lockfile && bun run build`.

**`/make-pdf` or `/diagram` can't render?** Same two paths: with Aside open they print through Aside (`bun run ~/.claude/skills/gstack/bin/gstack-render.ts some.html --screenshot /tmp/out.png` tests it directly, and its first line, `ENGINE=aside` or `ENGINE=browse`, names the browser that actually rendered); without it they use the bundled browser, so `bun run build` is the fix.

**Stale install?** Run `/gstack-upgrade` — or set `auto_upgrade: true` in `~/.gstack/config.yaml`.
On Codex and the other non-Claude hosts, upgrade from a terminal: find the
checkout in the `source` column of `./setup --status`, then
`cd <source> && git pull && ./setup --host <host>`, and start a new session.

**Typing into a specific field with the fallback browser?** `browse type --selector '<css>' <text>`
types into that element; bare `browse type <text>` types into whatever has focus.

**State in the wrong place, or a setting that won't stick?** `~/.claude/skills/gstack/bin/gstack-paths --explain` shows which directory gstack uses for its state and why. See [docs/state-root.md](state-root.md).

**Want shorter commands?** `cd ~/.claude/skills/gstack && ./setup --no-prefix` — switches from `/gstack-qa` to `/qa`. Your choice is remembered for future upgrades.

**Don't use some skills?** `gstack-config set disabled_skills make-pdf,pair-agent` stops registering them on every host, so their descriptions stop loading into each session. Claude Code updates right away; other hosts on their next `./setup --host <name>` or `/gstack-upgrade`. Their files stay installed, so a skill that calls a disabled one still works (you get a warning). Typos are rejected with the closest skill name, `gstack-upgrade` can't be disabled, and `gstack-config set disabled_skills ""` re-enables everything.

**Updating Codex skills across multiple `CODEX_HOME` profiles?** `gstack-config set` for `disabled_skills`, `skill_packs`, or `skill_includes` prints a shell-quoted apply command for each registered non-Claude install. Global custom Codex profiles (and default `~/.codex` installs when ambient `CODEX_HOME` points elsewhere) include `CODEX_HOME=<profile>` and `--global`, while project-local installs point at the project's `.claude/skills/gstack` or `.agents/skills/gstack` entry without `--global` so each printed command updates only that install.

**Never use plan mode?** `gstack-config set plan_mode_preamble off` leaves the "Plan Mode Safe Operations" and "Skill Invocation During Plan Mode" sections (about 1.6 KB per skill) out of every installed skill on the next `./setup` run; the command prints the exact `./setup --refresh-registered` line that applies it. Claude Code then serves a render under `~/.gstack/render/claude` instead of the committed files. Commands marked "PLAN MODE EXCEPTION — ALWAYS RUN" keep their marker. `gstack-config set plan_mode_preamble on` (the default) and another `./setup` bring the sections back. It matters for Claude Code, Copilot and OpenCode: hosts without plan mode (Codex and others) never carry these sections.

**Don't want gstack writing learnings to `~/.gstack`?** `gstack-config set operational_learnings off` stops operational and automatic learning writes right away (explicit user-stated non-operational `/learn` entries still work) and leaves the "Operational Self-Improvement" and "Capture Learnings" sections out of rendered skills on the next `./setup` run (persisting across `/gstack-upgrade`). `gstack-config set operational_learnings on` (the default) and another `./setup` turn them back on.

**Want namespaced commands?** `cd ~/.claude/skills/gstack && ./setup --prefix` — switches from `/qa` to `/gstack-qa`. Useful if you run other skill packs alongside gstack.

**Codex says "Skipped loading skill(s) due to invalid SKILL.md"?** Your Codex skill descriptions are stale. `${CODEX_HOME:-~/.codex}/skills/gstack` is a runtime directory, not the checkout: `./setup --status` shows the Codex row's source checkout. Fix: `cd <that source> && git pull && ./setup --host codex` — for a repo-local install, run it from inside the project.

**Chromium install failed or hung during `./setup`?** The bundled browser is
best-effort: setup records the reason, finishes registering every skill, and
prints which skills are affected (`/qa`, `/qa-only`, `/design-review`,
`/browse`, make-pdf, `/diagram`, `/pair-agent`). With Aside open, the browser
skills keep running in Aside and only the fallback engine is missing;
`/pair-agent` always needs the bundled browser. Fix the cause and re-run
`./setup` (which preserves your saved packs and includes; add `--pack browser` if you also want `/browse`). Knobs:
`GSTACK_PLAYWRIGHT_INSTALL_TIMEOUT=<seconds>` raises the download bound
(default 600) on slow links; `GSTACK_SKIP_PLAYWRIGHT=1` skips the Chromium
install entirely (CI, no-browser boxes); `GSTACK_CHROMIUM_NO_SANDBOX=1` is the
fix when Chromium installs but cannot launch because the host blocks
unprivileged user namespaces (Ubuntu 24.04+ AppArmor default, #2157).

**Setup ended with "Not registered (a skill you own already uses the name; left untouched)"?**
gstack only deletes or links over a skill entry it can prove it created: a
symlink into gstack, a directory carrying the `.gstack-owned` marker `./setup`
writes into every directory it creates, or a SKILL.md that is byte-identical to
gstack's or carries the generated `<!-- AUTO-GENERATED from ... -->` banner. A
`qa/` or `ship/` you wrote yourself is left untouched by `./setup`,
`gstack-relink`, and both prefix-mode flips, and the linker names it in the
final summary. Rename or move yours, or switch modes (`./setup --prefix` /
`--no-prefix`) so the names stop colliding. If you started your own skill from
a generated gstack SKILL.md and then edited it, that file is moved to
`~/.gstack/backups/skills/<timestamp>/<skill>/SKILL.md` before gstack's is
linked in, never deleted.

## Install check (`gstack-doctor --check`) and the Capy installer

`gstack-doctor --check` prints one `PASS | FAIL | SKIP <id>` row per component
and ends with `gstack: ok <revision> for=<workflow>` (exit 0) or
`gstack: fail <id,id>` (exit 1). Every FAIL row carries a `fix:` clause and one
of the codes below. Read the trailer directly; never pipe `--check` through
`tail` or another command whose exit status would replace the doctor's
(docs/capy-install.md).

<a id="doctor-component-missing"></a>
### `FAIL <id> — <detail>; fix: <command> (COMPONENT_MISSING; ...)`

**Meaning.** A component the selected workflow needs (`--for <skill>`,
`--require <csv>`, or by default every host profile installed from this
checkout) is not installed, not built, not current, or not authenticated. The
row names it: `claude` or `codex` (a host profile missing or stale), `patch`
(the Codex render lacks the model behavioral patch), `codex-cli` (the Codex CLI
is required and absent or not logged in), `browse-bundle` or `browser` (Chromium
does not launch or render).

**Fix.** Run the command in the row's `fix:` clause. For `browser`, that is
`<checkout>/bin/gstack-browser-ensure`, which installs Chromium on first use
when the installer skipped it (`SKIP browser (lazy; ...)`).

**Expected result.** The row turns `PASS` and the trailer reads `gstack: ok`.

<a id="doctor-runtime-below-minimum"></a>
### `FAIL runtime — bun <version> ... (RUNTIME_BELOW_MINIMUM; ...)`

**Meaning.** The Bun on `PATH` is absent, below gstack's security floor
(1.3.3: older Bun ignores the no-autoload compile flags, see
[bun-too-old](#bun-too-old)) or below the supported minimum (1.4.2,
`engines.bun`). The dashboard (`gstack-doctor` without `--check`) warns on
an untested version; `--check` fails it, because a gate run on an untested
runtime is the incident this check exists for. The default Capy cloud image
ships 1.3.14, so a fresh Capy machine fails here until the installer upgrades
Bun.

**Fix.** `bin/gstack-capy-install` upgrades Bun through setup's
checksum-verified recipe before running `./setup`. By hand: download
`https://bun.sh/install`, verify its SHA-256 against `GSTACK_BUN_INSTALL_SHA`
in `bin/gstack-bun-version.sh`, then `BUN_VERSION=1.4.2 bash <file>` and
re-run `./setup`.

<a id="doctor-project-pin-mismatch"></a>
### `FAIL pins — bun <version> outside engines.bun >=1.4.2 (package.json:<line>; ...) (PROJECT_PIN_MISMATCH; ...)`

**Meaning.** The target project (`--project <path>`, default the git toplevel
of the current directory, never the gstack checkout) pins a Bun or Node
version the running one does not satisfy. Pins come from `package.json`
(`packageManager`, `engines`), `.tool-versions`, `.nvmrc`, `.bun-version` and
`bun-version:` / `node-version:` lines in `.github/workflows/*.yml`. A range
(`>=1.4.2`) and an exact pin are told apart, and a CI pin keeps its platform
lane: a Windows job's pin never fails a Linux run. The dashboard warns; `--check`
fails. The row is `SKIP pins (no bun to evaluate the project pins)` when Bun
is absent, never silent.

**Fix.** Install the pinned version for this platform (the row names each
constraint with its source), or change the project's pin. On Capy the row's
fix is the exact bootstrapper command, `bash <skill>/scripts/install.sh`
(the same command without `--check`): it installs the pinned Bun when the pin
names a verified version and ends `gstack: ok`, or stops with
`RUNTIME_PIN_CONFLICT` naming the pin to raise.

<a id="doctor-revision-unmet"></a>
### `FAIL revision — installed <version> (requested <ref>) (REVISION_UNMET; ...)`

**Meaning.** `--revision <ref>` asked the doctor to certify a specific gstack
revision (a VERSION string, tag, branch or commit) and the checkout is at
another. An unmet revision is never `ok`.

**Fix.** Move the checkout: `<checkout>/bin/gstack-upgrade` (the tip of the default
branch; `/gstack-upgrade` interactively), or
`git -C <checkout> fetch origin && git -C <checkout> checkout <ref> && ./setup`.
`bin/gstack-capy-install --revision <ref>` never moves an existing checkout; it
reports `gstack: ok <installed> (requested <ref>; run <checkout>/bin/gstack-upgrade to move)`.

<a id="capy-install-runtime-conflict"></a>
### `gstack-capy-install: Bun conflict: gstack needs >=<minimum>, <project> pins <constraint> (RUNTIME_PIN_CONFLICT; ...)`

**Meaning.** The installer installs one verified Bun archive: gstack's
supported minimum, or the project's exact pin when that pin is above the
minimum and listed in the message's `verified archives:`. Here the two do not
meet (for example the project pins `bun@1.3.14`, or a version gstack has no
verified archive for), so the installer changed nothing and stopped before
`./setup`.

**Fix.** Pin a verified version in the project, upgrade gstack to a release
that verifies the pinned version, or install gstack on a machine whose Bun the
project accepts. `--project <path>` names
the project whose pins apply.

<a id="browser-ensure-failed"></a>
### `gstack-browser-ensure: NEEDS_SETUP ... (BROWSER_UNAVAILABLE; ...)`

**Meaning.** The first browser skill run on a machine installed without
Chromium (`SKIP browser (lazy; gstack-browser-ensure installs on first use)`)
tried to install it through `bun x playwright install chromium` under setup's
lock, or Chromium is installed but does not launch.

**Fix.** Read the diagnostic line above: on minimal Linux hosts missing shared
libraries (such as `libglib-2.0.so.0` or `libnss3.so`), install OS browser
dependencies (`cd <checkout> && bun x playwright install-deps chromium` or
`<checkout>/bin/gstack-browser-ensure --with-deps` on Debian/Ubuntu, or your
distro's package manager on Fedora/openSUSE/Arch/Alpine, exporting
`GSTACK_CHROMIUM_PATH` for both readiness checks and browser skills when using
system Chromium on Alpine/musl); offline or proxied machines need network access
to the Playwright CDN; on Linux hosts that block unprivileged user namespaces
(AppArmor / seccomp), prefer a Chromium-specific AppArmor profile or allow user
namespaces, or export `GSTACK_CHROMIUM_NO_SANDBOX=1` for trusted pages only so
it applies to both the readiness check and browser skill runs; in Codex,
Chromium crashes at launch while the `workspace-write` sandbox has no network
access, so set `network_access = true` under `[sandbox_workspace_write]` in
`~/.codex/config.toml` and start a new session; then re-run
`<checkout>/bin/gstack-browser-ensure`. `--with-browser` on the installer
front-loads the install on machines that want it now.

<a id="chromium-sandbox-unavailable"></a>
### `Chromium could not start its sandbox: this Linux host does not let unprivileged users create user namespaces …`

**Meaning.** Chromium aborted with `No usable sandbox!` (its own line is
printed below gstack's). The host denies unprivileged user namespaces: stock
Ubuntu 23.10+ under AppArmor, a container's seccomp profile, or
`user.max_user_namespaces=0`. browse prints it after `Server failed to
start:`, and `gstack-design-build preflight` prints it as
`DESIGN_BUILD: unrendered code=BROWSER_SANDBOX`. gstack never turns the
sandbox off on its own: it already does so for root, CI, `CONTAINER` and
Docker's `/.dockerenv`, and everywhere else that is your call.

**Fix.** Either allow unprivileged user namespaces (on Ubuntu,
`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` or an
AppArmor profile for Chromium, per the link in Chromium's line; elsewhere,
raise `user.max_user_namespaces`), or set `GSTACK_CHROMIUM_NO_SANDBOX=1` in
the shell that runs gstack. Use the variable only for pages you trust: without
the sandbox, a page that exploits a Chromium bug can reach your files and
accounts. Then rerun.

<a id="capy-install-preflight-failed"></a>
### `gstack-capy-install: preflight: <tool> not found (INSTALL_PREFLIGHT_FAILED; ...)`

**Meaning.** The installer checks `git`, `curl`, `node` and `jq` before
`./setup`, and installs Bun when it is absent or below the supported minimum.
One of them is missing, or the Bun install script's checksum did not match
`GSTACK_BUN_INSTALL_SHA` (the download is discarded, nothing runs).

**Fix.** Install the named tool (`apt-get install -y jq`, Node from nodejs.org
or nvm), then re-run `bin/gstack-capy-install`. A checksum mismatch means the
upstream installer changed: update `GSTACK_BUN_INSTALL_SHA` only after
reviewing the new script.

<a id="capy-install-launch-file-unwritable"></a>
### `gstack: fail launch-file — could not write the launch file <path>; fix: ... (LAUNCH_FILE_UNWRITABLE)`

**Meaning.** The doctor passed, but `bin/gstack-capy-install` could not write
the launch file (`GSTACK_LAUNCH_FILE`, the sourceable mode-0600 copy of the
`GSTACK_LAUNCH` assignments beside the install verdict). The file is part of the
ok verdict: without it a caller would be left with only the line and the
re-typing path that leaked an environment in GSTA-96, so the run fails instead.
The directory under the state root is unwritable, or a temp file could not be
moved into place.

**Fix.** Make the verdict directory writable, or set `GSTACK_STATE_ROOT` to a
writable directory, then re-run `bin/gstack-capy-install`.

<a id="project-floor-unmet"></a>
### `WARN floor — installed <v> is below the floor <f> that <project>/.gstack/ship-policy.json declares (min_gstack_version); fix: ... (PROJECT_FLOOR_UNMET)` / trailer note `floor=<f> (<file>)`

**Meaning.** The project you work in declares the oldest gstack it wants its
crew on, as `min_gstack_version` in its `.gstack/ship-policy.json` (the same
key `gstack-ship-queue` validates; a file holding only that key is valid), and
this machine's checkout is older. One commit in the project replaces a
crew-wide "upgrade to <v>" broadcast: every machine's next session check says
so and names the command. It is a project rule, not a security minimum, so
the row is a WARN and the trailer stays `gstack: ok` with a `floor=<f>
(<file>)` note and a `fix:` note; only the supported minimum
(`REVISION_BELOW_MINIMUM`) fails a session for being old.

The row compares the version this checkout reads policies as, the same one
`validatePolicy` uses: VERSION, or the newest policy key the checkout knows
when that is later, so an unstamped main checkout that already reads the
floor's keys passes (`installed <v>, reads policies as <r>`).

When the floor is also above the newest stable gstack release, the row says
`and no release meets this floor yet: the newest stable gstack is <s>` and
offers no fast-forward, and the trailer note is `floor=<f> (<file>; no release
meets this floor yet)` with no `fix:`: upgrading cannot clear it.

**Fix.** Run the fix once before the first workflow: on Capy, `bash
<skill>/scripts/install.sh --for <skill>` fast-forwards a clean checkout to
origin and reinstalls in one step (`SELF_UPGRADE: done`); elsewhere
`bin/gstack-upgrade`. If the row says no release meets the floor, run nothing:
the project lowers `min_gstack_version` to the stable release named
(`gstack-ship-policy validate` refuses a floor above stable,
[POLICY_FLOOR_ABOVE_STABLE](../crew/docs/troubleshooting.md#policy-floor-above-stable)).

<a id="project-node-pin-unmet"></a>
### `WARN pins — node <v> outside <pin> (<file>); node read from <path> (node pin only; bun pins pass); fix: ... (PROJECT_NODE_PIN_UNMET)`

**Meaning.** The project's Node pin is not met by the Node first on PATH (a
Capy image's Node behind the pin, say), while every Bun pin is met. gstack's
own commands run on Bun, and the project's tests usually select their Node
themselves (nvm, the CI matrix), so this is advisory: the trailer stays ok. A
Bun pin that is unmet, with or without a Node gap, is still `FAIL pins`
(`PROJECT_PIN_MISMATCH`).

**Fix.** When this machine will run the project's tests, run the row's fix: the
Capy skill installer installs an exact pin into gstack's runtime store and
launches it through the `GSTACK_LAUNCH` PATH; otherwise `nvm install <pin>`
and put it first on PATH. A range pin (`>=24.22.1`) needs a Node you install
yourself; or change the pin in the project.

<a id="upgrade-skipped"></a>
### `WARN behind — installed <v> is <n> commits behind origin (latest <ver>) and the session-start upgrade was skipped: <reason>; fix: <command> (UPGRADE_SKIPPED|UPGRADE_BUSY|UPGRADE_REFUSED)` / trailer note `behind=<n> (latest: <ver>); upgrade skipped: <reason> (<CODE>); fix: <command>`

**Meaning.** An install-mode session start above the supported minimum found
the checkout behind origin and could not fast-forward it: the checkout is
dirty, diverged or pinned (`UPGRADE_REFUSED`), another live session holds a
lease or a /gstack-ship or review run is open on the state root (`UPGRADE_BUSY`,
[deferred](#upgrade-busy)), `bin/gstack-upgrade` is missing, or the session is a
`--for review-voice` reviewer, which never moves a checkout a lane may share
(`UPGRADE_SKIPPED`). Nothing was changed, the doctor certified the installed
revision, and the trailer stays `gstack: ok` with the notes above: a gap
above the minimum is never a hard fail. The verdict records the installed
revision, so a lane that is behind reports it (`behind=` rides every report).

**Fix.** A `behind=` of 1 or more calls for the newer gstack before the next
workflow: clear the named cause, then run `bin/gstack-upgrade` after a refusal
is resolved, or the Capy skill installer again once the lease holder finishes.
While the cause is not yours to clear (another session's lease, an open /gstack-ship
or review run), report the trailer and work on the certified revision until it
clears. Below the supported minimum the bootstrapper fails
`revision` instead (`REVISION_BELOW_MINIMUM`).

<a id="pin-unreasoned"></a>
### `SELF_UPGRADE: pin overridden (<pin>, with no recorded reason, and the oldest commit this checkout lacks is <h>h old; ...) (PIN_UNREASONED)` / trailer note `stale=<h>h`

**Meaning.** Capy threads run gstack's latest main at least daily (R75). A Capy
session start in install mode (`--for <skill>`, a workflow boundary) found the
checkout more than 24 hours behind origin's default branch, by the commit time
of the oldest commit it lacks, and pinned by `GSTACK_CAPY_SELF_UPGRADE=off`,
`GSTACK_CAPY_AUTO_UPGRADE=0`, a detached HEAD (`--revision`) or another branch,
with no recorded reason. It checked out the default branch where needed and
fast-forwarded. A dirty or diverged checkout is still never moved, and a live
workflow lease, eval run or open /gstack-ship or review run still defers the upgrade
(`UPGRADE_BUSY`). On
`--check` the trailer carries `stale=<h>h` with the install as its fix; run that
fix before the next workflow, as for any `behind=` of 1 or more.

**Fix.** Nothing, when the pin was not deliberate. To keep a pin, record why:
`GSTACK_PIN_REASON=<why>` in the session's environment, or
`git -C <checkout> config gstack.pinReason "<why>"`; the trailer then reads
`stale=<h>h (pinned: <why>)` and the checkout stays where it is.

<a id="upgrade-refused"></a>
### `gstack-upgrade: <cause>; nothing was changed; fix: <command> (UPGRADE_REFUSED)`

**Meaning.** `bin/gstack-upgrade` moves a checkout only by fast-forward to the
tip of its remote default branch. It refused before changing anything: the
directory is not a gstack checkout, HEAD is detached or on another branch (a
pin), a tracked file is modified (the root `SKILL.md` that setup renders for
`disabled_skills` or `plan_mode_preamble off` doesn't count while its bytes
match a fresh render for your current settings), a local commit is not on the
remote branch,
the incoming release's Bun floor is above the Bun on PATH, or another updater
holds `<state root>/.setup-lock`. It never stashes, resets or discards.
A `tracked-by-project` or `version-reverted` cause has its own section:
[an enclosing project tracks the install](#auto-update-tracked-by-project).

**Fix.** Resolve the named cause with the printed command (commit or move the
listed changes, check out the default branch, move local commits to another
branch), then re-run `bin/gstack-upgrade`. A reinstall that failed after the
fast-forward is completed by the next run (`reinstall pending from <version>`).
For `another gstack updater holds <state root>/.setup-lock (pid <n>)`, wait
for that update to finish. If no gstack update is running (`kill -0 <n>`
fails, or the pid reads `unknown` because the holder was killed before it
wrote one), remove the lock with `rm -rf <state root>/.setup-lock` and
re-run. See [how gstack's shell locks work](#shell-locks).

<a id="shell-locks"></a>
### Two gstack updates, setups or config writes ran at once (Ubuntu 26.04, uutils `mkdir`)

**Meaning.** gstack's shell locks (the updater's `.setup-lock`, the config
lock `.config-yaml.lock`, the install registry, the developer profile,
settings.json, the Chromium install, the brain-sync drain, freeze and the
lease directory) are lock directories. Older gstack held one when
`mkdir <lock>` succeeded. Rust coreutils (uutils) 0.8.0, the `mkdir` on
Ubuntu 26.04 and on GitHub's `ubuntu-latest` from 2026-11-09, reports success
even when another process created the directory first, so two racing callers
could both hold the lock: two updates moving one checkout, or two
`gstack-config set` calls where one write dropped the other's key. GNU and
BSD `mkdir` never did this.

**Fix.** Upgrade gstack (`/gstack-upgrade`). Every lock is now taken by
`gstack_lock_take` in `bin/gstack-lock.sh`: `mkdir` only makes the
directory, and the holder is whoever creates its `pid` (or `owner`) file
with the shell's noclobber redirect, which opens it `O_CREAT|O_EXCL`, so
exactly one caller wins whatever `mkdir` reports. Waiting, stale-lock
recovery and release are unchanged. A lock directory with no owner file
inside, left by a process killed while taking it, still counts as held until
the caller's own stale-lock rule clears it; when nothing is running, remove it
with `rm -rf <lock>`. Re-set any config key you set during a concurrent write
on 26.04 (`gstack-config get <key>` shows what stuck).

<a id="upgrade-busy"></a>
### `gstack-upgrade: live gstack sessions hold this installation: pid <p> (<age>m), ...; nothing was changed; fix: ... (UPGRADE_BUSY)` / `gstack-upgrade: a shared harness (capy-server, pid <p>) holds a lease <n>m old; ... (UPGRADE_BUSY)`

**Meaning.** Several agents share this checkout (Capy subagents on one
machine, say). Each session start writes a workflow lease,
`<git dir>/gstack-leases/<harness pid>` (`bin/gstack-lease touch`, from
`bin/gstack-skill-start`), and `bin/gstack-upgrade` refused before changing
anything because a lease whose pid is alive and not in its own process
ancestry exists: fast-forwarding would change gstack under a session
mid-workflow. Leases older than 120 minutes are pruned; a lease whose
process has exited never blocks, and neither does a stale one: each lease
records its process's start identity, so a pid reused after a reboot or a
machine wake (GBRA-105's lease named pid 379, which had become dbus-daemon)
is reclaimed instead of blocking. The upgrader's own session (the pid chain it
runs under) never counts for `bin/gstack-upgrade` run by hand, except under a
shared harness: on Capy every tool call of every session runs under one
`capy-server`, so a `capy-server` lease in the caller's chain may be a
sibling's. `bin/gstack-upgrade` counts it until it is 120 minutes old, counted
from the last renewal by any session on the machine (`a shared harness
(capy-server, pid <p>) holds a lease <n>m old; …`, GST-396). A Capy install
in install mode (`bin/gstack-capy-session`) counts it while that lease is under
120 minutes old: an install run from inside a workflow that holds the lease
(/gstack-ship's docs step, #3571) prints `SELF_UPGRADE: skipped (a gstack run in this
session holds a workflow lease on this installation: pid <p> (<age>m
<command>), so the upgrade waits until the lease is 120 minutes old; fix:
<checkout>/bin/gstack-upgrade once the lease is 120 minutes old, or
GSTACK_UPGRADE_FORCE=1 <checkout>/bin/gstack-upgrade when no other session uses
this checkout (UPGRADE_BUSY))` and leaves the
checkout where the run started. Each `gstack-skill-start` renews the lease
and opens a run that its `gstack-skill-end` closes; a lease whose runs are all
closed is idle and never counts (GST-1205).
A run open on the state root defers the Capy install-mode upgrade whatever
its lease's age (GST-1677): `SELF_UPGRADE: deferred (/gstack-ship run <id>
(<ledger>) is open on this machine, so gstack stays at <version> until it
ends (R75: upgrades wait for the workflow boundary); fix: <install> once the
run ends (UPGRADE_BUSY))`, for a ship-budget ledger with no `closed_at`
written in the last 6 hours, or `review run <token> (<file>)` for a review
start under 120 minutes old that `gstack-review-log --finish` has not
consumed. A run that provably ended stops deferring at once
(`gstack-ship-run live` prints `RUN_HOLD_RELEASED:` for each, GST-3546): the
harness it ran under has exited or the machine restarted, or its own run
record in its checkout finished or was abandoned (the record belongs to the
newest ledger on that checkout created before it opened). A
stopped run keeps deferring, since it may still resume, and so does an open run on Capy's shared harness; end a run that
stopped working with `gstack-ship-run abandon`.

**Fix.** Wait for those sessions to finish (`bin/gstack-lease list` shows
every lease with its age and `alive|idle|dead|stale`; a holder is named as
`pid <p> (<age>m <command>)`), then re-run `bin/gstack-upgrade`. For the
session's own run, or a shared-harness lease, re-run once the lease is 120
minutes old. When you know no other session uses the checkout, `GSTACK_UPGRADE_FORCE=1 bin/gstack-upgrade`
proceeds. At a Capy session start the same refusal appears as
`SELF_UPGRADE: skipped (live gstack sessions hold this installation: ...)`,
the doctor adds `WARN behind — … (UPGRADE_BUSY)` and the trailer stays
`gstack: ok … (behind=<n> (latest: <v>); upgrade skipped: … (UPGRADE_BUSY); fix: …)`:
the installed revision is above the supported minimum, so the session is
certified and the note names the fix.

<a id="upgrade-fetch-failed"></a>
### `gstack-upgrade: could not reach origin (...) (UPGRADE_FETCH_FAILED)`

**Meaning.** The remote default branch could not be listed or fetched (offline,
proxy, credentials), so `--check` cannot say whether the checkout is current.
It never reports `current` without the fetch.

**Fix.** Check network access to the checkout's origin
(`git -C <checkout> remote -v`), then re-run.

<a id="revision-below-minimum"></a>
### `gstack: fail revision — installed <v> is below the supported minimum <m> (<cause>); fix: ... (REVISION_BELOW_MINIMUM)`

**Meaning.** `capy/support.env` on the remote default branch declares the
oldest revision whose installer, trailer and fix lines are honest
(`GSTACK_MIN_REVISION`), and this checkout is older. The Capy skill
bootstrapper reads it from `FETCH_HEAD`, so even a checkout that predates the
file learns it. `--check` only reports (`fast-forward available`); install
mode fast-forwards a clean, unpinned checkout, reinstalls and rechecks under
one lock. The cause names why nothing moved: `pinned by --revision`, `pinned:
HEAD is detached`, `tracked files changed: <files>`, `diverged: ...` or
`auto-upgrade disabled` (`GSTACK_CAPY_AUTO_UPGRADE=0`). `gstack-doctor --check
--min-revision <m>` fails the revision row the same way.

**Fix.** Run the fix clause: the bootstrapper without `--check`, or
`<checkout>/bin/gstack-upgrade`. For a pin, drop `--revision` or pin a
revision at or above the minimum. An interrupted install after the
fast-forward leaves the trailer `fail`; the next install run completes it.

<a id="capy-wrapper-stale"></a>
### `FAIL wrapper — ... (CAPY_WRAPPER_STALE)` / `WARN wrapper — ...; owner action: ...` / `gstack-capy-skill: owner action — Drive copy is wrapper <n>, minimum <m>; ...`

**Meaning.** The Capy skill folder is older than the checkout's
`GSTACK_CAPY_MIN_WRAPPER` (`capy/support.env`). The doctor's `wrapper` row
decides by the active wrapper's provenance (`GSTACK_CAPY_WRAPPER_REV` and
`GSTACK_CAPY_WRAPPER_PATH`, exported by the bootstrapper): a current active
wrapper passes, and a stale Drive copy elsewhere is a `WARN` row, an owner
action that never fails the run. Without provenance (a direct
`gstack-doctor --check`, or a pre-bootstrapper copy with no
`GSTACK_CAPY_WRAPPER=` line, which reads as wrapper 0) it reads the Drive
copies (`~/.capy/drive/*/skills/gstack/scripts/install.sh`, or only
`GSTACK_CAPY_WRAPPER_PATH` when set), listing each with its revision: every
copy a bootstrapper below the minimum is `WARN wrapper — every Capy skill copy
is below the minimum wrapper <m> (it still works): ...` with the owner action,
and it fails only when a copy is pre-bootstrapper (wrapper 0), which cannot
hand over at all. A stale active wrapper is a `WARN` too: an older copy still
works (`capy/support.env`). `bin/gstack-upgrade` runs the
installer with the checkout's own copy as the active wrapper and never leaves
a pending reinstall when the wrapper row is the only failure.

**Fix.** This session: run the checkout's own copy,
`bash <checkout>/capy/skill/gstack/scripts/install.sh --check --for <skill>`;
it carries current provenance, so it certifies with the stale Drive copy left
unchanged. Owner: copy `<checkout>/capy/skill/gstack/` over the Drive skill
folder (on Capy, the user-scope Drive `skills/gstack/`), or have Capy re-sync
it. The message recurs every session until the Drive copy changes. Agents never
write the skill folder.

<a id="bun-resolution-drift"></a>
### `FAIL runtime — bun resolution drifted: recorded bun <v> at <path> (<rule>), now <current>; changed: <what>; fix: ... (BUN_RESOLUTION_DRIFT)`

**Meaning.** Install and `--check` resolve Bun through one contract
(`gstack_bun_resolve` in `bin/gstack-bun-version.sh`, twinned by `resolveBun`
in `lib/pregate/runtime.ts`): the project's exact pin and gstack's install
default in the runtime store (`<state root>/runtimes/bun/<version>/bun`),
`$BUN_INSTALL/bin`, `~/.bun/bin`, then PATH; the first Bun that satisfies
gstack's minimum and every project pin wins. Install records the pick in the
install verdict for this checkout and project (`bun_path`, `bun_version`,
`bun_rule`). The recorded Bun is gone, reports another version (replaced in
place), or no longer satisfies gstack's minimum and the project's pins. A
different candidate that would now resolve first (a store Bun another
project's install published, a changed `BUN_INSTALL`) is not drift: `--check`
keeps the recorded Bun, prints `note: the recorded bun ... stays certified`
and names the installer run that records the new pick. The pregate's lanes and
guards (`lib/pregate/runtime.ts`) and the workflow start refuse with this code
when the Bun the verdict recorded is gone or changed.

**Fix.** Run the row's fix: the installer, which records the current pick, or,
when nothing eligible remains, re-downloads a verified Bun into the store. The
next `--check` passes.

<a id="bun-install-version-invalid"></a>
### `gstack-capy-install: GSTACK_BUN_INSTALL_VERSION=<v> is not a verified Bun at or above gstack's supported minimum ...; fix: ... (BUN_INSTALL_VERSION_INVALID)`

**Meaning.** `GSTACK_BUN_INSTALL_VERSION` overrides the Bun the installer
downloads when no exact project pin decides (`GSTACK_BUN_DEFAULT`, 1.4.4). It
must be listed in `GSTACK_BUN_VERIFIED` (a SHA-256-verified archive) and sit at
or above the supported minimum (`GSTACK_BUN_TESTED`). Nothing was installed.

**Fix.** Unset the variable, or set it to one of the verified versions the
message lists.

<a id="install-unverified"></a>
### `INSTALL: fail verdict — <detail>; fix: ... (INSTALL_UNVERIFIED)`

**Meaning.** On a Capy machine (`GSTACK_CAPY=1`, set by the `GSTACK_LAUNCH`
line), an unattended or spawned workflow starts only with a passing install
verdict (`<state root>/install-verdicts/<sha256 of the checkout path>/<sha256
of the project directory, or none>.json`, named as `GSTACK_INSTALL_VERDICT`)
for this checkout, its current HEAD and a
workflow at least as wide as the one starting: a verdict for `--for autoplan`
does not cover `qa`'s browser, and a planning-only pins SKIP does not cover a
workflow that runs the repo's tests. `gstack-skill-start` printed this row and
`GSTACK_RESULT: skill=<s> status=refused run=-`, exit 3. The same start refuses
an unattended run whose Bun on PATH is below the supported minimum
(`INSTALL: fail runtime ... (RUNTIME_BELOW_MINIMUM)`) on any host.

**Fix.** Run the Capy skill installer (`scripts/install.sh --for <workflow>`)
from the project directory the workflow will run in, since the verdict is
keyed by that directory (GSTA-85), and launch with the `GSTACK_LAUNCH` line it
prints. A verdict file that exists but cannot be read (`the install verdict at
<file> is unreadable or has an unsupported schema_version`) is repaired the
same way, by rerunning the installer.
`GSTACK_ALLOW_UNSUPPORTED_RUNTIME=1` admits anyway (printed as
`INSTALL_VERDICT: overridden`); record it as a deviation.

---

<a id="claude-md-skill-list"></a>
### `warn CLAUDE.md the gstack section in <file> lists <n> skills; Claude Code lists installed skills itself, and a pasted list goes stale with each release`

**Meaning.** `gstack-doctor` found a gstack section in `~/.claude/CLAUDE.md`
or in this project's `CLAUDE.md` that enumerates skills: an `Available
skills:` line, or eight or more `/skill` names. Older install prompts asked
for that list (#3169). Claude Code already lists every installed skill with
its description, and a pasted list goes stale with each release, so the agent
can take a partial list as the complete set. Inside a gstack checkout the
doctor skips gstack's own `CLAUDE.md`, which is its development guide, and
names it as skipped in the `ok` line (#4324).

**Fix.** Remove the pasted skill list from that section (keep any other gstack
rules you wrote yourself). If you have the opt-in `browser` pack installed
(`./setup --pack browser` or `./setup --add-include browse`), keep only the
short browsing rule the doctor prints; on a default Core-10 install without
`/browse`, you can remove the `## gstack` section altogether:

```
## gstack
Use /browse from gstack for all web browsing. Never use mcp__claude-in-chrome__* tools.
```

**Expected result.** The next `gstack-doctor` run shows
`ok CLAUDE.md no gstack section lists skills (...)`.

## Setup and auto-update

<a id="bun-too-old"></a>
### `gstack needs Bun 1.3.3 or newer (1.4.2 recommended); found <version> at <path>. Nothing was installed or changed.`

**Meaning.** Bun older than 1.3.3 silently ignores the build flags that stop
gstack's compiled tools from reading a project's `.env`, so setup refuses it
before writing anything. The same link appears on two warnings that do not stop
setup: `warning: gstack is tested on Bun 1.4.2 or newer; found <version>` (1.3.3
up to 1.4.2 works but is untested) and `warning: could not read the Bun version
(...)` (setup continued; check `bun --version`).

**Fix.**

```bash
bun upgrade
./setup
```

**Expected result.** `bun --version` prints 1.4.2 or newer and setup finishes
with no Bun warning.

<a id="setup-bun-noninteractive"></a>
### `SETUP_BUN_NONINTERACTIVE: cannot prompt to auto-install Bun <version> in a non-interactive shell.`

**Meaning.** `./setup` needed to install or upgrade Bun (missing or below the
security floor), but stdin, stdout, or stderr is not an interactive terminal
(or `--quiet` was passed), and neither `--yes` nor `GSTACK_INSTALL_BUN=1`
was set. Setup fails fast instead of hanging on a prompt.

**What is kept.** Nothing was downloaded, unpacked, or changed.

**Fix.** Opt into checksum-verified auto-install explicitly, or install Bun
manually and re-run:

```bash
./setup --yes
# or:
GSTACK_INSTALL_BUN=1 ./setup
```

On Windows, automatic Bun installation runs through Git Bash (`./setup --yes`
or `GSTACK_INSTALL_BUN=1 ./setup`); `.\setup.ps1` expects Bun to be on
`PATH` first.

**Expected result.** Setup downloads the SHA-256 verified Bun archive into
`~/.local/share/gstack-bun/<version>/`, links it into `~/.local/bin`, and
continues.

<a id="setup-bun-declined"></a>
### `SETUP_BUN_DECLINED: automatic Bun <version> install was declined or timed out.`

**Meaning.** The interactive prompt to auto-install Bun was answered with No
(or timed out), or `GSTACK_INSTALL_BUN=0` was set while Bun was missing or
below the security floor.

**What is kept.** Nothing was downloaded, unpacked, or changed.

**Fix.** Install Bun 1.4.2 or newer manually from https://bun.sh, or re-run
with `./setup --yes` or `GSTACK_INSTALL_BUN=1 ./setup`.

**Expected result.** `bun --version` reports 1.4.2 or newer and `./setup`
completes.

<a id="setup-bun-version-invalid"></a>
### `SETUP_BUN_VERSION_INVALID: GSTACK_BUN_INSTALL_VERSION=<version> has no verified archive ...`

**Meaning.** `GSTACK_BUN_INSTALL_VERSION` requested a Bun version that is
below the supported minimum or does not have a pinned SHA-256 checksum in
`bin/gstack-bun-version.sh`. Setup refuses to install an unverified archive.

**What is kept.** Nothing was downloaded, unpacked, or changed.

**Fix.** Unset `GSTACK_BUN_INSTALL_VERSION` to use the default verified
version, or set it to one of the verified versions printed in the error line,
then re-run `./setup --yes`.

**Expected result.** Setup selects a verified Bun version and proceeds.

<a id="setup-bun-unsupported-platform"></a>
### `SETUP_BUN_UNSUPPORTED_PLATFORM: no verified Bun <version> archive for <os> <arch>.`

**Meaning.** Your OS, CPU architecture, or C library (for example Alpine musl,
FreeBSD, or a 32-bit target) does not have a pinned checksum entry in
`bin/gstack-bun-version.sh`. Supported auto-install targets are macOS
(`darwin-aarch64`, `darwin-x64`, `darwin-x64-baseline`), Linux glibc
(`linux-x64`, `linux-x64-baseline`, `linux-aarch64`), and Windows Git Bash
(`windows-x64`, `windows-x64-baseline`).

**What is kept.** Nothing was downloaded, unpacked, or changed.

**Fix.** Install Bun manually for your platform from https://bun.sh so `bun`
is on `PATH`, then re-run `./setup`.

**Expected result.** `command -v bun` resolves to Bun 1.4.2 or newer and
`./setup` uses it without auto-installing.

<a id="setup-bun-missing-tool"></a>
### `SETUP_BUN_MISSING_TOOL: required tool '<tool>' is not installed on PATH.`

**Meaning.** Auto-installing Bun requires `curl` to download the release zip,
`sha256sum` or `shasum` to verify its SHA-256 checksum, and `unzip` (or
`powershell.exe` on Windows) to extract it. One of those tools is missing, so
setup stopped before downloading anything.

**What is kept.** Nothing was downloaded, unpacked, or changed.

**Fix.** Install the named tool (for example `sudo apt-get install -y unzip`,
`sudo zypper install -y unzip`, or `brew install unzip`), or install Bun
manually from https://bun.sh, then re-run `./setup --yes`.

**Expected result.** All preflight tools resolve on `PATH` and setup
downloads, verifies, and links Bun.

<a id="setup-bun-download-failed"></a>
### `SETUP_BUN_DOWNLOAD_FAILED: could not download <url> (curl exit <code>).`

**Meaning.** `curl` could not fetch the pinned Bun release archive from
GitHub Releases (or `GSTACK_BUN_DOWNLOAD_BASE_URL` if configured).

**What is kept.** The temporary download directory was removed; no Bun binary
or `~/.local/bin` link was installed.

**Fix.** Check network access and proxy settings for `github.com` and re-run
`./setup --yes`, or install Bun manually from https://bun.sh and run
`./setup`.

**Expected result.** The release zip downloads cleanly and passes SHA-256
verification.

<a id="setup-bun-checksum-mismatch"></a>
### `SETUP_BUN_CHECKSUM_MISMATCH: bun-<target>.zip SHA-256 mismatch for Bun <version> (expected <hash>, got <hash>).`

**Meaning.** The downloaded archive's SHA-256 did not match the pinned hash in
`bin/gstack-bun-version.sh`. Setup rejected the download before unpacking or
executing anything.

**What is kept.** The unverified archive and temporary directory were deleted;
nothing was unpacked, installed, or linked.

**Fix.** Re-run `./setup --yes` to retry against a clean download. If the
mismatch repeats, inspect `SHASUMS256.txt` on the matching Bun release page
or install Bun manually.

**Expected result.** The archive hash matches the pinned SHA-256 and setup
completes.

<a id="setup-bun-extract-failed"></a>
### `SETUP_BUN_EXTRACT_FAILED: could not unpack or verify Bun <version> ...`

**Meaning.** Extracting the verified archive, checking the unpacked binary's
`--version`, acquiring the install lock, creating the tool folder
(`~/.local/share/gstack-bun/<version>`), or writing the `~/.local/bin` link
failed.

**What is kept.** Temporary staging files were removed and no partial binary
was linked into `~/.local/bin`. If failure happened only while linking into
`~/.local/bin`, the verified binary remains at
`~/.local/share/gstack-bun/<version>` and can be removed to undo.

**Fix.** Check free disk space and write permissions on `~/.local/share` and
`~/.local/bin` (or set `GSTACK_BUN_TOOL_ROOT` and `GSTACK_BUN_BIN_DIR`),
confirm `unzip` works, and re-run `./setup --yes`.

**Expected result.** Setup unpacks, verifies, and links Bun cleanly.

<a id="setup-bun-link-conflict"></a>
### `SETUP_BUN_LINK_CONFLICT: ~/.local/bin/bun already exists and is not a gstack-bun link; left untouched.`

**Meaning.** `~/.local/bin/bun` (or `bun.exe` on Windows) already exists
and does not point into `~/.local/share/gstack-bun/`. Setup never overwrites
a user-managed binary, a foreign symlink, or a per-directory Bun shim in
`~/.local/bin`.

**What is kept.** Your existing `~/.local/bin/bun` is untouched. The verified
Bun archive was unpacked under `~/.local/share/gstack-bun/<version>/` (delete
that folder to undo).

**Fix.** Upgrade or remove the existing `~/.local/bin/bun`, or prepend the
printed `~/.local/share/gstack-bun/<version>` directory to `PATH`, then
re-run `./setup`.

**Expected result.** `command -v bun` resolves to Bun 1.4.2 or newer and
`./setup` completes.

<a id="setup-bun-path-missing"></a>
### `SETUP_BUN_PATH_MISSING: installed Bun <version> to ~/.local/share/gstack-bun/<version> and linked ~/.local/bin/bun, but ~/.local/bin is not on PATH.`

**Meaning.** Setup installed and linked the verified Bun binary, but
`~/.local/bin` is not on your shell's `PATH`. Because gstack's
`#!/usr/bin/env -S bun` helpers and skills look up `bun` on `PATH`, setup
does not report success and never edits shell profiles automatically.

**What is kept.** The verified Bun binary stays installed at
`~/.local/share/gstack-bun/<version>/` and linked at `~/.local/bin/bun`. To
undo, delete those paths.

**Fix.** Run the exact `export PATH=...` line printed by setup (and add it to
your shell profile such as `~/.zshrc` or `~/.bashrc` if you want it in new
shells), then re-run `./setup`:

```bash
export PATH="$HOME/.local/bin:$PATH"
./setup
```

**Expected result.** `command -v bun` prints `~/.local/bin/bun`, fresh
shells can run `#!/usr/bin/env -S bun` helpers, and `./setup` completes
without re-downloading Bun.

<a id="setup-bun-path-shadowed"></a>
### `SETUP_BUN_PATH_SHADOWED: installed Bun <version> ..., but PATH still resolves bun to <other_path> (version <old>).`

**Meaning.** Setup installed and linked the verified Bun binary into
`~/.local/bin`, but an older `bun` binary appears earlier on `PATH`, so
new shells would still run the older Bun. Setup never edits shell profiles
automatically.

**What is kept.** The verified Bun binary stays installed at
`~/.local/share/gstack-bun/<version>/` and linked at `~/.local/bin/bun`. To
undo, delete those paths.

**Fix.** Put `~/.local/bin` ahead of the older directory on `PATH` (or
upgrade/remove the older `bun`), then re-run `./setup`:

```bash
export PATH="$HOME/.local/bin:$PATH"
./setup
```

**Expected result.** `command -v bun` resolves to `~/.local/bin/bun`
reporting the installed version and `./setup` completes.

<a id="auto-update-bun-too-old"></a>
### `gstack auto-update: update held (bun-too-old: found Bun <version> at <path>; gstack <version> needs <floor> or newer); nothing was installed or changed. Fix now: ...`

**Meaning.** Team-mode auto-update fetched a release whose setup needs a newer
Bun than the one setup would run. It left your checkout and installed skills at
the current revision and prints this line once per session start. (An older
auto-updater running its first update cannot make this check.)

**Fix.** `bun upgrade`; the next session start resumes the update. To update
now: `bun upgrade && cd <gstack checkout> && git pull --ff-only && ./setup`.

<a id="bun-version-unreadable"></a>
### `bun-version-unreadable: could not read the version of Bun at <path> (bun --version printed '<output>'); gstack <version> needs <floor> or newer (BUN_VERSION_UNREADABLE)`

**Meaning.** Before moving the checkout, the auto-updater and `/gstack-upgrade`
compare the Bun that setup would run with the incoming release's security
floor. `bun --version` printed something that is not a version (shown, with
control characters removed), so the comparison could not run and the update was
held: nothing was installed or changed. `/gstack-upgrade` prints the same text
after `BUN_VERSION_UNREADABLE:`. Earlier releases read an unreadable version,
and every version under zsh, as "not below the floor" and went ahead (#3195).

**Fix.** Reinstall Bun; `bun upgrade` may not run on a broken install. In Git
Bash or a macOS/Linux terminal:

```bash
curl -fsSL https://bun.sh/install | bash
bun --version
```

**Expected result.** `bun --version` prints a version such as `1.4.2`, and the
next session start (or `/gstack-upgrade`) updates.

**Fixed in.** The first release after v1.91.101.0 (#3195).

<a id="auto-update-incomplete"></a>
### `gstack auto-update: setup did not finish (<reason>); installed skills may be out of date. gstack retries automatically. Fix now: cd <dir> && ./setup`

**Meaning.** The pull worked but setup (or migrations) failed. gstack no longer
says "just upgraded". It retries after 1 hour, then 6, then 24, and prints this
line once per session start. A `(bun not found on PATH)` reason means install
Bun first.

**What is kept.** The previous install stays active.

**Fix.** Run the printed command.

<a id="auto-update-pull-failed"></a>
### `gstack auto-update: git pull did not finish (exit N: ...); gstack is not updating. Fix now: ...`

**Fix.** `cd <gstack checkout> && git pull --ff-only && ./setup`.

<a id="setup-hook-does-not-parse"></a>
### `gstack setup: refusing to register hooks that do not parse (Claude Code would block tool calls with them): <file>:<line>: <error>`

**On Windows (Git Bash), from 1.91.31: a false positive.** If every
TypeScript hook fails with `bun could not bundle the TypeScript entry` (the
question-log, question-preference, auq-error-fallback and timeline-stop hooks,
`/plan-ceo-review`'s mode-handoff hook),
your hooks are fine. Git Bash handed Bun its paths as `C:/…` while the checker
looked them up as `/c/…` (#3088, #3100); the checker on main reads both
spellings. The same Git Bash spelling made `/gstack-upgrade` stop with
`ERROR: <dir> is not a gstack checkout; nothing was changed.` One recovery
covers both: update by hand, then run setup from the update.

```bash
cd ~/.claude/skills/gstack && git pull --ff-only --autostash && ./setup
```

Use your install directory if it is not `~/.claude/skills/gstack` (`./setup
--status` prints it). Expected result: setup finishes with exit 0 and no
refusal line, and later auto-updates go through.

**Meaning, everywhere else.** Claude Code runs gstack's hook shims through
`/bin/sh`, and a hook that does not parse exits 2, which blocks the tool call
it guards in every session. Setup parse-checks every hook it registers and
every hook a skill's frontmatter runs (`/autoplan`, `/careful`, `/freeze`,
`/guard` and `/plan-ceo-review`): the shim, the gstack shell
helpers it sources (such as `careful/bin/hook-extract.sh` and
`bin/gstack-state-root.sh`), and the TypeScript it runs with its local imports.
A merge conflict marker line in any of those files fails as `unresolved merge
conflict marker`, even when the file still parses (markers inside a heredoc, a
string or a template literal do). The TypeScript is bundled from the gstack
checkout, so the `tsconfig.json` or `bunfig.toml` of the project you run it
from is never read. It registers the hooks that parse, skips the ones listed,
finishes the rest of the install, and exits non-zero. Claude Code runs hooks
straight from `~/.claude/skills/gstack`, so a skipped hook that an earlier
setup registered, or that a skill runs, keeps running the broken file until it
is fixed. This is a gstack bug, or a half-applied edit or merge in your
checkout: report the printed `<file>:<line>`.

**Fix.**

```bash
git -C ~/.claude/skills/gstack status   # half-applied edits or merge conflicts?
git -C ~/.claude/skills/gstack checkout -- <file>   # or finish the merge
cd ~/.claude/skills/gstack && ./setup
```

**Expected result.** Setup finishes with exit 0 and no refusal line.

<a id="auto-update-hook-does-not-parse"></a>
### `gstack auto-update: update held (hook-does-not-parse: <file>:<line>: <error>); nothing was installed or changed, and your current hooks keep running. ...`

**On Windows (Git Bash), from 1.91.31: a false positive.** If the held
reason is `<hook>.ts:1: bun could not bundle the TypeScript entry`, the
release is fine: your installed checker misread Git Bash's `C:/…` paths
(#3088, #3100), and the auto-updater checks every release with it, so it
holds every release until you update once by hand. Recovery (this also clears
`/gstack-upgrade`'s `is not a gstack checkout` refusal):

```bash
cd ~/.claude/skills/gstack && git pull --ff-only --autostash && ./setup
```

Use your install directory if it is not `~/.claude/skills/gstack`. Expected
result: setup finishes with exit 0, the next session start prints no held
line, and later updates install on their own.

**Meaning, everywhere else.** Team-mode auto-update fetched a release with a
hook that does not parse or still holds a merge conflict marker (the same
check setup runs). It checked the incoming revision before moving your
checkout, so your checkout, installed skills and registered hooks stay at the
current revision. The incoming release's own `bin/gstack-hook-check` decides,
so a checker bug in your install cannot hold later releases; your installed
checker decides only when the incoming one crashes, prints nothing or prints
a report it cannot verify. gstack checks again at the next update check and
installs the first release whose hooks parse. This is a gstack bug: report the
printed `<file>:<line>`.

**Fix.** Wait for the next release. A manual `git pull` followed by `./setup`
cannot be checked before the pull; setup then refuses the broken hook (see the
entry above).

<a id="auto-update-hook-check-unavailable"></a>
### `gstack auto-update: update held (hook-check-unavailable: <reason>); nothing was installed or changed, and your current hooks keep running. ... Fix now (in a terminal; Git Bash on Windows): cd '<dir>' && git fetch origin && bash bin/gstack-ff-update . '@{upstream}' && ./setup ...`

**Meaning.** Neither the incoming release's hook checker nor your installed
one gave a verified report on the incoming hooks (a crash, no output, an
unreadable report, or no Bun to bundle the TypeScript hooks), or the incoming
revision could not be extracted for the check (`cannot extract the incoming
revision: <git's error>`), so the auto-updater cannot tell whether moving your
checkout would break Claude Code tool calls. It left your checkout, skills and
hooks at the current revision. The `<reason>` names what each checker did.

**Fix.** Run the printed command. `bin/gstack-ff-update` moves the checkout
without losing a local edit (see
[shelved edits](#auto-update-rescued-edits)), and setup checks every hook it
registers and says what is wrong (for example that Bun is missing).

On Windows, if the reason is `git archive of the incoming revision failed`,
your updater predates the fix for #3184: see
[the held-install recovery](#auto-update-held-install-recovery).

<a id="auto-update-held-install-recovery"></a>
### `HELD hook-check-unavailable: git archive of the incoming revision failed` / `gstack auto-update: update held (hook-check-unavailable: git archive of the incoming revision failed) ...` / `gstack auto-update: setup did not finish (bun not found on PATH) ...` on Windows

**Meaning.** From 1.91.89.0 to the release that fixed #3184, the auto-updater
extracted each incoming release with `git archive | tar` before checking its
hooks. Git for Windows' MSYS `tar` cannot create the `connect-chrome` symlink
because it comes before its target in the archive, so every release was held
(`~/.gstack/analytics/session-update.log` shows the `HELD` line), and a stale
`setup did not finish (bun not found on PATH)` line could hide the hold. Your
installed updater cannot deliver its own fix, and the old `/gstack-upgrade`
can leave conflict markers when a local edit conflicts. The recovery fetches
the new `bin/gstack-ff-update` from the new revision into a private temp
directory and runs it. It works on a clean install, an install with local
edits that conflict, an install that already has unmerged files, and a
prefix-mode install: regenerable `SKILL.md` and `sections/*.md` edits are
re-rendered by setup, and every other edit is kept in a rescue ref (the
command prints it; see [shelved edits](#auto-update-rescued-edits)).

**Fix, in Git Bash** (use your install directory if it is not
`~/.claude/skills/gstack`):

<!-- form:recovery-gitbash -->
```bash
cd ~/.claude/skills/gstack && git fetch origin main && d=$(mktemp -d) && git show FETCH_HEAD:bin/gstack-ff-update > "$d/gstack-ff-update" && bash "$d/gstack-ff-update" . FETCH_HEAD; s=$?; rm -rf "$d"; [ "$s" = 0 ] && ./setup
```

**Fix, in Windows PowerShell 5.1** (it runs the same script through Git's
`bash.exe`, then `.\setup.ps1`):

<!-- form:recovery-powershell -->
```powershell
Set-Location -LiteralPath "$HOME\.claude\skills\gstack" -ErrorAction Stop; $gb = Join-Path (git --exec-path) '..\..\..\bin\bash.exe'; & $gb -c 'set -f; IFS=; git fetch origin main && d=$(mktemp -d) && git show FETCH_HEAD:bin/gstack-ff-update > $d/gstack-ff-update && bash $d/gstack-ff-update . FETCH_HEAD; s=$?; rm -rf -- $d; exit $s'; if ($LASTEXITCODE -eq 0) { .\setup.ps1 }
```

**In Claude Code**, ask it to run the Git Bash form above.

**Expected result.** The script prints `ok <old> <new>` or
`rescued <old> <new> refs/gstack/rescue/<oid> unmerged=<0|1>`, setup
finishes with exit 0, the next session start prints no held line, and later
updates install on their own.

**Trying an unreleased fix, and going back.** A fix branch can be tried
before it ships; auto-update pauses while a detached revision is checked out.
Replace `<branch>` with the branch named in the issue.

<!-- form:trial-gitbash -->
```bash
cd ~/.claude/skills/gstack && git checkout -- 'SKILL.md' '*/SKILL.md' '*/sections/*.md' && git fetch origin <branch> && git checkout --detach FETCH_HEAD && ./setup
```

<!-- form:trial-powershell -->
```powershell
Set-Location -LiteralPath "$HOME\.claude\skills\gstack" -ErrorAction Stop; $gb = Join-Path (git --exec-path) '..\..\..\bin\bash.exe'; & $gb -c 'set -f; git checkout -- SKILL.md */SKILL.md */sections/*.md && git fetch origin <branch> && git checkout --detach FETCH_HEAD'; if ($LASTEXITCODE -eq 0) { .\setup.ps1 }
```

To go back to the released version (this also resumes auto-update):

<!-- form:goback-gitbash -->
```bash
cd ~/.claude/skills/gstack && git checkout -- 'SKILL.md' '*/SKILL.md' '*/sections/*.md' && git checkout main && ./setup
```

<!-- form:goback-powershell -->
```powershell
Set-Location -LiteralPath "$HOME\.claude\skills\gstack" -ErrorAction Stop; $gb = Join-Path (git --exec-path) '..\..\..\bin\bash.exe'; & $gb -c 'set -f; git checkout -- SKILL.md */SKILL.md */sections/*.md && git checkout main'; if ($LASTEXITCODE -eq 0) { .\setup.ps1 }
```

<a id="auto-update-unmerged-files"></a>
### `gstack auto-update: update held (unmerged-files: <n> unmerged file(s) in the install (first: <path>)); an earlier merge, rebase or stash pop left conflicts in the install, and an update would bury them. Fix now (...): cd '<dir>' && git fetch origin && bash bin/gstack-ff-update . '@{upstream}' && ./setup ...`

**Meaning.** Your gstack checkout has unmerged files: conflict markers from a
merge, rebase or `git stash pop` of your own, or from an auto-updater older
than the fix for this (its `merge --autostash` left markers in place when a
local edit conflicted). The background updater never moves a checkout with
unmerged files, and it prints no "setup did not finish" fix while they exist,
because setup would run over the markers.

**Fix.** Run the printed command. It saves everything first, the unmerged
files included, in a rescue ref labelled "needs manual resolution", then
moves the checkout to the release and runs setup. Read the rescue with the
commands under [shelved edits](#auto-update-rescued-edits). To resolve the
conflict yourself instead, finish or abort your merge (`git -C '<dir>' merge
--abort`, `git -C '<dir>' checkout -- <file>`); gstack retries at the next
check.

<a id="auto-update-tracked-by-project"></a>
### `gstack auto-update: update held (tracked-by-project: ...)` / `(version-reverted: ...)` / `gstack-upgrade: tracked-by-project: ... (UPGRADE_REFUSED)` / `gstack-upgrade: version-reverted: ... (UPGRADE_REFUSED)`

**Meaning.** Your gstack install sits inside another git project, and that
project has committed gstack's files as ordinary files. Every time you switch
branches or check out files in that project, git puts its old copies of
gstack's files back, so VERSION and other files fall behind the install's own
HEAD while updates seem to succeed (#1022). `version-reverted` is the same
symptom seen from the install: its VERSION disagrees with HEAD. Neither
`gstack-upgrade`, `/gstack-upgrade` nor the auto-updater moves the install
until it is fixed. A project that holds gstack as a git submodule is fine.
`version-reverted` with no enclosing project means VERSION was edited by
hand; only the `stash push` step below applies.

**Fix.** Print the exact commands with
`bash <install>/bin/gstack-ff-update --preflight <install>`. They do three
things: untrack the install in the project (`git rm -r --cached`), add it to
the project's `.gitignore`, and commit both on every branch you check out
(or vendor gstack as a submodule instead). Then
`git -C <install> stash push` puts the install's own files back and keeps
any edit you made in the stash, and the next update proceeds.

<a id="auto-update-autostash-unrecoverable"></a>
### `gstack auto-update: update held (autostash-unrecoverable: <reason>); your local edits are where they were and nothing was installed. Look first: git -C '<dir>' status --short. Fix now (...)` / `autostash-unrecoverable: <reason>`

**Meaning.** `bin/gstack-ff-update` refused to move the checkout and changed
nothing. The `<reason>` says why: an untracked file is where the release
puts a tracked one (`git refused to update ...: would be overwritten`), a
file changed while the update ran, another git command held the index lock
(`index.lock exists`), or a rescue ref of that name already names another
commit.

**Fix.** Run the `status` command the line prints, move the listed untracked
file out of the way (or wait for the other git command to finish), then run
the printed `Fix now` command. Nothing needs restoring: your edits are still
in the working tree.

<a id="auto-update-rescued-edits"></a>
### `gstack auto-update: your local edits in the install (<files>) conflicted with an update, so they were saved in refs/gstack/rescue/<oid> and the install runs the update. ...` / `rescued <old> <new> refs/gstack/rescue/<oid> unmerged=<0|1>`

**Meaning.** You had edited tracked files in your gstack checkout, and the
release changed the same lines (or you had staged changes or unmerged files).
Instead of leaving conflict markers in the checkout Claude Code runs hooks
from, `bin/gstack-ff-update` saved your edits as one commit,
`refs/gstack/rescue/<oid>`, and moved the checkout to the release. The
rescue's first parent is the revision you had, so it holds only your changes;
its second parent holds what you had staged. Edits that did not conflict stay
in place, and regenerable `SKILL.md` and `sections/*.md` edits (skill prefix,
gbrain blocks) are re-rendered by setup instead of being rescued. The
session-start line repeats once a day until you delete the ref.

**Fix.** Inspect first:

```bash
git -C ~/.claude/skills/gstack show --stat 'refs/gstack/rescue/<oid>'
```

To keep your edits, export only your changes and apply them in a scratch
checkout (never with `stash apply` in the install):

```bash
git -C ~/.claude/skills/gstack diff 'refs/gstack/rescue/<oid>^' 'refs/gstack/rescue/<oid>' > ~/gstack-local-edits.patch
git clone https://github.com/garrytan/gstack.git ~/gstack-scratch && cd ~/gstack-scratch && git apply -3 ~/gstack-local-edits.patch
```

A rescue labelled "needs manual resolution" holds files that were already
unmerged: their content can contain conflict markers to resolve. Delete the
ref when you are done (this also stops the daily line):

```bash
git -C ~/.claude/skills/gstack update-ref -d 'refs/gstack/rescue/<oid>'
```

<a id="setup-runtime-root-contains-checkout"></a>
### `gstack setup: refusing to replace <root> for <host>: this runtime directory contains the source checkout setup runs from (<checkout>), so replacing it would delete the checkout. Nothing was changed.`

**Meaning.** Setup installs Codex, Factory, OpenCode, Cursor, Copilot,
Antigravity and Gemini CLI by building a runtime root (such as `~/.cursor/skills/gstack`) and
swapping it in for the old one, and Kiro by writing into `~/.kiro/skills/gstack`.
Your gstack checkout lives at that root or inside it, so the swap would delete
the checkout (#3084), and Kiro would link the checkout into itself. Setup refuses before
writing anything. `./setup --status` and `gstack-doctor` suggest the move for
that host instead of `./setup --host <host>`.

**Fix.** Move the checkout out, then run setup from its new place. Setup
prints the exact commands. When `~/.claude/skills/gstack` is a symlink to the
checkout, the checkout takes the symlink's place:

```bash
rm ~/.claude/skills/gstack && mv ~/.cursor/skills/gstack ~/.claude/skills/gstack
cd ~/.claude/skills/gstack && ./setup --host claude && ./setup --host cursor
```

Otherwise move it anywhere outside the host's skills directory:

```bash
mv ~/.cursor/skills/gstack ~/gstack && cd ~/gstack && ./setup --host cursor
```

**Expected result.** Both setups finish with exit 0, and `./setup --status`
lists each host as `current`.

<a id="host-renders-pruned"></a>
### `pruned <dir> (<host> is not installed from this checkout): ...` / `kept <path>: not proven generated (...)` / `host-render backup: <dir> (...)`

**Meaning.** A gstack checkout keeps skills only for the agents installed from
it, listed in `.gstack-installed-hosts` in the checkout (#1694). Older installs
rendered every agent's copy, so a global Claude install carried 632 `SKILL.md`
files (34.7 MB) that Claude Code and Cursor-agent scan. setup removed the copy
for an agent that is not installed from this checkout. Generated files were
moved to the backup directory it printed; links into the checkout were removed;
files it could not prove gstack generated (`kept ...`) were left in place.
`prune.log` in the backup lists every path. The same prune runs once from the
upgrade migration. Agents in the record are never pruned.

**Fix.** Nothing, if you don't use that agent. To get an agent back, install
it from this checkout, which records it and renders its skills:

```bash
./setup --host <name>
```

For an instruction-only agent you render by hand (Hermes, OpenClaw, GBrain),
add its name to `.gstack-installed-hosts` first, then run
`bun run gen:skill-docs --host <name>`. To restore one file, `mv` it back from
the backup. A `kept` file is yours: move or delete it when you no longer need it.
The backup sits in gstack's state root, which no agent scans; delete it once
you are sure you don't need it (about 36 MB for a pre-1.91.65 Claude install).

**Expected result.** The next `./setup` prints no `pruned` line, and
`./setup --status` lists the agents you use.

<a id="conductor-auq-hook-removed"></a>
### `removed the AskUserQuestion preference hook: it breaks Conductor's native AskUserQuestion (#2207). ...`

**Meaning.** In Conductor, setup no longer installs the plan-tune
question-preference hook and removes one it added before. The other plan-tune
hooks stay.

**Fix.** To keep it anyway: `gstack-config set plan_tune_hooks yes`, then `./setup`.

<a id="browse-extension-id-invalid"></a>
### `Error: browse_extension_id '<v>' is not a Chrome extension ID ... Existing value left unchanged.`

**Fix.** Copy the 32-letter ID (letters a to p) from `chrome://extensions`, then
`gstack-config set browse_extension_id <id>`.

---

<a id="setup-crlf-repair"></a>
### `warning: left <n> locally edited file(s) with CRLF line endings that gstack pins to LF`

**Meaning.** Git for Windows checks out with `core.autocrlf=true`, so gstack's
nested shell scripts (skill `bin/` helpers, the Claude hook shims,
`scripts/app/*`) were written with CRLF until
`.gitattributes` pinned them to LF (#3110). Git Bash runs them anyway, but a
Linux bash reading the same checkout (a synced tree, WSL, a bind mount) fails
with `set: pipefail: invalid option name`, and a hook that fails that way
blocks the tool call it guards. Pulling the new rule does not fix existing
copies, because git never rewrites a file whose content did not change. Setup
finds those files with one `git ls-files --eol` pass and checks them out again
as LF. It leaves a file you edited locally alone and names it in this warning.
The same section covers `skipped the CRLF repair` (another setup held the
install registry lock) and `the CRLF repair could not rewrite every file`.

**Fix.** For edited files, stash and restore them; git writes them back with LF
and keeps your edits:

```bash
cd ~/.claude/skills/gstack && git stash && git stash pop
```

If the repair was skipped, re-run `./setup` once the other setup finishes. If
it failed, `git checkout -- . && ./setup` in the checkout discards local edits
and rewrites every file. Use your install directory if it is not
`~/.claude/skills/gstack` (`./setup --status` prints it). Expected result: the
next `./setup` prints no CRLF warning.

## Browser

<a id="browse-runtime-version-skew"></a>
### `[browse] this install's browse CLI (<root>, build <hash>) and the gstack checkout's server bundle (<checkout>, build <hash>) are from different builds, so the server was not started. ...`

**Meaning.** On Windows a host runtime root (`~/.codex/skills/gstack` and the
other env-var hosts) holds a copy of browse with no `node_modules`, so its CLI
starts the server bundle in the gstack checkout recorded in `.source-path`.
The checkout was rebuilt (or updated) without refreshing this runtime root, so
the two builds differ and browse refuses rather than run a mismatched server.

**Fix.** Re-run setup from the checkout named in the message; it rebuilds,
preserves your saved packs, and refreshes every runtime root (add `--pack browser`
if you have not installed the opt-in `browser` pack yet):

```bash
cd <checkout> && ./setup
```

<a id="browse-chain-no-flow"></a>
### `[browse] chain: no flow to run (stdin was empty)` (or `stdin is a terminal`, `stdin could not be read (EAGAIN)`)

**Meaning.** `browse chain` with no arguments runs the JSON flow piped to it.
Nothing arrived, so it exits 1 before starting a browser. It used to exit 0 on
Windows having run nothing.

**Fix.** Pipe the flow, or pass it as an argument:

```bash
echo '[["goto","https://example.com"],["text"]]' | browse chain
browse chain 'goto https://example.com | text'
```

<a id="browse-chromium-path-failed"></a>
### `Chromium at GSTACK_CHROMIUM_PATH=<path> failed to launch: ...`

**Meaning.** Headless browse, headed browse, `browse handoff` and make-pdf use
`GSTACK_CHROMIUM_PATH` (NixOS, macOS 13). That binary could not start.

**Fix.** Point `GSTACK_CHROMIUM_PATH` at a working Chromium, or
`unset GSTACK_CHROMIUM_PATH` to use gstack's bundled one.

<a id="browse-profile-in-use"></a>
### `Headed Chromium profile <dir> is in use by Chromium PID <pid> (started by PID <ppid>: <name>). ...`

**Meaning.** Headed browse keeps one profile per project
(`<project>/.gstack/chromium-profile`). A live browser owns this one, and
browse never kills it. `... is locked by PID <pid> on another host (<host>)`
means the lock came from another machine through a synced folder.

**Fix.** Close that browser, or `export CHROMIUM_PROFILE=<another dir>`. For the
other-host case, stop it there, or remove `<dir>/SingletonLock` once you are
sure nothing uses it.

<a id="browse-profile-per-project"></a>
### `[browse] Headed browse now keeps a profile per project ...`

**Meaning.** First use copies your logins from `~/.gstack/chromium-profile`
when no browser is using it; otherwise it starts fresh and prints how to import.
`browse profiles` lists them, `browse profiles prune --days 30` removes idle ones.

<a id="browse-profile-not-used"></a>
### `[browse] This folder already had a browser profile that isn't on gstack's list ...`

**Meaning.** Browse opens only profiles it made here (listed in
`~/.gstack/browse-profiles.json`). This one isn't listed, so browse renamed it
and started a new one. Nothing was deleted. You see this when the profile came
with the folder, after you move or rename a project, and once per project after
an update if you use `BROWSE_EXTENSIONS_DIR`, whose profiles weren't listed
before.

**Fix.** If the profile is yours, close the browser, delete the new
`chromium-profile` and rename the old one back, as the message says. Otherwise
delete the renamed folder.

<a id="browse-blocked-address"></a>
### `Blocked: <host> is a cloud metadata or link-local address` / `... resolves to a cloud metadata or link-local address`

**Meaning.** Browse refuses 169.254.0.0/16 (including container credential
endpoints), 100.100.100.200, fe80::/10 and fc00::/7 in every numeric spelling,
including after a redirect or a page-driven navigation. The tab is reset to
`about:blank` and the command fails. This cannot be overridden.

<a id="browse-forbidden-origin"></a>
### `forbidden origin` from the sidebar terminal

**Meaning.** The terminal accepts only gstack's extension. A self-built or forked
extension has a different ID. `BROWSE_EXTENSION_ID` is no longer read.

**Fix.** `gstack-config set browse_extension_id <your 32-letter id>`.

<a id="browse-type-selector-hint"></a>
### `hint: "<word>" looks like a CSS selector`

**Meaning.** Bare `browse type <text>` types into the focused element. The first
word looked like a selector, so it was typed as text.

**Fix.** `browse type --selector '<sel>' <text>` (put text that starts with `--`
after `--`).

<a id="browse-server-node-missing"></a>
### `server-node.mjs not found. Run bun run build` (Windows)

**Fix.** `cd <gstack checkout> && bun run build`.

<a id="freeze-helpers-out-of-date"></a>
### `[freeze] Hook helpers out of date (partial upgrade?)`

**Meaning.** `check-freeze.sh` and `hook-extract.sh` come from different gstack versions.

**Fix.** `cd <gstack checkout> && ./setup` (or `/unfreeze`).

<a id="browse-chromium-pid-unrecorded"></a>
### `[browse] Could not record the Chromium PID (CDP SystemInfo.getProcessInfo: <error>); browse stop cannot reap a surviving Chromium.`

**Meaning.** For a headless Chromium it launched, browse reads the browser's
process id over CDP so `browse stop` can kill a browser that outlives the
server. That read failed or took longer than 2 seconds, so this session's
browser is not recorded. Browsers gstack did not launch are never recorded or
killed.

**Fix.** After `browse stop`, check for a leftover browser with
`ps aux | grep -i chrom` and end it with `kill <pid>`.

<a id="browse-no-active-page"></a>
### `No active page. Use "browse goto <url>" first.` (after the last tab was closed outside browse)

**Meaning.** When every tab was closed outside browse (the headed window's tabs
closed by hand, or a page that closed itself), earlier releases failed every
later command this way, `status` and `stop` included, until the daemon was
killed (#3167). Now `status` and `stop` answer without opening a tab, and any
other command opens one new blank tab first and prints
`[browse] warning: every tab was closed outside browse, so this command ran on a new blank tab; open your page again with: browse goto <url>`.

**Fix.** `browse goto <url>` to open your page again.

**Fixed in.** The first release after v1.91.101.0 (#3167).

<a id="browse-tab-unrecoverable"></a>
### ``browse: every tab was closed outside browse and a new one could not be opened, because the browser or its context is gone (<cause>); fix: run `browse restart` ... (BROWSE_TAB_UNRECOVERABLE)``

**Meaning.** Every tab was closed outside browse and the browser, or its
context, is gone too, so browse could not open a tab to run the command.
`browse status` and `browse stop` still answer.

**Fix.** `browse restart` (`$B restart` inside a gstack skill), then run the
command again.

**Fixed in.** The first release after v1.91.101.0 (#3167).

<a id="browse-session-invalid"></a>
### ``browse: the session name is not 1-64 letters, digits, dots, colons, underscores or dashes ("<name>"); fix: pick a name like agent-1 ... (BROWSE_SESSION_INVALID)``

**Meaning.** `BROWSE_SESSION` or `--session` holds a name browse will not use
as a tab owner.

**Fix.** Use a short name such as `agent-1`. An empty `BROWSE_SESSION=` turns
sessions off and uses the shared active tab.

<a id="browse-session-root-only"></a>
### ``browse: only the local root token may name a session ... (BROWSE_SESSION_ROOT_ONLY)``

**Meaning.** A paired or scoped agent sent a session name. Sessions are for
local agents that share the root token; scoped agents already get their own
tabs.

**Fix.** Run `newtab` and pass the returned `tabId` on every command.

<a id="browse-session-tab-reset"></a>
### ``browse: this session's tab was closed ... (session <name>'s tab <id> was closed; it was on <url>); fix: open the page again ... (BROWSE_SESSION_TAB_RESET)``

**Meaning.** The tab this session was working in is gone: someone ran
`closetab` on it, closed the window, or it sat idle past
`BROWSE_SESSION_IDLE_MINUTES` (default 120). browse refuses reads instead of
answering from a blank page.

**Fix.** `browse goto <url>` in the same session opens a new tab for it, then
`snapshot` again before using `@refs`.

<a id="browse-session-limit"></a>
### ``browse: every session slot is running a command ... (BROWSE_SESSION_LIMIT)``

**Meaning.** `BROWSE_MAX_SESSIONS` sessions (default 16) are all mid-command,
so browse could not close an idle one to open a tab for a new session.

**Fix.** Retry in a moment, or raise `BROWSE_MAX_SESSIONS`.

<a id="browse-device-unknown"></a>
### ``browse: no Playwright device has that name, so nothing on the tab changed ("<name>"; nearest: ...); fix: $B device --list (BROWSE_DEVICE_UNKNOWN)``

**Meaning.** `$B device <name>` matches names from Playwright's `devices`
table, case-insensitively. The name you gave is not in it, so the tab was not
touched. The line lists the three nearest names.

**Fix.** `$B device --list` prints every name; quote names with spaces
(`$B device "iPhone 15"`). Add `--landscape` for the rotated profile.

**Fixed in.** The first release after v1.92.61.0 (#3058).

<a id="browse-device-cdp-failed"></a>
### ``browse: Chromium refused a device emulation call on this tab (<method>: <error>; the tab is partly emulated); fix: $B device off (BROWSE_DEVICE_CDP_FAILED)``

**Meaning.** Phone emulation is three DevTools calls on the tab's own session
(size, touch, user agent). One failed; the line names it and says whether the
calls before it already changed the tab.

**Fix.** `$B device off` clears all three, then try the device again. If it
keeps failing, the tab or browser is gone: `$B restart`.

**Fixed in.** The first release after v1.92.61.0 (#3058).

<a id="browse-touch-no-device"></a>
### ``browse: touch input needs a phone profile on this tab first ($B tap on this tab); fix: $B device "iPhone 15" (BROWSE_TOUCH_NO_DEVICE)``

**Meaning.** `tap`, `swipe`, `pinch` and `touch` send real touch events,
which pages only see on a touch device. The current tab has no phone profile.

**Fix.** `$B device "iPhone 15"` (or any name from `$B device --list`) on
the same tab, then repeat the touch command.

**Fixed in.** The first release after v1.92.61.0 (#3058).

<a id="browse-run-code-no-script"></a>
### ``RUN_CODE_NO_SCRIPT``

**Meaning.** `$B run-code` was called with no inline script, `--file`, or `-` stdin input (or stdin was empty / a TTY). Bare `$B run-code` never reads stdin implicitly so non-TTY pipes do not hang.

**Fix.** Pass inline JavaScript (`$B run-code 'return page.title()'`), pipe stdin explicitly with `$B run-code -`, or pass `--file <path>`.

<a id="browse-run-code-usage"></a>
### ``RUN_CODE_USAGE``

**Meaning.** An unsupported flag, out-of-range `--timeout` (must be `1000`–`120000` ms), unsafe `--out` path, or unreadable `--file` was passed to `$B run-code`.

**Fix.** Pass valid flags (`--timeout 30000`, `--out /tmp/qa`, `--json`) and exactly one script input.

<a id="browse-run-code-nested"></a>
### ``RUN_CODE_NESTED``

**Meaning.** `run-code` cannot be nested inside `chain`, `tab-each`, or `POST /batch` so exit codes and retry-safety semantics cannot be masked.

**Fix.** Invoke `$B run-code` directly outside `chain`, `tab-each`, or `/batch`.

<a id="browse-run-code-syntax"></a>
### ``RUN_CODE_SYNTAX``

**Meaning.** The script failed JavaScript compilation before execution started (`safe_to_retry: true`).

**Fix.** Fix the syntax error at the reported `script:LINE:COL` and re-run.

<a id="browse-run-code-script-error"></a>
### ``RUN_CODE_SCRIPT_ERROR``

**Meaning.** The script threw a runtime or Playwright locator exception after execution started (`safe_to_retry: false`).

**Fix.** Inspect the overlay and visible-control diagnostics, check actual tab state with `$B snapshot -i --tab-id <N>` / `$B url --tab-id <N>`, and refine your Playwright locator before retrying.

<a id="browse-run-code-timeout"></a>
### ``RUN_CODE_TIMEOUT``

**Meaning.** The run exceeded its daemon-owned wall-clock deadline (default 30s, max 120s), so the worker was fenced and terminated (`safe_to_retry: false`).

**Fix.** Inspect actual tab state with `$B snapshot -i --tab-id <N>`, split the flow into shorter steps, or raise `--timeout` up to `120000` ms.

<a id="browse-run-code-memory"></a>
### ``RUN_CODE_MEMORY``

**Meaning.** The worker process exceeded the fixed 512 MB RSS ceiling and was killed (`safe_to_retry: false`).

**Fix.** Reduce in-memory buffers inside the script or write large payloads via `saveArtifact`.

<a id="browse-run-code-busy"></a>
### ``RUN_CODE_BUSY``

**Meaning.** All 4 concurrent `run-code` worker slots are currently occupied (`safe_to_retry: true`, `Retry-After: 2`).

**Fix.** Wait 2 seconds and retry up to 3 times, or fall back to discrete `$B` verbs.

<a id="browse-run-code-tab-busy"></a>
### ``RUN_CODE_TAB_BUSY``

**Meaning.** The target tab already holds an active `run-code` lease (`safe_to_retry: true`, `Retry-After: 2`).

**Fix.** Wait 2 seconds for the in-flight run to finish or target another tab with `--tab-id <N>`.

<a id="browse-run-code-tab-not-found"></a>
### ``RUN_CODE_TAB_NOT_FOUND``

**Meaning.** The explicit `--tab-id` does not exist; `run-code` refuses instead of silently falling back to another tab.

**Fix.** Run `$B tabs` to list open tabs and pass an existing `--tab-id <N>`.

<a id="browse-run-code-tab-closed"></a>
### ``RUN_CODE_TAB_CLOSED``

**Meaning.** The target tab was closed while `run-code` was executing (`safe_to_retry: false`).

**Fix.** Open a new tab with `$B newtab <url>` and verify whether side effects occurred before retrying.

<a id="browse-run-code-tab-quarantined"></a>
### ``RUN_CODE_TAB_QUARANTINED``

**Meaning.** The tab failed its post-termination responsiveness check and was quarantined to protect subsequent commands.

**Fix.** Close and recreate the tab with `$B closetab <N> && $B newtab <url>`.

<a id="browse-run-code-denied"></a>
### ``RUN_CODE_DENIED``

**Meaning.** `$B run-code` is restricted in v1 to local root headless sessions on authorized origins (denied over `--tunnel`, paired tokens, `$B skill run` tokens, watch mode, or disallowed cookie-import origins).

**Fix.** Use discrete `$B` verbs (`$B snapshot -i`) for scoped/tunnel callers, or run from an authorized local root headless session.

<a id="browse-run-code-headed-unsupported"></a>
### ``RUN_CODE_HEADED_UNSUPPORTED``

**Meaning.** `$B run-code` is disabled on headed user browser profiles in v1.

**Fix.** Use discrete `$B` verbs in headed mode or run against a headless local daemon.

<a id="browse-run-code-windows-unsupported"></a>
### ``RUN_CODE_WINDOWS_UNSUPPORTED``

**Meaning.** `$B run-code` worker execution is not supported on Windows in v1 (minimal support tier).

**Fix.** Use discrete `$B` verbs (`$B goto`, `$B snapshot -i`, `$B click`, `$B fill`) on Windows.

<a id="browse-run-code-content-blocked"></a>
### ``RUN_CODE_CONTENT_BLOCKED``

**Meaning.** Content security filters blocked the serialized output after the script already ran (`safe_to_retry: false`).

**Fix.** Verify actual tab state with `$B snapshot -i --tab-id <N>` / `$B url --tab-id <N>` and do not blindly replay mutations.

<a id="browse-run-code-artifact-limit"></a>
### ``RUN_CODE_ARTIFACT_LIMIT``

**Meaning.** Saved artifacts or bridged downloads exceeded the 20-file / 50 MB ceiling or failed while copying to `--out`.

**Fix.** Reconcile the confirmed saved paths listed in the error and keep artifacts within 20 files and 50 MB per run.

<a id="browse-run-code-worker-failed"></a>
### ``RUN_CODE_WORKER_FAILED``

**Meaning.** The worker process failed to spawn, failed to attach over scoped CDP, or crashed unexpectedly. A sanitized trace is written under `$GSTACK_STATE_ROOT/browse/run-code/`.

**Fix.** Inspect the printed trace file, check `$B status`, and verify Bun/Playwright setup with `./setup`.

<a id="browse-run-code-ipc-backpressure"></a>
### ``RUN_CODE_IPC_BACKPRESSURE``

**Meaning.** Worker IPC exceeded the 16 MB inbound frame or 32 MB outbound queue limit and the worker was killed (`safe_to_retry: false`).

**Fix.** Verify tab state, reduce high-frequency DOM/network output, and split the flow.

<a id="browse-run-code-outcome-unknown"></a>
### ``RUN_CODE_OUTCOME_UNKNOWN``

**Meaning.** The CLI lost its transport reply after dispatching `run-code` (socket close, `fetch failed`, timeout, or post-send 401), so the request was NOT replayed (`safe_to_retry: false`). A local trace is saved under `$GSTACK_STATE_ROOT/browse/run-code/`.

**Fix.** Verify actual state with `$B snapshot -i --tab-id <N>` / `$B url --tab-id <N>`, inspect the trace file, and retry at most once only after proving no effect.

---

## Windows

<a id="windows-smart-app-control"></a>
### `Windows blocked compiled gstack binaries at launch (Smart App Control or another application-control policy, #2595)` / `bash: .../browse.exe: Permission denied`

**Meaning.** Known issue (#2595, #2124). gstack compiles five binaries on your
machine with Bun: `browse`, `find-browse`, `design`, `pdf` and
`gstack-global-discover`. They are unsigned, and a binary built on one machine
never earns the reputation Smart App Control accepts instead of a signature, so
Windows 11 with Smart App Control on refuses to start them. Git Bash reports
that as `Permission denied`, which looks like a file-permission problem but is
code integrity (PowerShell says `An Application Control policy has blocked this
file`). setup now runs each binary's `--version` and names the blocked ones and
the skills that need them: the gstack browser fallback (`/browse`, `/qa`,
`/qa-only`, `/design-review`, `/canary`, `/benchmark`, `/pair-agent`,
`/scrape`, `/make-pdf`), the design binary (`/design-consultation`,
`/design-shotgun`, `/design-html`, `/plan-design-review`) and `/retro global`.
Every other skill works. `gstack-doctor` shows the same state in its
`browse bundle` and `binaries` rows. The exact Windows error text has not been
verified on a Smart App Control machine; setup prints the raw first line beside
its classification.

**Fix.** There is no per-file allowlist for Smart App Control. Today's options:

- Run gstack inside WSL (`wsl --install`, then install gstack in the Linux
  distro). WSL runs gstack's Linux build, which Smart App Control does not check.
- Or turn Smart App Control off in Windows Security > App & browser control >
  Smart App Control settings. On Windows 11 with the April 2026 update you can
  turn it back on later without reinstalling Windows; on older builds turning it
  off is permanent. gstack's binaries stay blocked whenever it is on.

Signed release binaries are the real fix and are tracked in `TODOS.md`. After
Windows allows the binaries, re-run `./setup`; the message goes away.

**Expected result.** setup prints no "Windows blocked" line, and
`gstack-doctor` shows `ok` for `browse bundle` and `binaries`.

<a id="setup-ps1-unexpected-eof"></a>
### `setup: -c: line 1: unexpected EOF while looking for matching '"'` / `setup: -c: line 2: syntax error: unexpected end of file` from `.\setup.ps1`

**Meaning.** Windows PowerShell 5.1 (`powershell.exe`, the default PowerShell
on Windows) passes arguments to native programs the legacy way and strips
the double quotes inside them. Until the release that fixed #3130,
`setup.ps1` handed Git Bash a `bash -c` script with double quotes in it, so
bash read a broken script and nothing was installed. PowerShell 7.3 and newer
were not affected.

**Fix.** Update gstack (in Git Bash: `cd ~/.claude/skills/gstack && git pull
--ff-only`), then run `.\setup.ps1` again: its script no longer holds a
double quote. Until then, run `./setup` from Git Bash, or `.\setup.ps1` from
PowerShell 7 (`pwsh`).

<a id="setup-ps1-empty-argument"></a>
### `setup.ps1: argument N is empty; setup takes no empty arguments. Nothing was installed or changed. (SETUP_PS1_EMPTY_ARGUMENT; ...)`

**Meaning.** One of the arguments you gave `.\setup.ps1` is an empty string
(for example `''` or an unset variable such as `$hostName`). setup takes no
empty arguments, and the way `setup.ps1` hands arguments to Git Bash under
Windows PowerShell 5.1 cannot carry one, so it refuses before running
anything.

**Fix.** Drop the empty argument, or give it a value:

```powershell
.\setup.ps1 --host codex
```

---

<a id="setup-deps-migrate-failed"></a>
### `gstack: WARN kept the full dependency install (SETUP_DEPS_MIGRATE_FAILED; ...): <cause>`

**Meaning.** Your install was made before v1.91.231.0, so it still carries the
test and eval packages (about 520 MB, mostly the Claude Agent SDK). setup moved
`node_modules` aside to install production dependencies only, that install
failed, and setup put the full `node_modules` back. Nothing was removed, and
gstack keeps working on the full install.

**Fix.** Fix the cause the warning names (no network, a proxy, a full disk),
then run `./setup` again. Developing gstack in this checkout? Mark it, and
setup keeps the dev packages from then on:

```bash
git config gstack.contributor true
```

---

<a id="chromium-install-exit-127"></a>
### `Chromium bootstrap: chromium-install — <bun> x playwright install chromium exited 127 (command not found); install Bun from bun.sh (winget Bun ships no bunx), or skip with ./setup --no-browser (Git Bash) or .\setup.ps1 --no-browser (PowerShell)`

**Meaning.** setup (or `bin/gstack-browser-ensure`, as `BROWSER_UNAVAILABLE
<bun> x playwright install chromium exited 127 (command not found)`) could
not run the Playwright installer: the shell found no command to run. Until
the release that fixed #3131, setup called `bunx`, which a Bun installed with
winget does not ship, and reported the failure as `exited 127 (offline,
proxy, or blocked download?)`. It now runs `bun x` through the Bun it
resolved, so exit 127 means that Bun itself, or a command it starts, is
missing. Skills that do not need a browser are installed either way.

**Fix.** Install Bun from https://bun.sh (it ships `bun` and `bunx`), then
run setup again. To install without the browser for now, in Git Bash:

```bash
./setup --no-browser
```

or in Windows PowerShell:

```powershell
.\setup.ps1 --no-browser
```

---

<a id="bash-unavailable"></a>
### `gstack: no Git Bash found to run gstack's bash scripts on Windows (tried ...); fix: ... (BASH_UNAVAILABLE)`

**Meaning.** Windows cannot run a shebang script, so gstack hands its bash
scripts (`gstack-wtree`, `gstack-slug`, the hooks' bins, `bash -c` commands in
regen and pregate selection manifests) to Git Bash. It looks in this order and
the message lists every candidate it tried with the reason it was rejected:

1. `GSTACK_GIT_BASH` (or the older name `GSTACK_BASH`; when both are set and
   differ, `GSTACK_GIT_BASH` wins and a one-line warning says so). A value
   that does not exist is refused, not skipped.
2. bash next to `git --exec-path` (finds scoop, per-user and portable Git).
3. `C:\Program Files\Git`, `C:\Program Files (x86)\Git`,
   `%LOCALAPPDATA%\Programs\Git` and scoop's `git\current`.
4. A `bash` on PATH, only when `uname -s` reports MSYS or MINGW. WSL's
   `bash.exe` in `System32` or `WindowsApps` is never used: it reads
   `C:\...` paths as Linux paths. A PATH bash that is neither (Cygwin, for
   example) is no longer used either.

Before #3197 these commands spawned the scripts directly, so `gstack-restamp`
refused with `cannot fingerprint the working tree ()` and `gstack-gate-diff`
and `gstack-evidence` silently dropped the fingerprint.

**Fix.** Install Git for Windows (`winget install --id Git.Git -e` in
PowerShell), or point gstack at your bash.exe for good. An `export` in Git Bash
reaches only that shell, so set it where Claude Code reads it:

- Windows PowerShell 5.1 or PowerShell 7, then restart Claude Code:

  ```powershell
  [Environment]::SetEnvironmentVariable('GSTACK_GIT_BASH', 'C:\Program Files\Git\bin\bash.exe', 'User')
  ```

- Or the `env` block of `~/.claude/settings.json`:

  ```json
  { "env": { "GSTACK_GIT_BASH": "C:/Program Files/Git/bin/bash.exe" } }
  ```

The hooks cache the bash they found in `<state root>/cache/windows-bash.json`
(keyed by `git.exe`'s path and modification time, rechecked before use); the
override is never cached.

**Expected result.** `gstack-restamp --dry-run` prints its diff and
`gstack-gate-diff` records a candidate ending in a tree id instead of
`+nowtree`.

<a id="gate-error-no-base"></a>
### `GATE_ERROR=no_base`

**Meaning.** `gstack-gate-diff` could not resolve the base it diffs against
(`GATE_ERROR=no_base ref=<ref> fix=<git command>` is its only stdout line,
exit 2). The ref is not a commit in this checkout: a shallow clone (CI's
default `fetch-depth: 1`), a remote branch never fetched
(`origin/main` with no `refs/remotes/origin/main`), or a `--commit` whose
first parent is missing from a shallow history. The tool never guesses a
base, because an empty diff against a wrong or absent base would read as "no
gate edits" and pass review. `gstack-diff-scope` prints `SCOPE_ERROR=no_base`
(all flags false, exit 2) for the same cause, and also when no base was given
and none resolves because `origin/HEAD` names the checked-out branch (or its
upstream, or HEAD's own commit) and no PR base, live remote HEAD, `origin/main`
or `origin/master` resolves (its comment line says so).

**Fix.** Run the command the line prints. It is built for this checkout:
`git fetch origin +<branch>:refs/remotes/origin/<branch>` for an unfetched
branch, `git fetch --unshallow origin <refspec>` or
`git fetch --deepen=50 origin` when the clone is shallow. In a workflow, check
out with `fetch-depth: 0` (or fetch the base explicitly) before the step that
runs `gstack-gate-diff` or `gstack-diff-scope`.

**Expected result.** `gstack-gate-diff <base>` prints `GATE_SUMMARY:` and
`gstack-diff-scope` prints its `SCOPE_*` flags without an error line.

---

## Codex and other env-var hosts

<a id="gstack-no-install-found"></a>
### `gstack: no install found (tried <path>). Fix: ./setup --host <host> from your gstack checkout; ./setup --status shows it.`

**Meaning.** On Codex, Factory, OpenCode, Cursor, Copilot and Kiro every bash
block finds gstack on its own: an exported `GSTACK_ROOT` (with `bin/` and
`lib/`), then the host's global install (`$CODEX_HOME/skills/gstack` on Codex),
then, only without one, a repo-local install. None existed. A skill installed for one
folder (Hermes, or the Codex install `./setup` writes) is the exception for its
first block: that block runs the folder's own `bin/gstack-skill-start` and
ignores an exported `GSTACK_ROOT`. When the folder is missing, the block prints
this line and its start command then fails.

**Fix.**

```bash
cd <gstack checkout> && ./setup --host codex   # or your host
./setup --status
```

**Expected result.** `./setup --status` lists the install and says the router is
a real file and its section links resolve.

<a id="setup-status-router-symlink"></a>
### `router is a symlink, which Codex skips` / `section links: N of M broken (first: ...)`

**Meaning.** `./setup --status` checks each registered install. Codex ignores a
symlinked SKILL.md, and a broken section link means a carved skill cannot load
its next step.

**Fix.** `cd <source> && ./setup --host <host>` (the command is printed).

<a id="setup-skill-copy-saved"></a>
### `saved your edited <path> to <backup> (setup rewrites gstack's SKILL.md copies on every run)`

**Meaning.** Installed router and nested SKILL.md files are now real copies,
rewritten by every setup. Your hand edit was saved first.

**What is kept.** Your edit, at `<backup>`. Move the customization into your own skill.

<a id="setup-skill-copy-backup-failed"></a>
### `error: could not back up an edited SKILL.md copy under <root>; the previous runtime root is unchanged`

**Fix.** Fix permissions on `<state root>/backups`, then `./setup --host <host>`.

<a id="upgrade-not-a-checkout"></a>
### `ERROR: <dir> is not a gstack checkout; nothing was changed. Re-run Step 2.` / `INSTALL_DIR is not set: re-run Step 2 ...`

**Meaning.** /gstack-upgrade now checks, before any git command, that it is
inside gstack's own checkout. A block ran without the path Step 2 printed, so it
stopped instead of touching your project.

**Fix.** Run Step 2 again and prefix the block with `INSTALL_DIR=<printed path>`.
On Windows (Git Bash) with `INSTALL_DIR` set correctly, older /gstack-upgrade
text compared two spellings of the same path and refused anyway; recover with
`cd <install dir> && git pull --ff-only --autostash && ./setup` (see
[the hook false positive](#setup-hook-does-not-parse)).

<a id="skill-over-size-limit"></a>
### `<host>/<skill>/SKILL.md is <bytes> bytes, over the 160,000-byte limit. Fix: carve sections with usesLazySections() for this skill.`

**Meaning.** For contributors: hosts read at most 160,000 bytes of one SKILL.md.
`bun run gen:skill-docs` fails in the repo and warns under `--install-root`.

---

## Model policy

The [model-policy guide](model-policy.md) explains the two tiers, all seven
settings, precedence and the read-only inspection command. A resolved selection
is not proof that the requested provider or model can run.

<a id="model-policy-config"></a>
### Model policy configuration is invalid or unreadable

**Meaning.** The new policy path could not read a coherent configuration or a
configured value is invalid. An unreadable file is not treated as an absent
setting: doing that could silently select the premium default.

**Fix.** Repair the file or key named by the error. `plan_review_tier` accepts
`frontier`, `smart` or `host`; `implementation_tier` accepts `frontier` or
`smart`. Use `gstack-config unset <key>` to restore a default, not an empty
value. A rejected `set` leaves the old value intact. Correct ownership/read
permissions rather than deleting an unrelated state directory.
For a malformed line such as `plan_review_tier = smart`, edit the reported file
and correct or remove that line first: `unset` only removes canonical `key:`
records and cannot repair a misspelled delimiter or quoted key.

**Expected result.** `gstack-models list` or the corresponding `resolve`
command explains the winning source. No outside model call ran on this error.

<a id="model-policy-provider"></a>
### A custom provider needs an explicit model or host mode

**Meaning.** Native settings or environment flags route the reviewer to a
custom endpoint or partner platform. A public API catalog identifier is not
necessarily a valid deployment identifier there. Malformed native provider
configuration also prevents gstack from assuming the public endpoint.

A custom Codex provider whose `config.toml` `model` is exactly the selected
tier's catalog ID is used as is. The refusal prints
`CODEX_MODEL_POLICY: custom_provider_requires_model` when `config.toml` names
no model, and `CODEX_MODEL_POLICY: custom_provider_model_not_tier` when it names
a different one.

**Fix.** Supply a compatible model for that request, set the provider's gstack
environment override or tier-model setting, or choose
`gstack-config set plan_review_tier host`. Keep credentials in the provider's
normal authentication mechanism, never in a model setting. If the error names
a malformed native configuration, fix that source first.

**Expected result.** Inspection reports an explicit selection or honest
host-managed delegation. It does not certify account entitlement or send a
public default to an inferred custom endpoint.

<a id="model-policy-selection"></a>
### The selected review model could not be used

**Meaning.** The requested model was rejected or the provider could not
complete the review. A model may be nonexistent, unavailable to the account,
retired, or behind a misconfigured endpoint; preserve the provider's evidence
rather than treating all of these as the same diagnosis. No successful outside
review is implied, and gstack does not substitute a different model.

**Fix.** Change the source named in the error. For example, an environment
override beats a tier setting, so editing the tier cannot replace it. Unset or
correct that override, or explicitly name a supported model for the request.
Follow the existing auth, quota, sandbox or timeout repair when that is the
reported failure. Missing usage identity remains unknown, even if inspection
showed a requested ID.

**Expected result.** The next invocation announces its model and source,
checks that same selection and reports the actual provider result. A cached
probe or a native fallback is not a completed outside review.

<a id="model-policy-freshness"></a>
### Model-catalog freshness is unknown, stale or needs an update

**Meaning.** Official evidence changed, a required source could not be
checked, or the retained evidence does not match this catalog and parser.
`unknown/source-unavailable` is not current. A later source failure must not
erase an earlier retirement finding or close its maintenance issue.

**Fix.** Read the failed source and evidence details in the freshness workflow
report and tracking issue. Repair the source parser or publication access when
needed, then run the workflow manually against the default branch. If a model
was superseded or deprecated, follow the [maintainer checklist](model-policy.md#maintainer-update-checklist)
to qualify a replacement or record a supported mitigation. Do not clear the
issue just because a new release has not been adopted yet.

**Expected result.** Complete source checks produce evidence bound to the
current catalog, while unresolved lifecycle findings remain visible. Personal
pins and unrelated PRs are unchanged. Check the workflow's last run date too:
a scheduled job that never runs cannot report its own absence.

#### Repairing `recoveryRequired` state

This flag deliberately keeps the issue open until a maintainer repairs the
record. Another successful fetch alone cannot certify corrupted history.

1. Save the current issue body, including its retained recovery archive, and
   download the latest trustworthy workflow report. Use its `report.state` as
   the starting state; do not invent run IDs, catalog hashes or check dates.
2. Reconcile its `lifecycle` array with the issue's independent lifecycle block
   and any retained archive. Preserve known retirements, deadlines and human
   dispositions. A model currently in the catalog must not keep an old
   `resolvedByCatalog` flag from a previous replacement.
3. In the issue editor, restore valid JSON between the `state:begin` and
   `state:end` marker lines. Put that same lifecycle array between
   `lifecycle:begin` and `lifecycle:end`. Restore the standalone ownership and
   region markers, and leave human text outside the owned region intact.
4. Set `recoveryRequired` to `false` only after that reconciliation. If prior
   successful evidence cannot be verified, set `lastSuccess` to `null` rather
   than making up a fresh success. If lifecycle history cannot be recovered,
   leave the flag set and the issue open for investigation.
5. Run **Model-policy freshness** against the default branch. Only complete,
   current evidence with no unresolved findings can close the issue. A parsing
   or source error leaves it open; do not clear history to manufacture a pass.

## Outside reviews (Codex and Claude Code)

Outside reviews send your diff, plan or question to a second AI provider. Their
verdict comes from `lib/outside-review-result.ts`, which prints
`VERDICT: clean|findings|unverified|unavailable`. When given an events file, it
also prints `OUTSIDE_USAGE:` with the token counters Codex reported, or
`OUTSIDE_USAGE: unknown` when it reported none. A `findings` verdict with a
P0 or P1 finding blocks exactly like a native P0/P1. `unverified` and
`unavailable` are missing coverage: /gstack-ship and /review continue, show the gap in
the readiness dashboard and the PR body, and never count it as a pass.

<a id="outside-review-verdict"></a>
### How the verdict is read from a review

- **Severity tags.** `[P0]`-`[P3]`, Codex's native `P1:` labels, and a P0-P3
  label at the start of a line after an optional heading, bullet, number or
  bold: `**P1 — x**`, `**P1** — x`, `1. P2 — x`, `P2 —`, `### P1`, or a table
  cell `| P1 |`. P0 and P1 block; P2 and P3 are advisory. A P0-P3 token in that
  label position that none of these forms reads (`## P1/P2 findings`) makes the
  review [`unverified`](#outside-review-unparsed-severity), never `clean`. Code
  fences and inline code are quotes, not labels. A fence that never closes
  still hides its text from the evidence for `clean`, but after its opening
  line a P0 or P1 label (or a Critical or High word) and a last
  `Verdict: not ready` still block, and an unreadable label still makes the
  review `unverified`.
- **Severity words in label position.** `Severity: High`, `Priority: low`, a
  line that starts with `High:`, `High —`, `[High]` or `**High**` (after an
  optional heading, bullet or number), a bold `**High**` anywhere, or a table
  cell `| high |`. Critical and High block like P0 and P1; Medium and Low are
  advisory like P2 and P3. Words inside prose do not count: "high-level",
  "low-risk", "a medium-term follow-up" and "no critical findings" are not
  findings.
- **Every review gate.** These rules apply to every gate that summarises a
  review, including the `execution` gate behind `/codex` consult and challenge.
  A reply whose last `Verdict:` line says `not ready` is `findings` and exits
  3 even when readable advisory severities (P2 or P3) were parsed; `FINDINGS:`
  names the highest one. A not-ready reply with no readable severity still
  prints `FINDINGS: unspecified` and exits 3. A last `Verdict:` line that is
  not an approval (`ready`, `LGTM`, `approve`, `ship it`, `pass`, `clean`,
  `good to go`, or exactly `NO_FINDINGS`), such as `Can't verify`, `blocked`,
  `revise` or an empty one, or an approval that says something was excluded,
  blocked, skipped, not run, not executed or could not be verified (or "not
  yet", or holds a `?` such as `Ready? No`), is
  [`unverified`](#outside-review-unverified-verdict), never `clean`. Inline
  code in the verdict is blanked like any other quote, so write the verdict as
  plain text: `Verdict: \`ready\`` is unverified. Only a line that starts
  with `Verdict:` (after optional bold, a heading mark or a bullet) is read; a
  verdict under a bare `Verdict` heading, after `>`, or as `Overall verdict`
  is not.
- **Numbered findings.** In a reply with a `Verdict:` line, every numbered item
  at the start of a line (`1. x`, `1. **Nonblocking — x**`) is a finding,
  unless the reply ends with `VERDICT: CLEAN`. When one has no readable
  severity, `FINDINGS:` prints `unspecified` instead of `none` (here and in
  `gstack-outside-voice run`); the verdict still comes from the rules above.
- **The verdict line.** The review and structured gates read `clean` only
  from the reviewer's last line, exactly `VERDICT: CLEAN` or
  `VERDICT: FINDINGS`, alone on the reply's last non-empty line and outside a
  code fence (bold, inline code or a list marker around the whole line is
  fine). A closing `VERDICT: NOT_REVIEWED` line (case-insensitive) always marks
  the run [`unavailable`](#outside-review-not-reviewed) regardless of the
  explanation language. Every outside-review prompt asks for the closing verdict
  line, and `gstack-outside-voice` appends an `OUTPUT CONTRACT` including
  `VERDICT: NOT_REVIEWED` on `review` and `structured` runs for `codex-cli`
  and `api`. Prose is never evidence for
  `clean`: a reply without that line is
  [`unverified`](#outside-review-missing-verdict) however plainly it says it
  found nothing ("No issues found in the diff."), because each prose rule
  gstack tried let some reply that named a problem pass. A P0 or P1 finding (or
  a Critical or High label) or a last `Verdict: not ready` still makes the
  review `findings` whatever the line says, and an earlier
  `VERDICT: FINDINGS` line makes a closing `VERDICT: CLEAN`
  [`unverified`](#outside-review-unverified-verdict). With only P2 or P3
  findings the review passes under either value and `FINDINGS:` names the
  highest one. `VERDICT: FINDINGS` with no readable severity is
  [`unverified`](#outside-review-unverified), and under `VERDICT: CLEAN`
  numbered items are not counted as findings. The `spec` gate reads its
  `SCORE:` and `AMBIGUITIES:` lines instead, and a `/codex` consult or
  challenge answer is checked only for whether it ran.
- **Design proposals** (the design-direction voices in /design-consultation
  and /office-hours) are read with the `proposal` gate: a completed proposal
  needs only its `Recommendation: ... because ...` line.

Outside-review prompts ask the reviewer to label each finding Critical, High,
Medium or Low (or P0-P3) and to end with the verdict line, so most reviews
land on `findings` or `clean`.

<a id="sourced-helper-location"></a>
### `gstack: cannot load gstack-codex-probe` / `gstack: cannot locate <helper> (shell: ...)` / `CODEX_MODE: helper_unavailable`

**Meaning.** Skills run `gstack-codex-probe` as a command, one subcommand per
check, so the shell your agent uses does not matter. `cannot load
gstack-codex-probe` and `CODEX_MODE: helper_unavailable` mean the probe file is
missing or not executable in your install.

`cannot locate <helper> (shell: ...)` comes from a helper that is still loaded
into your shell with `source` (`gstack-egress-lib.sh`, and the Codex probe when
a skill rendered before the upgrade sources it). Such a helper finds its own
directory from bash (`BASH_SOURCE`) or zsh (`%x`). In any other shell (dash,
sh), or when the shell cannot say which file it is reading, it stops instead of
guessing a path. The message names the shell it saw.

**Fix.** For `cannot load`, re-run `./setup` from your gstack checkout (or
`/gstack-upgrade`). For `cannot locate`, run the skill from bash or zsh (the
macOS and Linux defaults), or tell the helper where gstack is installed:

```bash
export GSTACK_ROOT=~/.claude/skills/gstack   # your install dir; it holds bin/
```

If you see `gstack: sourcing gstack-codex-probe is deprecated ...`, a skill
rendered before the upgrade is still sourcing the probe. It keeps working
until a release on or after 2026-10-21; run `/gstack-upgrade` to re-render
your skills now.

**Expected result.** `~/.claude/skills/gstack/bin/gstack-codex-probe select-model exec`
prints `CODEX_SEL: <model>` (and `CODEX_MODEL: <model> (exec; source: ...)` on
stderr) from any shell, and preflights print a `CODEX_MODE` other than
`helper_unavailable`. `gstack-codex-probe help` lists every subcommand.

<a id="codex-sandbox-unavailable"></a>
### `Codex outside review unavailable: Codex's sandbox could not start here (...)`

**Meaning.** Codex runs every command inside a Linux sandbox (bubblewrap). In
many containers and devcontainers the kernel does not allow unprivileged user
namespaces, so the sandbox cannot start and every command Codex tries fails.
gstack reports this instead of trusting a review that read nothing.
`CODEX_MODE: sandbox_unavailable` is the same condition found by the free
preflight before any paid call.

**What is kept.** Nothing was sent for review, or the review was discarded. Your
code and files are unchanged.

**Fix.** Enable unprivileged user namespaces for the container (for Docker, a
seccomp profile that allows them), or, inside a container you trust, run
Codex without its sandbox for this shell:

```bash
export GSTACK_CODEX_NO_SANDBOX=1
```

**Expected result.** With namespaces enabled, the next review prints
`OUTSIDE_STATUS: completed`. With `GSTACK_CODEX_NO_SANDBOX=1`, every review
prints `WARNING: GSTACK_CODEX_NO_SANDBOX=1: ...` because Codex can then read
and write anything your user can. Only the exact value `1` works, and only from
your shell environment.

<a id="outside-review-commands-failed"></a>
### `... outside review unavailable: the reviewer could not run commands or read the diff (...)`

**Meaning.** The reviewer tried to run commands but none succeeded, or its
answer says it could not run commands or read the diff. A "no issues found"
written after that is not a review.

**What is kept.** Nothing; the answer is shown above but not counted.

**Fix.** Read the reviewer's stderr above, repair what it names, and re-run.

**Expected result.** `OUTSIDE_STATUS: completed` with a `VERDICT:` line.

<a id="outside-review-execution-failed"></a>
### `... outside review unavailable: the reviewer process failed (exit N: ...)`

**Meaning.** The provider CLI exited non-zero. The first stderr line is in the
parentheses.

**What is kept.** Partial output is shown above; it is not counted.

**Fix.** Repair the cause in the provider diagnosis (log in again, fix the
model, check the network), then re-run.

**Expected result.** `OUTSIDE_STATUS: completed`.

<a id="outside-review-timeout"></a>
### `... outside review unavailable: the reviewer hit its time limit and was stopped (exit 124)`

**Meaning.** The provider did not finish within its deadline and was stopped.

**What is kept.** Partial output is shown above; it is not counted.

**Fix.** Re-run with a smaller scope, or check the provider's status and your
network.

**Expected result.** `OUTSIDE_STATUS: completed`.

<a id="outside-review-empty-response"></a>
### `... outside review unavailable: the reviewer returned no response`

**Meaning.** The provider exited successfully but returned nothing.

**Fix.** Read the stderr above, then re-run.

**Expected result.** `OUTSIDE_STATUS: completed`.

<a id="outside-review-refused"></a>
### `... outside review unavailable: the reviewer declined to review`

**Meaning.** The provider answered with a refusal instead of a review.

**Fix.** Re-run; if it declines again, rely on the native review.

**Expected result.** `OUTSIDE_STATUS: completed`.

<a id="outside-review-not-reviewed"></a>
### `... outside review unavailable: the reviewer reported that it could not complete the review (VERDICT: NOT_REVIEWED)`

**Meaning.** The reviewer ended with `VERDICT: NOT_REVIEWED` because it could
not inspect the diff or complete the review. gstack treats this token as
`unavailable` regardless of the language of the explanation above it, never as
`clean` or `findings`.

**What is kept.** The full explanation is shown above; it is not counted as
review coverage.

**Fix.** Read the reviewer explanation above, repair the environment or input it
names, then re-run the review.

**Expected result.** `OUTSIDE_STATUS: completed` with `VERDICT: CLEAN` or
`VERDICT: FINDINGS`.

<a id="outside-review-cyber-policy"></a>
### `... outside review unavailable: OpenAI declined the review under its cyber-security policy (cyber_policy) (...)`

**Meaning.** OpenAI flagged the review brief as possible cybersecurity risk
and refused it (Capy relays it as `OpenAI key declined the request:
cyber_policy: ...`). It is not an auth, quota or model problem, and sending the
same brief to another OpenAI model gets the same answer: GPT-6.1 Sol and GPT-6
Astra both refused the same two briefs in the 2026-11-13 test.

**Fix.** Rerun the review once on Claude Opus 5.6 with the brief reworded as a
read-only correctness review (no attacker role-play, no exploit code or
reproductions; each defect as file:line, the condition under which the code
returns the wrong answer, and the smallest fix), or on Gemini 4 Carbon with the
brief unchanged — never silently falling back to GPT Astra. Capy's /gstack-ship
does both by itself: the pass prints
`RETRY: reader=outside-voice/opus-read-only ...`, then
`RETRY: reader=outside-voice/gemini-4-carbon ...` if Opus refuses too. A
retry whose model family is already the lane's or the native reviewer's (an
Anthropic or Google lane, say) is skipped, because Step 11 refuses an outside
voice of either family. Other
hosts' outside voices (the Codex CLI, the api runner) only report this reason;
rerun them by hand. When every attempt is refused, `RETRY: exhausted` and the
Step 11 record's `outside_note` say the second-family read is missing: the
native review still runs and the PR body lists the gap as missing coverage,
never as a pass.

**Expected result.** `OUTSIDE_RECORD: ... "outside_status":"completed","outside_note":"second-family read by ..."`.

<a id="outside-review-pre-dispatch-incompatible"></a>
### `... blocked: the rendered review brief was blocked before dispatch as incompatible with host or policy requirements (...)`

**Meaning.** A rendered review brief was determined before dispatch (`sent` was
never recorded) to be incompatible with host or policy requirements
(`kind=pre_dispatch_incompatible`). This is distinct from a post-dispatch
provider refusal returned after `sent` (`kind=returned_refusal`, such as
`cyber_policy_refused` or `review_refused`). In both cases mandatory review
stays incomplete (`review_complete=false`), `gstack-review-dispatch verify`
fails closed (`VERIFY: dirty`), and `gstack-ship-receipt write` refuses to
stamp a receipt whenever the checkout run record or `--ledger` carries an
unresolved blocked review.

**Fix.** Do not edit the rendered brief, retry the refused operation, reroute
to another model, or stamp a substitute receipt. Record the failure cleanly
with `gstack-review-dispatch incompatible --ledger <ledger> --role <role> --pass <p> --reason "<detail>"`,
then record the local blocked stop with `gstack-ship-receipt stop --run <run> --ledger <ledger>`
and `gstack-ship-receipt result`, and escalate to the lane owner to update the
prompt template or diff scope before starting a fresh review pass.

**Expected result.** `REVIEW_BLOCKED: kind=pre_dispatch_incompatible ... review_complete=false next_action=escalate_to_owner_for_brief_or_scope_repair` and `GSTACK_RESULT: skill=ship status=blocked ...`, with no ship receipt written while the blocked run record or ledger remains unresolved.

<a id="outside-review-truncated"></a>
### `... outside review unavailable: the reviewer hit its output token limit and the response is cut off (...)`

**Meaning.** The api runner's provider stopped at the output token limit
(Anthropic `stop_reason: max_tokens`, OpenAI `finish_reason: length`), so the
review ends mid-sentence and its findings may be missing.

**Fix.** Re-run with a larger `--max-tokens` (`gstack-outside-voice run` or
`gstack-autoplan run`), or shorten the prompt. `gstack-autoplan run` sends a
default of 16384 to both providers, and OpenAI counts reasoning tokens toward
it; `gstack-outside-voice run` sends that default to Anthropic only.

**Expected result.** `OUTSIDE_STATUS: completed`.

<a id="outside-review-missing-markers"></a>
### `... outside review unavailable: the response lacks the markers this gate requires (...)`

**Meaning.** The answer did not contain what the gate checks: a
`Recommendation:` line that pairs an action with a reason (or a
`## Recommendation` heading whose next non-blank line does), a
`SCORE:`/`AMBIGUITIES:` pair, autoplan's `INPUT: <phase> <sha256>` line and
`gstack-findings` fence, or severity tags. `gstack-outside-voice run` judges a
prompt that carries autoplan's RESULT FORMAT by that format (`--gate autoplan`),
so an autoplan second-model review that reports `missing review completion
recommendation` came from a gstack older than that fix: read its result file
before re-running it.

**Fix.** Re-run the review.

**Expected result.** `OUTSIDE_STATUS: completed`.

<a id="outside-review-missing-verdict"></a>
### `... outside review: ran, verdict unverified (the review does not end with the required VERDICT line)`

**Meaning.** The reviewer finished, but its last line is not
`VERDICT: CLEAN`, `VERDICT: FINDINGS`, or `VERDICT: NOT_REVIEWED`. gstack reads a pass only from that
line, never from prose such as "No issues found", so the review is
`unverified` ([how the verdict is read](#outside-review-verdict)). Replies
from skills rendered before the line existed land here too.

**What is kept.** The full answer is shown above, and any P0 or P1 finding in it
still blocks.

**Fix.** Read the output above and decide; it is not a pass, and /gstack-ship and
/review list it as missing coverage. Re-run the review from current skills
(`./setup` re-renders them), whose prompts ask for the line.

<a id="outside-review-unverified"></a>
### `... outside review: ran, verdict unverified (...)` / `OUTSIDE_STATUS: unverified` / `GATE: UNVERIFIED`

**Meaning.** The review reports findings, or ends with `VERDICT: FINDINGS`, but
no finding carries a readable severity tag or label, so no pass or fail can be
read from it ([how the verdict is read](#outside-review-verdict)).

**What is kept.** The full answer is shown above.

**Fix.** Read the output above and decide. It is not a pass, and /gstack-ship and
/review list it as missing coverage.

<a id="outside-review-unparsed-severity"></a>
### `... outside review: ran, verdict unverified (the review labels a finding with a P0-P3 severity in a form the parser cannot read (line N: "..."))` / `REASON: unparsed_severity`

**Meaning.** The reply starts a line with a P0-P3 token, the place a finding's
label goes, but in a form gstack does not read as one severity, for example
`## P1/P2 findings` or `- P2/P3 nits`. gstack will not guess which severity
applies, so the verdict is unverified instead of `clean`. The quoted line in
parentheses (also printed as `UNPARSED:`) is the first such label. When the
same reply also has a readable P0 or P1 finding, that finding blocks
(`VERDICT: findings`, exit 3) and the unparsed line is still printed.

**What is kept.** The full reply is shown above.

**Fix.** Read the quoted line and the reply, and decide; it is not a pass.
Re-run the review and ask the reviewer to label each finding `[P1] <title>` or
`P1: <title>`. To re-check a saved or corrected reply, run from your gstack
checkout:

```bash
bun lib/outside-review-result.ts --verdict execution reply.md
```

(use `review` or `structured` for those gates).

**Expected result.** `VERDICT: findings` or `VERDICT: clean` with a P0-P3
`FINDINGS:` value, and no `UNPARSED:` line.

<a id="outside-review-unverified-verdict"></a>
### `... outside review: ran, verdict unverified (the reviewer's own verdict does not say the change is ready (Verdict: ...))` / `REASON: unverified_verdict`

**Meaning.** The reply's last `Verdict:` line is neither an approval nor
`not ready`, for example `Verdict: Can't verify (one changed file excluded
...)`, or it approves but also says something was excluded, blocked, skipped,
not run or could not be verified, or asks a question. The
reviewer did not say the review finished and found the change ready, so gstack
does not count it as `clean`. The quoted verdict is in parentheses. Besides
the approvals, only the exact `NO_FINDINGS` token counts as a clean verdict.

A `/codex` consult or challenge answer whose verdict picks an option
(`Verdict: go with B`, `Verdict: Proceed with the plan`) is `unverified` on
purpose: a consult is advice, not a pass/fail review, so there is no pass to
report. Read the answer itself; an answer with no verdict line stays `clean`.

**What is kept.** The full reply is shown above.

**Fix.** Read the verdict and the reply, and decide; it is not a pass. Fix
what the verdict names (a file left out of the review, a suite that could not
run), then re-run the review. To re-check a saved reply, run
`bun lib/outside-review-result.ts --verdict execution reply.md` from your
gstack checkout.

**Expected result.** `VERDICT: clean` or `VERDICT: findings` with a last
verdict that approves the change or says `not ready`.

<a id="codex-model-unusable"></a>
### `CODEX_MODE: model_unusable` / `MODEL_UNUSABLE`

**Meaning.** Codex rejected the selected model: the account cannot use it
(HTTP 400), the model is retired, or a custom provider's `base_url` is wrong
(HTTP 404). The `CODEX_MODEL:` line names the model and where it came from.

**Fix.** Choose a model your account can use, or correct the provider:

```bash
export GSTACK_CODEX_MODEL=<supported-model>
# or edit model / base_url in ${CODEX_HOME:-~/.codex}/config.toml
```

**Expected result.** `CODEX_MODE: ready`.

<a id="codex-quota-exhausted"></a>
### `CODEX_MODE: quota_exhausted` / `MODEL_QUOTA_EXHAUSTED`

**Meaning.** Codex refused the call because the account behind it hit its
usage limit (`You've hit your usage limit`, or `insufficient_quota`). The line
under the marker is Codex's own message, with its reset time and where to buy
more. The model choice is fine. gstack reports outside coverage as
unavailable, never as a pass, and caches the result for 15 minutes, so the
rest of the run (and other skills) make no Codex call. The HINT line says how
many minutes remain.

**Fix.** Wait for the reset time in Codex's message, or add credits or a
higher plan for that account. To use a different account, sign in again:

```bash
codex login
```

To re-check before gstack's 15-minute cache expires (for example, right after
buying credits), skip the cached result for one check, or delete it:

```bash
export GSTACK_CODEX_PROBE_RETRY=1   # unset it again afterwards
# or
rm -f ~/.gstack/.codex-model-probe  # <state root>/.codex-model-probe
```

**Expected result.** After the reset (or after `codex login`, which changes
the auth signature and re-probes at once), `CODEX_MODE: ready`.

<a id="codex-rate-limited"></a>
### `CODEX_MODE: unverified (rate_limited)` / `MODEL_PROBE_RATE_LIMITED` / `unavailable: Codex rate-limited the review`

**Meaning.** Codex answered HTTP 429 (too many requests), which usually clears
within seconds. It is a different state from `quota_exhausted` and is never
cached. At probe time the review still runs, and its own result decides. A 429
during the review itself means that review failed, so coverage is missing,
never a pass.

**Fix.** Re-run the review in a minute. If 429s persist, check the rate limits
for the account or API key on the provider's dashboard.

**Expected result.** `CODEX_MODE: ready`, and the review completes.

<a id="outside-review-budget-exhausted"></a>
### `unavailable: the provider refused the review with HTTP 402 (payment required) or a Claude Code usage limit`

**Meaning.** The second-model review (Codex, or Claude Code from a Codex
session) reached its provider, and the provider refused the call with HTTP 402
Payment Required, or Claude Code stopped on its usage limit. The money behind the key is used up: a metering proxy or
gateway in front of the provider hit its allowance, or the account ran out of
credits or quota. The login worked, so this is not an authentication failure,
even when the provider's message mentions the API key. gstack reports outside
coverage as unavailable, never as a pass.

**Fix.** Check the allowance on the proxy or gateway that sits in front of the
provider (its dashboard or its admin), or the account's quota and credits on
the provider's billing page. Raise it or wait for it to reset, then re-run the
review. Signing in again (`codex login`, `claude auth login`) does not help.

**Expected result.** The review completes with `OUTSIDE_STATUS: completed`.

<a id="codex-mode-unverified"></a>
### `CODEX_MODE: unverified` / `MODEL_PROBE_INCONCLUSIVE`

**Meaning.** The short model check timed out or hit a network error, so gstack
could not confirm the model works. The review still runs and its own result is
checked.

**Fix.** Nothing now. If the review then fails, its message says why.

<a id="codex-auth-failed"></a>
### `CODEX_MODE: not_authed` / `AUTH_FAILED`

**Meaning.** No Codex credentials were found: no `CODEX_API_KEY`, no
`OPENAI_API_KEY`, no `auth.json`, and no set environment variable named by a
custom provider's `env_key` in `config.toml`.

**Fix.**

```bash
codex login
```

or export the variable your provider's `env_key` names.

**Expected result.** `CODEX_MODE: ready`.

<a id="codex-mode-offline"></a>
### `CODEX_MODE: offline`

**Meaning.** `GSTACK_OFFLINE` is set to an active value (anything other than
empty, `0`, `false`, `off`, or `no`, such as `GSTACK_OFFLINE=1`). Both
`gstack-codex-probe preflight` and skill preflight blocks skip Codex CLI,
authentication, sandbox, and model checks without logging `codex_auth_failed`.
Explicit opt-out (`GSTACK_NO_VOICE=1`, `CODEX_MODE=disabled`, or
`codex_reviews=disabled`) and running inside the same harness (`under_codex` /
`under_current_harness`) still take precedence. Outside coverage is reported as unavailable, never as a pass;
workflows with a native fallback use it, and standalone `/review` skips the
Codex pass cleanly.

**Fix.** To re-enable outside Codex reviews, unset `GSTACK_OFFLINE` (or set
`GSTACK_OFFLINE=0`) and re-run the review.

**Expected result.** `CODEX_MODE: ready`.

<a id="outside-review-disabled"></a>
### `Codex review skipped (codex_reviews disabled)` / `CODEX_MODE: disabled`

**Meaning.** You turned outside reviews off. This is `not run`, never a pass and
never an outage.

**Fix.** To turn them back on:

```bash
gstack-config set codex_reviews enabled
```

<a id="outside-review-consent-missing"></a>
### `outside review: not run (outside reviews are turned off ... ). Fix: gstack-config set codex_reviews enabled ...` / `OUTSIDE_STATUS: not_run reason=consent_missing`

**Meaning.** The send itself refused. `gstack-codex-probe run-with-timeout`,
`gstack-claude-code`, `gstack-outside-voice` and the unattended
`gstack-autoplan` runner read `codex_reviews` before they send repository
content to an outside model. When it is `disabled`, or when the config file
exists but cannot be read (or holds a value other than `enabled` or
`disabled`), they print this line, start no CLI and make no API request. An
unset `codex_reviews` means the default, `enabled`, and the first send on a
machine prints the [notice](#codex-review-notice) below. A review you ask for by
name (`/codex`, `/claude-code`) passes `--user-invoked` and still runs. This is
`not run`, never a pass and never an outage; `/autoplan` records it as the
phase's outside outcome (`status: disabled`, `outcome: not_run`,
`reason: consent_missing`).

Two environment variables turn outside reviews off for one session without
changing `config.yaml`, and they win over a stored `enabled`:
`GSTACK_NO_VOICE=1` (or `true`, any case) and
`CODEX_MODE=disabled`. Automatic sends (`run-with-timeout`,
`gstack-outside-voice`, `gstack-claude-code`) and automatic plan-review probes
(`role-ready`) refuse with `OUTSIDE_CONSENT: consent_missing` (exit 3) and tell
you to unset the variable. A review you ask for by name (`/codex`,
`/claude-code`) still runs.

**Fix.** To allow outside reviews again:

```bash
gstack-config set codex_reviews enabled
gstack-config get --stored codex_reviews   # enabled, disabled, unset, or unreadable (exit 2)
```

If the stored read exits 2, fix the permissions or the malformed
`codex_reviews` line in the `config.yaml` it names, then re-run.

<a id="codex-review-notice"></a>
### `NOTICE: gstack outside reviews send the review prompt and code to Codex (...) using ...`

**Meaning.** Outside reviews are on by default. The first one on a machine
says which provider receives your prompt and code and which login or key pays
for it. It shows once (gstack records `.codex-review-notice-shown` in its state
directory) and never blocks the review.

**Fix.** Nothing, if that is what you want. To stop sending code to Codex:

```bash
gstack-config set codex_reviews disabled
```

**Expected result.** Later reviews print `Codex review skipped (codex_reviews disabled)`
or `CODEX_MODE: disabled`, and /gstack-ship and /review show the outside review as not run.

---

<a id="outside-voice-unavailable"></a>
### `Outside voice unavailable: <cause>. Fix: <fix>. Continuing to ... (OUTSIDE_VOICE_UNAVAILABLE)`

**Meaning.** `/plan-ceo-review`, `/plan-eng-review` or `/plan-devex-review` ran
without a second opinion. The outside provider (Codex, or Claude Code under the
Codex host) did not run or failed, and the native fallback could not supply a
bounded review either. That fallback dispatches the built-in Plan subagent in
the background next to a five-minute background timer, and stops whichever is
still running when the other ends. The cause names which part was missing:
`Plan agent type not offered`, `TaskStop not offered`, `background tasks
unavailable`, `no complete report within five minutes`, or a failed status.
The review-log row carries the same cause as `unavailable_reason`. Claude Code
2.1.277 removed the TaskOutput tool the fallback used before, so on older
gstack every native fallback on current Claude Code ended here.

**What is kept.** The native plan review itself is complete. The row is
recorded with `status: unavailable`, never as a clean review; a late or partial
reviewer result is not counted.

**Fix.** Repair the provider the line names: install it, or run `codex login`
(in your terminal or Git Bash). For the native fallback, run Claude Code 2.1.277
or later with background tasks enabled (`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS`
unset, not in bare mode). Then re-run the review.

**Expected result.** An `OUTSIDE VOICE (...)` report, or `CODEX SAYS (plan
review — outside voice)` when the provider runs.

## /gstack-ship, /review and /document-release

<a id="ship-no-version-source"></a>
### `Shipped without a version change: no version source is configured (no VERSION file, no .gstack/version-path). ...`

**Meaning.** /gstack-ship found no version file it owns: there is no `VERSION`, no
`.gstack/version-path`, or release automation (release-please, Changesets,
semantic-release, a workspace monorepo, a placeholder package.json version)
owns the version. This is `not run` for the version bump.

**What is kept.** Everything else ships. No bump, no CHANGELOG version header,
no `vX.Y.Z` PR title prefix.

**Fix.** To have /gstack-ship version releases, create `VERSION`, or pin the file:

```bash
echo package.json > .gstack/version-path && git add .gstack/version-path
```

**Expected result.** The next /gstack-ship bumps that file and writes a CHANGELOG header.

<a id="ship-version-source-broken"></a>
### `gstack-version-bump: classify: version source is broken: <path> ...`

**Meaning.** The pinned version file does not exist, is empty, unreadable, or
contains no parsable version. /gstack-ship stops instead of inventing `0.0.0.0`.

**What is kept.** Nothing was written.

**Fix.** Repair that file, or correct `--version-path` / `.gstack/version-path`.

**Expected result.** `gstack-version-bump classify` prints the current version.

<a id="review-base-stale"></a>
### `BASE_REFRESH: stale <rev>` / `Base coverage: stale at <rev>`

**Meaning.** /review did not refresh the base branch, so it reviewed against your
local `origin/<base>` (or local `<base>` when that ref is missing) at `<rev>`. It
skips the fetch when `GSTACK_OFFLINE=1` is set or no `origin` remote is configured,
and reports stale when the fetch fails (offline, no credentials, or a read-only
`.git` such as Codex's sandbox).

**Fix.** Unset `GSTACK_OFFLINE`, add an `origin` remote if needed, or run
`git fetch origin <base>` outside the sandbox, and rerun /review if the base has moved.

<a id="review-content-changed"></a>
### `review_freshness: STALE content changed during review: the tree moved from <start> to <end> while <skill> ran ...` / **Review records missing or mismatched**

**Meaning.** The working tree changed between the pass's `gstack-review-log --start` and
its logged row: an edit, commit or merge landed while reviewers were still reading. The
reviewers may not have seen that change, so the row's `review_binding.state` is `changed`.
Review records fingerprint with `gstack-wtree --review`, which skips untracked root dot-folders
that hold no tracked file (never `.github/` or `.gstack/`), so a test lane's scratch folder alone
does not move the tree.
Step 11.5 cannot bind it and inserts `9 → 10 → 11 → 11.5`. Logging the same results again
cannot repair it.

**Fix.** Keep the checkout frozen (no edits, commits, merges or pushes) from a pass's start
until every reviewer in it has returned and its row is logged. If the mid-pass change was
your own fix to that pass's findings, log the pass with `"converged":false` and the fix
as `"action":"fixed"`. `gstack-review-plan` then picks the repeat, never a fix-check since GST-3562: a fix
gets a full pass on the range. Step 11.5 binds that pass's record. Rerun Step 11's native pass on the same frozen tree.

**Expected result.** `gstack-review-read` shows both records at one tree with
`review_freshness` `CURRENT`, and Step 11.5 continues to Step 12.

<a id="ship-preflight-run-open"></a>
### `STOP: /gstack-ship run <id> is open on this checkout and past its preflight (<record>; state …, beat_age …; …) ...`

**Meaning.** A full `gstack-ship-preflight` (Steps 1-3) ran on a checkout where a
/gstack-ship run already passed them and has not finished. A full preflight merges the
base into the working tree, and that run's review readers diff this tree, so the
merge would void their pass (gbrain-evals#317). /gstack-ship passes `--run <id>` (Step 1:
the preamble's `SESSION_ID`; `ship/DRIVER.md` Phase 2: the run dir's name). Once
Steps 1-3 succeed, preflight opens the run in the checkout's run record (the
git dir's `gstack-ship-run`, [ship-policy.md](ship-policy.md#what-ends-a-run)).
The run stays open until a gstack command ends it: `gstack-ship-release finish`
removes the record, `gstack-ship-receipt stop` marks it stopped,
`gstack-skill-end` marks it finished, and `gstack-ship-run abandon` ends a run
that stopped working. No timer ends it, so a run that has waited two hours on CI
still blocks (GST-3260). A stopped, finished or abandoned record of another run
never blocks: the new run replaces it. A bare marker an older gstack wrote
(state `legacy`) and a record gstack can't read (state `unreadable`) block as
open. /gstack-ship's own first preflight, or a rerun after a Step 3 STOP, is never
refused. A `--run` the record already names stops with `/gstack-ship run <id> already
ended on this checkout` (or `already stopped`): a run id names one /gstack-ship run.

**What is kept.** Nothing ran: no fetch, no merge, the tree is untouched.

**Fix.** Rerun Step 5 with `gstack-ship-preflight --tests-only`, which never
merges, or let that /gstack-ship finish. If that run is no longer working, end it with
the `gstack-ship-run abandon` command the STOP prints, from the earliest time it
prints ([ship-run-abandon-refused](../crew/docs/troubleshooting.md#ship-run-abandon-refused)), then rerun. A
reused `--run` id needs a new id.

**Expected result.** The preflight continues to `STATUS:` and `MERGE:`.

<a id="ship-preflight-run-unrecorded"></a>
### `STOP: cannot record /gstack-ship run <id> on this checkout's lease (...)`

**Meaning.** `--run` was given, but `gstack-lease touch` could not open the run
on the checkout's lease, for example while a live process holds its lock.
Unrecorded, a later full preflight could not be refused, so preflight stops
before the fetch instead of going on unprotected.

**What is kept.** Nothing ran: no fetch, no merge.

**Fix.** Do what the parenthesized `gstack-lease` line names (wait for the
process holding `<git dir>/gstack-leases/.lock`), then rerun.

<a id="ship-lane-not-carried"></a>
### `STOP: SHIP_LANE_NOT_CARRIED: lane <label> did not carry from a verified CI run at this tree, and preflight never starts a mapped lane on its own ...`

**Meaning.** `gstack-ship-preflight`, full or `--tests-only`, was given a lane whose exact
command `origin/<base>`'s `.gstack/pregate.json` maps in `ship_lanes_from`,
and no verified CI run carries it at this tree: the `CI_CARRY: none
label=<label> (<reason>)` line above the STOP says why (`no_run`: CI has not
run this tree yet; `dirty_tree`: uncommitted work; `tree_mismatch`: the run
tested a merge of the branch with main that counts for no commit here). A
`pull_request` run that tested the branch merged onto a newer main still
carries when only the base moved: the merge is of this pushed head, and the
branch's own added and removed lines in it are byte-identical to the head's at
the same places, so main changed no line the branch changes and none next to
one. That is safe because the run tested
exactly the branch's changes on a newer main, and land checks the tree that
lands with `land.merged_ci` ([ship-policy.md](ship-policy.md#ci-carry-base-moved)).
When that rule refuses, a `CARRY_DIAGNOSIS:` line says why: main also changed
a line the branch changes or one next to it, or the merge is of another commit. A mapped lane is the full suite, which can
take most of an hour on a small machine (gbrain #9662: a 50-minute unit lane on
4 CPUs), so preflight never starts it on its own, whatever the reason (GST-3019;
a full preflight did until GST-3277).

**What is kept.** Nothing ran: no lane, mapped or not, started. The pregate
line above it is the pregate's own verdict.

**The review doesn't wait for this.** Once the project's quick tests pass here, start
Step 9's reviewers while CI runs. Landing still needs CI green at the exact commit. When
the CI run already failed, the `NEXT:` line that says so is left out: fix it first.

**Fix.** Follow the `NEXT:` lines. Commit and push the tree, dispatch the
workflow they name (`gh workflow run <workflow> --ref <branch>`), wait with
`gstack-ci-carry wait --base <base>`, and once it prints `CI_WAIT: green`
rerun with `--tests-only` and the same `--lane` flags, which then carries the
lane (a full preflight rerun with the same `--run` would stop on its open run). A workflow with no
`workflow_dispatch` trigger, or a run profile that accepts no dispatched run,
cannot be dispatched, so the `NEXT:` line says so: merge `origin/<base>` into
the branch and push it, or, on a pull request you cannot push to, ask its
author to. To run the lane on this machine instead, rerun with `--tests-only`
and `--run-uncarried-here`.

**Expected result.** `LANE: <label> carried run=<id>/<attempt> …`, or with
`--run-uncarried-here`, `LANE: <label> pass …` from the run here.

<a id="ship-base-unknown"></a>
### `STOP: SHIP_BASE_UNKNOWN: --base <base> names no commit here ...`

**Meaning.** `gstack-ship-preflight --audit --base <base>` could not resolve
the base to a commit. A value that looks like a commit sha (7 to 64 hex
characters) is tried as a commit this checkout holds first, then
`origin/<base>`. Before GST-3019 a sha was read as `origin/<sha>`, which
resolved to nothing and printed `CONTEXT: … files=0`, an empty diff that
looked like a branch with no changes.

**What is kept.** Nothing ran: no diff, commit list, coverage map or plan
lookup was written.

**Fix.** Pass the base branch name after `git fetch origin
+refs/heads/<name>:refs/remotes/origin/<name>`, or a commit sha this checkout
holds (`git fetch origin <sha>` first when it does not), then rerun.

**Expected result.** `CONTEXT: diff=… files=<n> commits=<n>` for the diff
against that base.

<a id="review-fingerprint-tmpdir"></a>
### `gstack-wtree: cannot create a temp index under <dir>; set TMPDIR to a writable directory` / `gstack-review-log: cannot create a private object directory under <dir>; no working-tree fingerprint. Set TMPDIR to a writable directory.`

**Meaning.** /review fingerprints the working tree in a private temporary
object directory (Codex's sandbox keeps `.git` read-only). The temp directory
could not be created, so this review has no fingerprint and later steps cannot
reuse its evidence.

**Fix.** `export TMPDIR=<a writable directory>`, then run /review again.

<a id="review-fingerprint-stage"></a>
### `gstack-wtree: cannot stage the working tree: <git error>`

**Meaning.** The fingerprint's objects could not be written. Standalone
`gstack-wtree` writes into the repository's object store.

**Fix.** Run it through /review (`gstack-review-log` supplies a private object
directory), or make `.git/objects` writable.

<a id="plan-audit-not-run"></a>
### `Plan completion audit: not run (no plan is bound to this branch and no docs/designs/ file matches). Fix: ...`

**Meaning.** /gstack-ship and /review audit a PR against the plan bound to its branch
(plan mode, /autoplan, or a `Plan: <path>` line in the PR body). With none bound
and no matching `docs/designs/` file, they no longer pick the newest unrelated
plan; the audit is `not run`.

**Fix.** Add `Plan: docs/designs/<file>.md` to the PR body, or run /autoplan.

**Expected result.** The next /gstack-ship or /review prints the audit against that plan.

<a id="plan-eng-review-not-persisted"></a>
### `PERSISTED: no` / `PERSIST: gstack-review-log '{...}'` / `no saved Eng Review: run the PERSIST: line ...`

**Meaning.** /plan-eng-review ran where the caller forbids writes (for example
a delegating agent keeps the reviewer read-only, so it cannot edit the plan it
judges). The review completed: it ends `DONE` with `PERSISTED: no`, records
telemetry `success`, and returns the full report and decision ledger in its
reply. Nothing was saved, so /gstack-ship's readiness dashboard has no Eng Review
record and reports NOT CLEARED with "no saved Eng Review". A real failure (a
permitted save that failed, stale evidence) still ends `BLOCKED`.

**What is kept.** The reply holds the complete report; its last line is the
review-log command with this review's values.

**Fix.** From the reviewed repository, run the reply's last line without the
`PERSIST: ` prefix:

```bash
~/.claude/skills/gstack/bin/gstack-review-log '{"skill":"plan-eng-review",...}'
```

Or rerun /plan-eng-review where it may write its report and log.

**Expected result.** `gstack-review-read` lists the `plan-eng-review` entry and
/gstack-ship's dashboard shows the Eng Review row (CLEAR when its status is `clean`).

<a id="learnings-bun-missing"></a>
### `gstack-learnings-search: bun not found on PATH, so learnings could not be read. Fix: ...`

**Meaning.** Learnings search (and `gstack-timeline-read`, "the timeline") needs
Bun. It exits 127 instead of looking like "no learnings".

**Fix.** Install Bun from https://bun.sh, then `cd <gstack checkout> && ./setup`.

**Expected result.** Skills print your prior learnings again.

<a id="learnings-unavailable"></a>
### `LEARNINGS: unavailable (<first stderr line>)`

**Meaning.** A skill's learnings lookup failed (often Bun is missing). Skills
used to show nothing here, which looked like "no learnings".

**What is kept.** Your learnings file is untouched; the skill continues without them.

**Fix.** Read the reason in parentheses. If it names Bun, install it and re-run
`./setup`.

<a id="log-tmpdir-unwritable"></a>
### `gstack-learnings-log: could not create a temp file in <dir>, so the learning was not recorded. Fix: ...`

**Meaning.** The learnings, question and preference logs write through a temp
file in `${TMPDIR:-/tmp}`. A sandbox that blocks it used to drop the entry silently.

**Fix.** `export TMPDIR=<a writable directory>` and log again.

<a id="learnings-append-failed"></a>
### `gstack-learnings-log: could not append to <file> (<reason>), so the learning was not recorded.`

**Meaning.** The entry passed validation, but appending it to the project's
`learnings.jsonl` failed (the reason in parentheses is the underlying error, such
as a permission or disk-space error). It exits 1 and writes nothing for this entry.

**Fix.** Make `<file>` and its directory writable (or free disk space), then log again.

<a id="plan-tune-not-calibrated"></a>
### `CALIBRATION: not calibrated: no recorded signals`

**Meaning.** Your logged answers matched no psychographic signal, so /plan-tune
has nothing to calibrate from. It no longer says "calibrated".

**Fix.** Answer more registered questions, then `gstack-developer-profile --derive`.

<a id="artifact-case-collision"></a>
### `ARTIFACTS_SYNC: attention: case-collision held=<N> names=<names>. Artifact paths differ only by letter case, ...`

**Meaning.** The artifacts repo holds paths that differ only by letter case,
such as `projects/MyApp/` and `projects/myapp/`. A Mac or Windows disk stores
them as one file, so git there would stage a write under the other spelling,
and sync would report success while one spelling stays modified and the other
machines read stale data (#3220). Sync now holds every queued file under such a
path instead of staging it: the file stays queued, everything else keeps
syncing, and the status is `collision` rather than `ok`. When only one
spelling is tracked, that spelling keeps syncing and only the new alias is
held; when neither is tracked yet, both wait. `<names>` are the colliding folder or file names; `gstack-brain-sync
--status` lists the held paths in `message`. A local commit that would push a
new alias to the remote (two machines created both spellings at once) is
refused with status `error` and kept locally.

Nothing is repaired automatically. Slug resolution and skill start are
unaffected; only the sync holds files.

**Fix.** Keep one spelling, by hand, on one machine:

1. Choose the spelling to keep: the one `gstack-slug` prints in that project
   today. If the project resolves to different spellings (a remote URL typed
   two ways, a folder reached as `~/code/MyApp` and `~/code/myapp`), make it
   stable first: fix the remote URL's case, or set `GSTACK_PROJECT_SLUG`.
2. Fold the other spelling's tracked files into the kept one. Read both
   spellings from git, because a Mac's working tree shows only one of them,
   and the working files too, because they hold the held, unsynced writes.
   This loop covers the dropped spelling's tracked files and its untracked
   ones (held writes that never synced). It folds JSONL logs (concatenated,
   duplicate lines dropped) and prints every other file for you to decide:

   ```bash
   cd ~/.gstack
   keep=projects/MyApp; drop=projects/myapp
   { git -c core.ignorecase=false ls-files -- "$drop"; git -c core.ignorecase=false ls-files --others -- "$drop"; } | sort -u | while IFS= read -r f; do
     rel=${f#"$drop"/}
     case "$rel" in *.jsonl) ;; *) echo "decide by hand: $f"; continue ;; esac
     { git show ":$keep/$rel"; git show ":$f"; cat "$keep/$rel" "$f"; } 2>/dev/null | awk '!seen[$0]++' > "$HOME/.gstack-fold.tmp"
     mkdir -p "$keep/$(dirname "$rel")" && mv "$HOME/.gstack-fold.tmp" "$keep/$rel"
     git -c core.ignorecase=false add -f -- "$keep/$rel"
     git -c core.ignorecase=false rm -q --cached --ignore-unmatch -- "$f"
     echo "folded: $keep/$rel"
   done
   ```

   For each file it prints (Markdown, JSON snapshots such as
   `decisions.active.json`), compare `git show ":$keep/<file>"` with
   `git show ":$drop/<file>"`, write the content to keep to `"$keep/<file>"`,
   then run the same `git -c core.ignorecase=false add -f -- "$keep/<file>"`
   and `git -c core.ignorecase=false rm -q --cached --ignore-unmatch -- "$drop/<file>"`. Never
   concatenate a JSON snapshot. Then commit and push:

   ```bash
   git -c core.ignorecase=false commit -m "repair: fold $drop into $keep"
   git push origin HEAD
   ```

   On Linux the two folders are separate on disk: after the commit, check
   that `git -c core.ignorecase=false ls-files --others -- "$drop"` lists
   nothing you have not folded or moved, then remove the dropped folder
   (`rm -r "$drop"`). On a Mac or Windows they are the same folder, so do
   not remove anything.
3. Clear the held records of the dropped spelling and queue the kept files:
   `gstack-brain-sync --skip-file <dropped path>` for each held path that
   `--status` lists, then `gstack-brain-enqueue <kept path>` for each
   `folded:` line and each file you moved by hand, and
   `gstack-brain-sync --once`.
4. On every other machine, let the next skill start pull the repair (or run
   `git -C ~/.gstack pull`). The line disappears once no tracked path
   differs only by case.

<a id="skill-start-former-bucket"></a>
### `gstack: earlier data for this project is in projects/<slug> (a worktree's old bucket). Merge it: ...`

**Meaning.** Earlier learnings, decisions, or checkpoints exist in a previous bucket
that is no longer this checkout's active bucket — for example, a linked worktree's
old bucket, the bucket used before a checkout's remote URL changed, or an unowned
legacy bucket left aside during fresh-machine isolation.

**Fix.** Merge them (logs are de-duplicated, conflicts listed, nothing overwritten):

```bash
gstack-slug --adopt-legacy --from <slug>
```

Or stop the reminder: `gstack-slug --adopt-legacy --dismiss <slug>`.

---

<a id="review-required-no-readers"></a>
### `gstack-review-plan: not run (commits after the reviewed head would ship with no reviewer ...) (review_required_no_readers)`

**Meaning.** After a full review pass (`--last full`), the plan was told the
step fixed nothing: no `--fixed-blocking`, `--fixed-below`,
`--touched-gate` or `--blocking-open`. But `--range-base` shows the PR has its
own new commits since the reviewed head. Planning `done` there would ship those
commits with no reviewer, so the plan refuses (exit 3) and prints no plan;
`gstack-review-dispatch pass` stops on it before it creates any reader. Before
this refusal, a round-2 /gstack-ship could report the review done with nothing read
(GST-3187).

**Fix.** Pass the flags that hold for what the step changed and plan again:
`--fixed-blocking` for a fixed blocker, `--fixed-below` for fixes below the
floor, `--touched-gate` when a fix edited a gate-class path. A gate-class edit
on its own now plans a full pass on the range. If the commits since
`--range-base` are not review fixes, pass the head the review actually read as
`--range-base`.

<a id="spawn-output-incomplete"></a>
### `SPAWN_OUTPUT_INCOMPLETE`

**Meaning.** gstack ran a command (usually git or gh) and the command's
result carried an error, so its output could be incomplete. The usual cause
is ENOBUFS: the output was larger than the read limit (maxBuffer). Bun can
report that with exit status 0 and the output cut off part way, so gstack
treats the read as failed whatever the status says. A scanner, gate or git
read that sees this stops or reports a failure instead of judging part of
its input. The line names the command and the error.

**Fix.** Rerun once. If it repeats, the output really is that large: narrow
the commit range or paths the command reads, then rerun. Report a repeat on a
normal-sized repository to the gstack maintainers with the command the line
names.

## Design skills

<a id="design-not-available"></a>
### `DESIGN_NOT_AVAILABLE: <path> --version exited <code>` (or `timed out after 10s`, `is not installed`, `no timeout/gtimeout/perl ...`)

**Meaning.** Design skills now run `"$D" --version` with a 10-second deadline
before claiming `DESIGN_READY`. Exit 137 means macOS killed the binary at launch
(a bad code signature); setup prints the same condition as
`design unavailable: <bin> is killed at launch (exit 137) after re-signing`.

**What is kept.** Nothing was generated or spent.

**Fix.** Re-run setup, which rebuilds and re-signs the binary:

```bash
cd <gstack checkout> && ./setup
```

If the message names a missing timeout tool, install coreutils (`gtimeout`) or perl.

**Expected result.** The next design skill prints `DESIGN_READY`.

<a id="design-image-model-invalid"></a>
### `GSTACK_DESIGN_IMAGE_MODEL="<value>" is not a gpt-image model name ...` (or `... is not a Gemini model name, and the design provider is gemini`)

**Meaning.** The design binary refuses a model override that does not fit the
picked provider, before sending any request. On OpenAI the image tool model
must be a `gpt-image-*` name; on Gemini, `GSTACK_DESIGN_IMAGE_MODEL` and
`GSTACK_DESIGN_MODEL` must be `gemini-*` names. A Gemini 404 for a model also
points here.

**Fix.** `unset GSTACK_DESIGN_IMAGE_MODEL GSTACK_DESIGN_MODEL` to use the
defaults, or set models the picked provider and your key can use.

<a id="design-no-image-key"></a>
### `No image API key found (OpenAI or Gemini).`

**Meaning.** `$D` found neither an OpenAI key (`~/.gstack/openai.json`,
`OPENAI_API_KEY`) nor a Gemini key (`~/.gstack/gemini.json`,
`GEMINI_API_KEY`). Design skills fall back to HTML wireframes.

**What is kept.** Nothing was sent or spent.

**Fix.** Create a Gemini key at https://aistudio.google.com/apikey and turn on
billing for its Google Cloud project (Gemini image models have no free tier), then
`export GEMINI_API_KEY=<key>` or `printf %s "$KEY" | $D setup --provider gemini --key-stdin`.

**Expected result.** The next design command prints `Using Gemini key from ...`.

<a id="design-provider-invalid"></a>
### `GSTACK_DESIGN_PROVIDER="<value>" is not a design provider (expected openai or gemini).`

**Fix.** `export GSTACK_DESIGN_PROVIDER=gemini` (or `openai`), or
`unset GSTACK_DESIGN_PROVIDER` to let `$D` pick (OpenAI when its key is set,
else Gemini).

<a id="design-provider-no-key"></a>
### `GSTACK_DESIGN_PROVIDER=<provider> but no <Provider> key was found`

**Meaning.** You picked a provider explicitly and it has no key, so `$D`
stopped before any request instead of quietly using the other one.

**Fix.** Set that provider's key (`GEMINI_API_KEY` or `OPENAI_API_KEY`), run
`$D setup --provider <provider>`, or unset `GSTACK_DESIGN_PROVIDER`.

<a id="design-gemini-key-rejected"></a>
### `Gemini API error (400|403, model <model>, key from <source>): ...`

**Meaning.** Google rejected the key (`API_KEY_INVALID`), or the key's Google
Cloud project has the Generative Language API turned off. The message names
where the key came from, never the key.

**Fix.** Create a key at https://aistudio.google.com/apikey and run
`$D setup --provider gemini`, or enable the Generative Language API for the
key's project. To use OpenAI instead: `export GSTACK_DESIGN_PROVIDER=openai`.

<a id="design-gemini-quota"></a>
### `Gemini API error (429 ...): ... no image quota left today`

**Meaning.** The key's daily quota for the model is used up, or the key has no
billing. Google lists no free tier for any Gemini image model, so a key without
billing gets a 429 with `limit: 0` on its first image request; `$D` then says
`Gemini image models have no free tier`. `$D` does not retry this; a
short-term 429 is retried after Google's suggested delay.

**Fix.** Enable billing for the key in Google AI Studio, wait for the daily
reset, or `export GSTACK_DESIGN_PROVIDER=openai`.

<a id="design-taste-profile-unavailable"></a>
### `TASTE_PROFILE_UNAVAILABLE: could not resolve the project slug (gstack-slug failed). Fix: run ./setup.`

**Meaning.** /design-consultation and /design-shotgun load your taste profile.
This says it could not be found, instead of acting as if you had none.

**Fix.** `cd <gstack checkout> && ./setup`.

<a id="design-variant-save-failed"></a>
### `cannot save paid image to <path>: <code> (<cause>). Image bytes were received; saved a recovery copy to <tmp path>. Fix: ...`

**Meaning.** The paid image generation succeeded but writing it to the output
path failed (disk, permissions, or every name through `-999` taken). gstack never
buys the same image twice and never overwrites an existing image.

**What is kept.** The image, at the printed recovery path in your temp directory.

**Fix.** Follow the printed fix (free disk space, make the folder writable, or
pick a new `--output`), then copy the recovery file to where you want it.

---

## Memory and gbrain

Every message below is also in [docs/gbrain-sync-errors.md](gbrain-sync-errors.md)
with more detail, along with the per-page ingest messages (`FAILED`,
`re-queued`, `quarantined`, reconcile progress, kept-on-this-machine notices).

<a id="gbrain-db-unreachable"></a>
### `database host unreachable (<code> <host>); your gbrain config is unchanged. Fix: check network or VPN, then re-run /sync-gbrain.`

**Meaning.** A DNS or connection error reaching your gbrain database. It used to
look like a broken config, and setup stripped brain features while offline.

**Fix.** Restore the network or VPN, then `/sync-gbrain`.

<a id="memory-ingest-unattributed-failures"></a>
### `[memory-ingest] ERR: gbrain reported N failure(s) it did not attribute to a staged page ... Refusing to advance state.`

**What is kept.** Nothing is marked saved, so nothing is lost. After three such
runs gstack bisects the batch and quarantines the page that breaks it.

**Fix.** Re-run `/sync-gbrain`.

<a id="memory-reconcile-not-run"></a>
### `[memory-ingest] reconcile: not run (...)`

**Meaning.** After upgrading, gstack re-checks transcripts it had marked saved
and re-imports the ones missing from your brain. That check needs a local gbrain.

**Fix.** `/setup-gbrain`, then `gstack-memory-ingest --reconcile` (`--dry-run` to preview).

<a id="memory-ingest-locked"></a>
### `[memory-ingest] ERR: another memory ingest (pid <N>) is writing <state file>; not run.`

**Fix.** Wait for it to finish, then re-run `/sync-gbrain`.

<a id="memory-ingest-state-unsaved"></a>
### `[memory-ingest] ERR: could not save ingest state <path>: <error>.`

**Fix.** Fix permissions or free disk space under your gstack state root, then `/sync-gbrain`.

<a id="memory-ingest-git-no-answer"></a>
### `[memory-ingest] left N transcript(s) for the next run: Git did not answer for <folder>`

**Meaning.** gstack asks Git which repository a session belongs to. Git took too
long (30 seconds for the first such folder in a run, 5 for each one after it) or was
killed, so gstack can't tell which source the session goes to, or whether you set
its repository to `deny`. Nothing about those sessions was sent or recorded.

**Fix.** Nothing to do if it happens once: the next `/sync-gbrain` asks again. If it
names the same folder every time, run `git -C <folder> remote -v` there to see what
Git waits for (a network drive that is offline, for example).

<a id="memory-ingest-transcript-checkout"></a>
### `[memory-ingest] kept N transcript page(s) for <repo> on this machine: gbrain source <id> ...`

On a managed gbrain brain (0.60+), an import lands only in a source bound to a
checkout this host owns, so gstack binds each transcript source to its own
checkout, `<state root>/gbrain-transcript-sources/<id>/`, before importing.
The partition stays on this machine, unstamped, and imports on a later run when:

- **held by another owner**: the source is bound to another host or another
  directory. gstack never takes it over. Inspect it with
  `gbrain sources writer status --source <id> --json`; the owner releases it
  (`gbrain sources writer transfer prepare <id>` on the owning host) or you
  re-bind it here with `gbrain sources set-path <id> <checkout>`.
- **the state root is ephemeral** (`GSTACK_EPHEMERAL=1`): a binding would point
  at a directory that vanishes with the machine. Run with a durable root:
  `GSTACK_STATE_ROOT=<durable directory> gstack-memory-ingest --bulk`.
- **bound to gstack's checkout, but it is missing or not active**: restore the
  checkout from a backup of the state root, or follow `gbrain doctor --json`.
- **could not bind**: the message carries gbrain's refusal; inspect the source
  with the writer status command above.

<a id="gbrain-artifacts-not-indexed"></a>
### `curated artifacts pushed to git, but gbrain source <id> has 0 indexed pages. Fix: gbrain sync --source <id>, then re-run /sync-gbrain`

**Fix.** `gbrain sync --source <id>`, then `/sync-gbrain`.

<a id="gbrain-dream-skipped"></a>
### `dream: skipped — the installed gbrain cannot run only the resolve_symbol_edges phase, and the full dream cycle costs about 35 minutes ...`

**Meaning.** `/sync-gbrain --dream` (and `--full`'s auto-build) now runs only the
call-graph phase. Your gbrain cannot scope it, so nothing ran.

**Fix.** `gstack-gbrain-install`, then `/sync-gbrain --dream`. Or run the full
cycle yourself: `gbrain dream --source <id>`.

<a id="gbrain-cycle-freshness-unknown"></a>
### `call graph for <source>: unknown: installed gbrain does not expose cycle_freshness`

**Fix.** `gstack-gbrain-install`.

<a id="gbrain-path-unavailable"></a>
### `[gbrain-sync] gbrain source <id>: path unavailable (<path>); gstack skips it.`

**Meaning.** A deleted worktree's code source. gstack never removes it on its own.

**Fix.** Preview, then remove the ones gstack can prove belonged to this machine:

```bash
gstack-gbrain-sync --prune-gone-worktrees --dry-run
gstack-gbrain-sync --prune-gone-worktrees
```

---

## iOS QA

<a id="ios-launch-env-invalid"></a>
### `ios-qa launch: GSTACK_IOS_LAUNCH_ENV ... so the app was not launched (<detail>); fix: ... (IOS_LAUNCH_ENV_INVALID)`

**Meaning.** `gstack-ios-qa-daemon` forwards `GSTACK_IOS_LAUNCH_ENV` to
`xcrun devicectl device process launch --environment-variables` whenever it
launches the app under test. The value must be a JSON object whose keys are
environment variable names and whose values are strings, and it may not set a
`GSTACK_` variable (that namespace belongs to the debug bridge). Anything else
(invalid JSON, an array, a number value, a `GSTACK_` key) refuses the launch,
because launching without the variables an env-gated debug bridge needs would
look like a working app with no bridge. The detail names the key and its type,
never a value. Added in the release after v1.91.101.0.

**Fix.** In the shell that starts the daemon (macOS Terminal or Claude Code on
the Mac with the device):

```bash
export GSTACK_IOS_LAUNCH_ENV='{"DEBUG_BRIDGE":"1"}'
```

or `unset GSTACK_IOS_LAUNCH_ENV`, then restart `gstack-ios-qa-daemon`.

## Push guard (redaction)

<a id="redact-postgres-default-pair"></a>
### `db.url_with_password` HIGH on a default `postgres`/`postgres` login whose host is a service name like `@db` (pre-push BLOCKED)

**Meaning.** The default `postgres:postgres` pair is exempt only on `localhost`
or `127.0.0.1`. A service name like `@db` says nothing about where the URL ends
up deployed, so it still blocks.

**Fix.** Use `postgres://postgres:postgres@localhost:5432/...` in local and CI
config, or read the URL from an env var. If the credential is real, rotate it.
Bypass once: `GSTACK_REDACT_PREPUSH=skip git push`.
If the URL is a reviewed, public dev-only value, list it in
[`.gstack-redact-allowlist`](#redact-allowlist).

<a id="redact-basic-auth-reserved-host"></a>
### `creds.basic_auth_url` HIGH on a test URL whose host is `localhost`, an IP or a made-up name

**Meaning.** A password in an `http://` or `https://` URL is exempt only when
the host is a name RFC 2606 and RFC 6761 reserve for documentation and
testing (`example`, `example.com`,
`example.net`, `example.org` and their subdomains, `*.test`, `*.invalid`,
any case, optional port), or when the URL is the literal documentation form
`user:pass@host` (optionally `:port`). `localhost`, `*.localhost`, IP
addresses and every other name still block, because local and staging
passwords are often real. A URL with a second `@` or a `\` after the host
also blocks: a parser can send it to a different host than the one it names.
So does a `\`, `?` or `#` in the user or password, and a host followed by a
tab or a line break and more host text. After a closing quote, the URL counts
as finished only before `,` `;` `:`, a closing bracket, a space and a word, a
line comment or the end of the line; anything else (`+`, `.replace(...)`, a
second literal, a block comment) may join it to more text, so it blocks
(#4909). A bare URL in a `.env` or YAML file ends at the line break. An exempt URL is still reported, as the LOW finding
`creds.basic_auth_url_reserved_host`, so output that gstack masks finding by
finding (published PR text) keeps masking it; LOW
findings never block a push or pregate.

**Fix.** Put fake credentials in fixtures on a reserved host, for example
`proxy.example:8080` or `svc.test`. If the credential is real, rotate it.
A reviewed fixture that must use another host goes in the policy's
`allowlist` ([docs/pregate.md](pregate.md#allowlist)) or in
[`.gstack-redact-allowlist`](#redact-allowlist).

<a id="redact-allowlist"></a>
### `.gstack-redact-allowlist (<n> entries) suppressed <m> finding(s) in this push`

**Meaning.** The pushed commit carries `.gstack-redact-allowlist` at the repo
root. Each line (after trimming; `#` starts a comment) is one exact matched
span: the whole `postgres://USER:PASSWORD@host:port` URL for
`db.url_with_password`, the key for a key pattern, the address for `pii.email`. A finding is suppressed only when its
matched text equals an entry, so a password alone, a substring, or a different
key still reports and still blocks. The hook reads the file from each pushed
commit, never the working tree, and ignores a file over 64 KiB. Every push that
carries entries prints this line and each suppressed finding's file and line.
It works alongside `gstack.redact.allowEmail`, which stays a local setting.

**Fix.** Nothing, if every listed suppression is the reviewed value. Remove an
entry that no longer applies; rotate a credential that is real.

<a id="redact-version-as-ip"></a>
### `pii.ip_public` MEDIUM on a four-part version number

**Meaning.** The line does not declare the value as a version. When the
text goes through `gstack-post` from inside the repository, four-part versions
equal to the root `VERSION` or to a `## [x.y.z.w]` / `## vx.y.z.w` CHANGELOG.md heading are
exempt wherever they appear, so there the finding means the quad is not a
release of this repository (or the post ran outside the checkout).

**Fix.** Write it as `version: 1.2.3.4`, `"version": "..."` or `v1.2.3.4`.
A gstack release named right after `gstack` (`gstack 1.94.4.0`, the install
check's `gstack: ok 1.94.4.0 for=ship`) is exempt too, but only for majors 0 to 2.
So is a quad a few quotes, brackets, arrows or spaces (or the word `to`) from a
`VERSION` file name or path, or from a three-part version, on the same line
(`path.join(dir, "VERSION"), "1.98.0.0\n"`, `echo 1.98.0.0 > VERSION`,
`v1.97.2 to 1.98.0.0`), and a `VERSION` file that holds only the quad (GST-2047).
Any other word between them, or another quad as the only neighbour, keeps the
finding. MEDIUM findings do not block pushes.

<a id="redact-run-id-as-phone"></a>
### `pii.phone.e164` MEDIUM on a receipt token or a GitHub Actions run id

**Meaning.** An all-digit identifier reads as a phone number: a 12-hex receipt
sha that happens to be all digits (a `tree`, `head`, `gated_tree` or
`predecessor` value), or an 11-digit GitHub Actions run id written somewhere
`gstack-post` cannot tell from a number. `gstack-post` allowlists only the
exact tokens it finds in these positions:

- a 12-digit value right after `tree`, `gated_tree`, `head` or `predecessor`
  with `=` or a space (`tree=704992822996`, `tree 704992822996`);
- an all-digit sha right after `review_loop_grant` or `review_loop_exception`
  with a space, `=` or `:` (`review_loop_grant 367120488513`), so the owner's
  grant records through `gstack-approvals add`. The scanner itself exempts it
  (`isReviewLoopSha` in `lib/redact-patterns.ts`), and only that position
  counts: the same digits elsewhere, or a number with a `+`, spaces or dashes
  after the token, still report;
- an 11-digit id inside an `/actions/runs/<id>` URL or as that link's text;
- any id inside an `actions/runs/<id>` path, with or without a host, when
  `actions/runs/` starts the line or follows whitespace, `/`, `(`, `[`,
  `<` or a quote (`see actions/runs/41629861820`; `sales-actions/runs/…`
  is not one), and every 11- or 12-digit id of a `runs=<id>/<attempt>` list
  a CI carry or run clear prints (`runs=41629861819/1,41629861820/2`;
  `run=` too). The scanner itself exempts both (`isCiRunIdentifier`), and
  only that shape counts: each id needs its `/<attempt>` of one to three
  digits, so `runs=4155550123`, `runs=4155550123/1`,
  `runs=+14155550123/1` and a phone number elsewhere on the line still
  report (GST-1227);
- an 11-digit id right after a run word on the same line, with an optional
  `:`, `#` or `=` between: `run`, `runs`, `screen`, `screens`, `gate`,
  `gates`, `backstop`, `bisect`, `rerun`, `dispatched`, `dispatch`,
  `failed`, `passed` (`failed 40269992077 | rerun passed 40287239206`,
  `gate 40323989742`, `run #19368712345`); a generic word such as `id`,
  `job`, `attempt` or `workflow` exempts nothing. This position is exempt in
  the scanner itself (`isCiRunIdentifier` in `lib/redact-patterns.ts`), so
  `gstack-approvals add`, `gstack-decision-trail` and the pregate secrets
  check accept it too, not only `gstack-post`. A national number written
  without its `+` right after a run word reads as a run id there; that is the
  accepted residual of the ruling that a run id is not a phone number;
- an 11-digit id that is the whole value of a key or assignment named by a
  camelCase run identifier (`runId: <id>`, `RunGithubID: <id>`,
  `workflowRunID = <id>`, `lastRun := <id>`), or an argument of a call whose
  name ends in `Run` plus `Id`, `Detection`, `Status`, `Result`, `Attempt`,
  `Log`, `Job` or `Artifact` after only plain identifier arguments
  (`resolveRunDetection(t, db, d, <id>, ...)`). The scanner itself exempts it
  (`isCiRunIdentifier`). A plain `"run": <n>` key, `runner` or `brunId`, an
  id with more text after it in the same value, and any line with a phone word
  (`phone`, `tel`, `mobile`, `cell`, `contact`, `call`, …) within 80
  characters of the id still report (#4861);
- a digits-only GitHub comment, review, or timeline-event id at the end of a
  `github.com` URL fragment (`https://github.com/<owner>/<repo>/issues/<n>#issuecomment-<id>`,
  `/pull/<n>#pullrequestreview-<id>`, `/commit/<sha>#commitcomment-<id>`,
  `/discussions/<n>#discussioncomment-<id>`, `#event-<id>`, `#issue-<id>`,
  `#ref-issue-<id>`, `#ref-pullrequest-<id>`), or wherever a GitHub comment
  anchor in `OWNER_REF` shape appears (such as `gstack-approvals rule
  --owner-ref`: `<CODE>:issuecomment-<id>`, `<CODE>:pullrequestreview-<id>`,
  `<CODE>:commitcomment-<id>`, `<CODE>:discussioncomment-<id>`). The scanner
  itself exempts both
  (`isGithubCommentIdentifier` in `lib/redact-patterns.ts`). Any `+`,
  separator, trailing continuation (`#issuecomment-1234567890-14155552671`),
  bare fragment outside a `github.com` URL, non-GitHub host, or phone number
  elsewhere on the same line still reports (#5233);
- every 11-digit id chained after an allowlisted one through `, `, ` and `,
  ` & `, ` or ` or ` / `, optionally with a `(#1234)` between
  (`screen 40269992077 (#3434) and 40275443393 (#3453)`);
- a run id in a ship receipt's run-id fields (`ci_carried[].run`,
  `flaky_exception[].runs`, `issues.flakes[].run`) inside a
  `gstack-ship-receipt` block the receipt writer rendered: the block must
  close, pass the receipt schema and match `renderReceiptBlock`'s output byte
  for byte. Only those values count, and only when they are run ids (11 to 20
  digits, with an optional `/attempt`), so the same number in prose, beside
  the block, under any other key, a run-id field holding other text or a
  10-digit number, or a hand-written, schema-invalid or malformed block still
  reports (GST-2047).
- inside that same writer-rendered block, the `run` value when it is a
  session id `gstack-skill-start` minted (`<pid>-<epoch>-<8 hex>`, for example
  `1234567-1794900000-0a1b2c3d`), and the 12-hex shas in the `pregate` value
  (`@<tree> (<n> checks, current for <head>)`) and the `requires_remote`
  values (`heads=`, `tree=`) (#4480);
- in a closed `gstack-receipt-runs` block (the earlier /gstack-ship runs listed
  under the receipt) that opens outside any other fenced code block, the
  top-level `run` value of a line whose JSON matches its `JSON.stringify`
  rendering byte for byte, with a 40-hex `head` and a `run` shaped like that
  session id (#4725). A phone number in another field of the same line, a
  `run` of any other shape, a session id under another key, a spaced or
  reordered line, and a block inside another fence or left open still
  report. About 1 in 10 session ids also passes the card-number checksum, so
  this `run` value and the receipt's session-id `run` above also skip
  `pii.cc`, but only when the whole card-shaped digit run lies inside the
  value; a card number in another field, or as a `run` of any other shape,
  still asks;
- on a line outside any fenced code block that opens with `SHIP_RECEIPT:`,
  `CI_CARRY:`, `PREGATE:` or `READY_RECEIPT:` (bare, after `- `, `* ` or
  `> `, or after a backtick), the
  12-hex sha list after `heads=`, `head=`, `tree=`, `gated_tree=`,
  `predecessor=`, `carried_from=` or `base_red=`, the run id of each
  `ci_carried=<lane>:<run>/<attempt>` item, and the shas of the pregate
  shape above (#4480). The same value on a line without that prefix, on a
  receipt-prefixed line inside a hand-written or non-receipt code block, or a
  phone number elsewhere on a receipt line still reports.
- in a rendered `## Approvals` table (the header, its rule line and the
  closing `Source: gstack-approvals record for …` footer `render` writes),
  the `stop=` run id of a row whose Covers cell is a whole fix-check round
  grant scope (GST-3246). The same digits in another cell, in prose or in a
  table without that footer still report.

A bare 11-digit number with none of that context, a 10-digit national number
and an E.164 `+14155551234` still report, so the finding means the id stands
without a run word (`the id is 40269992077`, `40269992077 failed`) or follows
a word that is not one (`see 40323989742`).

Separately, the scanner skips a bare number that is exactly a power of two
from 2^30 through 2^49, one less than such a power, or one of eleven 32-bit
hash and PRNG constants (Knuth's multiplicative hash, the golden-ratio
constant, the glibc and Numerical Recipes LCGs, FNV-1a, MurmurHash2 and 3, the
MT19937 seeder and the largest 32-bit prime; `isNumericConstant` in
`lib/redact-patterns.ts`). Only the exact digits with no separator are exempt:
the same digits with a `+`, spaces, dashes, dots or parentheses still report.

**Fix.** Write the id next to a run word (`run 40269992077`) or as an
`/actions/runs/` link. For anything else, rerun with `--confirm <token>`
using the `TOKEN:` line the refusal printed; MEDIUM findings do not block
pushes.

<a id="host-publish"></a>
### Host publish

**Meaning.** A `HOST_PUBLISH:` line means nothing was sent through gh. On Capy (`GSTACK_CAPY=1`) the machine's `gh` is signed in as the owner's own GitHub
account, so gstack never writes to GitHub through it there (GST-3183). `gstack-post` (every write
op) and `gstack-ship-receipt stub`, `stop`, `claim` and `carry` with `--pr` run all their checks as
before, then write the exact title and body they would have sent to
a new private directory `<state root>/publish/<op>-<target>-<random>/<part>.md` (mode 0600, so one
hand-off never overwrites another still waiting to be published) and print one line:
`HOST_PUBLISH: <op> <target> repo=<owner/name> [host=<host>] [to=<comment id>] [base=<branch>] [head=<branch>] [draft] body-file=<path> [title-file=<path>] (...)`,
which names everything gh would have worked out from the checkout: `repo=` always (read with `gh repo view
--json nameWithOwner,url`, so a fork checkout's `gh repo set-default` or `GH_REPO` is honoured as gh's write
would have; `gstack-post` on GitLab uses the origin remote), `host=` when it is not
github.com, a reply's comment, and a new PR's base, head (the current branch when `--head` is not passed) and draft
state. Nothing reached GitHub yet. When the repository cannot be resolved the command refuses and prints no line,
because a hand-off without one would land on whatever repository the host tool defaults to.
`gstack-release-stamp open` does the same for a new release PR (`pr-create`) after it pushes `release/<version>`.
/gstack-ship's test-failure triage prints no `HOST_PUBLISH:` line: on Capy it keeps its issue title and body files,
prints where they are and runs no `gh issue create`.

**Fix.** Publish the named files with the host's PR tool before the next gstack step, always passing `repo=`
(Capy's `repo` argument) so a multi-repo or fork thread edits the right pull request; a `host=` the host tool
cannot reach goes to whoever owns the work. Use `pr-body` and
`pr-title` with Capy's `tools.pr.edit`, `pr-comment` and `reply` with `tools.pr.comment`, `pr-create`
with `tools.pr.create`. Capy has no GitHub issue tool, so an `issue-create` or an `issue-comment` on an
issue goes to whoever owns the work. Never run the `gh` write yourself.

<a id="gstack-post-pr-body-merge"></a>
### `gstack-post pr-body` kept sections the body file did not contain

**Meaning.** `pr-body` merges the file into the PR's current body by `## `
section instead of overwriting it: a section in the file replaces the
same-titled section (title compared case-insensitively), the
````gstack-ship-receipt```` block is a section of its own so a receipt
rewrite replaces only the receipt, sections the file does not rewrite stay in
place, and new sections are appended after them. The text above the first
`## ` heading belongs to the file when the file is a full post: a
receipt block above its first `## ` section, as /gstack-ship composes it. Then any
lines between the current receipt and the first heading are replaced by the
file's own text under its receipt, or dropped when the file has none. The
opening text above the first receipt or heading (a paragraph, a bot's badge
such as `<!-- capy-badge:start -->…<!-- capy-badge:end -->`, or the whole
body when it has no `## ` heading) is kept byte for byte, and a new receipt
lands right under it; only opening lines the file brings of its own replace
it (GST-1227). A Capy badge that ends the body after its first receipt or
heading (`<!-- capy-badge:start -->` through `<!-- capy-badge:end -->`, outside
a code fence, with only blank lines after it) is a piece of its own: it stays
at the end when the section above it is rewritten, new sections go above it,
and a badge only the file brings goes last, once. Every other marker block, a
badge with text after it and an unclosed badge marker stay inside the section
they sit in. A partial post (`## ` sections
with no receipt above them, such as a lane posting `## Screenshots`) and a
file with no `## ` section (a receipt-only or text-only post) leave that text alone, so a human
intro or a `Review-loop exception:` line under the receipt survives. One stderr line names what was replaced, kept, added
and dropped, a dropped piece with its first line, or with that line withheld
when the redaction scan flags it (`gstack-post: pr-body merged
by section: replaced ship receipt, What changed; kept leading text, Why;
added Tests; dropped trailing text ("Old note under the receipt")`). A body
file holding only its first section therefore no longer wipes the rest of the
PR, and a stale note no longer sits under a fresh receipt. To retire an old
intro, post the whole body with `--replace` or bring new opening lines.
The redaction scan runs on the merged bytes, so a MEDIUM or HIGH finding can
come from a kept section; the `RULE:` line's `LINE:` is in the merged text.
When the current body cannot be read (`gh pr view --json body` fails) nothing
is posted, exit 3. When the current body holds a title the file rewrites more
than once (an earlier description pasted below a `---` under the new one, as
on gstack-evals#19), the file's section matches no single copy, so nothing is
posted, exit 64: `gstack-post: the PR's current body holds "What changed" more
than once, so the file's copy matches no single section; nothing was posted.
Rerun with --replace and the whole body`. Merging would replace one copy and
keep the stale other beside it.

**Fix.** Nothing, when the kept sections are wanted. To overwrite the whole
body with the file, rerun with `--replace`. To drop a section, post the body
with `--replace` or edit it on the host. For the duplicate-title refusal, write
the whole body you want (keep the earlier description under a title of its own,
such as `## Original description`, if it should stay) and post it with
`--replace`.

<a id="redact-prepush-email"></a>
### `MEDIUM  pii.email  <file>:<line>` from the pre-push hook

**Meaning.** The pushed lines add an email address that is not yours and not
already in the destination's commit metadata. The hook does not report your
own address (`git config user.email`), addresses listed in
`gstack.redact.allowEmail`, or author and committer addresses (mailmapped too)
from the history of the pushed commits, of the remote tip being replaced, and,
for a new branch pushed to a configured remote, of that remote's tracking refs.
An address only another remote knows still reports. If the hook also printed
`existing-email suppression was limited for this push`, it could not read the
history in 5 seconds, so known authors may be listed too.

A filename with an `@` in the package@version style is not an address and
never reports: the part after the `@` is a version or tag (one dotless label
or a dotted version, never a domain name) followed by file extensions no
top-level domain uses, or a dotted all-digit version followed by
an extension that doubles as a top-level domain (`looksLikeAtFilename` in
`lib/redact-patterns.ts`). A file named after a real address, an address at an
all-digit domain and an address whose top-level domain doubles as a file
extension still report.

**Fix.** Remove the address, or allow it for this repo:
`git config --add gstack.redact.allowEmail <address>`. If it is your own
address, check `git config user.email`. The allowlist only covers `pii.email`;
it never lets a HIGH finding through.

## Agent harnesses (gstack-harness)

`bin/gstack-harness` registers gstack's skills with the agent harness gstack is installed into (OpenClaw, Hermes, a Dot, any other; QM is not available yet) and records every file it writes in `$GSTACK_STATE_ROOT/harness/<id>.ledger`. Each error line ends with its code and a link here. Per-harness install, verify and uninstall steps: [docs/hosts.md](hosts.md#agent-harnesses).

<a id="harness-unknown-target"></a>
### `gstack-harness: unknown harness "<name>"` (HARNESS_UNKNOWN_TARGET)

The name is not one of openclaw, hermes, dots, generic, qm, muse or grok. For a harness gstack does not know, use `generic` with `--skills-dir` or `--context`, or `--print` to get the router and block to paste in.

<a id="harness-no-destination"></a>
### `gstack-harness: <harness> has no default skills folder` (HARNESS_NO_DESTINATION)

`generic` has no default location, and gstack never guesses at your context files. Pass `--skills-dir <dir>` (an Agent Skills folder the harness reads) or `--context <file>` (a file it loads every session), or `--print` to write nothing.

<a id="harness-mode-unsupported"></a>
### `gstack-harness: Hermes does not support --skills router` (HARNESS_MODE_UNSUPPORTED)

Hermes lists in its skills index only the skills registered as folders in its skills tree, so a router would leave every other gstack skill out of the listing the model chooses from (Hermes's `skill_view` can still load an unlisted skill by name, but nothing tells the model it exists). Drop `--skills` to take the harness's default (Hermes: all; OpenClaw: hybrid; dots and generic: router). OpenClaw takes router, hybrid or all.

<a id="harness-unsafe-destination"></a>
### `gstack-harness: refusing to write into <dir>: <why>` (HARNESS_UNSAFE_DESTINATION)

The destination is your home folder, the filesystem root, inside the gstack checkout, a symlink (or holds one where gstack's own folders were), or a path with a tab or newline. Nothing was written. Pick the harness's own skills folder, for example `--skills-dir ~/.openclaw/skills`.

<a id="harness-unowned-entry"></a>
### `gstack-harness: <path> already exists and gstack did not write it` / `a skill named <name> already exists at <path>` (HARNESS_UNOWNED_ENTRY)

gstack only replaces files its ledger says it wrote. A folder or a skill with the same name is yours (or another tool's), and harnesses resolve skills by name, so gstack stops instead of shadowing it. Rename or move that entry, then register again.

The same code stops `register <harness> --context <file>` when the file holds a `<!-- gstack:begin harness-routing -->` or `<!-- gstack:end harness-routing -->` line without exactly one partner, or a gstack block someone edited. Delete those marker lines (and the lines between them, once you have kept what you want), then register again.

<a id="harness-context-refused"></a>
### `gstack-harness: refusing to write the gstack block into <file>: <why>` (HARNESS_CONTEXT_REFUSED)

`--context` writes the routing block only into a file you name, and two kinds of file are refused before anything is written. `SOUL.md` (in any letter case) is the harness's identity file (Hermes and OpenClaw both load it every session), and gstack never edits it. For Hermes, a new `.hermes.md`, `HERMES.md`, `AGENTS.override.md`, `AGENTS.md` or `CLAUDE.md` that would outrank a rules file Hermes loads now is refused too: Hermes loads one project context type, first match wins (`.hermes.md`/`HERMES.md`, then the `AGENTS.md` chain, then `CLAUDE.md`, then `.cursorrules`), takes the first name it finds in a folder (`.hermes.md` before `HERMES.md`, `AGENTS.override.md` before `AGENTS.md`), and takes the nearest `.hermes.md`/`HERMES.md` walking up to the git root, so creating it would hide those rules. Name the file Hermes already loads instead (the error names it), or a file in `$HERMES_HOME` for every session.

<a id="harness-render-failed"></a>
### `gstack-harness: could not render <harness> skills: ...` (HARNESS_RENDER_FAILED)

The harness's skills are rendered from this checkout with `scripts/gen-skill-docs.ts`. Run `bun install` in the checkout and register again; the last lines of the generator's output are in the message.

<a id="harness-budget-exceeded"></a>
### `gstack-harness: router description is <n> bytes` / `context block is <n> bytes` (HARNESS_BUDGET_EXCEEDED)

The router's description (at most 300 bytes) and the context block (at most 600 bytes) go into every session, so gstack refuses to grow them. This is a gstack bug: report it with the byte count.

<a id="harness-not-registered"></a>
### `gstack-harness: no registration named "<name>"` (HARNESS_NOT_REGISTERED)

There is no ledger for that harness or id under `$GSTACK_STATE_ROOT/harness`. `gstack-harness status` lists every registration on this machine with its id.

<a id="harness-hook-unsupported"></a>
### `gstack-harness: <harness> has no start hook` / `the start hook goes into the <harness> profile <dir>, and this registration uses another skills folder` (HARNESS_HOOK_UNSUPPORTED)

The [start hook](hosts.md#start-hook) exists for OpenClaw and Hermes only, and it goes into the harness profile's own plugin folder, the one the harness scans. A registration with `--skills-dir` somewhere else has no profile gstack can trust, and with `OPENCLAW_CONFIG_PATH` naming another config OpenClaw reads settings outside the profile, where gstack's settings change would not land, so `--start-hook` is refused and nothing is written. `OPENCLAW_CONFIG_PATH` naming the profile's own `openclaw.json` (compared after resolving symlinks) is not refused. Register without `--skills-dir` (set `OPENCLAW_STATE_DIR` or `HERMES_HOME` to pick the profile), unset `OPENCLAW_CONFIG_PATH` or point it at the profile's own `openclaw.json`, or drop `--start-hook`. When the choice comes from `GSTACK_HARNESS_START_HOOK` or `harness_start_hook` instead of the flag, the registration gets no hook, and `gstack-harness register` and `./setup --host` exit 4 with the reason (`HARNESS_HOOK_INACTIVE`, `start hook is off`); refreshes only print it.

<a id="harness-hook-choice-invalid"></a>
### `gstack-harness: GSTACK_HARNESS_START_HOOK="<value>" is not on or off` (HARNESS_HOOK_CHOICE_INVALID)

The start hook switch takes `on` or `off` (`GSTACK_HARNESS_START_HOOK` also takes `1` or `0`). Nothing was registered. Fix the value, or unset it so each registration keeps its saved choice.

<a id="harness-hook-owned-elsewhere"></a>
### `gstack-harness: a gstack-start plugin already exists at <dir> and this registration did not write it` (HARNESS_HOOK_OWNED_ELSEWHERE)

Each harness profile has one start hook, owned by the gstack registration that wrote it, so that removing one install can never take another install's hook away. This folder is not in this registration's ledger: another gstack checkout or state root wrote it, or someone made it by hand. Nothing was written. Run `gstack-harness register <harness> --no-start-hook` from the gstack install that wrote it (its `gstack-harness status` shows the hook), or move the folder aside, then register again.

<a id="harness-hook-inactive"></a>
### `gstack-harness: <harness> start hook is written: <why>. Turn it on: <command>` (HARNESS_HOOK_INACTIVE, exit 4)

The skills are registered and the start hook's files are in place, but the hook is not active in the harness. gstack turns the hook on through the harness's own CLI and then reads it back, so this means the harness has no config yet (`no OpenClaw config at <path> yet` or `no Hermes config at <path> yet`: run `openclaw onboard` or `hermes setup` first, then `gstack-harness refresh`; gstack runs no harness command until then, because the CLI would create a config holding only gstack's plugin setting), the CLI was not on `PATH`, one of its commands failed or timed out (the message quotes its last output), or the harness's settings block the plugin: OpenClaw's `plugins.allow` set without `gstack-start`, `gstack-start` in `plugins.deny`, or `hooks.allowPromptInjection: false`. gstack never edits your allow or deny lists. Run the printed command, then `gstack-harness status`; `--start-hook` again retries the whole step. `./setup --host` exits 4 for the same reason. Refreshes and upgrades retry on their own without failing, and stop once you disable the plugin in the harness.

The same code with `start hook is off: <why>` means you asked for the hook through `GSTACK_HARNESS_START_HOOK` or `harness_start_hook` but this registration cannot take it (a custom `--skills-dir`, `OPENCLAW_CONFIG_PATH` naming another config, or an unsafe plugin folder); the message names the fix.

<a id="harness-qm-credentials"></a>
### `gstack-harness: no QM admin credential in the environment` / `... needs --yes` (HARNESS_QM_CREDENTIALS)

Registering gstack in QM publishes an org skill pack, so it needs an org admin's credential and an explicit `--yes`. Set `GSTACK_QM_URL` and `GSTACK_QM_ADMIN_TOKEN` (or `GSTACK_QM_SIGNING_SECRET` with `GSTACK_QM_ADMIN_ACTOR`) in the environment and run `gstack-harness register qm --yes`. gstack never prompts for, prints or stores the credential; the message shows the exact request instead. With the credential set, registration still stops at the next check: QM cannot import gstack yet ([HARNESS_QM_PACK_TOO_LARGE](#harness-qm-pack-too-large)).

<a id="harness-qm-api"></a>
### `gstack-harness: <METHOD> /v1/admin/skill-packs... returned HTTP <code>` / `... failed: timed out after 60 s` (HARNESS_QM_API)

QM's admin API refused or did not answer. gstack lists packs before it creates one and retries once, so rerunning never makes a second pack. Check the URL is QM core and the credential is an org admin; `gstack-harness status` shows whether a pack id was recorded.

<a id="harness-qm-pack-too-large"></a>
### `gstack-harness: gstack at <sha> is <n> MiB in <n> files; nothing was sent to QM` / `QM refused the pack: pack exceeds max bytes (33554432)` (HARNESS_QM_PACK_TOO_LARGE)

QM registration does not work yet. QM's skill-pack import clones the whole repository and reads every file before it picks the skills, and by default it refuses a pack over 32 MiB or 5,000 files. The gstack repository is larger (about 73 MiB in 4,300 files), so gstack checks the size first and sends nothing. When QM itself refuses (a QM with other limits), the pack it created stays in the org without skills: `gstack-harness unregister qm --remote` archives it. Meanwhile, give a QM agent gstack by pasting the output of `gstack-harness register generic --print` into its instructions.

## Module loadouts (gstack-modules)

These codes come from `bin/gstack-modules` and `gen-skill-docs --loadout/--modules` (guide: [loadouts.md](loadouts.md)). Each one exits 2 before anything is written, and none falls back to the `full` loadout: an eval arm that silently rendered `full` would measure the control. The exceptions are the install-time notices `LOADOUT_INVALID_MODEL`, `LOADOUT_MISMATCH` and `LOADOUT_FALLBACK` (from `bin/gstack-modules install`, the Capy installer and `gstack-skill-start`): an install never fails on them and serves `full` instead.

<a id="loadouts-invalid"></a>
### `LOADOUTS_INVALID: modules/loadouts.json …`

**Meaning.** `modules/loadouts.json` is unreadable, or names a module, base loadout, rung or default that does not exist, excludes a pinned module, or maps one model id to two rungs. **Fix.** Correct the named entries, then run `bin/gstack-modules validate` until it prints `LOADOUTS: ok`; `git checkout -- modules/loadouts.json` restores the committed file.

<a id="loadout-unknown"></a>
### `LOADOUT_UNKNOWN: "<name>" is not a loadout (valid: …)`

**Meaning.** `--loadout` or the first token of `--modules` names no loadout in `modules/loadouts.json`. **Fix.** Use a name from the `valid:` list (`bin/gstack-modules list` prints them); `full` is always present.

<a id="loadout-invalid-model"></a>
### `LOADOUT_INVALID_MODEL: "<id>" is not a plain model id; using full`

**Meaning.** The model id given to the installer (`--model`) or in `GSTACK_MODEL` is not a plain id after normalizing (lowercase letters, digits, `.`, `_` and `-`, at most 80 characters), so it never reaches a launch file or a start line. The full skills are served; nothing failed. **Fix.** Pass the model id as your model list names it, for example `--model claude-opus-5-6` or `--model anthropic/claude-opus-5-6` ([loadouts](loadouts.md#how-gstack-picks-a-loadout)).

<a id="loadout-mismatch"></a>
### `LOADOUT_MISMATCH: <baked id> vs <running id>: read <full root>/<skill>/SKILL.md now`

**Meaning.** The skill you opened is the lite render made for one model, and `GSTACK_MODEL` says this session runs another. Lite is measured only on the baked model. **Fix.** Read the named full SKILL.md and follow it instead of the lite one. To stop it recurring, run the installer with this session's model (`scripts/install.sh --model <id>`) and read skills from the `SKILL_ROOT` it prints.

<a id="loadout-fallback"></a>
### `LOADOUT_FALLBACK: <reason>; serving full`

**Meaning.** A lite tree could not be published (a render or dangling-reference failure, an unwritable state root, or a published folder whose files no longer match its `loadout.lock.json`), so the installer served the full skills and printed `SKILL_ROOT` for them. Nothing else changed. **Fix.** Fix the named reason; for a folder whose files changed, delete `<state root>/loadouts/<loadout>-<digest>` and rerun the installer, which publishes it again.

<a id="module-spec-invalid"></a>
### `MODULE_SPEC_INVALID: …`

**Meaning.** A `--modules` token is not `-<module id>` or `+<module id>`, both `--loadout` and `--modules` were given, `gen:skill-docs` got a selection with exclusions but no `--out-dir`, or a render flag is missing or malformed. **Fix.** Write the spec as `<loadout>,-<id>,+<id>` (for example `full,-section:office-hours/second-opinion`) and pass the flags `bin/gstack-modules --help` lists.

<a id="module-unknown"></a>
### `MODULE_UNKNOWN: "<id>" is not a module`

**Meaning.** The id names no skill, section, overlay or preamble piece. **Fix.** Copy the id from `bin/gstack-modules list`.

<a id="module-pinned"></a>
### `MODULE_PINNED: <id> is pinned and can never be excluded`

**Meaning.** The spec removes a module the safety contract needs: the start command (`preamble:bash`), plan-mode rules, the question format, completion status, the unattended profile, /gstack-ship's review gates, the router or `/gstack-upgrade`. **Fix.** Drop `-<id>` from the spec; `bin/gstack-modules list --pinned` prints every pinned id.

<a id="module-exclusion-unsafe"></a>
### `MODULE_EXCLUSION_UNSAFE: <id>: referenced by <file>:<line>`

**Meaning.** The rendered tree still points at a module the loadout left out, so an agent following it would read a file that is not there. **Fix.** Exclude the referencing module as well, or wrap the referencing skeleton text in `{{IF_SECTION:<id>}}…{{/IF_SECTION}}` in its template (the text renders unchanged when the section loads). Nothing was published; rerun after the change.

<a id="render-failed"></a>
### `RENDER_FAILED: gen-skill-docs failed: …`

**Meaning.** Generation itself failed for this loadout (an unresolved placeholder, an oversized skill, a missing section). **Fix.** Fix the named template or module and rerun. The staging directory was removed and `--out-dir` is unchanged.

<a id="render-dest-not-owned"></a>
### `RENDER_DEST_NOT_OWNED: <dir> exists and holds no loadout.lock.json`

**Meaning.** `--out-dir` is a non-empty directory that an earlier `gstack-modules render` did not write, so replacing it could delete someone's files. **Fix.** Pass a new or empty directory, or the directory of an earlier render.

## Per-repo cleanup (gstack-clean)

These codes come from `bin/gstack-clean`, which reclaims old codex scratch in `<repo>/.gstack/tmp/`, browse logs over 1 MB and, with `--audit-days N`, old browse audit entries. It changes nothing unless you pass `--apply`, and `gstack-clean --help` lists what it touches.

<a id="gstack-clean-usage"></a>
### `gstack-clean: an unknown flag or a bad --audit-days value … (GSTACK_CLEAN_USAGE)`

**Meaning.** A flag is not one of `--apply`, `--audit-days N`, `--json` or `--help`, or `--audit-days` got something other than a whole number of days from 1 to 99999. The line quotes the bad value and the last line is the usage line. Exit 2; nothing was read or changed. **Fix.** `gstack-clean --audit-days 30`, for example.

<a id="gstack-clean-target-refused"></a>
### `gstack-clean: the folder to clean is not a safe per-repo .gstack folder … (GSTACK_CLEAN_TARGET_REFUSED)`

**Meaning.** gstack-clean only cleans `<git toplevel>/.gstack` for the directory you run it in. It refuses outside a git checkout, when `.gstack` is a symlink, when `BROWSE_STATE_FILE` points at a different folder's `browse.json`, and when the folder is, holds or sits inside the gstack state root (`~/.gstack` by default), where your learnings and settings live. Exit 3; nothing was touched. **Fix.** Run it from inside the repository, unset `BROWSE_STATE_FILE` (or point it at this repository's `.gstack/browse.json`), and replace a symlinked `.gstack` with a real folder.

<a id="gstack-clean-partial"></a>
### `FAILED <path> <errno>` … `(GSTACK_CLEAN_PARTIAL)`

**Meaning.** One or more removals or cuts failed, usually `EACCES` or `EPERM` (a read-only file or folder) or `EBUSY` (another program holds the file). Every other action finished. Exit 1. **Fix.** Rerunning is safe: fix the permissions on each FAILED path, or wait for the program holding it to finish, then run `gstack-clean --apply` again.

<a id="gstack-clean-internal"></a>
### `gstack-clean: unexpected gstack-clean failure … (GSTACK_CLEAN_INTERNAL)`

**Meaning.** gstack-clean hit an error it does not expect; the line names it. Exit 1. Changes made before the error stay made, and each was checked right before it was made. **Fix.** Rerun once; if it repeats, report the printed error to the gstack maintainers.

<a id="runaway-usage"></a>
### `RUNAWAY_USAGE: …` (gstack-runaway)

**Meaning.** `gstack-runaway` got no command, an unknown one, both or neither of `--thread` and `--dir`, a flag with no value, an unparseable `--now`, or a path that does not exist. Exit 2; nothing was read. **Fix.** Run `gstack-runaway --help` and pass the files the /runaway-stopper fetch program wrote.

<a id="runaway-input"></a>
### `RUNAWAY_INPUT: file=<path> …` (gstack-runaway)

**Meaning.** That thread's file is not valid JSON, or lacks `cost.tokens`, a parseable `created_at` or numeric `tasks[].cost.tokens`. The thread is skipped (never counted as OK), the rest of the sweep still runs, `SWEEP:` counts it as `unreadable`, and the exit is 1. **Fix.** Fetch that thread again with `tools.thread.get` (the whole object, not a summary) and rerun the scan.

<a id="gstack-pr-wait"></a>
## gstack-pr-wait

`gstack-pr-wait <pr> [--repo owner/name] [--until green|ready|any-change]
[--interval SECONDS] [--timeout MINUTES] [--exclude CHECK,...]` watches one pull request and prints
one stdout line per real event, prefixed `#<pr>`; progress and recoverable
errors go to stderr. `/land-and-deploy` Step 3 runs it with `--until green`.
Exit 0 means the `--until` condition is met or the PR merged; exit 1 and 2
end with one of the two codes below. `green` gates on every check on the
head, as `gstack-ci-gate` does, so the two never disagree. Both read every
attempt of each check suite as `gstack-ship-queue ready` does: a failed check
whose rerun attempt created no jobs (GitHub's default list then hides it) and a
workflow run that failed before creating any job (`check failed: <workflow>
(run <id>, no jobs)`) block `green`, and a rerun that passed clears its
failure. `gstack-pr-wait` also judges a check by its newer run when that run
replaced a cancelled one (a workflow with `concurrency: cancel-in-progress`):
passing, or pending while it runs, as `ready` does; a failed run beside a newer
pass still blocks. A check the base
branch requires (rulesets and classic branch protection) counts as pending
until it appears. `--exclude <check,...>` leaves a named non-required check
out of the verdict, as `gstack-ci-gate --exclude` does: it neither holds
`green` while pending nor blocks when it fails, and the first poll logs
`excluded from the verdict: <names>`; a required check cannot be excluded
(`exclude refused for required check <name>`) and gates, and while a
required-check source cannot be read nothing is excluded (`exclude refused for
<names>: the required checks could not be read`), as `gstack-ci-gate` refuses
its overrides. A 403 on the classic
protection read (a token without admin scope) is logged and skipped, and the
rulesets read still names the required checks. The review-bot lists are
configuration: `gstack-config set pr_wait_gating_bots greptile,macroscope`
and `pr_wait_advisory_bots coderabbit` (`none` empties a list); a bot owns
the logins that start with its name and the checks that mention it, and an
advisory bot's review is never waited for while its checks gate like any
other. The loop
is synchronous, so Ctrl-C and `kill` stop it at once; the lock it leaves is
taken over by the next watcher for that PR once the pid is gone.

<a id="pr-wait-blocked"></a>
### `#<pr> stopped: action needed (PR_WAIT_BLOCKED)`

**Meaning.** Exit 1. The condition cannot be met without a change to the PR:
the lines above it say which. A check failed (name and link; `required check
failed` when the base branch requires it); the merge state is DIRTY (the branch
conflicts with its base); the PR was closed without merging; `--until ready` is
blocked by unresolved review threads or a BEHIND branch; GitHub stayed
unreachable for ten polls, or answered with a non-transient error
(`gstack-pr-wait stopped: <gh message>`); or `--timeout` passed (default 60
minutes) with the condition unmet (`gstack-pr-wait stopped: no green after 60
minutes; still pending: <checks>`).

**Fix.** Act on the named line: fix the failing check and push, rebase or
update the branch, resolve the threads, or read the gh message. After a
timeout, decide whether the pending checks are worth waiting for and start
again, with `--timeout 0` to wait without limit. Then start `gstack-pr-wait`
again; its state file remembers what it already reported, so only new events
print. A watcher that stopped on a gh error restarts cleanly once `gh auth
status` passes.

<a id="pr-wait-refused"></a>
### `gstack-pr-wait: the watcher did not start, or a local error stopped it before a verdict — ... (PR_WAIT_REFUSED)`

**Meaning.** Exit 2, never a verdict on the PR. The target is not a PR number
or URL, `--repo` is not `owner/name`, no repository could be read from the
checkout, the PR cannot be read with the current `gh` login, an option is
unknown, another `gstack-pr-wait` process (the line names its pid) already
watches this PR from the same state root, so a second one would print
duplicate events, or a local error (`a local error stopped the watch before a
verdict: <message>`, an unwritable state root for example) ended the process.
Exit 1 is reserved for `PR_WAIT_BLOCKED`, so a local fault never reads as a
PR that needs action.

**Fix.** Pass the number or URL and `--repo owner/name`, check `gh auth
status`, fix the named local error, or let the running watcher finish. If no
events reach you from the named pid, `kill <pid>` and start again; a lock
whose pid is no longer alive is taken over without that step.

## gstack-error-capture

`gstack-error-capture` runs one target CLI for `/devex-review` Step 3 with no
terminal, a scrubbed environment and a private temporary HOME, and prints one
redacted JSON record. Its own failures print one stderr line,
`gstack-error-capture: <what>; fix: <fix> (<CODE>)`, and no record. Exit 2 is a
usage error, 3 a refusal, 1 a helper failure. `gstack-error-capture --help` lists
every flag and code.

<a id="dx-capture-usage"></a>
### `gstack-error-capture: ... (DX_CAPTURE_USAGE)`

**Meaning.** Gstack-error-capture arguments are malformed: an unknown flag, a flag missing its value, no `--`, or no command after it. Exit 2.

**Fix.** Rerun as `gstack-error-capture [--deadline <s>] [--max-bytes <n>] [--pass-env NAME,...] [--copy-config <path>] [--cwd <dir>] [--approved] [--launch-check] -- <cmd> [args]`: flags before `--`, the command and its arguments after it.

<a id="dx-capture-bad-deadline"></a>
### `gstack-error-capture: ... (DX_CAPTURE_BAD_DEADLINE)`

**Meaning.** --deadline is not a positive number of seconds (at most 3600, up to 3 decimals). Exit 2.

**Fix.** Rerun with `--deadline 20`.

<a id="dx-capture-bad-max-bytes"></a>
### `gstack-error-capture: ... (DX_CAPTURE_BAD_MAX_BYTES)`

**Meaning.** --max-bytes is not an integer from 1 to 1048576. Exit 2.

**Fix.** Rerun with `--max-bytes 65536`.

<a id="dx-capture-bad-pass-env"></a>
### `gstack-error-capture: ... (DX_CAPTURE_BAD_PASS_ENV)`

**Meaning.** --pass-env names an invalid or unset variable, or one the containment owns (PATH, HOME, XDG_CONFIG_HOME, TERM, USERPROFILE). Exit 2.

**Fix.** Rerun with `--pass-env NAME with NAME set in the calling environment`.

<a id="dx-capture-bad-cwd"></a>
### `gstack-error-capture: ... (DX_CAPTURE_BAD_CWD)`

**Meaning.** --cwd is not an existing directory. Exit 2.

**Fix.** Rerun with `--cwd <existing directory> --approved`.

<a id="dx-capture-approval-required"></a>
### `gstack-error-capture: ... (DX_CAPTURE_APPROVAL_REQUIRED)`

**Meaning.** --pass-env, --copy-config or --cwd was given without --approved; they hand the target credentials or real files. Exit 3.

**Fix.** Ask the user to approve the named variables, files or directory, then add --approved.

<a id="dx-capture-config-refused"></a>
### `gstack-error-capture: ... (DX_CAPTURE_CONFIG_REFUSED)`

**Meaning.** --copy-config names a missing file, a symlink, a non-regular file, a path outside HOME, a duplicate, or a file over 1 MiB. Exit 3.

**Fix.** Rerun with `--copy-config <regular file under $HOME, no symlinks>`.

<a id="dx-capture-not-found"></a>
### `gstack-error-capture: ... (DX_CAPTURE_NOT_FOUND)`

**Meaning.** The command does not resolve to an executable file; the record carries launch "not_found" and nothing ran. Exit 1.

**Fix.** Install the command or pass its absolute path after --.

<a id="dx-capture-temp-dir"></a>
### `gstack-error-capture: ... (DX_CAPTURE_TEMP_DIR)`

**Meaning.** The private 0700 containment directory under the gstack state root could not be created. Exit 1.

**Fix.** Make $GSTACK_STATE_ROOT/error-capture a writable directory you own (not a symlink), then rerun.

<a id="dx-capture-containment-unavailable"></a>
### `gstack-error-capture: ... (DX_CAPTURE_CONTAINMENT_UNAVAILABLE)`

**Meaning.** Process-group or Windows job containment is unavailable on this platform; nothing ran. Exit 1.

**Fix.** Run the capture on Linux, macOS or Windows with job objects available.

<a id="dx-capture-supervisor-failed"></a>
### `gstack-error-capture: ... (DX_CAPTURE_SUPERVISOR_FAILED)`

**Meaning.** The deadline supervisor failed before reporting a result. Exit 1.

**Fix.** Rerun the same command once; if it repeats, run bin/gstack-qa-deadline --help to check the supervisor.

<a id="dx-capture-interrupted"></a>
### `gstack-error-capture: ... (DX_CAPTURE_INTERRUPTED)`

**Meaning.** The helper received SIGINT, SIGTERM or SIGHUP; the target group was killed and no record was printed. Exit 1.

**Fix.** Rerun the same command without interrupting it.

<a id="dx-capture-redaction-failed"></a>
### `gstack-error-capture: ... (DX_CAPTURE_REDACTION_FAILED)`

**Meaning.** The finished record still matched a secret check, so nothing was printed. Exit 1.

**Fix.** Do not rerun with more --pass-env; report the command name to the gstack maintainers.

<a id="dx-capture-internal"></a>
### `gstack-error-capture: ... (DX_CAPTURE_INTERNAL)`

**Meaning.** Unexpected helper failure; the line names the error class and its first stack frame. Exit 1.

**Fix.** Rerun once; if it repeats, report the printed frame to the gstack maintainers.

## Prose lint (gstack-prose-lint)

`bin/gstack-prose-lint` reads the prose /gstack-ship is about to publish, a CHANGELOG
entry (Step 13) and the sections the author writes in the PR body (Step 19:
`## Why`, `## What changed` and `## Blast radius`, through `--sections`), and the quality-gate
workflow runs it over `CHANGELOG.md`'s `[Unreleased]` block. It decides only
what a regular expression can: autopilot vocabulary, "not just X, but Y",
metaphor nouns, a colon used as a conjunction, a bold label that restates its
line, an arrow or a dropped article standing in for a sentence, and a fence or
HTML comment left open (`unclosed-block`), because nothing after it was read.
Fenced code, inline code, URLs, HTML comments and quoted words are never read,
so the problem quoted in `## Why` is the person's to phrase. Everywhere else (a
template, a doc, this file) it is a report: run it, read it, keep your em dashes.

<a id="prose-lint-found"></a>
### `PROSE_LINT_FOUND`

**Meaning.** A run with `--gate` found at least one tell in the text it was
given. gstack itself never passes `--gate`: /gstack-ship and the quality-gate
workflow print the same `PROSE:` lines as warnings and carry on. Each `PROSE: <file>:<line> <rule> "<match>" (<hint>)` line above the
trailer names the rule and what to write instead; `PROSE_LINT: found=<n>` counts
them. With `--unreleased` only the `## [Unreleased]` block was read; with
`--base <ref>` only the lines the working tree added since the merge base; with
`--sections <a,b>` only the text under those `## ` headings (under `--gate`, a
file with none of them is exit 2, not a pass: the draft lost a heading).

**Fix.** Rewrite each named line in the draft the way its hint says (a measurement
such as `1.6740 → 1.7010` and the `before → after` heading are not findings), then
rerun the same command. The PR body's verbatim tool sections (the approvals
table, issue links, review findings, the coverage diagram) are outside
`--sections` and are never read, so a finding there means the compose block was
edited: restore its `--sections` list. A rule that keeps flagging correct prose
is a bug in `lib/prose-lint.ts`: file it with the sentence.

## Plain titles (gstack-plain-title)

These codes come from `bin/gstack-plain-title`, which /gstack-ship, gstack-post and the "Plain title" CI check run so that PR titles, branch names, PR openings, changelog entries and commit subjects say in everyday words what changed. The rules are in [ship-policy.md](ship-policy.md#plain-titles); the word list is the repository's `.gstack/plain-titles.json`. Each finding prints as `PLAIN_TITLE: <CODE> <kind> "<match>" — <hint>`, naming only the matched words, never the whole title or body.

<a id="plain-title-refused"></a>
### `PLAIN_TITLE: PLAIN_TITLE_REFUSED <kind> "<match>" — …`

**Meaning.** The front of the PR title (everything before one optional trailing group of references such as `(GST-1713)` or `(#4122)`) holds a tracker code, a word from the policy's `terms` list, or a `word(scope):` prefix. It is a warning: gstack-post still posts, and the CI check passes and shows it. Only `gstack-plain-title check --mode refuse` exits 1. **Fix.** Rewrite the title as a plain sentence about what changed for someone using the project, for example "Stop gstack from hitting GitHub's rate limit while it waits on PRs (GST-1713)". Editing the title reruns the CI check.

<a id="plain-branch-refused"></a>
### `PLAIN_TITLE: PLAIN_BRANCH_REFUSED <kind> "<match>" — …`

**Meaning.** The branch name holds a tracker code or a listed word before its last segment. Hyphens and underscores count as spaces, one tracker code at the very end is fine (`capy/github-rate-limit-gst-1713`), and branches gstack generates (`release/`, `wave/`, `gstack-land-repair/`) are exempt. /gstack-ship prints a `BRANCH: warning` line before the first push and pushes it as named; CI warns too. **Fix.** Name the next branch in plain words; for this one, open a new branch only if the PR has not been pushed yet.

<a id="plain-opening-refused"></a>
### `PLAIN_TITLE: PLAIN_OPENING_REFUSED <kind> "<match>" — …`

**Meaning.** The readable part of the PR body (everything above the `<!-- gstack:agent-notes -->` marker) does not start with a plain paragraph: it starts with a heading, code block, list, table, HTML or image, or names a tracker code or listed word. /gstack-ship, gstack-post and the CI check show it as a warning. **Fix.** Start the body with up to three plain lines: what changed for a user, why, and anything the reader has to do. Move codes and records into the Agent notes section at the end.

<a id="plain-body-refused"></a>
### `PLAIN_BODY: PLAIN_BODY_REFUSED <kind> "<match>" — …`

**Meaning.** The PR body, folded the way gstack-post posts it, breaks the plain shape (docs/writing-prs.md). `visible-lines`: more than three lines or 600 characters show before the first fold. `unfolded`: text sits outside a fold between the first fold and the Agent notes section, or a `## ` heading is left open that `unfolded_headings` in `.gstack/plain-titles.json` does not list (a `<!-- gstack-post: keep-unfolded -->` line keeps a section open only where there is no such file). `term`: a listed word appears above the Agent notes section (code spans, code blocks, links and quotes are skipped). `receipt-placement`: the /gstack-ship receipt sits outside the Agent notes section, or text follows that section. These are warnings: gstack-post still posts, and the Plain title CI check passes and shows them. Only `gstack-plain-title check --mode refuse` exits 1, for a PR created on or after the policy's `body_since` date. **Fix.** Rewrite the body file the way the line says: up to three plain lines first, every other section under a `## ` heading (gstack-post folds it; `gstack-post fold --body-file F` shows the result without posting), and records in the Agent notes section. A section another check needs open goes in `unfolded_headings` (docs/writing-prs.md#sections-kept-open). Then post it again; an edited body reruns the CI check.

<a id="plain-changelog-refused"></a>
### `PLAIN_TITLE: PLAIN_CHANGELOG_REFUSED <kind> "<match>" — …`

**Meaning.** The changelog entry holds a tracker code, or its bold lead holds a listed word. Code spans, code blocks, links and quoted words are skipped. **Fix.** Drop tracker codes from the entry and rewrite the bold lead in everyday words.

<a id="plain-commit-refused"></a>
### `PLAIN_TITLE: PLAIN_COMMIT_REFUSED <kind> "<match>" — … (warning only)`

**Meaning.** A commit subject on the PR breaks the title rule. This is always a warning: the squash commit on main takes the PR title, which the title check already guards. **Fix.** Write later commit subjects as plain sentences; nothing needs rewriting now.

<a id="plain-policy-invalid"></a>
### `gstack-plain-title: .gstack/plain-titles.json is not valid JSON or breaks the schema … (PLAIN_POLICY_INVALID)`

**Meaning.** The policy file does not parse, has an unknown key, a `codes` entry that is not a valid regex or matches empty text, an `allow` entry without a reason, or a `since` that is not a date. Exit 3; nothing was checked, so the Plain title CI check fails, `gstack-post` exits 4 and posts nothing, and `gstack-ship-release push` refuses. **Fix.** Fix the key the line names, then run `gstack-plain-title validate`.

<a id="docs-only-error"></a>
### `DOCS_ONLY: error (DOCS_ONLY_ERROR: git … ; fix: …)`

**Meaning.** `gstack-docs-only` could not read the change. Usually a ref is missing: CI checked out one
commit, or `origin/<base>` was never fetched. It exits 2, writes `docs_only=false`, and every caller runs
the full suites. **Fix.** Fetch both commits (`actions/checkout` with `fetch-depth: 2` on the merge ref, or
`git fetch origin <base>`), then rerun. See [pregate.md](pregate.md#docs-only).

## E2E digital twin receipt codes

These codes come from `bin/gstack-e2e-receipt` (`lib/e2e-receipt.ts`, `lib/e2e-receipt-cli.ts`). See [docs/digital-twin.md](digital-twin.md) for the full guide.

<a id="e2e-usage"></a>
### `E2E_USAGE`
**Meaning.** Invalid CLI arguments or missing required flags (exit 2). **Fix.** Run `gstack-e2e-receipt --help` to see supported subcommands and required flags.

<a id="e2e-input-version"></a>
### `E2E_INPUT_VERSION`
**Meaning.** Unsupported `schema_version` in `.gstack/e2e.json` or a receipt file (exit 2). **Fix.** Use `schema_version: 1` and regenerate the receipt with `gstack-e2e-receipt run`.

<a id="e2e-secret-detected"></a>
### `E2E_SECRET_DETECTED`
**Meaning.** A high-severity secret or live credential appeared in captured logs, twin observations, or metadata before persistence; no logs were written (exit 1). **Fix.** Replace live credentials with synthetic test tokens (`sk_test_*`), strip secret logging, and rerun.

<a id="e2e-internal"></a>
### `E2E_INTERNAL`
**Meaning.** Unexpected internal CLI, process spawn, or filesystem error (exit 1). **Fix.** Inspect stderr for the underlying system error, confirm the suite command exists, and rerun.

<a id="e2e-scenario-failed"></a>
### `E2E_SCENARIO_FAILED`
**Meaning.** The E2E driver exited non-zero, reported a failed or errored scenario, or emitted contradictory or duplicate scenario rows (exit 1). **Fix.** Inspect the failing scenario output in the run directory, fix the defect, and rerun.

<a id="e2e-timeout"></a>
### `E2E_TIMEOUT`
**Meaning.** The suite hit its hard deadline and was terminated (exit 1). **Fix.** Fix hanging twin or driver processes (bind ephemeral `127.0.0.1:0` ports and add idle-exit timers) or raise `timeout_ms` in `.gstack/e2e.json`.

<a id="e2e-zero-run"></a>
### `E2E_ZERO_RUN`
**Meaning.** The suite exited cleanly without recording any executed scenario (exit 1). **Fix.** Verify test selectors and emit scenario records into `$GSTACK_E2E_OBS_DIR` so at least one scenario executes.

<a id="e2e-contract-violation"></a>
### `E2E_CONTRACT_VIOLATION`
**Meaning.** One or more digital twins recorded wire-contract validation violations during the run (exit 1). **Fix.** Inspect the RFC 9457 JSON pointer and detail on the failing request, align the client payload or pinned contract, and rerun.

<a id="e2e-unmatched-route"></a>
### `E2E_UNMATCHED_ROUTE`
**Meaning.** A digital twin received an HTTP request for an undeclared route (exit 1). **Fix.** Add the missing operation to the pinned contract and twin router, or fix the client endpoint path, then rerun.

<a id="e2e-twin-unused"></a>
### `E2E_TWIN_UNUSED`
**Meaning.** A required or declared digital twin observed zero requests without explicit `expected_requests: 0` (exit 1). **Fix.** Confirm the app routes external calls through the twin `BASE_URL` environment variable and exercises that service.

<a id="e2e-non-loopback-twin"></a>
### `E2E_NON_LOOPBACK_TWIN`
**Meaning.** A digital twin URL is not an `http://` loopback origin (`127.0.0.1`, `localhost`, or `[::1]`) (exit 1). **Fix.** Bind the local twin to `http://127.0.0.1:0` and fail closed on any non-loopback `BASE_URL` override before sending requests.

<a id="e2e-live-parity-stale"></a>
### `E2E_LIVE_PARITY_STALE`
**Meaning.** Per-service `contract_parity.checked_at` is older than `max_parity_age_days` or set in the future (exit 3 when `--require-live-parity` is active; advisory warning otherwise). **Fix.** Run the sandbox contract-refresh or Pact provider verification check and pass the fresh parity file via `--parity`.

<a id="e2e-live-parity-unverified"></a>
### `E2E_LIVE_PARITY_UNVERIFIED`
**Meaning.** Required live contract parity is `local-only` or lacks verified operations, source, and `evidence_sha256` (exit 3). **Fix.** Verify the pinned contract against a real sandbox, Pact broker, or spec diff and record its `contract_parity` evidence.

<a id="e2e-missing-run"></a>
### `E2E_MISSING_RUN`
**Meaning.** A declared E2E suite has no verified observed or CI receipt for the current tree (exit 4). **Fix.** Run `gstack-e2e-receipt run --suite <name>` on the clean target tree before verifying or shipping.

<a id="e2e-self-reported"></a>
### `E2E_SELF_REPORTED`
**Meaning.** The receipt was created via `import` (`execution_mode: "self-reported"`) and can never pass as verified execution (exit 4). **Fix.** Run the suite directly under `gstack-e2e-receipt run --suite <name> -- <cmd>` to record observed execution.

<a id="e2e-tree-dirty"></a>
### `E2E_TREE_DIRTY`
**Meaning.** The git working tree had uncommitted tracked changes during the run (exit 4). **Fix.** Commit or discard tracked edits and rerun `gstack-e2e-receipt run` on the clean tree.

<a id="e2e-stale-receipt"></a>
### `E2E_STALE_RECEIPT`
**Meaning.** The receipt `tree_sha` does not match the target tree or its canonical `artifact_sha256` failed integrity verification (exit 4). **Fix.** Rerun `gstack-e2e-receipt run` on the current target commit; never edit a receipt by hand.

<a id="e2e-contract-pin-changed"></a>
### `E2E_CONTRACT_PIN_CHANGED`
**Meaning.** A pinned contract file on disk changed, went missing, or escaped the repository root after the receipt was recorded (exit 4). **Fix.** Keep contract files repo-relative without symlinks and rerun `gstack-e2e-receipt run` after updating any pinned contract.

<a id="e2e-contract-unverified"></a>
### `E2E_CONTRACT_UNVERIFIED`
**Meaning.** A twin has an empty or `unverified` `contract_manifest`, `strict_contract_validation: false`, or an empty `no_claim` statement (exit 4). **Fix.** Pin bundled contract files with `strict_contract_validation: true` and document uncovered provider behavior in `no_claim`.

<a id="e2e-partial-skip"></a>
### `E2E_PARTIAL_SKIP`
**Meaning.** One or more scenarios were skipped or expected scenarios from `.gstack/e2e.json` did not execute (exit 4). **Fix.** Remove unplanned skips and ensure every scenario declared in `expected_scenarios` runs and passes.

<a id="e2e-log-oversize"></a>
### `E2E_LOG_OVERSIZE`
**Meaning.** Captured suite output exceeded the bounded secret-scan byte limit and could not be safely verified (exit 4). **Fix.** Reduce verbose debug logging in the E2E suite so stdout/stderr stays within the bounded scan limit, then rerun.

## Complexity Killer codes

These codes come from `bin/gstack-complexity-killer` (`lib/complexity-killer/*`). See [docs/complexity-killer.md](complexity-killer.md) for usage and exit-code details.

<a id="complexity-killer-usage"></a>
### `COMPLEXITY_KILLER_USAGE`
**Meaning.** Invalid CLI flags, conflicting options, or missing values for `gstack-complexity-killer` (exit 2). **Fix.** Run `gstack-complexity-killer --help` to see valid options.

<a id="complexity-killer-not-a-repo"></a>
### `COMPLEXITY_KILLER_NOT_A_REPO`
**Meaning.** Target `--root` does not exist or is not a readable directory (exit 2). **Fix.** Pass `--root <path to repository directory>` and rerun.

<a id="complexity-killer-unsafe-output-path"></a>
### `COMPLEXITY_KILLER_UNSAFE_OUTPUT_PATH`
**Meaning.** Requested `--out` path traversed a symlink or failed atomic write checks (exit 2). **Fix.** Write to a regular file path inside a private directory without symlinks.

<a id="complexity-killer-gh-missing"></a>
### `COMPLEXITY_KILLER_GH_MISSING`
**Meaning.** GitHub auth (`gh`, `GH_TOKEN`, `GITHUB_TOKEN`) is missing for `--live` (exit 3). **Fix.** Run `gh auth login` or export `GH_TOKEN`, or omit `--live` to run offline.

<a id="complexity-killer-gh-unauthenticated"></a>
### `COMPLEXITY_KILLER_GH_UNAUTHENTICATED`
**Meaning.** GitHub API credentials were rejected or expired during `--live` (exit 3). **Fix.** Refresh auth via `gh auth login` or a read-only `GH_TOKEN`, or run `--offline`.

<a id="complexity-killer-repo-not-found"></a>
### `COMPLEXITY_KILLER_REPO_NOT_FOUND`
**Meaning.** Target GitHub repository could not be read with the active token (exit 3). **Fix.** Verify `--repo owner/name` and token `actions:read` + `contents:read` access, or run `--offline`.

<a id="complexity-killer-rate-limit"></a>
### `COMPLEXITY_KILLER_RATE_LIMIT`
**Meaning.** GitHub API rate-limit quota was too low for the planned live window (exit 3). **Fix.** Wait for reset and retry once (cache is reused), narrow `--days`, or run `--offline`.

<a id="complexity-killer-gh-api-error"></a>
### `COMPLEXITY_KILLER_GH_API_ERROR`
**Meaning.** Non-retryable GitHub API error during live CI collection (exit 3). **Fix.** Inspect stderr status details, verify scopes, and retry once or run `--offline`.

<a id="complexity-killer-partial"></a>
### `COMPLEXITY_KILLER_PARTIAL`
**Meaning.** Live CI history hit `--max-list-calls`, `--max-job-calls`, or `--deadline-s` (exit 4; report still printed and cache kept). **Fix.** Rerun once with higher limits or pass `--allow-partial`.

<a id="complexity-killer-redaction-failed"></a>
### `COMPLEXITY_KILLER_REDACTION_FAILED`
**Meaning.** Serialized report matched an unredactable secret pattern and was withheld fail-closed (exit 2). **Fix.** Inspect the audited repository for raw private keys or credentials before rerunning.

<a id="complexity-killer-internal"></a>
### `COMPLEXITY_KILLER_INTERNAL`
**Meaning.** Unexpected internal error in `gstack-complexity-killer` (exit 70; mode-0600 redacted trace saved under `$GSTACK_STATE_ROOT`). **Fix.** Inspect the trace path printed to stderr or rerun with `--verbose`.

## CI audit codes

These codes come from `bin/gstack-ci-audit` (`lib/ci-audit/*`). See [docs/ci-audit.md](ci-audit.md) for usage and exit-code details.

<a id="ci-audit-usage"></a>
### `CI_AUDIT_USAGE`
**Meaning.** Invalid CLI arguments or unknown flag passed to `gstack-ci-audit` (exit 2). **Fix.** Run `gstack-ci-audit --help` to view supported subcommands and options.

<a id="ci-audit-config-invalid"></a>
### `CI_AUDIT_CONFIG_INVALID`
**Meaning.** `.gstack/ci-audit.json` failed schema validation, had an unsupported `schema_version`, or included disallowed keys (exit 2). **Fix.** Fix the reported field or run `gstack-ci-audit init-config` to write a valid schema v1 file.

<a id="ci-audit-csv-invalid"></a>
### `CI_AUDIT_CSV_INVALID`
**Meaning.** A supplied provider billing CSV could not be parsed or missed required columns (exit 2). **Fix.** Export a fresh usage or invoice CSV from the provider console and confirm its header row.

<a id="ci-audit-csv-period-mismatch"></a>
### `CI_AUDIT_CSV_PERIOD_MISMATCH`
**Meaning.** The requested audit date window does not overlap the dates inside the supplied billing CSV (exit 2). **Fix.** Omit explicit date flags so the window aligns to the CSV automatically, or supply a CSV for that period.

<a id="ci-audit-base-ref-missing"></a>
### `CI_AUDIT_BASE_REF_MISSING`
**Meaning.** `gstack-ci-audit diff` could not resolve its `--base` git ref, commonly in a depth-1 shallow CI checkout (exit 2). **Fix.** Run `git fetch --no-tags --depth=1 origin refs/heads/<branch>:refs/remotes/origin/<branch>` and rerun.

<a id="ci-audit-unsafe-output-path"></a>
### `CI_AUDIT_UNSAFE_OUTPUT_PATH`
**Meaning.** The output or config path escaped the allowed directory, crossed a symlink, or pointed to a non-regular file (exit 2). **Fix.** Write reports inside the repository or an owned private directory without symlinks.

<a id="ci-audit-run-unavailable"></a>
### `CI_AUDIT_RUN_UNAVAILABLE`
**Meaning.** Live GitHub Actions runtime analysis (`run` / `cache`) is not available in this offline-first build (exit 2). **Fix.** Run `gstack-ci-audit static` or `gstack-ci-audit diff --base <ref>` offline, or upgrade gstack when runtime support is available.

<a id="ci-audit-gh-missing"></a>
### `CI_AUDIT_GH_MISSING`
**Meaning.** Neither `gh`, `GH_TOKEN`, nor `GITHUB_TOKEN` is available for GitHub API requests in `run` or `speed` (exit 3). **Fix.** Install `gh` and authenticate with `gh auth login`, or export `GH_TOKEN` / `GITHUB_TOKEN`.

<a id="ci-audit-gh-unauthenticated"></a>
### `CI_AUDIT_GH_UNAUTHENTICATED`
**Meaning.** GitHub API credentials are missing or rejected (exit 3). **Fix.** Run `gh auth login` or export `GH_TOKEN` / `GITHUB_TOKEN` with read-only `actions: read` and `contents: read` access.

<a id="ci-audit-repo-not-found"></a>
### `CI_AUDIT_REPO_NOT_FOUND`
**Meaning.** The target repository was not found or the token lacks read access (exit 3). **Fix.** Check the `owner/repo` name and grant the token `actions: read` and `contents: read`.

<a id="ci-audit-rate-limit-low"></a>
### `CI_AUDIT_RATE_LIMIT_LOW`
**Meaning.** Remaining GitHub API quota is below the uncached calls planned for this audit (exit 3). **Fix.** Wait for the reset timestamp and retry once (cached v2 job pages are reused automatically), or narrow scope with `--days`, `--runs 50`, or `--workflow <path>` (in CI with `GITHUB_TOKEN` 1,000/hr, prefer `--runs 50 --workflow <path>`).

<a id="ci-audit-gh-api-error"></a>
### `CI_AUDIT_GH_API_ERROR`
**Meaning.** The GitHub API returned an error during collection (exit 3). **Fix.** Check the HTTP status and `X-GitHub-Request-Id` printed on stderr, verify scopes, and rerun.

<a id="ci-audit-truncated"></a>
### `CI_AUDIT_TRUNCATED`
**Meaning.** History collection reached a call limit, deadline, or unsplittable 1-second burst so coverage is incomplete (exit 4). **Fix.** Raise `--max-list-calls`, `--max-job-calls`, or `--deadline-s`, or pass `--allow-partial` to accept a lower-bound report.

<a id="ci-audit-incomplete"></a>
### `CI_AUDIT_INCOMPLETE`
**Meaning.** Zero workflows could be parsed or a requested input source failed (exit 4). **Fix.** Repair the YAML syntax, size, or anchor errors printed on stderr, or pass `--allow-partial` if partial output is intended.

<a id="ci-audit-internal"></a>
### `CI_AUDIT_INTERNAL`
**Meaning.** An unexpected internal error occurred; a redacted stack trace was saved under `$GSTACK_STATE_ROOT/projects/<slug>/ci-audit/error-*.log` (exit 70). **Fix.** Inspect the redacted trace log path on stderr and report the issue if reproducible.

## Porting & Migration CLI (`gstack-port`)

<a id="port-slice-missing-parity"></a>
### `PORT_SLICE_MISSING_PARITY` (exit 1)

**Meaning.** A port slice lacks required CI-run parity test coverage or skipped required parity files/arms. (Side effects: `none`, recovery: `fix_code`, max retries: 0.)

**Fix.** Add or run the listed required parity test files across every configured arm, then rerun gstack-port.

<a id="port-slice-oversized"></a>
### `PORT_SLICE_OVERSIZED` (exit 1)

**Meaning.** A port slice exceeds cap_source_lines after excluding test, fixture, and lockfile globs. (Side effects: `none`, recovery: `fix_code`, max retries: 0.)

**Fix.** Split the oversized unit into smaller reviewable slices at or below cap_source_lines and rerun.

<a id="port-slice-strict-mixed"></a>
### `PORT_SLICE_STRICT_MIXED` (exit 1)

**Meaning.** A port slice mixes strict paths (shared code, lockfiles, CI workflows, migrations, or strict members) with non-strict port source files. (Side effects: `none`, recovery: `fix_code`, max retries: 0.)

**Fix.** Move the strict path changes into their own dedicated slice PR and rerun check-slice.

<a id="port-slice-scc-oversized"></a>
### `PORT_SLICE_SCC_OVERSIZED` (exit 1)

**Meaning.** A strongly connected dependency cycle exceeds cap_source_lines and cannot be packed into one slice. (Side effects: `none`, recovery: `fix_code`, max retries: 0.)

**Fix.** Break the dependency cycle at the suggested cycle_break edge with a thin interface slice first, then rerun plan.

<a id="port-slice-verify-failed"></a>
### `PORT_SLICE_VERIFY_FAILED` (exit 1)

**Meaning.** Plan --verify could not find an order in which every slice passes verify_cmd and smoke_cmd under the source-line cap. (Side effects: `none`, recovery: `fix_code`, max retries: 0.)

**Fix.** Read the listed items and diagnostics, then split the named file further or add a plan_hints entry (co_land or land_after) and rerun plan --verify; the cap is never raised.

<a id="port-status-warn"></a>
### `PORT_STATUS_WARN` (exit 1)

**Meaning.** Port status reported warnings (gap threshold, open-slice cap, stale refs, or unknown open count) under --strict-warnings. (Side effects: `none`, recovery: `fix_code`, max retries: 0.)

**Fix.** Land open slices, refresh remote refs, or resolve the listed warnings before starting new trunk work.

<a id="port-sync-overdue"></a>
### `PORT_SYNC_OVERDUE` (exit 1)

**Meaning.** Base-to-trunk sync lag exceeds limits.sync_hours while base has unmerged commits. (Side effects: `none`, recovery: `retry_after_sync`, max retries: 1.)

**Fix.** Run gstack-port sync --dry-run to preview conflicts, then sync trunk with base before continuing port work.

<a id="port-sync-conflicts"></a>
### `PORT_SYNC_CONFLICTS` (exit 1)

**Meaning.** Off-checkout base-to-trunk merge produced conflicts sorted by risk tier. (Side effects: `none`, recovery: `fix_code`, max retries: 0.)

**Fix.** Resolve the listed conflicts starting from Tier 1 (shared paths), or rerun with --materialize-conflicts on a clean trunk checkout.

<a id="port-sync-raced"></a>
### `PORT_SYNC_RACED` (exit 1)

**Meaning.** The target trunk ref moved concurrently before the compare-and-swap ref update completed. (Side effects: `none`, recovery: `retry_after_sync`, max retries: 2.)

**Fix.** Fetch the updated trunk ref and rerun gstack-port sync against the latest commit.

<a id="port-multi-merge-base"></a>
### `PORT_MULTI_MERGE_BASE` (exit 1)

**Meaning.** Criss-cross merge history produced multiple merge bases between trunk and base. (Side effects: `none`, recovery: `ask_human`, max retries: 0.)

**Fix.** Audit the listed merge-base commits manually and reconcile history before running automated sync.

<a id="port-parity-failed"></a>
### `PORT_PARITY_FAILED` (exit 1)

**Meaning.** Parity verification failed on one or more configured arms or test files. (Side effects: `none`, recovery: `fix_code`, max retries: 0.)

**Fix.** Inspect the redacted parity diff or test failure output, fix the divergence, and rerun verification.

<a id="port-audit-survivors"></a>
### `PORT_AUDIT_SURVIVORS` (exit 1)

**Meaning.** One or more reachable injected mutants survived the parity suite. (Side effects: `state_root_only`, recovery: `fix_code`, max retries: 0.)

**Fix.** Add parity assertions that catch each surviving mutant ID and rerun gstack-port audit.

<a id="port-gap-regression"></a>
### `PORT_GAP_REGRESSION` (exit 1)

**Meaning.** A base-branch change introduced new refused calls not covered by the checked-in baseline. (Side effects: `none`, recovery: `fix_code`, max retries: 0.)

**Fix.** Port the newly added call or update the baseline through the configured acceptance policy.

<a id="port-gap-baseline-weakened"></a>
### `PORT_GAP_BASELINE_WEAKENED` (exit 1)

**Meaning.** A change weakened the checked-in refused-call baseline by raising counts or adding unaccepted known-gap rows. (Side effects: `none`, recovery: `fix_code`, max retries: 0.)

**Fix.** Restore the baseline counts or port the call so the capability gap only ratchets down.

<a id="port-base-stale"></a>
### `PORT_BASE_STALE` (exit 1)

**Meaning.** The candidate or `--onto` commit is behind the live base branch beyond `limits.max_base_behind`. (Side effects: `none`, recovery: `retry_after_sync`, max retries: 1.)

**Fix.** Fetch and merge or rebase onto the latest base commit (`behind=0`), then rerun gstack-port.

<a id="port-slice-blob-revert"></a>
### `PORT_SLICE_BLOB_REVERT` (exit 1)

**Meaning.** A slice reverts a modified file to a superseded base blob, overwrites concurrent base edits from an unsynced trunk, or deletes a file changed on base. (Side effects: `none`, recovery: `fix_code`, max retries: 0.)

**Fix.** Recut the slice with `gstack-port cut` (3-way merge) against live base, or for an intentional revert add a `Port-Revert-Reason` trailer (and maintainer approval label in CI).

<a id="port-slice-unexplained-delete"></a>
### `PORT_SLICE_UNEXPLAINED_DELETE` (exit 1)

**Meaning.** A slice deletes, renames out of coverage, or replaces with a symlink a test or guard file without an exact-path `Port-Delete-Reason` commit trailer (or deletes an unlisted plan path). (Side effects: `none`, recovery: `fix_code`, max retries: 0.)

**Fix.** Restore the deleted test or guard file, or explain the exact repo-relative path in a `Port-Delete-Reason: <path> -- <reason>` commit trailer.

<a id="port-cut-conflict"></a>
### `PORT_CUT_CONFLICT` (exit 1)

**Meaning.** Tree-level 3-way integration of the slice onto live base produced merge conflicts. (Side effects: `none`, recovery: `fix_code`, max retries: 0.)

**Fix.** Sync trunk with live base via `gstack-port sync`, refresh the plan if needed, and rerun `gstack-port cut`.

<a id="port-cut-predecessor-unlanded"></a>
### `PORT_CUT_PREDECESSOR_UNLANDED` (exit 1)

**Meaning.** One or more prerequisite slices or earlier `file_parts` have not landed on the target base yet. (Side effects: `none`, recovery: `retry_after_sync`, max retries: 0.)

**Fix.** Land the listed predecessor slice(s) onto base first, or pass `--onto <predecessor-branch>` for a stacked local cut.

<a id="port-gap-baseline-stale"></a>
### `PORT_GAP_BASELINE_STALE` (exit 1)

**Meaning.** The checked-in refused-call baseline lists rows whose counts exceed the current codebase. (Side effects: `none`, recovery: `fix_code`, max retries: 0.)

**Fix.** Ratchet down the stale baseline rows to match the reduced refused-call counts.

<a id="port-usage"></a>
### `PORT_USAGE` (exit 2)

**Meaning.** Invalid CLI arguments, incompatible flags, or conflicting --base vs config.base_branch. (Side effects: `none`, recovery: `fix_input`, max retries: 0.)

**Fix.** Run gstack-port --help to check flags, or pass --override-base when intentionally targeting a different base ref.

<a id="port-command-unavailable"></a>
### `PORT_COMMAND_UNAVAILABLE` (exit 2)

**Meaning.** This gstack-port subcommand is not shipped in this release yet. (Side effects: `none`, recovery: `rerun_upgrade`, max retries: 0.)

**Fix.** Run gstack-port --help for the commands this release ships, or run /gstack-upgrade.

<a id="port-config-invalid"></a>
### `PORT_CONFIG_INVALID` (exit 2)

**Meaning.** .gstack/port.json or a referenced catalog failed strict schema validation. (Side effects: `none`, recovery: `fix_input`, max retries: 0.)

**Fix.** Fix the reported JSON pointer field or run gstack-port init-config --detect to generate a valid schema_version 1 config.

<a id="port-base-ref-missing"></a>
### `PORT_BASE_REF_MISSING` (exit 2)

**Meaning.** The required base or trunk git ref could not be resolved locally. (Side effects: `none`, recovery: `fix_input`, max retries: 1.)

**Fix.** Fetch the base and trunk branches (git fetch --no-tags origin <base> <trunk>) or pass --base <ref> explicitly.

<a id="port-shallow-clone"></a>
### `PORT_SHALLOW_CLONE` (exit 2)

**Meaning.** Repository is a shallow clone or partial clone with promisor remote and cannot prove merge-base or full history. (Side effects: `none`, recovery: `fix_input`, max retries: 1.)

**Fix.** Fetch complete history (git fetch --unshallow or actions/checkout with fetch-depth: 0) before rerunning.

<a id="port-git-too-old"></a>
### `PORT_GIT_TOO_OLD` (exit 2)

**Meaning.** Installed git version is older than required for off-checkout merge-tree operations. (Side effects: `none`, recovery: `fix_input`, max retries: 0.)

**Fix.** Upgrade git to 2.38 or newer on this machine and rerun gstack-port.

<a id="port-git-identity-missing"></a>
### `PORT_GIT_IDENTITY_MISSING` (exit 2)

**Meaning.** Git committer identity (GIT_COMMITTER_IDENT) is not configured for creating sync commits. (Side effects: `none`, recovery: `fix_input`, max retries: 0.)

**Fix.** Configure git user.name and user.email (or GIT_COMMITTER_NAME/GIT_COMMITTER_EMAIL) before rerunning sync.

<a id="port-dirty-worktree"></a>
### `PORT_DIRTY_WORKTREE` (exit 2)

**Meaning.** The checkout has uncommitted or untracked changes where a clean worktree is required. (Side effects: `none`, recovery: `fix_input`, max retries: 0.)

**Fix.** Commit, stash, or discard local changes before rerunning with --materialize-conflicts.

<a id="port-trunk-checked-out"></a>
### `PORT_TRUNK_CHECKED_OUT` (exit 2)

**Meaning.** Refused to update the trunk branch ref because it is currently checked out in a worktree. (Side effects: `none`, recovery: `fix_input`, max retries: 0.)

**Fix.** Fast-forward that checkout explicitly with git merge --ff-only <candidate_sha> or switch it off the trunk branch first.

<a id="port-unsafe-path"></a>
### `PORT_UNSAFE_PATH` (exit 2)

**Meaning.** A configured or requested path escapes the repository/state root or traverses a symlink. (Side effects: `none`, recovery: `fix_input`, max retries: 0.)

**Fix.** Use a repo-relative path without parent traversal or symlinks and rerun gstack-port.

<a id="port-unsafe-ci-event"></a>
### `PORT_UNSAFE_CI_EVENT` (exit 2)

**Meaning.** Refused to execute candidate-code adapter commands under an elevated CI event (pull_request_target or workflow_run). (Side effects: `none`, recovery: `fix_input`, max retries: 0.)

**Fix.** Move candidate-code runners (check-slice --run-parity, sync, audit) to an unprivileged pull_request job with read-only permissions.

<a id="port-untrusted-receipt"></a>
### `PORT_UNTRUSTED_RECEIPT` (exit 2)

**Meaning.** Refused a slice parity receipt that is tracked inside the candidate commit or fails tree OID binding. (Side effects: `none`, recovery: `fix_input`, max retries: 0.)

**Fix.** Generate receipts under $GSTACK_STATE_ROOT via check-slice --run-parity instead of committing receipts into the PR tree.

<a id="port-audit-resume-mismatch"></a>
### `PORT_AUDIT_RESUME_MISMATCH` (exit 2)

**Meaning.** The audit journal to resume does not match the current tree OID, config hash, catalog hash, or mutant ID set. (Side effects: `none`, recovery: `fix_input`, max retries: 0.)

**Fix.** Start a fresh gstack-port audit run without --resume, or pass --resume <run_id> matching the exact inputs.

<a id="port-tolerance-wildcard"></a>
### `PORT_TOLERANCE_WILDCARD` (exit 2)

**Meaning.** Parity tolerances may not use global wildcards or overlapping field rules. (Side effects: `none`, recovery: `fix_input`, max retries: 0.)

**Fix.** Scope each parity tolerance to an explicit case file and non-overlapping JSON field path.

<a id="port-commands-disabled"></a>
### `PORT_COMMANDS_DISABLED` (exit 3)

**Meaning.** Repository adapter commands are disabled by default and require explicit opt-in. (Side effects: `none`, recovery: `ask_human`, max retries: 0.)

**Fix.** Ask the user before rerunning with --allow-repo-commands after reviewing the exact argv tuple to execute.

<a id="port-sync-locked"></a>
### `PORT_SYNC_LOCKED` (exit 3)

**Meaning.** Another gstack-port sync process currently holds the per-trunk lock. (Side effects: `none`, recovery: `retry_after_lock`, max retries: 2.)

**Fix.** Wait for the active sync process to finish before rerunning gstack-port sync.

<a id="port-sync-push-rejected"></a>
### `PORT_SYNC_PUSH_REJECTED` (exit 3)

**Meaning.** Fast-forward push of the verified candidate commit to the remote trunk branch was rejected. (Side effects: `none`, recovery: `retry_after_sync`, max retries: 2.)

**Fix.** Fetch the remote trunk branch and rerun gstack-port sync so the candidate includes the latest remote commits.

<a id="port-adapter-failed"></a>
### `PORT_ADAPTER_FAILED` (exit 3)

**Meaning.** A configured adapter command (setup_cmd, build_cmd, deps_cmd, gap_cmd, or mutants_cmd) exited non-zero. (Side effects: `local_worktree_only`, recovery: `fix_code`, max retries: 1.)

**Fix.** Inspect the redacted adapter output, fix the command or environment prerequisite, and rerun.

<a id="port-adapter-timeout"></a>
### `PORT_ADAPTER_TIMEOUT` (exit 3)

**Meaning.** An adapter command exceeded its timeout and its process group was terminated. (Side effects: `local_worktree_only`, recovery: `fix_input`, max retries: 1.)

**Fix.** Optimize the adapter command or raise commands.timeout_ms in .gstack/port.json before rerunning.

<a id="port-audit-baseline-failed"></a>
### `PORT_AUDIT_BASELINE_FAILED` (exit 3)

**Meaning.** The unmodified baseline failed setup, build, or parity tests before any mutant was injected. (Side effects: `state_root_only`, recovery: `fix_code`, max retries: 0.)

**Fix.** Make the baseline parity suite pass on the reported arm and file before running gstack-port audit.

<a id="port-base-fetch-failed"></a>
### `PORT_BASE_FETCH_FAILED` (exit 3)

**Meaning.** Failed to fetch the configured remote base branch before evaluating or cutting a slice. (Side effects: `none`, recovery: `retry_after_sync`, max retries: 1.)

**Fix.** Verify remote connectivity and branch name, then rerun gstack-port (or pass `--no-fetch` locally when offline).

<a id="port-parity-harness-failed"></a>
### `PORT_PARITY_HARNESS_FAILED` (exit 3)

**Meaning.** The parity runner harness crashed or failed to emit a valid envelope before comparing product bytes. (Side effects: `none`, recovery: `fix_code`, max retries: 1.)

**Fix.** Repair the parity runner invocation or artifact directory setup and rerun.

<a id="port-audit-incomplete"></a>
### `PORT_AUDIT_INCOMPLETE` (exit 4)

**Meaning.** Mutation audit coverage is incomplete due to stale, unbuildable, timed-out, or zero reachable mutants. (Side effects: `state_root_only`, recovery: `fix_code`, max retries: 0.)

**Fix.** Update stale or unbuildable mutant definitions so every expected mutant ID cleanly executes and reconciles.

<a id="port-adapter-output-cap"></a>
### `PORT_ADAPTER_OUTPUT_CAP` (exit 4)

**Meaning.** Adapter stdout or stderr exceeded commands.max_output_bytes so output was terminated and withheld. (Side effects: `none`, recovery: `fix_input`, max retries: 0.)

**Fix.** Reduce adapter log verbosity or raise commands.max_output_bytes (or pass --max-output-bytes up to 128 MiB) and rerun.

<a id="port-slice-uncountable-source"></a>
### `PORT_SLICE_UNCOUNTABLE_SOURCE` (exit 4)

**Meaning.** A byte-binary file under port_paths or shared_paths cannot be line-counted for slice cap enforcement. (Side effects: `none`, recovery: `fix_input`, max retries: 0.)

**Fix.** Convert UTF-16/binary source to UTF-8 text or explicitly classify intentional binary assets under paths.fixture_globs or paths.binary_source_allow_globs.

<a id="port-internal"></a>
### `PORT_INTERNAL` (exit 70)

**Meaning.** Gstack-port encountered an unexpected internal error and wrote a redacted trace log under the state root. (Side effects: `state_root_only`, recovery: `inspect_trace`, max retries: 0.)

**Fix.** Inspect the redacted error trace locator printed to stderr and file a bug report if reproducible.

## Merge queue

The [optional read-only release skill](merge-queue.md) reports these codes on
stderr and in `--json`. No automatic retries and no writes.

### MQ-GH-MISSING

`MQ_GH_MISSING` (2): install GitHub CLI and check `gh --version`.

### MQ-GH-VERSION

`MQ_GH_VERSION` (2): upgrade `gh` to at least 2.50.0.

### MQ-GH-AUTH

`MQ_GH_AUTH` (2): check `gh auth status --hostname github.com` and the
actor's repository read access.

### MQ-HOST-UNSUPPORTED

`MQ_HOST_UNSUPPORTED` (2): use the host's own policy, checks, and queue for
advice. `bin/gstack-merge-queue` supports GitHub.com targets only.

### MQ-RATE-LIMIT

`MQ_RATE_LIMIT` (3): wait until the reported reset or check `gh api rate_limit`
if unknown, then refresh once.

### MQ-INCOMPLETE

`MQ_INCOMPLETE` (3): partial pages, missing evidence, unstable pins, or invalid
options. Verify the target, permissions, and supplied facts, then refresh.
Observed rows alone are not a complete list.

## Voice Preview Gate codes

These codes come from `bin/gstack-preview-gate` and `lib/voice-preview/preview-gate.ts`.

<a id="voice-preview-public-forbidden"></a>
### `VOICE_PREVIEW_PUBLIC_FORBIDDEN`
**Meaning.** Refused to stage or publish a voice preview with `access_mode: "public"`; voice previews require private access (HTTP 403, exit 3). **Fix.** Set `access_mode` to `private_only`, `org`, or `people` and retry.

<a id="voice-preview-revoked"></a>
### `VOICE_PREVIEW_REVOKED`
**Meaning.** The requested preview revision was revoked by a newer atomic cutover or manual teardown (HTTP 410, exit 1). **Fix.** Request a fresh one-time redeem link for the active revision; revocation immediately stops all further retrieval and cannot recall copies previously downloaded to a local device.

<a id="voice-preview-expired"></a>
### `VOICE_PREVIEW_EXPIRED`
**Meaning.** The preview revision or viewer session exceeded its TTL and is no longer served (HTTP 410, exit 1). **Fix.** Stage and confirm a new preview revision and mint a fresh one-time redeem link; expiry stops all further retrieval and cannot recall previously downloaded local copies.

<a id="voice-preview-token-used"></a>
### `VOICE_PREVIEW_TOKEN_USED`
**Meaning.** The one-time preview redeem token was already consumed and cannot be replayed (HTTP 410, exit 1). **Fix.** Use the existing authenticated session or mint a new one-time redeem token for the active revision.

<a id="voice-preview-token-expired"></a>
### `VOICE_PREVIEW_TOKEN_EXPIRED`
**Meaning.** The one-time preview redeem token is invalid, expired past its 5-minute redeem window, or bound to a different revision (HTTP 410, exit 1). **Fix.** Mint a fresh one-time redeem token for the current active revision and open it within 5 minutes.

<a id="voice-preview-cas-conflict"></a>
### `VOICE_PREVIEW_CAS_CONFLICT`
**Meaning.** Atomic compare-and-swap on `preview-state.json` failed because another writer changed the manifest concurrently (HTTP 409, exit 1). **Fix.** Inspect `gstack-preview-gate status --json`, run `reconcile` if needed, and retry against the current generation.

<a id="voice-preview-reconcile-needed"></a>
### `VOICE_PREVIEW_RECONCILE_NEEDED`
**Meaning.** An interrupted mid-cutover state or stale published port remains recorded in `preview-state.json` (HTTP 409, exit 3). **Fix.** Run `gstack-preview-gate reconcile` to unpublish superseded ports and restore a single active revision before continuing.

<a id="voice-preview-unavailable"></a>
### `VOICE_PREVIEW_UNAVAILABLE`
**Meaning.** The preview gateway state directory or loopback upstream app is unavailable or rejected by validation (HTTP 503, exit 3). **Fix.** Confirm the upstream app listens on loopback IPv4 (`127.0.0.1`) and check `gstack-preview-gate status --json`.

## Uninstall

### `gstack-uninstall: refusing to delete <folder>: <checkout> has uncommitted changes` (or `has commits no remote-tracking branch contains`, `registers the locked worktree <path>`)

`gstack-uninstall` checks every folder it is about to delete (each host's gstack install, global and project-local, the gstack-made Claude per-skill folders, and `~/.gstack`) before it removes anything. A git checkout inside one of them holds work that exists nowhere else, so the uninstall stopped with exit 2 and removed nothing. The variants `is a git checkout git cannot read`, `has a status git cannot read`, `has a history git cannot read` and `has worktrees git cannot list (gstack-uninstall needs git 2.36 or later)` mean git could not prove the checkout is safe to delete; for the last one, upgrade git to 2.36 or later.

Fix: commit and push that checkout's work, or move the checkout out of `<folder>`. Unlock a locked worktree with `git worktree unlock <path>` if you want it gone. Then re-run `gstack-uninstall`. Checkouts under the current repo's `.gstack-worktrees/` have their own check, which `--force-worktrees` relaxes; this one has no override. [docs/uninstall.md](uninstall.md#option-1-run-the-uninstall-script)

### `gstack-uninstall: refusing to delete <folder>: it holds <path>, which this uninstall keeps`

`<folder>` is a folder the uninstall would delete (a gstack install, or the current repo's `.gstack/` or `.gstack-worktrees/`), and `<path>` is state this run promised to keep: with `--keep-state`, `~/.gstack`, your state root, or the current repo's `.gstack/` or `.gstack-worktrees/`; without it, a state root selected by `GSTACK_STATE_ROOT`, `GSTACK_HOME`, `GSTACK_STATE_DIR` or `CLAUDE_PLUGIN_DATA`, in which case the line ends with `(selected by <VAR>)`. The usual causes are running `gstack-uninstall --keep-state` from inside the gstack checkout itself, or a state root relocated inside the repo's `.gstack/` or `.gstack-worktrees/`.

Fix: re-run with `--keep-state`, run `gstack-uninstall` from outside `<folder>` (for example `cd ~ && ~/.claude/skills/gstack/bin/gstack-uninstall --keep-state`), or move `<path>` out of `<folder>` first. [docs/uninstall.md](uninstall.md#option-1-run-the-uninstall-script)

---

## Moved crew and automation anchors

Crew, pre-gate, ship-queue, receipt, token-budget, unattended-artifact, and
field-wave troubleshooting sections moved to
[crew/docs/troubleshooting.md](../crew/docs/troubleshooting.md). These
compatibility anchors redirect older gstack installs and saved logs to the
matching section in the crew guide.

<!-- gstack:moved-crew-anchors:start -->
<a id="amendment-not-settleable"></a>[`amendment-not-settleable`](../crew/docs/troubleshooting.md#amendment-not-settleable) · <a id="amendment-unknown"></a>[`amendment-unknown`](../crew/docs/troubleshooting.md#amendment-unknown) · <a id="answer-by-required"></a>[`answer-by-required`](../crew/docs/troubleshooting.md#answer-by-required) · <a id="approval-citation-missing"></a>[`approval-citation-missing`](../crew/docs/troubleshooting.md#approval-citation-missing) · <a id="approval-class-found"></a>[`approval-class-found`](../crew/docs/troubleshooting.md#approval-class-found) · <a id="approval-classes-invalid"></a>[`approval-classes-invalid`](../crew/docs/troubleshooting.md#approval-classes-invalid)

<a id="approval-diff-unreadable"></a>[`approval-diff-unreadable`](../crew/docs/troubleshooting.md#approval-diff-unreadable) · <a id="approval-import-unanswered"></a>[`approval-import-unanswered`](../crew/docs/troubleshooting.md#approval-import-unanswered) · <a id="approval-record-invalid"></a>[`approval-record-invalid`](../crew/docs/troubleshooting.md#approval-record-invalid) · <a id="approval-record-no-branch"></a>[`approval-record-no-branch`](../crew/docs/troubleshooting.md#approval-record-no-branch) · <a id="approval-record-secret"></a>[`approval-record-secret`](../crew/docs/troubleshooting.md#approval-record-secret) · <a id="approval-record-unavailable"></a>[`approval-record-unavailable`](../crew/docs/troubleshooting.md#approval-record-unavailable)

<a id="approval-record-write-failed"></a>[`approval-record-write-failed`](../crew/docs/troubleshooting.md#approval-record-write-failed) · <a id="approval-ruling-run-open"></a>[`approval-ruling-run-open`](../crew/docs/troubleshooting.md#approval-ruling-run-open) · <a id="fix-not-proven"></a>[`fix-not-proven`](../crew/docs/troubleshooting.md#fix-not-proven) · <a id="approval-source-unavailable"></a>[`approval-source-unavailable`](../crew/docs/troubleshooting.md#approval-source-unavailable) · <a id="archive-gh-read-failed"></a>[`archive-gh-read-failed`](../crew/docs/troubleshooting.md#archive-gh-read-failed) · <a id="archive-policy-unreadable"></a>[`archive-policy-unreadable`](../crew/docs/troubleshooting.md#archive-policy-unreadable) · <a id="archive-pr-not-merged"></a>[`archive-pr-not-merged`](../crew/docs/troubleshooting.md#archive-pr-not-merged)

<a id="archive-pr-state-unknown"></a>[`archive-pr-state-unknown`](../crew/docs/troubleshooting.md#archive-pr-state-unknown) · <a id="archive-reads-stale"></a>[`archive-reads-stale`](../crew/docs/troubleshooting.md#archive-reads-stale) · <a id="archive-reads-unparsed"></a>[`archive-reads-unparsed`](../crew/docs/troubleshooting.md#archive-reads-unparsed) · <a id="archive-thread-mismatch"></a>[`archive-thread-mismatch`](../crew/docs/troubleshooting.md#archive-thread-mismatch) · <a id="arg-limit"></a>[`arg-limit`](../crew/docs/troubleshooting.md#arg-limit) · <a id="artifact-count-mismatch"></a>[`artifact-count-mismatch`](../crew/docs/troubleshooting.md#artifact-count-mismatch)

<a id="artifact-dangling-ref"></a>[`artifact-dangling-ref`](../crew/docs/troubleshooting.md#artifact-dangling-ref) · <a id="artifact-dependency-cycle"></a>[`artifact-dependency-cycle`](../crew/docs/troubleshooting.md#artifact-dependency-cycle) · <a id="artifact-duplicate-id"></a>[`artifact-duplicate-id`](../crew/docs/troubleshooting.md#artifact-duplicate-id) · <a id="artifact-gate-unsettled"></a>[`artifact-gate-unsettled`](../crew/docs/troubleshooting.md#artifact-gate-unsettled) · <a id="artifact-invalid-json"></a>[`artifact-invalid-json`](../crew/docs/troubleshooting.md#artifact-invalid-json)

<a id="artifact-journal-mismatch"></a>[`artifact-journal-mismatch`](../crew/docs/troubleshooting.md#artifact-journal-mismatch) · <a id="artifact-machine-path"></a>[`artifact-machine-path`](../crew/docs/troubleshooting.md#artifact-machine-path) · <a id="artifact-malformed-jsonl"></a>[`artifact-malformed-jsonl`](../crew/docs/troubleshooting.md#artifact-malformed-jsonl) · <a id="artifact-missing"></a>[`artifact-missing`](../crew/docs/troubleshooting.md#artifact-missing) · <a id="artifact-not-autoplan-run"></a>[`artifact-not-autoplan-run`](../crew/docs/troubleshooting.md#artifact-not-autoplan-run) · <a id="artifact-owner-words"></a>[`artifact-owner-words`](../crew/docs/troubleshooting.md#artifact-owner-words)

<a id="artifact-path-escape"></a>[`artifact-path-escape`](../crew/docs/troubleshooting.md#artifact-path-escape) · <a id="artifact-public-target-exists"></a>[`artifact-public-target-exists`](../crew/docs/troubleshooting.md#artifact-public-target-exists) · <a id="artifact-reviewer-missing"></a>[`artifact-reviewer-missing`](../crew/docs/troubleshooting.md#artifact-reviewer-missing) · <a id="artifact-run-interrupted"></a>[`artifact-run-interrupted`](../crew/docs/troubleshooting.md#artifact-run-interrupted) · <a id="artifact-schema"></a>[`artifact-schema`](../crew/docs/troubleshooting.md#artifact-schema) · <a id="artifact-stale"></a>[`artifact-stale`](../crew/docs/troubleshooting.md#artifact-stale)

<a id="artifact-unbound-id"></a>[`artifact-unbound-id`](../crew/docs/troubleshooting.md#artifact-unbound-id) · <a id="artifact-unsupported-version"></a>[`artifact-unsupported-version`](../crew/docs/troubleshooting.md#artifact-unsupported-version) · <a id="attempt-mismatch"></a>[`attempt-mismatch`](../crew/docs/troubleshooting.md#attempt-mismatch) · <a id="auq-substance-panel"></a>[`auq-substance-panel`](../crew/docs/troubleshooting.md#auq-substance-panel) · <a id="backstop-freeze-stands"></a>[`backstop-freeze-stands`](../crew/docs/troubleshooting.md#backstop-freeze-stands) · <a id="backstop-red-frozen"></a>[`backstop-red-frozen`](../crew/docs/troubleshooting.md#backstop-red-frozen)

<a id="banned-term-found"></a>[`banned-term-found`](../crew/docs/troubleshooting.md#banned-term-found) · <a id="banned-terms-invalid"></a>[`banned-terms-invalid`](../crew/docs/troubleshooting.md#banned-terms-invalid) · <a id="base-contains-head"></a>[`base-contains-head`](../crew/docs/troubleshooting.md#base-contains-head) · <a id="base-red-pause-expired"></a>[`base-red-pause-expired`](../crew/docs/troubleshooting.md#base-red-pause-expired) · <a id="base-red-repro-error"></a>[`base-red-repro-error`](../crew/docs/troubleshooting.md#base-red-repro-error) · <a id="base-red-unconfigured"></a>[`base-red-unconfigured`](../crew/docs/troubleshooting.md#base-red-unconfigured)

<a id="base-red-unnamed"></a>[`base-red-unnamed`](../crew/docs/troubleshooting.md#base-red-unnamed) · <a id="base-red-wait-timeout"></a>[`base-red-wait-timeout`](../crew/docs/troubleshooting.md#base-red-wait-timeout) · <a id="brief-input-missing"></a>[`brief-input-missing`](../crew/docs/troubleshooting.md#brief-input-missing) · <a id="budget-cap-reached"></a>[`budget-cap-reached`](../crew/docs/troubleshooting.md#budget-cap-reached) · <a id="budget-check-skipped"></a>[`budget-check-skipped`](../crew/docs/troubleshooting.md#budget-check-skipped) · <a id="budget-ledger-invalid"></a>[`budget-ledger-invalid`](../crew/docs/troubleshooting.md#budget-ledger-invalid)

<a id="budget-meter-unavailable"></a>[`budget-meter-unavailable`](../crew/docs/troubleshooting.md#budget-meter-unavailable) · <a id="budget-reading-missing"></a>[`budget-reading-missing`](../crew/docs/troubleshooting.md#budget-reading-missing) · <a id="budget-reading-rejected"></a>[`budget-reading-rejected`](../crew/docs/troubleshooting.md#budget-reading-rejected) · <a id="captain-brief-incomplete"></a>[`captain-brief-incomplete`](../crew/docs/troubleshooting.md#captain-brief-incomplete) · <a id="captain-brief-will-reopen"></a>[`captain-brief-will-reopen`](../crew/docs/troubleshooting.md#captain-brief-will-reopen) · <a id="cause-provider-stall"></a>[`cause-provider-stall`](../crew/docs/troubleshooting.md#cause-provider-stall)

<a id="ceo-only-after-init"></a>[`ceo-only-after-init`](../crew/docs/troubleshooting.md#ceo-only-after-init) · <a id="ceo-only-conflict"></a>[`ceo-only-conflict`](../crew/docs/troubleshooting.md#ceo-only-conflict) · <a id="ceo-only-no-gate"></a>[`ceo-only-no-gate`](../crew/docs/troubleshooting.md#ceo-only-no-gate) · <a id="changelog-duplicate-heading"></a>[`changelog-duplicate-heading`](../crew/docs/troubleshooting.md#changelog-duplicate-heading) · <a id="changelog-fragment-invalid"></a>[`changelog-fragment-invalid`](../crew/docs/troubleshooting.md#changelog-fragment-invalid) · <a id="changelog-section-missing"></a>[`changelog-section-missing`](../crew/docs/troubleshooting.md#changelog-section-missing)

<a id="changelog-top-mismatch"></a>[`changelog-top-mismatch`](../crew/docs/troubleshooting.md#changelog-top-mismatch) · <a id="checkpoint-invalid"></a>[`checkpoint-invalid`](../crew/docs/troubleshooting.md#checkpoint-invalid) · <a id="checkpoint-overlap"></a>[`checkpoint-overlap`](../crew/docs/troubleshooting.md#checkpoint-overlap) · <a id="checkpoint-target-exists"></a>[`checkpoint-target-exists`](../crew/docs/troubleshooting.md#checkpoint-target-exists) · <a id="choice-id-mismatch"></a>[`choice-id-mismatch`](../crew/docs/troubleshooting.md#choice-id-mismatch) · <a id="choice-page-leak"></a>[`choice-page-leak`](../crew/docs/troubleshooting.md#choice-page-leak)

<a id="ci-carry-rerun-malformed"></a>[`ci-carry-rerun-malformed`](../crew/docs/troubleshooting.md#ci-carry-rerun-malformed) · <a id="ci-carry-tree-log-unbound"></a>[`ci-carry-tree-log-unbound`](../crew/docs/troubleshooting.md#ci-carry-tree-log-unbound) · <a id="ci-superseded"></a>[`ci-superseded`](../crew/docs/troubleshooting.md#ci-superseded) · <a id="collect-same-family"></a>[`collect-same-family`](../crew/docs/troubleshooting.md#collect-same-family) · <a id="consensus-missing"></a>[`consensus-missing`](../crew/docs/troubleshooting.md#consensus-missing) · <a id="contributor-source-unavailable"></a>[`contributor-source-unavailable`](../crew/docs/troubleshooting.md#contributor-source-unavailable)

<a id="cost-unknown"></a>[`cost-unknown`](../crew/docs/troubleshooting.md#cost-unknown) · <a id="decision-trail-start-required"></a>[`decision-trail-start-required`](../crew/docs/troubleshooting.md#decision-trail-start-required) · <a id="detector-corpora-stale"></a>[`detector-corpora-stale`](../crew/docs/troubleshooting.md#detector-corpora-stale) · <a id="docs-audit-blocked"></a>[`docs-audit-blocked`](../crew/docs/troubleshooting.md#docs-audit-blocked) · <a id="docs-result-invalid"></a>[`docs-result-invalid`](../crew/docs/troubleshooting.md#docs-result-invalid) · <a id="docs-run-folder-missing"></a>[`docs-run-folder-missing`](../crew/docs/troubleshooting.md#docs-run-folder-missing)

<a id="draft-direction-unresolved"></a>[`draft-direction-unresolved`](../crew/docs/troubleshooting.md#draft-direction-unresolved) · <a id="eval-arm-duplicate"></a>[`eval-arm-duplicate`](../crew/docs/troubleshooting.md#eval-arm-duplicate) · <a id="eval-arms-unresolved"></a>[`eval-arms-unresolved`](../crew/docs/troubleshooting.md#eval-arms-unresolved) · <a id="eval-budget-exhausted"></a>[`eval-budget-exhausted`](../crew/docs/troubleshooting.md#eval-budget-exhausted) · <a id="eval-dry-run-failed"></a>[`eval-dry-run-failed`](../crew/docs/troubleshooting.md#eval-dry-run-failed) · <a id="eval-gate-over-cap"></a>[`eval-gate-over-cap`](../crew/docs/troubleshooting.md#eval-gate-over-cap)

<a id="eval-gate-unpriced"></a>[`eval-gate-unpriced`](../crew/docs/troubleshooting.md#eval-gate-unpriced) · <a id="eval-judge-unchecked"></a>[`eval-judge-unchecked`](../crew/docs/troubleshooting.md#eval-judge-unchecked) · <a id="eval-model-denied"></a>[`eval-model-denied`](../crew/docs/troubleshooting.md#eval-model-denied) · <a id="eval-model-generation-unresolved"></a>[`eval-model-generation-unresolved`](../crew/docs/troubleshooting.md#eval-model-generation-unresolved) · <a id="eval-model-old-generation"></a>[`eval-model-old-generation`](../crew/docs/troubleshooting.md#eval-model-old-generation) · <a id="eval-models-invalid"></a>[`eval-models-invalid`](../crew/docs/troubleshooting.md#eval-models-invalid)

<a id="eval-plan-stale"></a>[`eval-plan-stale`](../crew/docs/troubleshooting.md#eval-plan-stale) · <a id="eval-price-missing"></a>[`eval-price-missing`](../crew/docs/troubleshooting.md#eval-price-missing) · <a id="eval-quick-look-no-number"></a>[`eval-quick-look-no-number`](../crew/docs/troubleshooting.md#eval-quick-look-no-number) · <a id="eval-report-no-answer-only"></a>[`eval-report-no-answer-only`](../crew/docs/troubleshooting.md#eval-report-no-answer-only) · <a id="eval-report-no-gstack-row"></a>[`eval-report-no-gstack-row`](../crew/docs/troubleshooting.md#eval-report-no-gstack-row) · <a id="eval-report-third-model-unnamed"></a>[`eval-report-third-model-unnamed`](../crew/docs/troubleshooting.md#eval-report-third-model-unnamed)

<a id="eval-aa-failed"></a>[`eval-aa-failed`](../crew/docs/troubleshooting.md#eval-aa-failed) · <a id="eval-aa-inconclusive"></a>[`eval-aa-inconclusive`](../crew/docs/troubleshooting.md#eval-aa-inconclusive) · <a id="eval-grader-lock-invalid"></a>[`eval-grader-lock-invalid`](../crew/docs/troubleshooting.md#eval-grader-lock-invalid) · <a id="eval-grader-tampered"></a>[`eval-grader-tampered`](../crew/docs/troubleshooting.md#eval-grader-tampered) · <a id="eval-report-unplanted-zero"></a>[`eval-report-unplanted-zero`](../crew/docs/troubleshooting.md#eval-report-unplanted-zero) · <a id="eval-selftest-failed"></a>[`eval-selftest-failed`](../crew/docs/troubleshooting.md#eval-selftest-failed) · <a id="eval-selftest-inconclusive"></a>[`eval-selftest-inconclusive`](../crew/docs/troubleshooting.md#eval-selftest-inconclusive) · <a id="eval-stage0-unproven"></a>[`eval-stage0-unproven`](../crew/docs/troubleshooting.md#eval-stage0-unproven) · <a id="evidence-bundle-invalid"></a>[`evidence-bundle-invalid`](../crew/docs/troubleshooting.md#evidence-bundle-invalid) · <a id="evidence-identity-unknown"></a>[`evidence-identity-unknown`](../crew/docs/troubleshooting.md#evidence-identity-unknown) · <a id="evidence-too-large"></a>[`evidence-too-large`](../crew/docs/troubleshooting.md#evidence-too-large) · <a id="evidence-unverified"></a>[`evidence-unverified`](../crew/docs/troubleshooting.md#evidence-unverified)

<a id="execution-unknown"></a>[`execution-unknown`](../crew/docs/troubleshooting.md#execution-unknown) · <a id="failure-cause-newer"></a>[`failure-cause-newer`](../crew/docs/troubleshooting.md#failure-cause-newer) · <a id="fetch-rerun-blocked"></a>[`fetch-rerun-blocked`](../crew/docs/troubleshooting.md#fetch-rerun-blocked) · <a id="fetch-rerun-spent"></a>[`fetch-rerun-spent`](../crew/docs/troubleshooting.md#fetch-rerun-spent) · <a id="fetch-violation"></a>[`fetch-violation`](../crew/docs/troubleshooting.md#fetch-violation) · <a id="first-use-no-private-drive"></a>[`first-use-no-private-drive`](../crew/docs/troubleshooting.md#first-use-no-private-drive)

<a id="first-use-plan-unready"></a>[`first-use-plan-unready`](../crew/docs/troubleshooting.md#first-use-plan-unready) · <a id="first-use-play-spec-incomplete"></a>[`first-use-play-spec-incomplete`](../crew/docs/troubleshooting.md#first-use-play-spec-incomplete) · <a id="first-use-record-invalid"></a>[`first-use-record-invalid`](../crew/docs/troubleshooting.md#first-use-record-invalid) · <a id="first-use-refused"></a>[`first-use-refused`](../crew/docs/troubleshooting.md#first-use-refused) · <a id="first-use-same-family"></a>[`first-use-same-family`](../crew/docs/troubleshooting.md#first-use-same-family) · <a id="fix-check-open"></a>[`fix-check-open`](../crew/docs/troubleshooting.md#fix-check-open)

<a id="gate-ahead-attempt-invalid"></a>[`gate-ahead-attempt-invalid`](../crew/docs/troubleshooting.md#gate-ahead-attempt-invalid) · <a id="gate-finding-open-unattended"></a>[`gate-finding-open-unattended`](../crew/docs/troubleshooting.md#gate-finding-open-unattended) · <a id="gate-owner-reply-mismatch"></a>[`gate-owner-reply-mismatch`](../crew/docs/troubleshooting.md#gate-owner-reply-mismatch) · <a id="gate-rec-stale"></a>[`gate-rec-stale`](../crew/docs/troubleshooting.md#gate-rec-stale) · <a id="gate-reply-unparsed"></a>[`gate-reply-unparsed`](../crew/docs/troubleshooting.md#gate-reply-unparsed) · <a id="gate-reuse-not-eligible"></a>[`gate-reuse-not-eligible`](../crew/docs/troubleshooting.md#gate-reuse-not-eligible)

<a id="gate-rev-stale"></a>[`gate-rev-stale`](../crew/docs/troubleshooting.md#gate-rev-stale) · <a id="grant-spent"></a>[`grant-spent`](../crew/docs/troubleshooting.md#grant-spent) · <a id="grant-unknown"></a>[`grant-unknown`](../crew/docs/troubleshooting.md#grant-unknown) · <a id="gstack-version-changed"></a>[`gstack-version-changed`](../crew/docs/troubleshooting.md#gstack-version-changed)

<a id="handoff-pin-moved"></a>[`handoff-pin-moved`](../crew/docs/troubleshooting.md#handoff-pin-moved) · <a id="headroom-alarm"></a>[`headroom-alarm`](../crew/docs/troubleshooting.md#headroom-alarm) · <a id="history-policy-violation"></a>[`history-policy-violation`](../crew/docs/troubleshooting.md#history-policy-violation) · <a id="history-read-failed"></a>[`history-read-failed`](../crew/docs/troubleshooting.md#history-read-failed) · <a id="issue-links-missing"></a>[`issue-links-missing`](../crew/docs/troubleshooting.md#issue-links-missing) · <a id="issue-lookup-failed"></a>[`issue-lookup-failed`](../crew/docs/troubleshooting.md#issue-lookup-failed)

<a id="issue-unreadable"></a>[`issue-unreadable`](../crew/docs/troubleshooting.md#issue-unreadable) · <a id="lane-conflict"></a>[`lane-conflict`](../crew/docs/troubleshooting.md#lane-conflict) · <a id="lane-ref-unavailable"></a>[`lane-ref-unavailable`](../crew/docs/troubleshooting.md#lane-ref-unavailable) · <a id="meter-scope-parent"></a>[`meter-scope-parent`](../crew/docs/troubleshooting.md#meter-scope-parent) · <a id="migration-collision"></a>[`migration-collision`](../crew/docs/troubleshooting.md#migration-collision) · <a id="model-family-conflict"></a>[`model-family-conflict`](../crew/docs/troubleshooting.md#model-family-conflict)

<a id="office-hours-probe-refused"></a>[`office-hours-probe-refused`](../crew/docs/troubleshooting.md#office-hours-probe-refused) · <a id="outside-runner-unavailable"></a>[`outside-runner-unavailable`](../crew/docs/troubleshooting.md#outside-runner-unavailable) · <a id="outside-voice-record-withheld"></a>[`outside-voice-record-withheld`](../crew/docs/troubleshooting.md#outside-voice-record-withheld) · <a id="overlay-wrong-answer"></a>[`overlay-wrong-answer`](../crew/docs/troubleshooting.md#overlay-wrong-answer) · <a id="owner-reply-required"></a>[`owner-reply-required`](../crew/docs/troubleshooting.md#owner-reply-required) · <a id="paid-case-several-owners"></a>[`paid-case-several-owners`](../crew/docs/troubleshooting.md#paid-case-several-owners) · <a id="pass-rates-unknown-flag"></a>[`pass-rates-unknown-flag`](../crew/docs/troubleshooting.md#pass-rates-unknown-flag) · <a id="phase-not-awaiting"></a>[`phase-not-awaiting`](../crew/docs/troubleshooting.md#phase-not-awaiting) · <a id="plan-amend-pending"></a>[`plan-amend-pending`](../crew/docs/troubleshooting.md#plan-amend-pending)

<a id="plan-disclosures-missing"></a>[`plan-disclosures-missing`](../crew/docs/troubleshooting.md#plan-disclosures-missing) · <a id="plan-exempt-unknown"></a>[`plan-exempt-unknown`](../crew/docs/troubleshooting.md#plan-exempt-unknown) · <a id="plan-not-approved"></a>[`plan-not-approved`](../crew/docs/troubleshooting.md#plan-not-approved) · <a id="plan-record-missing"></a>[`plan-record-missing`](../crew/docs/troubleshooting.md#plan-record-missing) · <a id="plan-sections-invalid"></a>[`plan-sections-invalid`](../crew/docs/troubleshooting.md#plan-sections-invalid) · <a id="plan-store-unavailable"></a>[`plan-store-unavailable`](../crew/docs/troubleshooting.md#plan-store-unavailable) · <a id="plan-unresolved"></a>[`plan-unresolved`](../crew/docs/troubleshooting.md#plan-unresolved)

<a id="policy-containment"></a>[`policy-containment`](../crew/docs/troubleshooting.md#policy-containment) · <a id="policy-exists"></a>[`policy-exists`](../crew/docs/troubleshooting.md#policy-exists) · <a id="policy-floor-above-stable"></a>[`policy-floor-above-stable`](../crew/docs/troubleshooting.md#policy-floor-above-stable) · <a id="policy-gstack-too-old"></a>[`policy-gstack-too-old`](../crew/docs/troubleshooting.md#policy-gstack-too-old) · <a id="policy-invalid"></a>[`policy-invalid`](../crew/docs/troubleshooting.md#policy-invalid) · <a id="policy-source-unavailable"></a>[`policy-source-unavailable`](../crew/docs/troubleshooting.md#policy-source-unavailable)

<a id="review-stopped"></a>[`review-stopped`](../crew/docs/troubleshooting.md#review-stopped) · <a id="pr-shots-identical"></a>[`pr-shots-identical`](../crew/docs/troubleshooting.md#pr-shots-identical) · <a id="pr-shots-input-not-found"></a>[`pr-shots-input-not-found`](../crew/docs/troubleshooting.md#pr-shots-input-not-found) · <a id="pr-shots-input-refused"></a>[`pr-shots-input-refused`](../crew/docs/troubleshooting.md#pr-shots-input-refused) · <a id="pr-shots-render-failed"></a>[`pr-shots-render-failed`](../crew/docs/troubleshooting.md#pr-shots-render-failed) · <a id="pregate-config-invalid"></a>[`pregate-config-invalid`](../crew/docs/troubleshooting.md#pregate-config-invalid)

<a id="pregate-environment"></a>[`pregate-environment`](../crew/docs/troubleshooting.md#pregate-environment) · <a id="pregate-gstack-too-old"></a>[`pregate-gstack-too-old`](../crew/docs/troubleshooting.md#pregate-gstack-too-old) · <a id="pregate-guard-failed"></a>[`pregate-guard-failed`](../crew/docs/troubleshooting.md#pregate-guard-failed) · <a id="pregate-head-policy-loosens"></a>[`pregate-head-policy-loosens`](../crew/docs/troubleshooting.md#pregate-head-policy-loosens) · <a id="pregate-incomplete"></a>[`pregate-incomplete`](../crew/docs/troubleshooting.md#pregate-incomplete) · <a id="pregate-lane-failed"></a>[`pregate-lane-failed`](../crew/docs/troubleshooting.md#pregate-lane-failed)

<a id="pregate-literals"></a>[`pregate-literals`](../crew/docs/troubleshooting.md#pregate-literals) · <a id="pregate-no-lane"></a>[`pregate-no-lane`](../crew/docs/troubleshooting.md#pregate-no-lane) · <a id="pregate-no-lane-own-policy"></a>[`pregate-no-lane-own-policy`](../crew/docs/troubleshooting.md#pregate-no-lane-own-policy) · <a id="pregate-no-policy"></a>[`pregate-no-policy`](../crew/docs/troubleshooting.md#pregate-no-policy) · <a id="pregate-pin-refused"></a>[`pregate-pin-refused`](../crew/docs/troubleshooting.md#pregate-pin-refused) · <a id="pregate-receipt-invalid"></a>[`pregate-receipt-invalid`](../crew/docs/troubleshooting.md#pregate-receipt-invalid)

<a id="pregate-remote-uncleared"></a>[`pregate-remote-uncleared`](../crew/docs/troubleshooting.md#pregate-remote-uncleared) · <a id="pregate-secrets"></a>[`pregate-secrets`](../crew/docs/troubleshooting.md#pregate-secrets) · <a id="pregate-stale"></a>[`pregate-stale`](../crew/docs/troubleshooting.md#pregate-stale) · <a id="pregate-stalled"></a>[`pregate-stalled`](../crew/docs/troubleshooting.md#pregate-stalled) · <a id="pregate-strays"></a>[`pregate-strays`](../crew/docs/troubleshooting.md#pregate-strays) · <a id="pregate-time-limit-hit"></a>[`pregate-time-limit-hit`](../crew/docs/troubleshooting.md#pregate-time-limit-hit)

<a id="pregate-diff-guard"></a>[`pregate-diff-guard`](../crew/docs/troubleshooting.md#pregate-diff-guard) · <a id="pregate-timing-assertion"></a>[`pregate-timing-assertion`](../crew/docs/troubleshooting.md#pregate-timing-assertion) · <a id="prereg-diagnostic-untested"></a>[`prereg-diagnostic-untested`](../crew/docs/troubleshooting.md#prereg-diagnostic-untested) · <a id="prereg-incomplete"></a>[`prereg-incomplete`](../crew/docs/troubleshooting.md#prereg-incomplete) · <a id="prereg-no-gstack-arm"></a>[`prereg-no-gstack-arm`](../crew/docs/troubleshooting.md#prereg-no-gstack-arm) · <a id="preregistration-not-ancestor"></a>[`preregistration-not-ancestor`](../crew/docs/troubleshooting.md#preregistration-not-ancestor) · <a id="push-git-failed"></a>[`push-git-failed`](../crew/docs/troubleshooting.md#push-git-failed)

<a id="push-refused"></a>[`push-refused`](../crew/docs/troubleshooting.md#push-refused) · <a id="push-rejected"></a>[`push-rejected`](../crew/docs/troubleshooting.md#push-rejected) · <a id="queue-base-red-no-train"></a>[`queue-base-red-no-train`](../crew/docs/troubleshooting.md#queue-base-red-no-train) · <a id="queue-base-unfetched"></a>[`queue-base-unfetched`](../crew/docs/troubleshooting.md#queue-base-unfetched) · <a id="queue-gate-disposition"></a>[`queue-gate-disposition`](../crew/docs/troubleshooting.md#queue-gate-disposition) · <a id="queue-gate-missing"></a>[`queue-gate-missing`](../crew/docs/troubleshooting.md#queue-gate-missing)

<a id="queue-land-base-busy"></a>[`queue-land-base-busy`](../crew/docs/troubleshooting.md#queue-land-base-busy) · <a id="queue-land-checks"></a>[`queue-land-checks`](../crew/docs/troubleshooting.md#queue-land-checks) · <a id="queue-land-conflict"></a>[`queue-land-conflict`](../crew/docs/troubleshooting.md#queue-land-conflict) · <a id="queue-land-drift"></a>[`queue-land-drift`](../crew/docs/troubleshooting.md#queue-land-drift) · <a id="queue-land-locked"></a>[`queue-land-locked`](../crew/docs/troubleshooting.md#queue-land-locked) · <a id="queue-land-merged-checks"></a>[`queue-land-merged-checks`](../crew/docs/troubleshooting.md#queue-land-merged-checks)

<a id="queue-land-not-clean"></a>[`queue-land-not-clean`](../crew/docs/troubleshooting.md#queue-land-not-clean) · <a id="queue-land-pin-moved"></a>[`queue-land-pin-moved`](../crew/docs/troubleshooting.md#queue-land-pin-moved) · <a id="queue-land-stamped"></a>[`queue-land-stamped`](../crew/docs/troubleshooting.md#queue-land-stamped) · <a id="queue-land-unverified"></a>[`queue-land-unverified`](../crew/docs/troubleshooting.md#queue-land-unverified) · <a id="queue-not-ready"></a>[`queue-not-ready`](../crew/docs/troubleshooting.md#queue-not-ready) · <a id="queue-plan-mismatch"></a>[`queue-plan-mismatch`](../crew/docs/troubleshooting.md#queue-plan-mismatch)

<a id="queue-post-merge-red"></a>[`queue-post-merge-red`](../crew/docs/troubleshooting.md#queue-post-merge-red) · <a id="queue-proof-missing"></a>[`queue-proof-missing`](../crew/docs/troubleshooting.md#queue-proof-missing) · <a id="queue-ready-note-unpushed"></a>[`queue-ready-note-unpushed`](../crew/docs/troubleshooting.md#queue-ready-note-unpushed) · <a id="queue-receipt-base-mismatch"></a>[`queue-receipt-base-mismatch`](../crew/docs/troubleshooting.md#queue-receipt-base-mismatch) · <a id="queue-receipt-conditional"></a>[`queue-receipt-conditional`](../crew/docs/troubleshooting.md#queue-receipt-conditional) · <a id="queue-receipt-depth-raised"></a>[`queue-receipt-depth-raised`](../crew/docs/troubleshooting.md#queue-receipt-depth-raised)

<a id="queue-receipt-exception-invalid"></a>[`queue-receipt-exception-invalid`](../crew/docs/troubleshooting.md#queue-receipt-exception-invalid) · <a id="queue-receipt-missing"></a>[`queue-receipt-missing`](../crew/docs/troubleshooting.md#queue-receipt-missing) · <a id="queue-receipt-stale"></a>[`queue-receipt-stale`](../crew/docs/troubleshooting.md#queue-receipt-stale) · <a id="queue-receipt-targeted-missing"></a>[`queue-receipt-targeted-missing`](../crew/docs/troubleshooting.md#queue-receipt-targeted-missing) · <a id="queue-screen-not-run"></a>[`queue-screen-not-run`](../crew/docs/troubleshooting.md#queue-screen-not-run) · <a id="queue-screen-red"></a>[`queue-screen-red`](../crew/docs/troubleshooting.md#queue-screen-red)

<a id="queue-screen-stale-ref"></a>[`queue-screen-stale-ref`](../crew/docs/troubleshooting.md#queue-screen-stale-ref) · <a id="queue-stale"></a>[`queue-stale`](../crew/docs/troubleshooting.md#queue-stale) · <a id="queue-stamp-not-stamp-only"></a>[`queue-stamp-not-stamp-only`](../crew/docs/troubleshooting.md#queue-stamp-not-stamp-only) · <a id="queue-train-base-red"></a>[`queue-train-base-red`](../crew/docs/troubleshooting.md#queue-train-base-red) · <a id="queue-train-bisect-capped"></a>[`queue-train-bisect-capped`](../crew/docs/troubleshooting.md#queue-train-bisect-capped) · <a id="queue-train-conflict"></a>[`queue-train-conflict`](../crew/docs/troubleshooting.md#queue-train-conflict)

<a id="queue-train-dispatch-unknown"></a>[`queue-train-dispatch-unknown`](../crew/docs/troubleshooting.md#queue-train-dispatch-unknown) · <a id="queue-train-doctor-findings"></a>[`queue-train-doctor-findings`](../crew/docs/troubleshooting.md#queue-train-doctor-findings) · <a id="queue-train-free-red"></a>[`queue-train-free-red`](../crew/docs/troubleshooting.md#queue-train-free-red) · <a id="queue-train-frozen"></a>[`queue-train-frozen`](../crew/docs/troubleshooting.md#queue-train-frozen) · <a id="queue-train-incomplete"></a>[`queue-train-incomplete`](../crew/docs/troubleshooting.md#queue-train-incomplete) · <a id="queue-train-init-refused"></a>[`queue-train-init-refused`](../crew/docs/troubleshooting.md#queue-train-init-refused)

<a id="queue-train-land-method"></a>[`queue-train-land-method`](../crew/docs/troubleshooting.md#queue-train-land-method) · <a id="queue-train-moved"></a>[`queue-train-moved`](../crew/docs/troubleshooting.md#queue-train-moved) · <a id="queue-train-off"></a>[`queue-train-off`](../crew/docs/troubleshooting.md#queue-train-off) · <a id="queue-train-pending"></a>[`queue-train-pending`](../crew/docs/troubleshooting.md#queue-train-pending) · <a id="queue-train-prefix-invalid"></a>[`queue-train-prefix-invalid`](../crew/docs/troubleshooting.md#queue-train-prefix-invalid) · <a id="queue-train-rebuild-refused"></a>[`queue-train-rebuild-refused`](../crew/docs/troubleshooting.md#queue-train-rebuild-refused)

<a id="queue-train-red"></a>[`queue-train-red`](../crew/docs/troubleshooting.md#queue-train-red) · <a id="queue-train-red-on-main"></a>[`queue-train-red-on-main`](../crew/docs/troubleshooting.md#queue-train-red-on-main) · <a id="queue-train-spend-cap"></a>[`queue-train-spend-cap`](../crew/docs/troubleshooting.md#queue-train-spend-cap) · <a id="queue-train-stack-red"></a>[`queue-train-stack-red`](../crew/docs/troubleshooting.md#queue-train-stack-red) · <a id="queue-train-stale"></a>[`queue-train-stale`](../crew/docs/troubleshooting.md#queue-train-stale) · <a id="queue-train-stamp-mismatch"></a>[`queue-train-stamp-mismatch`](../crew/docs/troubleshooting.md#queue-train-stamp-mismatch)

<a id="queue-train-tree-mismatch"></a>[`queue-train-tree-mismatch`](../crew/docs/troubleshooting.md#queue-train-tree-mismatch) · <a id="queue-train-unattributed"></a>[`queue-train-unattributed`](../crew/docs/troubleshooting.md#queue-train-unattributed) · <a id="queue-train-unstamped"></a>[`queue-train-unstamped`](../crew/docs/troubleshooting.md#queue-train-unstamped) · <a id="queue-train-untrusted"></a>[`queue-train-untrusted`](../crew/docs/troubleshooting.md#queue-train-untrusted) · <a id="queue-train-waiting"></a>[`queue-train-waiting`](../crew/docs/troubleshooting.md#queue-train-waiting) · <a id="queue-verify-mismatch"></a>[`queue-verify-mismatch`](../crew/docs/troubleshooting.md#queue-verify-mismatch)

<a id="queue-wave-conflict"></a>[`queue-wave-conflict`](../crew/docs/troubleshooting.md#queue-wave-conflict) · <a id="queue-wave-dependent"></a>[`queue-wave-dependent`](../crew/docs/troubleshooting.md#queue-wave-dependent) · <a id="queue-wave-duplicate"></a>[`queue-wave-duplicate`](../crew/docs/troubleshooting.md#queue-wave-duplicate) · <a id="queue-wave-moved"></a>[`queue-wave-moved`](../crew/docs/troubleshooting.md#queue-wave-moved) · <a id="queue-wave-not-merged"></a>[`queue-wave-not-merged`](../crew/docs/troubleshooting.md#queue-wave-not-merged) · <a id="queue-wave-size"></a>[`queue-wave-size`](../crew/docs/troubleshooting.md#queue-wave-size)

<a id="queue-wave-unknown"></a>[`queue-wave-unknown`](../crew/docs/troubleshooting.md#queue-wave-unknown) · <a id="ready-screen-choice-required"></a>[`ready-screen-choice-required`](../crew/docs/troubleshooting.md#ready-screen-choice-required) · <a id="reality-receipt-missing"></a>[`reality-receipt-missing`](../crew/docs/troubleshooting.md#reality-receipt-missing) · <a id="reality-receipt-unresolved"></a>[`reality-receipt-unresolved`](../crew/docs/troubleshooting.md#reality-receipt-unresolved) · <a id="reality-row-missing"></a>[`reality-row-missing`](../crew/docs/troubleshooting.md#reality-row-missing) · <a id="receipt-abandoned-refused"></a>[`receipt-abandoned-refused`](../crew/docs/troubleshooting.md#receipt-abandoned-refused)

<a id="receipt-blocker-open"></a>[`receipt-blocker-open`](../crew/docs/troubleshooting.md#receipt-blocker-open) · <a id="receipt-carry-pregate-stale"></a>[`receipt-carry-pregate-stale`](../crew/docs/troubleshooting.md#receipt-carry-pregate-stale) · <a id="receipt-carry-product-changed"></a>[`receipt-carry-product-changed`](../crew/docs/troubleshooting.md#receipt-carry-product-changed) · <a id="receipt-carry-recheck"></a>[`receipt-carry-recheck`](../crew/docs/troubleshooting.md#receipt-carry-recheck) · <a id="receipt-carry-refused"></a>[`receipt-carry-refused`](../crew/docs/troubleshooting.md#receipt-carry-refused) · <a id="receipt-carry-scoped-review"></a>[`receipt-carry-scoped-review`](../crew/docs/troubleshooting.md#receipt-carry-scoped-review)

<a id="receipt-carry-tree-mismatch"></a>[`receipt-carry-tree-mismatch`](../crew/docs/troubleshooting.md#receipt-carry-tree-mismatch) · <a id="receipt-docs-audit-read"></a>[`receipt-docs-audit-read`](../crew/docs/troubleshooting.md#receipt-docs-audit-read) · <a id="receipt-git-too-old"></a>[`receipt-git-too-old`](../crew/docs/troubleshooting.md#receipt-git-too-old) · <a id="receipt-invalid"></a>[`receipt-invalid`](../crew/docs/troubleshooting.md#receipt-invalid) · <a id="receipt-missing"></a>[`receipt-missing`](../crew/docs/troubleshooting.md#receipt-missing) · <a id="receipt-prose-mismatch"></a>[`receipt-prose-mismatch`](../crew/docs/troubleshooting.md#receipt-prose-mismatch)

<a id="receipt-public-repo"></a>[`receipt-public-repo`](../crew/docs/troubleshooting.md#receipt-public-repo) · <a id="recover-api-unavailable"></a>[`recover-api-unavailable`](../crew/docs/troubleshooting.md#recover-api-unavailable) · <a id="recover-decrypt-failed"></a>[`recover-decrypt-failed`](../crew/docs/troubleshooting.md#recover-decrypt-failed) · <a id="recover-exists"></a>[`recover-exists`](../crew/docs/troubleshooting.md#recover-exists) · <a id="recover-gone"></a>[`recover-gone`](../crew/docs/troubleshooting.md#recover-gone) · <a id="regen-command-failed"></a>[`regen-command-failed`](../crew/docs/troubleshooting.md#regen-command-failed)

<a id="regen-containment"></a>[`regen-containment`](../crew/docs/troubleshooting.md#regen-containment) · <a id="regen-deps-missing"></a>[`regen-deps-missing`](../crew/docs/troubleshooting.md#regen-deps-missing) · <a id="regen-registry-invalid"></a>[`regen-registry-invalid`](../crew/docs/troubleshooting.md#regen-registry-invalid) · <a id="regen-stale"></a>[`regen-stale`](../crew/docs/troubleshooting.md#regen-stale) · <a id="release-stamp-empty"></a>[`release-stamp-empty`](../crew/docs/troubleshooting.md#release-stamp-empty) · <a id="release-stamp-invalid"></a>[`release-stamp-invalid`](../crew/docs/troubleshooting.md#release-stamp-invalid)

<a id="repo-commands-not-allowed"></a>[`repo-commands-not-allowed`](../crew/docs/troubleshooting.md#repo-commands-not-allowed) · <a id="restamp-conflict"></a>[`restamp-conflict`](../crew/docs/troubleshooting.md#restamp-conflict) · <a id="restamp-merge-conflict"></a>[`restamp-merge-conflict`](../crew/docs/troubleshooting.md#restamp-merge-conflict) · <a id="restamp-not-staged"></a>[`restamp-not-staged`](../crew/docs/troubleshooting.md#restamp-not-staged) · <a id="restamp-output-outside-allowed"></a>[`restamp-output-outside-allowed`](../crew/docs/troubleshooting.md#restamp-output-outside-allowed) · <a id="restamp-predecessor-moved"></a>[`restamp-predecessor-moved`](../crew/docs/troubleshooting.md#restamp-predecessor-moved)

<a id="restamp-release-tool-failed"></a>[`restamp-release-tool-failed`](../crew/docs/troubleshooting.md#restamp-release-tool-failed) · <a id="restamp-unstaged-edits"></a>[`restamp-unstaged-edits`](../crew/docs/troubleshooting.md#restamp-unstaged-edits) · <a id="restamp-version-source"></a>[`restamp-version-source`](../crew/docs/troubleshooting.md#restamp-version-source) · <a id="result-findings-missing"></a>[`result-findings-missing`](../crew/docs/troubleshooting.md#result-findings-missing) · <a id="result-receipt-missing"></a>[`result-receipt-missing`](../crew/docs/troubleshooting.md#result-receipt-missing) · <a id="review-diff-too-large"></a>[`review-diff-too-large`](../crew/docs/troubleshooting.md#review-diff-too-large)

<a id="review-diff-unreadable"></a>[`review-diff-unreadable`](../crew/docs/troubleshooting.md#review-diff-unreadable) · <a id="review-exclude-keep-too-large"></a>[`review-exclude-keep-too-large`](../crew/docs/troubleshooting.md#review-exclude-keep-too-large) · <a id="review-exclude-reference"></a>[`review-exclude-reference`](../crew/docs/troubleshooting.md#review-exclude-reference) · <a id="review-finish-token-missing"></a>[`review-finish-token-missing`](../crew/docs/troubleshooting.md#review-finish-token-missing) · <a id="review-hybrid-findings-refused"></a>[`review-hybrid-findings-refused`](../crew/docs/troubleshooting.md#review-hybrid-findings-refused) · <a id="review-loop-exception-invalid"></a>[`review-loop-exception-invalid`](../crew/docs/troubleshooting.md#review-loop-exception-invalid) · <a id="review-plan-stopped"></a>[`review-plan-stopped`](../crew/docs/troubleshooting.md#review-plan-stopped) · <a id="review-scope-input"></a>[`review-scope-input`](../crew/docs/troubleshooting.md#review-scope-input)

<a id="review-scope-ledger"></a>[`review-scope-ledger`](../crew/docs/troubleshooting.md#review-scope-ledger) · <a id="review-scope-range"></a>[`review-scope-range`](../crew/docs/troubleshooting.md#review-scope-range) · <a id="review-status-mismatch"></a>[`review-status-mismatch`](../crew/docs/troubleshooting.md#review-status-mismatch) · <a id="route-bounded-refused"></a>[`route-bounded-refused`](../crew/docs/troubleshooting.md#route-bounded-refused) · <a id="route-mechanical-refused"></a>[`route-mechanical-refused`](../crew/docs/troubleshooting.md#route-mechanical-refused) · <a id="route-sidecar-refused"></a>[`route-sidecar-refused`](../crew/docs/troubleshooting.md#route-sidecar-refused)

<a id="run-locked"></a>[`run-locked`](../crew/docs/troubleshooting.md#run-locked) · <a id="run-not-initialized"></a>[`run-not-initialized`](../crew/docs/troubleshooting.md#run-not-initialized) · <a id="sealed-output-refused"></a>[`sealed-output-refused`](../crew/docs/troubleshooting.md#sealed-output-refused) · <a id="security-finding-in-body"></a>[`security-finding-in-body`](../crew/docs/troubleshooting.md#security-finding-in-body) · <a id="shadow-before-answer"></a>[`shadow-before-answer`](../crew/docs/troubleshooting.md#shadow-before-answer) · <a id="ship-base-red-fixer"></a>[`ship-base-red-fixer`](../crew/docs/troubleshooting.md#ship-base-red-fixer)

<a id="ship-run-abandon-refused"></a>[`ship-run-abandon-refused`](../crew/docs/troubleshooting.md#ship-run-abandon-refused) · <a id="ship-run-record-unreadable"></a>[`ship-run-record-unreadable`](../crew/docs/troubleshooting.md#ship-run-record-unreadable) · <a id="sink-flush-failed"></a>[`sink-flush-failed`](../crew/docs/troubleshooting.md#sink-flush-failed) · <a id="spend-cap-exceeded"></a>[`spend-cap-exceeded`](../crew/docs/troubleshooting.md#spend-cap-exceeded) · <a id="stable-release-unknown"></a>[`stable-release-unknown`](../crew/docs/troubleshooting.md#stable-release-unknown) · <a id="state-matrix-incomplete"></a>[`state-matrix-incomplete`](../crew/docs/troubleshooting.md#state-matrix-incomplete)

<a id="stop-unbound"></a>[`stop-unbound`](../crew/docs/troubleshooting.md#stop-unbound) · <a id="tasks-supersede-refused"></a>[`tasks-supersede-refused`](../crew/docs/troubleshooting.md#tasks-supersede-refused) · <a id="ubi-attach-unknown"></a>[`ubi-attach-unknown`](../crew/docs/troubleshooting.md#ubi-attach-unknown) · <a id="ubi-create-unknown"></a>[`ubi-create-unknown`](../crew/docs/troubleshooting.md#ubi-create-unknown) · <a id="ubi-recovery-required"></a>[`ubi-recovery-required`](../crew/docs/troubleshooting.md#ubi-recovery-required) · <a id="ubi-recovery-unavailable"></a>[`ubi-recovery-unavailable`](../crew/docs/troubleshooting.md#ubi-recovery-unavailable)

<a id="ubi-sink-invalid"></a>[`ubi-sink-invalid`](../crew/docs/troubleshooting.md#ubi-sink-invalid) · <a id="vendored-absent-local"></a>[`vendored-absent-local`](../crew/docs/troubleshooting.md#vendored-absent-local) · <a id="vendored-absent-upstream"></a>[`vendored-absent-upstream`](../crew/docs/troubleshooting.md#vendored-absent-upstream) · <a id="vendored-fetch-failed"></a>[`vendored-fetch-failed`](../crew/docs/troubleshooting.md#vendored-fetch-failed) · <a id="vendored-manifest-invalid"></a>[`vendored-manifest-invalid`](../crew/docs/troubleshooting.md#vendored-manifest-invalid) · <a id="vendored-mismatch"></a>[`vendored-mismatch`](../crew/docs/troubleshooting.md#vendored-mismatch)

<a id="built-absent-inputs"></a>[`built-absent-inputs`](../crew/docs/troubleshooting.md#built-absent-inputs) · <a id="built-absent-local"></a>[`built-absent-local`](../crew/docs/troubleshooting.md#built-absent-local) · <a id="built-absent-rebuilt"></a>[`built-absent-rebuilt`](../crew/docs/troubleshooting.md#built-absent-rebuilt) · <a id="built-failed"></a>[`built-failed`](../crew/docs/troubleshooting.md#built-failed) · <a id="built-mismatch"></a>[`built-mismatch`](../crew/docs/troubleshooting.md#built-mismatch) · <a id="built-mode"></a>[`built-mode`](../crew/docs/troubleshooting.md#built-mode) · <a id="built-not-cached"></a>[`built-not-cached`](../crew/docs/troubleshooting.md#built-not-cached)

<a id="vendored-mode"></a>[`vendored-mode`](../crew/docs/troubleshooting.md#vendored-mode) · <a id="vendored-not-allowlisted"></a>[`vendored-not-allowlisted`](../crew/docs/troubleshooting.md#vendored-not-allowlisted) · <a id="vendored-unreachable"></a>[`vendored-unreachable`](../crew/docs/troubleshooting.md#vendored-unreachable) · <a id="wtree-unavailable"></a>[`wtree-unavailable`](../crew/docs/troubleshooting.md#wtree-unavailable)

<a id="review-records-missing"></a>[`review-records-missing`](../crew/docs/troubleshooting.md#review-records-missing) · <a id="receipt-review-incomplete"></a>[`receipt-review-incomplete`](../crew/docs/troubleshooting.md#receipt-review-incomplete) · <a id="stage-resume-stale-tree"></a>[`stage-resume-stale-tree`](../crew/docs/troubleshooting.md#stage-resume-stale-tree) · <a id="autoplan-internal"></a>[`autoplan-internal`](../crew/docs/troubleshooting.md#autoplan-internal) · <a id="crossfire-coverage-degraded"></a>[`crossfire-coverage-degraded`](../crew/docs/troubleshooting.md#crossfire-coverage-degraded) · <a id="crossfire-flag-invalid"></a>[`crossfire-flag-invalid`](../crew/docs/troubleshooting.md#crossfire-flag-invalid) · <a id="prior-art-check-failed"></a>[`prior-art-check-failed`](../crew/docs/troubleshooting.md#prior-art-check-failed)
<!-- gstack:moved-crew-anchors:end -->
