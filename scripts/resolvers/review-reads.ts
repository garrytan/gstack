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
