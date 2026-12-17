# Module loadouts

gstack can render a smaller or larger set of its instructions for a given model. Each toggleable piece is a **module** with an id. A **loadout** is a named set of modules, and `modules/loadouts.json` maps each model **rung** to a loadout. Every rung defaults to `lean`, which pulls the 23 KB shared preamble off the hot path into a compact startup stub (<= 1,400 bytes / ~350–360 estimated tokens on Claude; <= 1,800 bytes on fresh-shell external hosts including the runtime-root prelude; Gemini CLI also appends its Gemini model overlay, <= 3,000 bytes) pointing to `references/preamble-full.md` on demand.

Every model rung, and any model gstack is not told about, defaults to `lean` (`models` in `modules/loadouts.json` is `{}` by default). The `lite` and legacy 23 KB `full` hot-path preambles stay available as explicit opt-ins via `./setup --loadout lite`, `./setup --loadout full`, or `bin/gstack-modules render --loadout <name>`. `bin/gstack-modules render` also produces any loadout as a byte-exact tree with a lock file for evals.

## Terms

| Term | Meaning |
|---|---|
| Module | One of four kinds. `skill:<dir>` is a whole skill. `section:<skill>/<id>` is one entry of `<skill>/sections/manifest.json`. `overlay:<name>` is one `model-overlays/<name>.md`; excluding a base overlay also removes the base's text from every overlay that inherits it; the inheriting overlay's own text stays. `preamble:<id>` is one piece of the shared preamble (`PREAMBLE_PIECES` in `scripts/resolvers/preamble.ts`). |
| Pinned | A module no loadout can remove where `full` renders it: the start command, plan-mode rules, the question format, completion status, the Claims Need Evidence rule, the Ground Rules (never print a whole environment, git config or process table; wait on CI with one call; ask each question once; check every handed-over file for placeholders), the unattended profile, /gstack-ship's review army and adversarial pass, the router and `/gstack-upgrade`. A skill's `preamble-tier` still applies, so a tier-1 skill has no question-format section in any loadout. |
| Rung | How much scaffolding a model gets: `frontier`, `strong`, `mid`, `light`, or `unknown`. Model ids are matched after lowercasing and stripping a `provider/` prefix (`anthropic/claude-haiku-5-5` is `mid`; `particle/particle-1` and `particle-1` are `light`, paired with the compact inline `model-overlays/particle.md` overlay). Rungs are separate from the frontier/smart tiers in `lib/model-catalog.ts`, which choose which model runs a role. |
| Loadout | `{ base, exclude, include, preamble_tier_max, preamble_mode, note }`. `lean` (default, `preamble_mode: "lean"`) and `full` (opt-in, `preamble_mode: "full"`) are always present. An unknown model gets `default.unknown`, which is `lean`. |
| Model map | `models` in `modules/loadouts.json`: an exact model id to a loadout, checked before rungs. The id also matches its dated snapshot (`-YYYYMMDD`) and `-latest`, never a point release or any other suffix (`claude-opus-5-5` matches `claude-opus-5-5-20261101`, not `claude-opus-5-50` or `claude-opus-5-5-1`). |

## Commands

```bash
bin/gstack-modules list [--json] [--pinned]   # every module id, kind, source, pin, source bytes and sha256
bin/gstack-modules validate                   # check modules/loadouts.json against the catalog
bin/gstack-modules render --host claude --loadout full --out-dir ~/arms/control
bin/gstack-modules render --host claude \
  --modules 'full,-section:office-hours/second-opinion,-section:office-hours/visual-design' \
  --out-dir ~/arms/oh-lean
bin/gstack-modules resolve --model claude-opus-5-5   # the loadout an install would serve, and why
bin/gstack-modules install --full-root "$HOME/.claude/skills" --model claude-opus-5-5   # publish it and print SKILL_ROOT
```

`render` writes the whole host tree into a staging directory beside `--out-dir`. It checks that no rendered file still points at an excluded module, writes `loadout.lock.json` last (loadout name or `adhoc`, the normalized spec and its sha256, host, model, every excluded id, and the sha256 and byte count of every file), then swaps the result into place. A failure leaves an earlier render at `--out-dir` untouched. Claude section links name `--out-dir`, so point the eval harness at that directory. Pass the same `--model`, `--install-root` and `--plan-mode` the install under test uses, so the arms differ only by the modules. Codex renders default to the host's generic `gpt` overlay, while `./setup` uses the Astra overlay (`gpt-6-astra`, which every GPT-6 Astra release maps to). `--bind-model <id> --full-root <abs>` (both or neither, on a loadout that excludes something) bakes the start lines an install for that model serves ([below](#the-start-line-carries-the-model)).

