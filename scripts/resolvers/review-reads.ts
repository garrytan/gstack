/**
 * How /review starts its independent readers on each host. No reader sees what another one found. In Claude Code a reader starts from
 * what the agent has already read, so the change is paid for once and each further reader costs little more than its own thinking;
 * but never from a conversation that wrote the change, which would hand it the author's reasons.
 */
import type { TemplateContext } from './types';
import { CODEX_SUBAGENT_DISPATCH } from '../../hosts/codex';
import { sectionPath } from './sections';

const PROMPT = `> Review this change on your own and tell me every bug you find in it, the serious ones first. For each: file and line, what triggers it, what goes wrong, and where else the same happens. Read more code if you need it. Run and change nothing: every finding gets tested afterwards.`;

const FRESH = 'the prompt, `DIFF_BASE`, the changed files and the page about principles or threats';

const START: Partial<Record<TemplateContext['host'], string>> = {
  claude: `use the Agent tool with \`subagent_type: "fork"\`, which starts from what you have read (and \`run_in_background: false\` if the tool offers it). If this conversation already wrote or discussed the change, or there is no \`fork\`, use \`subagent_type: "general-purpose"\` instead and give each ${FRESH}`,
  codex: `use ${CODEX_SUBAGENT_DISPATCH}. Give each ${FRESH}`,
};

/** The command that has another company's model read everything since `<DIFF_BASE>`; the diff goes into the prompt, so the reader needs few steps. */
function outsideRead(ctx: TemplateContext): string {
  return ctx.host === 'codex'
    ? `(cat <prompt>; git diff -U15 <DIFF_BASE>; git status --short) | ${ctx.paths.binDir}/gstack-claude-code --cwd . --access read-only --timeout-ms 540000`
    : `${ctx.paths.binDir}/gstack-outside-voice run --runner codex-cli --pass change --effort high --no-project-docs --timeout-ms 540000 --show --diff-from <DIFF_BASE> --prompt ${ctx.host === 'claude' ? sectionPath(ctx, 'review', 'change-check').replaceAll('`', '') : '<prompt>'}`;
}

export function generateReviewReads(ctx: TemplateContext): string {
  const start = START[ctx.host] ?? `use your host's subagents and give each ${FRESH}`;
  const noAnswer = ctx.host === 'codex' ? 'If the command gives no answer' : "If the command's last line isn't `OUTSIDE_STATUS: completed`";
  return `In one message start 3 readers, or 1 when fewer than about 50 lines of code changed, and beside them the command below, with which another company's model reads it (10-minute timeout). For the readers ${start}. Their prompt, word for word:

${PROMPT}

\`\`\`bash
${outsideRead(ctx)}
\`\`\`

${ctx.host === 'claude' ? '' : `\`<prompt>\` is ${sectionPath(ctx, 'review', 'change-check')}. `}Write nothing until all of them are back. One that returns nothing is started once more. ${noAnswer}, one more reader takes its place.

If the change touches private data, access or keys and the other model left security out (\`SECURITY_QUESTION: not_answered\`), one more reader answers just "Who can now see, use or change something they couldn't before, or keeps access that was taken away?"`;
}

/**
 * How /review has its finished repair read. The prompt is sections/repair-check.md plus the list of repaired bugs; the reader comes from
 * another company than the writer where one is installed. It ends when a reading brings no more repairs, never after a number of rounds.
 */
export function generateRepairCheck(ctx: TemplateContext): string {
  const codex = ctx.host === 'codex';
  const fresh = ctx.host === 'claude' ? '`subagent_type: "general-purpose"`, never `fork`' : codex ? CODEX_SUBAGENT_DISPATCH : "with your host's subagents";
  return `If you changed code, two readers read the repair side by side:

- Another company's model: put ${sectionPath(ctx, 'review', 'repair-check')} and \`bugs.md\` into one file, \`<file>\`, and run the command from step 2 with ${codex ? '\`<file>\` as \`<prompt>\` and \`<before>\` as \`<DIFF_BASE>\`' : '\`--pass repair --diff-from <before> --prompt <file>\`'}. ${codex ? 'If that gives no answer' : "If it doesn't complete"}, a fresh reader follows \`<file>\`.
- A fresh reader (${fresh}) gets \`<before>\` and: "Read \`git diff <before>\` and what calls the changed code. Which input, option, setup, permission or stored data worked at \`<before>\` and doesn't now? Who can now see, use or change something they couldn't, or keeps access that was taken away? Change nothing."

1. \`git stash create\` now gives \`<repaired>\`. Write a test for each finding, and drop only what its test shows doesn't happen.
2. What worked at \`<before>\` and doesn't now has to work again: make that edit smaller or take it back, even if a rare bug then stays \`open\`. Never add to it, and never just name the loss. Repair the other serious findings like step 4.
3. If this added code, the other company's model reads just that, with \`<repaired>\` in place of \`<before>\`. From now on change code only for what the repair broke or a bug from \`bugs.md\` that still happens, where people can really run into it. A place that comes up again gets the simplest version. You're done when a reading leads to no new code.
4. Try what triggered each bug in \`bugs.md\` once more, at every place, and run the tests of all repairs. What still happens goes back to step 4; what step 4 leaves \`open\` is reported with what its test printed. Leave no failing test in the code.`;
}
