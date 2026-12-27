/**
 * {{COORDINATOR_CONTRACT}} — the coordinator block every lane prompt inherits
 * word for word (plan E2). Source: lib/coordinator-contract.ts, shared with
 * bin/gstack-autoplan's prompt writer so the rendered skill text and the
 * printed lane prompts never drift.
 */
import type { ResolverFn } from './types';
import { COORDINATOR_CONTRACT } from '../../lib/coordinator-contract';

export const generateCoordinatorContract: ResolverFn = () => COORDINATOR_CONTRACT;

/**
 * {{SPEC_WORKER:contract|claude|note}}: how /spec --execute starts its worker.
 * Claude Code runs a folder's own hooks and MCP servers under `claude -p` even
 * when the user never trusted that folder. A user of another tool wasn't asked,
 * so there the worker loads only the user's own settings. That also leaves out
 * the project's instructions and permissions, which OWN_SETTINGS_WORKER_RULES
 * tells the worker.
 */
export const generateSpecWorker: ResolverFn = (ctx, args) => {
  const text = {
    contract: ' --own-settings-worker',
    claude: ' --setting-sources user',
    note: `
The worker uses only your own Claude Code settings. If it's refused a tool, such as Edit or Bash, add that tool to permissions.allow in .claude/settings.json in your home folder, then resume it.`,
  }[args?.[0] ?? ''];
  if (text === undefined) throw new Error('{{SPEC_WORKER:<part>}} needs contract, claude or note');
  return ctx.host === 'claude' ? '' : text;
};
