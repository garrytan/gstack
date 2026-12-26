# Skills we deleted

A gstack skill should do better work than asking the agent plainly. We test that in public in [gstack-evals](https://github.com/garrytan/gstack-evals), and when a skill loses, we delete it. On this page "lost" means a plain request found more, or did just as well for less money.

Most of these skills lost such a test: their entries give the numbers, with a link where the result is published. Two went without a test: `/plan-devex-review` and `/devex-review` were long, hardly used, and nothing showed that they beat a plain request. Upgrading gstack removes them; your own skills with the same names are left alone.

| Skill | Removed | What it did | What the test found | Result |
|---|---|---|---|---|
| `/plan-devex-review` | The release after 1.115.0.0 | Reviewed a plan for an API, CLI, SDK or docs from the point of view of the developer who will use it | We didn't test it. It was one of the longest skills in gstack, and few people ran it. | Never tested |
| `/devex-review` | The release after 1.115.0.0 | Followed your getting-started docs, timed them and tried your error messages | We didn't test it, for the same reasons. | Never tested |
| `/qa` | The release after 1.114.1.0 | Tested an app, API or CLI, reported the bugs and fixed them | In 54 runs on six small apps with Claude Opus 5.6, `/qa` found as many planted bugs as Claude Code without gstack (57 of 60 each) and took about twice the time and money: 4 minutes and $0.80 a run against 2 minutes and $0.42. It found more real bugs nobody had planted, 46 against 38, but two plain runs at about the same total cost together found about as many. On four larger apps, one round for the same money, it was 27 real bugs against about 26. | [Release notes](https://github.com/garrytan/gstack/releases/tag/v1.114.1.0) |
| `/qa-only` | The release after 1.114.1.0 | The same test, without fixing anything | It was `/qa` without the fixing step, so the same result applies. | [Release notes](https://github.com/garrytan/gstack/releases/tag/v1.114.1.0) |
| `/design-review` | The release after 1.114.1.0 | Looked at a running site, fixed what looked wrong and showed before and after screenshots | On 16 pages, two runs each, with Claude Opus 5.6, against the same request without the skill: `/design-review` won 4, lost 15, and 13 were too close to call. The average was -0.52 on a scale from -3 to +3 (95% range -0.91 to -0.12). A session cost $1.45 against $0.94. | Not published yet |
| `/cso` | 2026-11-25, [v1.104.0.0](https://github.com/garrytan/gstack/pull/4833) | Security audit (OWASP and STRIDE) | On real published security advisories, a plain "audit this repo for security problems" request named more of them than /cso, in three tries. Last try: Claude Opus 5.5 named 8 of 51 with /cso against 12 of 51 plain (-7.8 points, 95% range -19.6 to +2.0); particle-1 named 7 of 52 against 13 of 52 (-11.5, range -21.6 to -3.6). | [Last try](https://github.com/garrytan/gstack-evals/blob/main/wiki/board/2026-11-25-geva-589-cso-longlist-results/README.md), [scorecard](https://github.com/garrytan/gstack-evals/blob/main/README.md) |
| `/investigate` | 2026-11-07 | Step-by-step root-cause debugging before a fix | On 18 real bugs that plain Claude Opus 5.5 fixes about half the time, 20 tries each: 50.0% passed with /investigate against 47.2% without (+2.8 points, 95% range -5.8 to +11.4), and each passing fix cost about 43% more ($1.24 against $0.86). | [Result](https://github.com/garrytan/gstack-evals/blob/c90ab277/wiki/board/2026-11-07-geva-380-r3c-results.md) |

## What the numbers do and don't say

- **/plan-devex-review and /devex-review:** there are no numbers. They may have helped some people; nobody measured it.
- **/qa and /qa-only:** the planted bugs were too easy to show a difference, and neither test proves that `/qa` finds more or fewer bugs. We removed it because it cost about twice as much without a clear gain. Fixing what was found, and testing an API or a command-line tool, were not compared.
- **/design-review:** both versions made the starting pages better; the plain request made them better more often, for less. The test ran on one model and on web pages we picked.
- **/cso:** the Opus range rules out the gain the test was looking for but doesn't show a loss on its own; particle-1's range is all below zero. The judge that marked which advisories were found was checked against another model's labels, not people.
- **/investigate:** the test can't tell a lift of about 3 points from zero, and it could only detect a lift of 10 points or more. It rules out a large gain, not a small one. It ran on one model, Claude Opus 5.5.

## What to do instead

- **For `/plan-devex-review`,** ask your agent: "Read <plan> as the developer who will use this. How many steps until it first works? What does each error tell them to do? Say what to change."
- **For `/devex-review`,** ask your agent: "Be a new developer: follow <docs or README> from a clean folder, time it, and report each place you got stuck, with the exact output."
  - **When your CLAUDE.md or AGENTS.md names either one,** replace that line with the request above. gstack's skills say so when they see one.
  - **`/autoplan` no longer has a developer-experience phase.** `--no-dx`, `--developer-tool` and `--agent-primary` still work and change nothing. A run you started before the upgrade goes on without that phase.
  - **Your saved reviews stay** in `~/.gstack/projects/`.
- **For `/qa` and `/qa-only`,** ask your agent: "Test <address or command> like a user would. Report what you saw happen; don't fix anything yet." Then ask it to fix what you choose, with a failing test first.
  - **When a missed bug would be expensive,** ask twice, in two fresh sessions. In our test, two plain runs together found about as many bugs as one `/qa` run, for about the same money.
  - **When the app has real users' data,** say what the agent may change, or give it a copy.
  - **When your CLAUDE.md or AGENTS.md says to run `/qa`,** replace that line with the request above. gstack's skills say so when they see one.
  - **Your saved test plans and reports stay** in `~/.gstack/projects/` and `.gstack/qa-reports/`. `~/.claude/skills/gstack/bin/gstack-test-plan-find <project> <branch>` still prints a plan.
- **For `/design-review`,** ask your agent: "Open <address> at desktop and phone width. Fix what looks wrong, and show me before and after screenshots."
  - **To review a design before it's built,** use [`/plan-design-review`](skills.md#plan-design-review). To check a finished page's CSS and HTML for common design mistakes, run `~/.claude/skills/gstack/bin/gstack-design-lint <folder>`.
  - **Your saved design files and audits stay** in `~/.gstack/projects/`, and so does your DESIGN.md.
- For a security review, ask your agent to audit the code for security problems, or run [`/review`](skills.md#review).
- For a bug, ask the agent to fix it. [`/build-check`](skills.md#build-check) runs your checks while you work.

## How to get one back

The last release with `/plan-devex-review` and `/devex-review` is [v1.115.0.0](https://github.com/garrytan/gstack/releases/tag/v1.115.0.0). The last one with `/qa`, `/qa-only` and `/design-review` is [v1.114.1.0](https://github.com/garrytan/gstack/releases/tag/v1.114.1.0). They use other parts of gstack, so go back to that whole release instead of copying one folder. For the two developer-experience skills:

```bash
~/.claude/skills/gstack/bin/gstack-config set auto_upgrade false
cd ~/.claude/skills/gstack
git fetch --depth 1 origin tag v1.115.0.0
git checkout v1.115.0.0
./setup --add-include plan-devex-review,devex-review
```

For the other three:

```bash
~/.claude/skills/gstack/bin/gstack-config set auto_upgrade false
cd ~/.claude/skills/gstack
git fetch --depth 1 origin tag v1.114.1.0
git checkout v1.114.1.0
./setup --add-include qa-only,design-review
```

`/qa` comes back on its own, because that release installs it by default. `--add-include` brings back the other two; name only the ones you want. The next `/gstack-upgrade` moves you to the newest release and removes them again.

## The rest of the skills

Every other part of gstack has an evidence status: helps, no difference, hurts, safety or untested. The skill table in [docs/skills.md](skills.md) shows each skill's status, and [docs/inventory.md](inventory.md) lists every part with its source or its plan to be tested. Most skills are still untested, so the inventory doubles as the list of what we measure next.
