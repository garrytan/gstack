/**
 * crew-local-policy — per-worktree permission allowlists, sandboxed launch
 * arguments and real-time spend/session event parsing for local lanes.
 *
 * Enforces F1 safety bounds:
 *   - `claude -p` gets a per-worktree path-scoped tool allowlist, explicit
 *     `--disallowedTools` blocking merge bypasses and host escapes, `dontAsk`
 *     permission mode, disabled MCP/hooks, and `--max-budget-usd`. Never
 *     unrestricted host shell, never `bypassPermissions`.
 *   - `codex exec` always runs with `--sandbox workspace-write`, `-C <worktree>`,
 *     network access off, `approval_policy="never"`, and `--json`.
 */
import * as path from 'node:path';
import { resolveClaudeCommand, type ClaudeCommand } from '../../lib/claude-bin';
import { estimateCostUsd, pricingRow } from '../../lib/pricing';
import { CrewValidationError, type LocalHarness } from './crew-local-types';

export const DEFAULT_CLAUDE_FALLBACK_MODEL = 'claude-opus-5-5';
export const DEFAULT_CODEX_FALLBACK_MODEL = 'gpt-6.2-sol';

/** Safe repo-local shell prefixes allowed inside a Claude worktree by default. */
export const DEFAULT_WORKTREE_BASH_ALLOWLIST: readonly string[] = Object.freeze([
  'Bash(git status:*)',
  'Bash(git diff:*)',
  'Bash(git log:*)',
  'Bash(git add:*)',
  'Bash(git commit:*)',
  'Bash(git branch:*)',
  'Bash(git rev-parse:*)',
  'Bash(git show:*)',
  'Bash(git checkout -b:*)',
  'Bash(bun test:*)',
  'Bash(bun run:*)',
  'Bash(npm test:*)',
  'Bash(npm run:*)',
  'Bash(pnpm test:*)',
  'Bash(pytest:*)',
  'Bash(cargo test:*)',
  'Bash(go test:*)',
]);

/** Explicitly denied tools and commands that can never be granted to a local lane. */
export const CLAUDE_DISALLOWED_TOOLS: readonly string[] = Object.freeze([
  'mcp__*',
  'WebFetch',
  'WebSearch',
  'Bash(git merge:*)',
  'Bash(git merge *)',
  'Bash(gh pr merge:*)',
  'Bash(gh pr merge *)',
  'Bash(git push --force:*)',
  'Bash(git push -f:*)',
  'Bash(git reset --hard:*)',
  'Bash(sudo:*)',
  'Bash(rm -rf /:*)',
  'Bash(rm -rf ~:*)',
  'Bash(curl:*)',
  'Bash(wget:*)',
]);

