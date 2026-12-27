/**
 * How /review starts its independent readers on each host. No reader sees what another one found. In Claude Code a reader starts from
 * what the agent has already read, so the change is paid for once and each further reader costs little more than its own thinking;
 * but never from a conversation that wrote the change, which would hand it the author's reasons.
 */
import type { TemplateContext } from './types';
import { CODEX_SUBAGENT_DISPATCH } from '../../hosts/codex';

const PROMPT = `> Review this change on your own and tell me every bug you find in it, the serious ones first. For each: file and line, what triggers it, what goes wrong. Read more code if you need it. Run and change nothing: every finding gets tested afterwards.`;

const FRESH = 'the same prompt plus the `DIFF_BASE`, the changed files and the page about principles or threats';

const START: Partial<Record<TemplateContext['host'], string>> = {
  claude: `use the Agent tool with \`subagent_type: "fork"\`, which starts from what you have read (and \`run_in_background: false\` if the tool offers it). If this conversation already wrote or discussed the change, or there is no \`fork\`, use \`subagent_type: "general-purpose"\` instead and give each ${FRESH}`,
  codex: `use ${CODEX_SUBAGENT_DISPATCH}. Give each ${FRESH}`,
};

export function generateReviewReads(ctx: TemplateContext): string {
  const start = START[ctx.host] ?? `use your host's subagents and give each ${FRESH}`;
  return `Start 4 readers in one message, or 2 when fewer than about 50 lines of code changed: ${start}. The prompt, word for word:

${PROMPT}

Write nothing until all of them are back. One that fails or returns nothing is started once more; if it fails again, or this host has no subagents, the report says how many read the change.`;
}

/** What the reader of a finished repair does. It also works on its own, on code that somebody else repaired: put a commit in place of `<before>`. */
export const REPAIR_CHECK = `> Somebody just repaired this code and didn't commit it: \`git diff <before>\` and the new files in \`git status\` show the repair. Take it as given that what it fixes was broken. Find the serious things it makes worse: what people could really run into that worked at \`<before>\` and now fails, hangs, crashes, loses data, lets someone in or gives another result.
>
> Read the repair without its tests, the functions it changes and what calls them, by line ranges and in few calls. Ask of each part: which input, state or stored data worked until now and doesn't any more? Does a new check refuse something valid? What about a second run, two at once, a run after an error? Does it build, and do the callers still fit?
>
> Put your suspicions into one quick script outside the repository and run it on the old code and the new: only what was good and is bad now counts. Put that right with the smallest edit: narrow the repair, or take that part back if the old bug did less harm. Your script and the tests that cover this code must pass. Never run the whole suite, never commit.
>
> Answer in one line each: file and line, trigger, before, after, what you did, and \`unproven\` for what you couldn't run. If nothing got worse, say "none" and change nothing.`;

export function generateRepairCheck(ctx: TemplateContext): string {
  const start = ctx.host === 'claude' ? 'with the Agent tool, `subagent_type: "general-purpose"` and never `fork`' : ctx.host === 'codex' ? `with ${CODEX_SUBAGENT_DISPATCH}` : "with your host's subagents";
  return `If you changed code, start one fresh reader when the repair is finished, ${start}. Give it only this prompt, with the commit filled in:

${REPAIR_CHECK}`;
}
