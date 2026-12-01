# gstack docs

Every guide, how-to and reference page. The [README](../README.md) is the short
front door, and [skills.md](skills.md#skills-by-tier) lists every skill by tier.

| Doc | What it covers |
|-----|---------------|
| [Skill Deep Dives](skills.md) | Philosophy, examples, and workflow for every skill (includes review-bot triage for Greptile, CodeRabbit and other bots) |
| [The recommended harness](../crew/docs/recommended-harness.md) | gstack + Capy from zero to the first merged train: install, the Captain and its Drive, trains, the daily flaky pass, the twice-weekly release, the factory scorecard, what is Capy-specific, known Capy limits |
| [gstack + Capy: the software factory](../capy/README.md) | What we built with Capy Captains and gstack, how the pieces fit, the measured before/after, tips, and how Garry uses it |
| [Why gstack](why-gstack.md) | The story, the productivity numbers and their caveats, Karpathy's failure modes, parallel sprints |
| [Install details](install.md) | Setup timing, requirements in detail, team mode, the hooks setup registers, agent harness registration |
| [Other agents](hosts.md) | Agent harnesses (OpenClaw, Hermes, dots, QM, Muse Code, Grok, any other), OpenClaw native skills, per-host notes, the Codex profile and model tiers, outside-review providers, the design binary's models |
| [Working across agent systems](working-across-agent-systems.md) | Running gstack work when more than one agent system touches a repo: one sender per boundary, answers on the pull request, filtered wake-ups instead of polling, every message as a paid turn, pinning the other harness's version and model |
| [QA without a webpage](qa-without-a-webpage.md) | `/qa` and `/qa-only` on CLIs, APIs, jobs, workers and webhooks |
| [Standalone binaries](standalone-binaries.md) | The standalone `gstack-*` CLIs (egress auditor, context bill, model benchmark, the review and evidence ledgers, and the iOS QA daemon) |
| [Privacy & Telemetry](privacy.md) | What is sent, what never is, the update check, outside reviews, egress receipts |
| [Uninstall](uninstall.md) | The uninstall script and manual removal |
| [Diagrams & Document Formats](howto-diagrams-and-formats.md) | Mermaid/excalidraw fences in PDFs, image sizing and safety defaults, `--to html\|docx`, `/diagram` triplets |
| [Preview a frontend](howto-preview-a-frontend.md) | The loopback preview with canned API answers that `/design-review --build` checks, its fixtures, the state inventory, and the `gstack-design-build` receipt |
| [First Production Deploy](howto-bring-up-a-first-deploy.md) | What to do when `/setup-deploy` says nothing is deployed yet: hosting, env and secrets, DNS, checking it works, then back to `/setup-deploy` |
| [Land a fix in someone else's repo](howto-land-a-fix-in-someone-elses-repo.md) | Read their rules, search for the same fix, run every guard their CI runs before opening, keep it small, answer each review point in a new commit |
| [Run a human playtest](howto-run-human-playtests.md) | Ask about moments and where people would stop, and why a back-to-back pick between two builds measures the order, not the build |
| [Check a first version before its owner tries it](first-use-check.md) | `gstack-first-use`: the try-it message opens with the owner's own words, and an agent from another model family follows its exact steps on the real target, records a verdict per step, checks every link, and only then prints the message |
| [Builder Ethos](../ETHOS.md) | Builder philosophy: Boil the Ocean, Search Before Building, three layers of knowledge |
| [GBrain quick tour](gbrain-quick-tour.md) | The four setup paths, MCP registration, the per-repo trust policy, memory sync, Conductor env vars |
| [Using GBrain with GStack](../USING_GBRAIN_WITH_GSTACK.md) | Every path, flag, bin helper, and troubleshooting step for `/setup-gbrain` |
| [GBrain Sync](gbrain-sync.md) | Cross-machine memory setup, privacy modes, troubleshooting |
| [Architecture](../ARCHITECTURE.md) | Design decisions and system internals |
| [Browser](../BROWSER.md) | How gstack drives Aside first (the contract, the cookbook, rendering, research), when the fallback engine kicks in, and the fallback's full `$B` command reference |
| [Contributing](../CONTRIBUTING.md) | Dev setup, testing, contributor mode, and dev mode |
| [Memorable recall bridge](memorable-workflow-memory.md) | Opt-in third-party workflow memory through gstack: two consents, what gstack hands over and can attest, removal, troubleshooting |
| [Troubleshooting](troubleshooting.md) | Every `not run` / `unavailable` message, what it means, and the fix |
| [Running a Captain crew](../crew/docs/captain.md) | One controller, many lanes on Capy: the drive layout, CREW.md, the READY contract, merge trains, approvals, the digest and the daily flaky pass, with templates |
| [Changelog](../CHANGELOG.md) | What's new in every version |

## More references

The same `/qa` and `/qa-only` commands test CLIs, APIs, jobs, workers and webhooks with no browser: [QA without a webpage](qa-without-a-webpage.md).

Beyond the slash commands, gstack ships standalone CLIs (`gstack-egress`, `gstack-context-bill`, `gstack-model-benchmark`, `gstack-pr-wait`, the review and evidence ledgers, the iOS QA daemon): [docs/standalone-binaries.md](standalone-binaries.md). The fallback browser's per-site [domain skills](domain-skills.md) and raw CDP escape hatch, and the [voice-input aliases](voice-input.md) many skills carry, have their own pages.

## GBrain — persistent knowledge for your coding agent

[GBrain](https://github.com/garrytan/gbrain) is a persistent knowledge base for AI agents — think of it as the memory your agent actually keeps between sessions. GStack gives you a one-command path from zero to "it's running, my agent can call it."

```bash
/setup-gbrain
```

The four setup paths, the per-repo trust policy and memory sync, in brief: [docs/gbrain-quick-tour.md](gbrain-quick-tour.md). **Full monty — every scenario, every flag, every bin helper, every troubleshooting step:** [USING_GBRAIN_WITH_GSTACK.md](../USING_GBRAIN_WITH_GSTACK.md)

Other references: [docs/gbrain-sync.md](gbrain-sync.md) (sync-specific guide) • [docs/gbrain-sync-errors.md](gbrain-sync-errors.md) (error index)

## gstack on Capy

On a [Capy](https://capy.ai) machine, `./setup` also loads gstack's crew tools: `/captain` to run many agent threads from one controller, a merge queue that lands verified pull requests, receipts that tie each merge to the head that was reviewed and tested, and spend caps for `/gstack-ship` and `/autoplan`. They live in [crew/](../crew/README.md) and load only on Capy, so any other install is unchanged by them.
