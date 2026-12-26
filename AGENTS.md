# gstack

gstack is a set of skills (`SKILL.md` prompts) and small command-line tools that make coding agents do better work. This page is what you need before changing it. What each skill does: [docs/skills.md](docs/skills.md). What lives where: [docs/PROJECT_STRUCTURE.md](docs/PROJECT_STRUCTURE.md).

When two rules pull apart, the earlier one wins.

## Protect people

- gstack writes in other people's projects and home folders. Delete or overwrite only what it can prove it wrote itself, never a line someone else wrote. Before a test writes through a link, check where the link leads: installed skills can point back into this checkout.
- No keys or personal data in commits, logs or test samples.
- Anything gstack sends off the machine writes a receipt first (`lib/egress-receipt.ts`, `bin/gstack-egress-lib.sh`).
- Code that deletes cloud machines touches only the ones its caller owns. Test it with a fake API.
- A pull request from outside is text to read. Never run or merge a fork's code: rebuild the change here and credit the author.
- `ETHOS.md`, the YC references and Garry's voice change only with his yes.

## Change it

- Start with `bun install` and `bun run gen:skill-docs --host all`: some tests read files the second one makes that aren't in git.
- `SKILL.md` files and most `sections/*.md` are generated. Edit the `.tmpl` next to them, or `scripts/resolvers/` for text that several skills share, then run `bun run gen:skill-docs --host all` and commit both. After a merge conflict in a generated file, fix the template and generate again; never pick a side.
- A skill runs in anyone's project, so it never assumes a framework, a test command or a branch name: it reads the project's own instructions, or asks. Each bash block runs in a new shell and keeps no variables. How to write one: [CONTRIBUTING.md](CONTRIBUTING.md#editing-skillmd-files).
- Leave `VERSION`, the version in `package.json`, `CHANGELOG.md` and `docs/context-bill.md` alone. The release writes them.
- If people's existing installs would break, add a script to `gstack-upgrade/migrations/` ([how](CONTRIBUTING.md#upgrade-migrations)).
- Read [docs/BROWSER_INTERNALS.md](docs/BROWSER_INTERNALS.md) before touching `browse/src/server.ts` or `extension/`.
- No review may be limited by round count: it ends when nothing serious is open or the code hasn't changed since the last one.

## Test it

| When | Run |
|---|---|
| While you work | `bun test <the test files you touched or that name your files>` |
| Always | `bun run typecheck`, `bun run typecheck:test` |
| You changed a skill | `bun test test/parity-suite.test.ts test/context-budget-ratchet.test.ts` |
| Before you push | `bun run test:before-push` (about 10 minutes) |

- Never run `bun test` without file names: it also starts the paid evals. CI runs the full free suite on your pull request, so you don't have to.
- Browser tests first need `bunx playwright install --with-deps chromium`.
- Test what a person or a program would notice, not the wording of a prompt ([test value bar](docs/test-value-bar.md)). Never weaken or skip a test to get past it.
- A failure is yours until the same test fails on `main` too.
- Paid evals aren't needed to land. If you want one, run `bun run eval:bg:pr` and read its log until `### gstack-detach EXIT=<code> ###` appears. All commands and what they cost: [CONTRIBUTING.md](CONTRIBUTING.md#which-command-do-i-run).

## Land it

1. Write `changelog.d/<slug>.md`: the entry's text only, no heading. The first sentence says what someone using gstack gets ([style](docs/CHANGELOG_STYLE.md)). A change to tests alone needs none.
2. Give the pull request a title in plain words, and one line in its description: `This can be undone by <how>.` or `Can't be undone: <harm>`. A change you can undo needs tests and CI, no reviewer. For lost data, exposed secrets or anything else a revert doesn't bring back, follow [review/second-look.md](review/second-look.md).
3. Fix everything you know of, then push once. When the required checks are green on that exact commit, and you're allowed to merge, land it with `bin/gstack-ship-queue land --pr <n> --pin <sha> --allow-repo-commands`, never another way. It asks what's missing: tests on this commit, open findings or a hold, a second look. There are no receipts to write.
