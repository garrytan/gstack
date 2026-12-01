# gstack for QM

Two gstack skills in QM's own skill format: `gstack-review` (review a branch before merge and report only the bugs worth blocking it on) and `gstack-plan` (review a feature plan before building it), plus one QM tool, `gstack`, whose hint tells the agent to read `gstack-review` before it starts any review.

QM lists each skill by name and description and loads the body only when it's needed, so nothing goes into the org SOUL and nothing is installed. Each file stays under 15,000 characters so QM's `read` and `skill` tools return it whole, and every command a skill names is a POSIX utility, `git`, or `gstack-diff-base`, which the `gstack` tool installs on PATH. QM's sandbox images have no bun and no gstack checkout.

## Install as a QM deployment layer

Copy the skill folders and the tool folder into your QM deployment directory and sync it:

```sh
mkdir -p <deploy dir>/sandbox/skills <deploy dir>/sandbox/tools
cp -R qm/sandbox/skills/gstack-* <deploy dir>/sandbox/skills/
cp -R qm/sandbox/tools/gstack <deploy dir>/sandbox/tools/
qm up
```

The skills install into the org scope. Removing the folders and running `qm up` again archives them.

The tool folder holds `tool.json`, whose hint QM adds to the agent's tool guidance, and `gstack-diff-base`, the review skill's first step, installed to `/usr/local/bin/` (`qm up` also requires every tool to put a binary on PATH). Keep `gstack-diff-base` executable when you copy it (`cp -R` does).

A git pack that points at this whole repository won't work: QM's pack fetcher stops at 32 MiB and 5,000 files, and it would pick up every other gstack `SKILL.md` too. To ship it as a git pack, put `qm/sandbox/skills/` in a small repository of its own; without the tool folder, the review skill falls back to plain `git` for its first step.

## What each skill runs first

`qm/edition.json` lists each skill's first command and a regex that matches it in QM's executed commands, and each tool's files, binary and hints. Evals use it to score whether the skill's first step ran.

## Change it

The skills are generated. Don't edit `qm/` by hand. The edition spec is `hosts/qm.ts` (the sections kept from each gstack skill, the QM header, the limits and the allowed commands), the source of the tool's `gstack-diff-base` binary is `hosts/qm/scripts/diff-base.sh`, and the rest comes from the gstack skill templates. Regenerate with:

```sh
bun run scripts/gen-qm-edition.ts
```

`test/qm-edition.test.ts` fails when `qm/` is stale, when the tool binary isn't executable, when `tool.json` breaks QM's descriptor rules, when a file, description or the whole layer is over its limit, or when a skill or tool names a command QM's sandbox doesn't have. Generation fails as soon as a kept heading, dropped block or replaced phrase stops matching its source template, so an upstream edit gets an explicit decision.