`bun run gen:skill-docs --loadout <name> --out-dir <dir>` and `--modules <spec> --out-dir <dir>` apply the same filter to a generation run without the staging, dangling-reference check or lock file; a non-default loadout (such as `full`, `lite`, or any selection with exclusions) without `--out-dir` (or with `--out-dir` pointing at the checkout root) is refused with `MODULE_SPEC_INVALID`, because the committed tree is always the default `lean` render (pass an external `--out-dir` directory). A non-default render adds `<!-- loadout: <name> -->` to each SKILL.md header.

## Building an eval arm

1. Render the control with `--loadout full` and each arm with `--modules full,-<id>,…`. Every refusal names its code and fix ([troubleshooting](troubleshooting.md#module-loadouts-gstack-modules)).
2. Preregister the lock files' `spec_sha256` and per-file sha256 values with the eval.
3. Excluding a section removes its STOP pointer, its Section-index row and its file. The step becomes `> Not loaded in the <loadout> loadout: skip <trigger>. Do not offer it, and treat it as not run.` Skeleton text that belongs to the section, such as office-hours' Phase 3.5 offer, sits inside `{{IF_SECTION:<id>}}…{{/IF_SECTION}}` in the template and goes with it.
4. The autoplan runner (`gstack-autoplan`) reads review methodology from the source tree, not from a rendered loadout, so autoplan-runner arms always measure `full` methodology.

## Opt-in `lite` and `full` loadouts

`lean` is the default for every model rung (frontier, strong, mid, light, unknown) and replaces the 23 KB eager preamble (`references/preamble.md` on Claude, `sections/preamble.md` on external hosts) with a lean hot-path stub (<= 1,400 bytes on Claude, <= 1,800 bytes on fresh-shell external hosts, <= 3,000 bytes on Gemini CLI with its model overlay; token counts are estimates) pointing to `references/preamble-full.md` on demand.

`lite` is an opt-in middle loadout (`./setup --loadout lite`): `full` minus ten coaching pieces of the shared preamble (voice, writing style, completeness, confusion, context health, question tuning, search before building, repo mode, brain health and context recovery), keeping the full inline sections for Ground Rules, Claims Need Evidence, upgrade check and brain sync. `full` (`./setup --loadout full`) restores the complete 23 KB eager preamble. Two skills point at a preamble section `lite` drops: office-hours and plan-ceo-review name ETHOS.md through the "Search Before Building" section, so under `lite` they find ETHOS.md in the gstack checkout instead.

### How gstack picks a loadout

gstack does not detect the running model. It uses, in order:

1. An explicit loadout: `./setup --loadout <name>` on Claude Code, or `bin/gstack-modules install --loadout <name>`. It is served as asked and bound to no model.
2. An explicit model id: `--model <id>` on the Capy installer (`scripts/install.sh --model <id>`, which passes it to `bin/gstack-capy-install`), else `GSTACK_MODEL`, which the installer also reads.
3. On Capy only, with neither and outside an eval run: the owner's `agent_model` (this machine's `config.yaml`, else the Drive skill's `preferences.yaml`), as `gstack-models resolve --role agent` resolves it (`opus` is the newest Opus). This is an assumption, not a detection, and the installer prints `LOADOUT_ASSUMED:` beside it. `host` or no preference means no model.
4. Nothing: `lean`.

A model id is lowercased, its `provider/` prefix and a trailing `[…]` are dropped, and it must then be a plain id (`^[a-z0-9][a-z0-9._-]{0,79}$`). An unmapped id serves `lean`; an id that is not plain also serves `lean` and prints `LOADOUT_INVALID_MODEL`. Nothing reads Claude Code settings or an inherited loadout variable, so on Claude Code every subagent gets `lean` unless its own install opts into `lite` or `full`. On Capy every session shares the owner's preference, so a session on another model sets `GSTACK_MODEL=<its id>` to resolve against `modules/loadouts.json`.

### Capy

A plain `bash scripts/install.sh --check --for <skill>` picks the loadout from the owner's `agent_model` preference, so the skill needs no model sentence (`source=preferences` on the line below, or `source=config` when this machine's `config.yaml` sets `agent_model`). The preference names the user's default session model, not necessarily the model reading the skill, so the installer says so in a `LOADOUT_ASSUMED:` line, and it skips the preference inside an eval run (`GSTACK_EVAL_DIR` or `EVALS_RUN_ID` set), where the model under test may differ. A session on another model names its own with `GSTACK_MODEL=<id>`, which wins over the preference and, unlike `--model`, is safe on a checkout whose installer predates loadouts: that installer ignores it instead of refusing an unknown argument. When a model resolves to a non-default loadout (such as `lite` or `full` via a custom `models` map), the installer prints two lines before the launch lines:

```
LOADOUT: lite model=claude-opus-5-5 source=GSTACK_MODEL digest=3f2a9c01d4e7 reused=yes
SKILL_ROOT: /home/user/.gstack/loadouts/lite-3f2a9c01d4e7
```

Read skills from `SKILL_ROOT` (`<root>/gstack/SKILL.md` routes, `<root>/<skill>/SKILL.md` runs) and source the printed `GSTACK_LAUNCH_FILE`, which adds `GSTACK_LOADOUT_SKILL_ROOT`. For default `lean`, `SKILL_ROOT` is `~/.claude/skills` and the launch file is the install verdict's own.

Non-default loadout trees (`lite`, `full`, or ad-hoc) are published by `bin/gstack-modules install` under `<state root>/loadouts/<loadout>-<digest12>/`, beside the default install; the checkout and its committed SKILL.md files stay the `lean` default render. It carries over two of the install settings: gbrain detection (`gbrain-detection.json` in the state root, so the brain context-load and save-results blocks appear when gbrain is detected) and `gstack-config` `disabled_skills` (the router omits those skills). The digest covers the selection (including `preamble_mode`), the bound model, the full root, host, overlay, plan mode, gbrain detection, disabled skills and the source tree (the git HEAD tree plus any uncommitted change), so an upgrade or a different model gets a new folder and an unchanged one is reused after its files are re-hashed against `loadout.lock.json`. Each folder is a complete skill tree: the rendered SKILL.md and section files plus every tracked runtime asset of each skill (templates, references, scripts). A published folder is never replaced. Pruning removes only folders it published (a `<loadout>-<digest12>` name with an install lock) beyond the three most recently used per loadout, and never one used in the last day. When `--full-root` is not `~/.claude/skills`, the tree's command paths point at that install's `gstack` folder. Two Capy threads with different models on one machine share one install verdict and get one launch file each (`<verdict>.loadout-<name>-<digest>.env` for non-default loadouts). Any failure serves `lean` and prints `LOADOUT_FALLBACK`.

### The start line carries the model

A lite tree chosen for a model bakes that model and the full root into each skill's start command, so `gstack-skill-start` prints:

```
LOADOUT: lite model=claude-opus-5-5 full_root=/home/user/.claude/skills
LOADOUT_RULE: this file was rendered for claude-opus-5-5. If you are not running claude-opus-5-5, read /home/user/.claude/skills/qa/SKILL.md now and follow it instead of this file.
```

When `GSTACK_MODEL` is set to a different model, it adds `LOADOUT_MISMATCH`. A preamble already read cannot be unread, so the remedy is always to read the full file. An explicit loadout (`./setup --loadout lite`) carries no model and prints neither line.

### Claude Code

`./setup --loadout full` or `./setup --loadout lite` saves `claude_loadout` and renders the Claude skills into the untracked render dir (`<state root>/render/claude`) through setup's own render, the same path a pinned overlay or `plan_mode_preamble=off` takes, so later upgrades and `gstack-config gbrain-refresh` keep it. `./setup --loadout lean` returns to the committed files (the default). A plain `./setup` uses `lean` and never selects `lite` or `full`.

## Changing a loadout

Add or edit an entry under `loadouts` (and `models`, for a model-specific one) and cite the measurement (preregistration, margin, per-rung result) in its `note` and in the PR body. A model-specific loadout that wins a preregistered comparison is allowed even if it breaks the expected nesting (light ⊇ mid ⊇ strong). Committed SKILL.md files are always the default `lean` render (with the full preamble reference at `references/preamble-full.md`), so the parity suite, the SKILL.md size guard, the size ledger and the catalog and context budgets measure what ships by default.
