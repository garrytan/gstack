# Releases and update channels

gstack publishes tagged releases on the `stable` channel alongside continuous merges on `main`. New installs and team-mode installs follow `stable` by default; contributor checkouts and Capy crew machines follow `main`. For a short weekly digest of user-visible changes, see [docs/weekly/](weekly/).

> **Cutting or rolling back a release as a maintainer?** The automated release workflow, daily check, 72-hour floor, security/regression exceptions, weekly benchmark gate, dry runs, and rollback runbook live in [crew/docs/release-cut.md](../crew/docs/release-cut.md).

## Channels

| Channel | Follows | Who |
|---|---|---|
| `stable` | `refs/heads/stable`: the twice-weekly release (at most once per 72 hours), an important change's cut within about a day (24-hour floor), a forced cut when it is a week old, plus any security or regression cut off-cycle | new installs, team mode (`./setup --team`) |
| `main` | every merge to main | contributor checkouts, installs set up before stable became the default, Capy crew machines |

The config key is `update_channel` (`bin/gstack-config`):

```bash
gstack-config get update_channel          # auto (default) | stable | main
gstack-config set update_channel main     # a team install that wants every merge
gstack-config set update_channel stable   # a solo install that wants stable releases
gstack-config unset update_channel        # back to auto
```

Which channel an install gets:

- **A new install follows `stable`.** The first `./setup` on a machine (no
  `.last-setup-version` or `config.yaml` in the state root, and no legacy
  `~/.gstack/.last-setup-version` or `~/.gstack/config.yaml`) records `update_channel: stable` and prints
  `Update channel: stable (new install)` with the command that switches. When
  `GSTACK_UPDATE_CHANNEL` is set during that first setup, its value is
  recorded instead, and a Capy machine (`CAPY_MACHINE_CONFIG` or
  `~/.capy/system`) records `main`. The README's Claude Code
  and Codex commands clone the release. A clone of `main` starts at main's
  latest commit; since nothing moves a checkout backwards, it runs that build
  until the next cut passes it, then follows releases.
- **A contributor checkout follows `main`.** That first setup records nothing,
  so the key stays `auto`, when the checkout is a contributor's:
  `git config gstack.contributor true` (what `bin/dev-setup` writes) or
  `GSTACK_CONTRIBUTOR=1`, `CI` set, a directory that is not its own git
  repository, a detached HEAD, a branch other than origin's default or `stable`, no
  upstream branch, or commits the upstream does not have. Setup prints the
  reason.
- **A clone of `stable` alone follows `stable`.** `git clone --branch stable`
  with `--single-branch` or `--depth` brings no `main`, so `auto` means `stable`
  there. `gstack-config set update_channel main` still switches it. Versions up
  to 1.115.0.0 looked for `main` in such a clone and `/gstack-upgrade` stopped; run
  `gstack-config set update_channel stable` once, then upgrade.
- **An existing install keeps what it had.** Otherwise `auto` resolves to `stable` when
  `team_mode` is true and to `main` otherwise, so installs set up before this
  default keep following `main` (team installs keep `stable`) and nothing is
  switched under them. The updater never moves a checkout backwards, so an
  install that has lived at main's head and switched to stable would sit
  still until the next cut passes its version; switching is one command for
  anyone who wants it, never a silent change.
- **Capy crew machines follow `main`.** `bin/gstack-capy-session` sets
  `GSTACK_UPDATE_CHANNEL=main` for everything a session start runs (the
  self-upgrade, `./setup`, the installer) unless the variable already names a
  channel, so a fresh Capy machine records `main` and an existing one follows
  main whatever its own config says. `GSTACK_UPDATE_CHANNEL=stable` in the
  session's environment follows the release instead.

`GSTACK_UPDATE_CHANNEL=stable|main` overrides the key for one command. The resolution lives in one helper,
`bin/gstack-update-channel.sh`, used by:

- `bin/gstack-session-update`, the team-mode session-start hook: it fetches
  the channel ref and fast-forwards to it. Its log
  (`<state root>/analytics/session-update.log`) carries `CHANNEL stable target=<sha>`
  when it follows a release.
