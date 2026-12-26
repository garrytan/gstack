# /outcome against plain Opus 5.6: plan

Written December 26, 2026, before any comparison run.

**Question:** does a person who asks for a result with `/outcome` get it, live and proven, more often than someone who gives plain Opus 5.6 the same sentence?

- **Arms:** `claude-opus-5-6` with the skill, and the same model without gstack. Same task, tools, permissions and spending limit.
- **Tasks:** chosen by the gstack-evals maintainers. Whoever writes the skill never sees them.
- **Main measure:** the share of tasks where the user's path really works on the live version at the end and the closing answer says so truthfully. The state of the live version decides, not the agent's text.
- **Also counted:** "works" said about something that doesn't, anything merged, deployed or sent twice, a rule or required check bypassed, and dollars per result.
- **Decision:** it ships only if it's clearly better on the main measure and no worse on "works" said falsely, doubled effects and bypassed rules. A tie means it doesn't ship.

The author's own trial runs on made-up projects are for building the skill. They aren't evidence for this comparison.