const FORBIDDEN_BASH_PREFIXES: readonly RegExp[] = [
  /^\*?$/,
  /^(?:ba|z|da|k|c|fi)?sh(?:\b|:)/i,
  /^(?:sudo|su|doas|ssh|scp|rsync|nc|netcat|curl|wget|eval|exec|env|xargs|find|python|python3|node|bun\s+-e|ruby|perl)(?:\b|:)/i,
  /^git\s+merge\b/i,
  /^gh\s+pr\s+merge\b/i,
  /^git\s+push\s+(?:--force|-f)\b/i,
  /^git\s+reset\s+--hard\b/i,
  /^rm\s+-[a-z]*r[a-z]*f\b/i,
  /[;|&`$<>\n\r]/,
];

export interface ClaudePermissionPolicy {
  worktree: string;
  allowedTools: string[];
  disallowedTools: string[];
  settingsJson: string;
}

export interface LaunchSpec {
  harness: LocalHarness;
  command: string;
  args: string[];
  cwd: string;
  stdinPrompt: string;
  allowedTools?: string[];
  disallowedTools?: string[];
}

export interface LaunchBuildOptions {
  harness: LocalHarness;
  laneId: string;
  worktree: string;
  branch: string;
  planned: readonly string[];
  prompt: string;
  spendCapUsd: number;
  model?: string | null;
  allowBash?: readonly string[];
  resumeSessionId?: string | null;
  env?: NodeJS.ProcessEnv;
}

export interface ParsedEventSpend {
  sessionId?: string;
  model?: string;
  cumulativeUsd?: number;
  deltaUsd?: number;
  hasUsage: boolean;
}

function forwardSlashes(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '');
}

/** Validate and normalize a user-supplied --allow-bash command prefix into `Bash(<prefix>:*)`. */
export function validateBashAllowPattern(raw: string): string {
  const trimmed = raw.trim();
  const unwrapped = trimmed.startsWith('Bash(') && trimmed.endsWith(')')
    ? trimmed.slice(5, -1).trim()
    : trimmed;
  const prefix = unwrapped.replace(/:\*$/, '').replace(/\s+\*$/, '').trim();
  if (!prefix || prefix.length > 80) {
    throw new CrewValidationError('UNSAFE_ALLOW_BASH', `--allow-bash entry ${JSON.stringify(raw)} must be a non-empty command prefix <= 80 chars`);
  }
  if (/\*/.test(prefix)) {
    throw new CrewValidationError('UNSAFE_ALLOW_BASH', `--allow-bash entry ${JSON.stringify(raw)} may not contain wildcards in its command prefix`);
  }
  for (const forbidden of FORBIDDEN_BASH_PREFIXES) {
    if (forbidden.test(prefix)) {
      throw new CrewValidationError(
        'UNSAFE_ALLOW_BASH',
        `--allow-bash entry ${JSON.stringify(raw)} is refused by F1 safety bounds (unrestricted shell, network, or merge bypass)`,
      );
    }
  }
  return `Bash(${prefix}:*)`;
}

/** Build a strictly worktree-scoped Claude Code permission allowlist and settings payload. */
export function buildClaudeWorktreePolicy(
  worktreePath: string,
  extraBash: readonly string[] = [],
): ClaudePermissionPolicy {
  const resolved = path.resolve(worktreePath);
  const norm = forwardSlashes(resolved);
  const fileScope = norm.startsWith('/') ? `/${norm}/**` : `//${norm}/**`;
  const scopedFileTools = [
    `Read(${fileScope})`,
    `Edit(${fileScope})`,
    `Write(${fileScope})`,
    `Glob(${fileScope})`,
    `Grep(${fileScope})`,
  ];
  const validatedExtra = extraBash.map(validateBashAllowPattern);
  const allowedTools = [...new Set([...scopedFileTools, ...DEFAULT_WORKTREE_BASH_ALLOWLIST, ...validatedExtra])];
  const disallowedTools = [...CLAUDE_DISALLOWED_TOOLS];
  const settingsJson = JSON.stringify({
    disableAllHooks: true,
    permissions: {
      defaultMode: 'dontAsk',
      allow: allowedTools,
      deny: disallowedTools,
    },
  });
  return { worktree: resolved, allowedTools, disallowedTools, settingsJson };
}

function stripWrappingQuotes(value: string): string {
  return value.replace(/^"(.*)"$/, '$1');
}

function parseOverrideArgs(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((v) => typeof v === 'string')) return parsed;
  } catch {
    // Scalar fallback matching lib/claude-bin.ts.
  }
  return [stripWrappingQuotes(raw.trim())];
}

/** Resolve the local `codex` CLI binary (honors GSTACK_CODEX_BIN / CODEX_BIN + *_ARGS overrides). */
export function resolveCodexCommand(env: NodeJS.ProcessEnv = process.env): ClaudeCommand | null {
  const argsPrefix = parseOverrideArgs(env.GSTACK_CODEX_BIN_ARGS ?? env.CODEX_BIN_ARGS);
  const override = (env.GSTACK_CODEX_BIN ?? env.CODEX_BIN)?.trim();
  const PATH = env.PATH ?? env.Path ?? '';
  if (override) {
    const trimmed = stripWrappingQuotes(override);
    const resolved = path.isAbsolute(trimmed) ? trimmed : Bun.which(trimmed, { PATH });
    return resolved ? { command: resolved, argsPrefix } : null;
  }
  const command = Bun.which('codex', { PATH });
  return command ? { command, argsPrefix: [] } : null;
}

export function buildWorkerBoundaryPrompt(opts: Pick<LaunchBuildOptions, 'laneId' | 'worktree' | 'branch' | 'planned'>): string {
  const scope = opts.planned.length > 0 ? opts.planned.join(', ') : '(worktree files only)';
  return [
    `Local worker lane: ${opts.laneId}`,
    `Worktree: ${path.resolve(opts.worktree)} (branch: ${opts.branch})`,
    `Planned files: ${scope}`,
    'Boundaries:',
    '- Edit files inside this worktree only; stay within your planned files when listed.',
    '- Never run git merge, gh pr merge, or force-push. Leave verified commits on this branch.',
    '- The controller handles merging exclusively through gstack-ship-queue.',
  ].join('\n');
}

/** Fail-closed invariant check on constructed argv before spawning any local worker. */
export function assertSafeLaunchArgs(harness: LocalHarness, args: readonly string[]): void {
  const joined = args.join(' ');
  if (harness === 'claude') {
    if (args.includes('--dangerously-skip-permissions') || args.includes('bypassPermissions')) {
      throw new CrewValidationError('UNSAFE_LAUNCH_ARGS', 'refused: claude lane may never bypass permissions');
    }
    const allowIdx = args.indexOf('--allowedTools');
    const allowList = allowIdx >= 0 ? (args[allowIdx + 1] ?? '').split(',') : [];
    if (allowList.length === 0 || allowList.some((t) => t === 'Bash' || t === 'Bash(*)' || t === 'Bash(**)')) {
      throw new CrewValidationError('UNSAFE_LAUNCH_ARGS', 'refused: claude lane requires worktree-scoped --allowedTools without unrestricted Bash');
    }
    if (!args.includes('--max-budget-usd')) {
      throw new CrewValidationError('UNSAFE_LAUNCH_ARGS', 'refused: claude lane requires --max-budget-usd');
    }
    return;
  }
  if (
    joined.includes('danger-full-access') ||
    args.includes('--dangerously-bypass-approvals-and-sandbox')
  ) {
    throw new CrewValidationError('UNSAFE_LAUNCH_ARGS', 'refused: codex lane may never run outside workspace-write sandbox');
  }
  const sbIdx = args.indexOf('--sandbox');
  if (sbIdx < 0 || args[sbIdx + 1] !== 'workspace-write') {
    throw new CrewValidationError('UNSAFE_LAUNCH_ARGS', 'refused: codex lane must pass --sandbox workspace-write');
  }
}

/** Build the safe, non-interactive CLI invocation for either `claude -p` or `codex exec`. */
export function buildLaunchSpec(opts: LaunchBuildOptions): LaunchSpec {
  const env = opts.env ?? process.env;
  const resolvedWorktree = path.resolve(opts.worktree);
  const boundary = buildWorkerBoundaryPrompt(opts);

  if (opts.harness === 'claude') {
    const cmd = resolveClaudeCommand(env);
    if (!cmd) {
      throw new CrewValidationError(
        'HARNESS_NOT_FOUND',
        'claude CLI not found on PATH (install Claude Code or set GSTACK_CLAUDE_BIN)',
      );
    }
    const policy = buildClaudeWorktreePolicy(resolvedWorktree, opts.allowBash ?? []);
    const args = [
      ...cmd.argsPrefix,
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--permission-mode', 'dontAsk',
      '--allowedTools', policy.allowedTools.join(','),
      '--disallowedTools', policy.disallowedTools.join(','),
      '--strict-mcp-config',
      '--mcp-config', '{"mcpServers":{}}',
      '--settings', policy.settingsJson,
      '--max-budget-usd', opts.spendCapUsd.toFixed(4),
      '--append-system-prompt', boundary,
      ...(opts.model ? ['--model', opts.model] : []),
      ...(opts.resumeSessionId ? ['--resume', opts.resumeSessionId] : []),
    ];
    assertSafeLaunchArgs('claude', args);
    return {
      harness: 'claude',
      command: cmd.command,
      args,
      cwd: resolvedWorktree,
      stdinPrompt: opts.prompt,
      allowedTools: policy.allowedTools,
      disallowedTools: policy.disallowedTools,
    };
  }

  const cmd = resolveCodexCommand(env);
  if (!cmd) {
    throw new CrewValidationError(
      'HARNESS_NOT_FOUND',
      'codex CLI not found on PATH (install Codex CLI or set GSTACK_CODEX_BIN)',
    );
  }
  const args = [
    ...cmd.argsPrefix,
    'exec',
    '-',
    '-C', resolvedWorktree,
    '--sandbox', 'workspace-write',
    '--json',
    '-c', 'approval_policy="never"',
    '-c', 'sandbox_workspace_write.network_access=false',
    ...(opts.model ? ['--model', opts.model] : []),
  ];
  assertSafeLaunchArgs('codex', args);
  return {
    harness: 'codex',
    command: cmd.command,
    args,
    cwd: resolvedWorktree,
    stdinPrompt: `${boundary}\n\nTask:\n${opts.prompt}`,
  };
}

function asObj(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function numField(obj: Record<string, unknown> | null, keys: readonly string[]): number | undefined {
  if (!obj) return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
  }
  return undefined;
}

function priceTokens(usage: Record<string, unknown>, model: string | undefined, harness: LocalHarness): number | undefined {
  const input = numField(usage, ['input_tokens']) ?? 0;
  const output = (numField(usage, ['output_tokens']) ?? 0) + (numField(usage, ['reasoning_output_tokens']) ?? 0);
  const cached = (numField(usage, ['cached_input_tokens', 'cache_read_input_tokens']) ?? 0);
  if (input === 0 && output === 0 && cached === 0) return undefined;
  const effectiveModel = pricingRow(model)
    ? model
    : (harness === 'claude' ? DEFAULT_CLAUDE_FALLBACK_MODEL : DEFAULT_CODEX_FALLBACK_MODEL);
  const usd = estimateCostUsd({ input, output, cached }, effectiveModel);
  return Math.round(usd * 1e6) / 1e6;
}

/** Parse one streaming JSONL event line from `claude -p --output-format stream-json` or `codex exec --json`. */
export function parseEventSpend(
  harness: LocalHarness,
  line: string,
  defaultModel?: string | null,
): ParsedEventSpend {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return { hasUsage: false };
  let raw: unknown;
  try { raw = JSON.parse(trimmed); } catch { return { hasUsage: false }; }
  const obj = asObj(raw);
  if (!obj) return { hasUsage: false };

  const sessionId = typeof obj.session_id === 'string' && obj.session_id
    ? obj.session_id
    : typeof obj.thread_id === 'string' && obj.thread_id
      ? obj.thread_id
      : undefined;
  const msg = asObj(obj.message);
  const model = typeof obj.model === 'string' && obj.model
    ? obj.model
    : typeof msg?.model === 'string' && msg.model
      ? msg.model
      : defaultModel ?? undefined;

  const totalCost = numField(obj, ['total_cost_usd']);
  if (totalCost !== undefined) {
    return { sessionId, model, cumulativeUsd: Math.round(totalCost * 1e6) / 1e6, hasUsage: true };
  }
  const stepCost = numField(obj, ['cost_usd']);
  if (stepCost !== undefined) {
    return { sessionId, model, deltaUsd: Math.round(stepCost * 1e6) / 1e6, hasUsage: true };
  }

  const info = asObj(obj.info) ?? asObj(asObj(obj.payload)?.info) ?? asObj(asObj(obj.msg)?.info);
  const totalSnap = asObj(info?.total_token_usage);
  if (totalSnap) {
    const usd = priceTokens(totalSnap, model, harness);
    return { sessionId, model, ...(usd !== undefined ? { cumulativeUsd: usd } : {}), hasUsage: usd !== undefined };
  }

  const directUsage = asObj(obj.usage);
  if (directUsage) {
    const usd = priceTokens(directUsage, model, harness);
    if (usd !== undefined) {
      // codex exec turn.completed.usage and claude result.usage are running totals.
      const isCumulative = harness === 'codex' || obj.type === 'result';
      return isCumulative
        ? { sessionId, model, cumulativeUsd: usd, hasUsage: true }
        : { sessionId, model, deltaUsd: usd, hasUsage: true };
    }
  }

  const msgUsage = asObj(msg?.usage);
  if (msgUsage) {
    const usd = priceTokens(msgUsage, model, harness);
    if (usd !== undefined) return { sessionId, model, deltaUsd: usd, hasUsage: true };
  }

  return { sessionId, model, hasUsage: false };
}

/** Fold a stream of JSONL lines (aware of per-attempt markers) into total and latest-attempt spend. */
export function summarizeLogSpend(
  harness: LocalHarness,
  text: string,
  defaultModel?: string | null,
): { totalUsd: number; attemptUsd: number; hasUsage: boolean; sessionId: string | null } {
  let priorUsd = 0;
  let cumulativeMax = 0;
  let deltaSum = 0;
  let hasCumulative = false;
  let hasUsage = false;
  let sessionId: string | null = null;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('{') && trimmed.includes('"gstack_crew_attempt"')) {
      try {
        const marker = JSON.parse(trimmed) as { type?: string; prior_spent_usd?: number };
        if (marker.type === 'gstack_crew_attempt') {
          priorUsd = typeof marker.prior_spent_usd === 'number' && Number.isFinite(marker.prior_spent_usd)
            ? marker.prior_spent_usd
            : priorUsd;
          cumulativeMax = 0;
          deltaSum = 0;
          hasCumulative = false;
          hasUsage = false;
          continue;
        }
      } catch {
        // Ignore malformed lines.
      }
    }
    const ev = parseEventSpend(harness, line, defaultModel);
    if (ev.sessionId) sessionId = ev.sessionId;
    if (!ev.hasUsage) continue;
    hasUsage = true;
    if (ev.cumulativeUsd !== undefined) {
      hasCumulative = true;
      cumulativeMax = Math.max(cumulativeMax, ev.cumulativeUsd);
    } else if (ev.deltaUsd !== undefined) {
      deltaSum += ev.deltaUsd;
    }
  }
  const attemptRaw = hasCumulative ? Math.max(cumulativeMax, deltaSum) : deltaSum;
  const attemptUsd = Math.round(attemptRaw * 1e6) / 1e6;
  const totalUsd = Math.round((priorUsd + attemptUsd) * 1e6) / 1e6;
  return { totalUsd, attemptUsd, hasUsage, sessionId };
}