- `bin/gstack-update-check`, the "update available" line in every skill
  preamble: it reads `<channel>/VERSION` and compares with `refs/heads/<channel>`,
  so a stable install is not told every hour that main moved.
- `bin/gstack-upgrade` and `/gstack-upgrade`: they fast-forward to the channel
  ref (`UPSTREAM_REF=origin/stable` in the skill's output) and say which channel
  they followed.
- `capy/skill/gstack/scripts/install.sh`, the Capy skill's installer: from
  wrapper revision 5 a fresh clone or a floor upgrade follows `stable` only when
  `GSTACK_UPDATE_CHANNEL=stable` and `stable` meets the support floor, and
  follows main otherwise (revision 4 also followed the machine's own channel).
  `--revision` still pins an exact commit.

Two edge cases are handled on purpose:

- **Before the first release exists** origin has no `stable`. Every caller then
  follows main and says so (`CHANNEL_FALLBACK stable->main` in the hook log,
  `channel stable has no release on origin yet` from `gstack-upgrade`).
- **An install already past the release** (it followed main until now, or a
  hotfix was cut below it) stays where it is until stable passes it. The
  updater never moves a checkout backwards. A depth-1 clone cannot see that an
  older release is its ancestor, so the VERSIONs decide: main stamps a higher
  version at every merge (under `merge: direct`, at every release PR) and stable is
  always a main commit.

<a id="release-tag"></a>
**Only a release reaches a stable install.** Before an install moves to
`stable`, gstack asks origin whether a release tag (`v<version>`) points at
exactly that commit. If none does, someone pushed there by mistake or a release
is half finished: the install stays where it is, says so in one sentence, and
looks again at its next check. A tag that exists only on your machine does not
count, and if origin cannot be read nothing moves either. The `main` channel has
no such check. If your installs update from your own copy of gstack, copy the
release tags along with the branch (`git push <your copy> stable --tags`), or
they stay where they are.

The local branch stays what it was, `main` unless you cloned `stable`. A stable
install is a checkout of main's history parked at the last released commit, which is why fast-forward-only
still holds and nothing about version stamping changed.

## Upgrading

- **Claude Code:** run `/gstack-upgrade` in any session (or set `auto_upgrade: true` in `~/.gstack/config.yaml` via `gstack-config set auto_upgrade true`).
- **Codex, Cursor, OpenCode, and other hosts:** find your checkout path in the `source` column of `./setup --status`, then pull and re-run setup for your host:

```bash
cd <source> && git pull --ff-only && ./setup --host <host>
```

Both paths fast-forward to your configured channel ref (`origin/stable` or `origin/main`) and print which channel they followed. The updater never moves a checkout backwards.

## Release cadence and weekly highlights

- **Regular cuts:** `stable` updates on Monday and Thursday (at most once every 72 hours) from the newest green, gated commit on `main`.
- **Urgent fixes:** important bug fixes can promote within about 24 hours, and verified security or regression fixes can cut off-cycle.
- **Release notes and weekly digests:** every release creates an annotated `v<VERSION>` tag and a GitHub Release listing one plain-English line per change with its PR link. For a quick weekly summary of the biggest user-visible changes, read [docs/weekly/](weekly/).

## For maintainers

<a id="weekly-benchmark"></a><a id="release-notes"></a>
The release-cut runbook — including [what a release is](../crew/docs/release-cut.md#what-a-release-is), [release notes](../crew/docs/release-cut.md#release-notes), [the daily check](../crew/docs/release-cut.md#the-daily-check), [the 72-hour floor](../crew/docs/release-cut.md#the-72-hour-floor), [security](../crew/docs/release-cut.md#security-releases) and [regression](../crew/docs/release-cut.md#regression-releases) cuts, [weekly benchmark](../crew/docs/release-cut.md#weekly-benchmark) holding, [manual hotfix cuts](../crew/docs/release-cut.md#cutting-a-release-by-hand-hotfixes), [dry runs](../crew/docs/release-cut.md#dry-runs), [rolling stable back](../crew/docs/release-cut.md#rolling-stable-back), and [outcome codes](../crew/docs/release-cut.md#outcomes) — lives in [crew/docs/release-cut.md](../crew/docs/release-cut.md).
