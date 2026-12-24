# Skills we deleted because a plain prompt beat them

A gstack skill stays only while it beats asking the agent plainly. We test that in public in [gstack-evals](https://github.com/garrytan/gstack-evals), and when a skill loses, we delete it. On this page "lost" means a plain request found more, or did just as well for less money.

These skills were removed on that evidence. Each entry gives the test, the numbers and a link to the result, with its limits stated. Upgrading gstack removes them; your own skills with the same names are left alone.

| Skill | Removed | What it did | What the test found | Result |
|---|---|---|---|---|
| `/qa` | @DATE@, @VERSION@ | Tested an app, API or CLI, reported the bugs and fixed them | @HARDER-TEST@ On six small apps with Claude Opus 5.6, one run found 50.0 real bugs across the six for $0.80 a run; two plain runs together found 51.7 for $0.94. | [Result](https://github.com/garrytan/gstack-evals/blob/@RESULT@) |
| `/qa-only` | @DATE@, @VERSION@ | The same test, without fixing anything | The same runs as `/qa`: they only reported. | [Result](https://github.com/garrytan/gstack-evals/blob/@RESULT@) |
| `/cso` | 2026-11-25, [v1.104.0.0](https://github.com/garrytan/gstack/pull/4833) | Security audit (OWASP and STRIDE) | On real published security advisories, a plain "audit this repo for security problems" request named more of them than /cso, in three tries. Last try: Claude Opus 5.5 named 8 of 51 with /cso against 12 of 51 plain (-7.8 points, 95% range -19.6 to +2.0); particle-1 named 7 of 52 against 13 of 52 (-11.5, range -21.6 to -3.6). | [Last try](https://github.com/garrytan/gstack-evals/blob/main/wiki/board/2026-11-25-geva-589-cso-longlist-results/README.md), [scorecard](https://github.com/garrytan/gstack-evals/blob/main/README.md) |
| `/investigate` | 2026-11-07 | Step-by-step root-cause debugging before a fix | On 18 real bugs that plain Claude Opus 5.5 fixes about half the time, 20 tries each: 50.0% passed with /investigate against 47.2% without (+2.8 points, 95% range -5.8 to +11.4), and each passing fix cost about 43% more ($1.24 against $0.86). | [Result](https://github.com/garrytan/gstack-evals/blob/c90ab277/wiki/board/2026-11-07-geva-380-r3c-results.md) |

## What the numbers do and don't say

- **/qa and /qa-only:** both tests ran on small web apps we built, with bugs we planted, on one model. Testing an API, command-line tool or background job, fixing what was found and the worst-case data check were never compared with a plain request.
- **/cso:** the Opus range rules out the gain the test was looking for but doesn't show a loss on its own; particle-1's range is all below zero. The judge that marked which advisories were found was checked against another model's labels, not people.
- **/investigate:** the test can't tell a lift of about 3 points from zero, and it could only detect a lift of 10 points or more. It rules out a large gain, not a small one. It ran on one model, Claude Opus 5.5.

## What to do instead

- **For `/qa` and `/qa-only`,** ask your agent: "Test <address or command> like a user would. Report what you saw happen; don't fix anything yet." Then ask it to fix what you choose, with a failing test first.
  - **When a missed bug would be expensive,** ask twice, in two fresh sessions. In our test, two runs together found more than one did.
  - **When the app has real users' data,** say what the agent may change, or give it a copy.
  - **When your CLAUDE.md or AGENTS.md says to run `/qa`,** replace that line with the request above. gstack's skills say so when they see one.
  - **Your saved test plans and reports stay** in `~/.gstack/projects/` and `.gstack/qa-reports/`. `~/.claude/skills/gstack/bin/gstack-test-plan-find <project> <branch>` still prints a plan.
- For a security review, ask your agent to audit the code for security problems, or run [`/review`](skills.md#review).
- For a bug, ask the agent to fix it. [`/build-check`](skills.md#build-check) runs your checks while you work.

## The rest of the skills

Every other part of gstack has an evidence status: helps, no difference, hurts, safety or untested. The skill table in [docs/skills.md](skills.md) shows each skill's status, and [docs/inventory.md](inventory.md) lists every part with its source or its plan to be tested. Most skills are still untested, so the inventory doubles as the list of what we measure next.
