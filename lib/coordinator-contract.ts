/**
 * coordinator-contract — the block every lane prompt inherits word for word
 * (plan E2). A coordinator thread that runs several lanes states its merge
 * conditions, behavior-change notices, spend caps and handoff format once;
 * the `{{COORDINATOR_CONTRACT}}` resolver renders this text into the plan
 * template, `bin/gstack-autoplan` prints it into every reviewer prompt
 * (lib/autoplan-prompts.ts writePrompts), and `gstack-autoplan contract`
 * prints it for a parent that writes its own lane prompts. One source, no
 * paraphrase: test/coordinator-contract.test.ts pins that the three outputs
 * are byte-identical.
 */
export const COORDINATOR_CONTRACT_HEADING = '## Coordinator contract (inherited by every lane)';

export const COORDINATOR_CONTRACT = `${COORDINATOR_CONTRACT_HEADING}

Merge conditions. A lane's PR merges only when: the required gate lanes are green on the stamped tree or the tree receipt says \`gate-reuse: eligible\`; \`gstack-lane-check\` reports \`clear\` for its planned files against every other open lane; the PR body carries the \`gstack-ship-receipt\` block in its Agent notes section; and the coordinator, not the lane, says merge. A lane never merges, rebases another lane, or force-pushes.

Behavior-change notices. Every user-visible behavior change outside the plan's own items is listed in the PR body under \`## Behavior changes\` with the file, the old behavior and the new one, before the review starts. An omitted change found in review is a CRITICAL finding, whatever its size.

Spend caps. Each lane runs under the \`--spend-cap\` the coordinator names; a lane that reaches it stops \`incomplete\` (\`STOP: reason=budget_exhausted\`) and reports spent, reserved and unknown charges. Paid evals are never retried to change a verdict; a rerun needs a named repair. Host-subagent spend is reported as \`unknown\`, never zero.

Before done. A lane pushes a WIP commit to its branch after each step and gates a pushed SHA. It is done only when \`gstack-pregate run --allow-repo-commands\` passes; \`requires-remote\` needs \`--stage tests --remote --spend-cap <cap>\`. Where \`.gstack/pregate.json\` has a \`sealed\` key, it runs \`gstack-pregate sealed\` before any push or PR creation; a refusal stops the push.

Handoff format. A lane reports in this order, identifiers first: PR URL (or \`no PR\` with branch and SHA), \`GSTACK_RESULT\` line, the \`gstack: ok|fail <rev>\` line, the \`PREGATE:\` line, gate summary (lanes passed/failed/skipped), behavior changes (or \`none\`), spend (spent/reserved/unknown), then what it could not verify. Full thread ids (\`jam_…\`), never short codes, in every cross-thread message. Prose after the identifiers may be truncated; nothing before them may be.`;

/** What a `claude -p --setting-sources user` worker is told, because the project's instructions and permissions weren't loaded. */
export const OWN_SETTINGS_WORKER_RULES = `This project's own rules were not loaded for you. Before you change or create anything, even for a small task, read CLAUDE.md and AGENTS.md in this folder, if they exist, and follow them.
If you are refused permission to edit a file or run a command that the work needs, stop. Do not say or suggest that the work is done. Say what is not done, which tool was refused, and that the user can allow it by adding that tool to permissions.allow in their own Claude Code settings (~/.claude/settings.json). The settings in this project are not used.`;
