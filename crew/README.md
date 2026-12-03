# gstack on Capy

This folder holds the crew orchestration tools: the Captain skills and release
automation that load only on Capy machines, plus `crew/bin/gstack-crew`, a
local git-worktree controller that also runs directly on any developer machine
without Capy ([docs/captain-without-capy.md](../docs/captain-without-capy.md)).
`./setup` registers `/captain` only on Capy; elsewhere gstack works as usual and
`crew/bin/gstack-crew` can be invoked directly.

## What Capy users get on top of gstack

- **Captains.** `/captain` runs many agent threads from one controller: lanes
  send a READY block and never merge, the controller keeps the digest, relays
  approvals in a fixed shape and runs a daily flaky-test pass
  ([docs/captain.md](docs/captain.md)).
- **A merge queue.** `gstack-ship-queue` lands verified pull requests alone or
  in trains, checks the exact head before it merges, and stamps the version
  only at release time.
- **Receipts.** `/gstack-ship` leaves a receipt for the head it checked, so the
  controller can tell that a pull request was reviewed and tested at the commit
  it merges.
- **Budgets.** `/gstack-ship` and `/autoplan` meter their own spend against the cap a
  brief sets, and stop or hand off before they cross it
  ([docs/ship-budget.md](../docs/ship-budget.md)).

How the whole factory fits together: [capy/README.md](../capy/README.md).

## How it is loaded

A Capy machine is one where `CAPY_MACHINE_CONFIG` is set (cloud machines) or
`~/.capy` exists (cloud machines and paired devices, such as a Mac running
Capy). Any `~/.capy` counts, so when it is unclear the crew skills install
rather than a Capy user losing `/captain`. `gstack_on_capy` in
`bin/gstack-install-registry.sh` is that test, and
`GSTACK_CREW_SKILLS` there lists the crew skills. On a Capy machine setup and
`gstack-relink` register them like any other skill; elsewhere they get no entry
on any host, and an entry an earlier install made is removed.

On Capy the session launch file (`bin/gstack-capy-install`) also puts
`crew/bin/` on PATH, so the crew commands keep their bare names there. Public
CI runs `crew/test/` with the rest of the free suite.

## What is here

| Path | What it holds |
|---|---|
| `bin/` | `gstack-crew` (local git-worktree controller for Claude Code and Codex CLI without Capy; see [docs/captain-without-capy.md](../docs/captain-without-capy.md)), `gstack-release-gate` (the paid gate on main every 8 hours), and `gstack-coauthor-trailers` (credit for contributor lines a rewrite carries over) |
| `lib/` | local worktree controller modules (`crew-local-types`, `crew-local-policy`, `crew-local-spend`, `crew-local-state`, `crew-local-worktree`, `crew-local-supervise`, `crew-local-runner`), merge trains and waves (`ship-queue-train*`, `ship-queue-wave`, the land lock, screens, rechecks), the release gate, version-gate trains and lane ownership |
| `scripts/` | the release cut and its daily check (`release-cut`, `release-cadence`), and the paid-eval CI steps only our crews run (train gate and backstop, gate cost, gate reuse, receipt recovery, census arms, judge calibration configs) |
| `test/` | their tests |
| `docs/` | the manuals: [running a Captain crew](docs/captain.md), [the recommended harness](docs/recommended-harness.md), [crew troubleshooting](docs/troubleshooting.md), and the [release-cut runbook](docs/release-cut.md) |

The crew tooling moves here in stages. Code that no public skill calls comes
first; the steps `/gstack-ship`, `/review` and `/autoplan` take only for crews move
after they call it through one switch. Some crew tools stay outside `crew/` for
now because public code still calls them: `/captain`'s own folder (the skill
generator reads top-level folders), `gstack-ship-queue`, receipts, the
pre-gate, spend caps and approvals.
