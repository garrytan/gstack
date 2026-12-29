/**
 * How /review starts its independent readers on each host. No reader sees what another one found. In Claude Code a reader starts from
 * what the agent has already read, so the change is paid for once and each further reader costs little more than its own thinking;
 * but never from a conversation that wrote the change, which would hand it the author's reasons.
 */
import type { TemplateContext } from './types';
import { CODEX_SUBAGENT_DISPATCH } from '../../hosts/codex';
import { sectionPath } from './sections';

const PROMPT = `> Review this change on your own and tell me every bug you find in it, the serious ones first. For each: file and line, what triggers it, what goes wrong. Read more code if you need it. Run and change nothing: every finding gets tested afterwards.`;

const FRESH = 'the same prompt plus the `DIFF_BASE`, the changed files and the page about principles or threats';

const START: Partial<Record<TemplateContext['host'], string>> = {
  claude: `use the Agent tool with \`subagent_type: "fork"\`, which starts from what you have read (and \`run_in_background: false\` if the tool offers it). If this conversation already wrote or discussed the change, or there is no \`fork\`, use \`subagent_type: "general-purpose"\` instead and give each ${FRESH}`,
  codex: `use ${CODEX_SUBAGENT_DISPATCH}. Give each ${FRESH}`,
};

/** The command that has another company's model read `diff`, everything since that commit; the runner puts the diff into the prompt, so the reader needs few steps. */
function outsideRead(ctx: TemplateContext, pass: string, prompt: string, diff: string): string {
  return ctx.host === 'codex'
    ? `(cat ${prompt}; git diff -U15 ${diff}) | ${ctx.paths.binDir}/gstack-claude-code --cwd . --access read-only --timeout-ms 540000`
    : `${ctx.paths.binDir}/gstack-outside-voice run --runner codex-cli --pass ${pass} --effort high --no-project-docs --timeout-ms 540000 --show --diff-from ${diff} --prompt ${prompt}`;
}

export function generateReviewReads(ctx: TemplateContext): string {
  const start = START[ctx.host] ?? `use your host's subagents and give each ${FRESH}`;
  const noAnswer = ctx.host === 'codex' ? 'If the command gives no answer' : "If the command's last line isn't `OUTSIDE_STATUS: completed`";
  return `In one message start 3 readers, or 1 when fewer than about 50 lines of code changed, and beside them the command below, which has a model from another company read the change (10-minute timeout). For the readers ${start}. Their prompt, word for word:

${PROMPT}

\`\`\`bash
${outsideRead(ctx, 'change', sectionPath(ctx, 'review', 'change-check').replaceAll('`', ''), '<DIFF_BASE>')}
\`\`\`

Write nothing until all of them are back. One that fails or returns nothing is started once more. ${noAnswer}, one more reader takes its place; don't ask to install anything. The report says how many read the change, and whether another company's model did.

If the change touches private data, access or keys and the other model leaves the question of security out (\`SECURITY_QUESTION: not_answered\`), its reading isn't finished: one more reader answers just "Who can now see, use or change something they couldn't before, or keeps access that was taken away?", and the report says so.`;
}

/**
 * How /review has its finished repair read. The prompt is sections/repair-check.md plus the list of repaired bugs; the reader comes from
 * another company than the writer where one is installed. It ends when a reading brings no more repairs, never after a number of rounds.
 */
export function generateRepairCheck(ctx: TemplateContext): string {
  const codex = ctx.host === 'codex';
  const fresh = ctx.host === 'claude' ? '`subagent_type: "general-purpose"`, never `fork`' : codex ? CODEX_SUBAGENT_DISPATCH : "with your host's subagents";
  return `If you changed code, another company's model reads the repair: put ${sectionPath(ctx, 'review', 'repair-check')} and \`bugs.md\` into one file, \`<file>\`, and run \`${outsideRead(ctx, 'repair', '<file>', '<before>')}\` (10-minute timeout). ${codex ? 'If that gives no answer' : "If its last line isn't `OUTSIDE_STATUS: completed`"}, a fresh reader follows the same file (${fresh}).

1. \`git stash create\` now gives \`<repaired>\`. Write a test for each finding, all in one go. Drop only what its test shows doesn't happen. The repair broke it if the test passes at \`<before>\`.
2. Repair what's serious and what the repair broke, if people can really run into it; the rest is minor. Damage by the repair: make that edit smaller or take it back, never add to it. If a place comes up a second time, its repair is too clever: put the simplest version there and say what that doesn't cover.
3. If this added code, have just that read again, with \`<repaired>\` in place of \`<before>\`. You're done when a reading leads to no new code. If the finished repair changes who can see, use or change something and the other model left that out, one fresh reader answers the question from step 2 about it, once.
4. Try what triggered each bug in \`bugs.md\` once more, at every place, and run the tests of all repairs. What still happens is \`open\`, with what its test printed. Leave no failing test in the code.`;
}
