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

export function generateReviewReads(ctx: TemplateContext): string {
  const start = START[ctx.host] ?? `use your host's subagents and give each ${FRESH}`;
  return `Start 2 readers in one message, or 4 when more than about 200 lines of code changed: ${start}. The prompt, word for word:

${PROMPT}

Write nothing until all of them are back. One that fails or returns nothing is started once more; if it fails again, or this host has no subagents, the report says how many read the change.`;
}

/**
 * How /review has the change and its finished repair read, once, at the end: the diffs are in the prompt, so the reader needs few steps. The prompt is sections/repair-check.md, which also works on its own, on code that somebody
 * else repaired: put a commit in place of `<before>`. The reader comes from another company than the writer where one is installed; the
 * runner says so itself when it can't, and never fails the review.
 */
export function generateRepairCheck(ctx: TemplateContext): string {
  const codex = ctx.host === 'codex';
  // The page sets no $GSTACK_BIN: other hosts' paths come from this one, rewritten like the rest of the page.
  const bin = ctx.host === 'claude' ? ctx.paths.binDir : '~/.claude/skills/gstack/bin';
  const run = codex
    ? `cat <file> | ${bin}/gstack-claude-code --cwd . --access read-only --timeout-ms 540000`
    : `${bin}/gstack-outside-voice run --runner codex-cli --pass repair --effort high --no-project-docs --timeout-ms 540000 --show --prompt <file>`;
  const fresh = ctx.host === 'claude' ? '`subagent_type: "general-purpose"`, never `fork`' : codex ? CODEX_SUBAGENT_DISPATCH : "with your host's subagents";
  return `If you changed code or step 3 sends you here, another company's model reads the change and its repair once. Copy ${sectionPath(ctx, 'review', 'repair-check')} to a private file with the commit for \`<before>\`, then append \`git diff -U15 <DIFF_BASE>\` and, if there is a repair, \`git diff <before>\`, with new files but without tests, lockfiles and generated files. Run \`${run}\` (10-minute timeout). ${codex ? 'If that gives no answer' : "If its last line isn't `OUTSIDE_STATUS: completed`"}, a fresh reader follows that file instead (${fresh}) and the report says so in half a sentence; don't ask to install one. If it declined a question, even in part${codex ? '' : ' (`SECURITY_QUESTION: not_answered`)'}, a fresh reader answers just that one from the same file, and the report says so.`;
}
