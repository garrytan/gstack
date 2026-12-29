/**
 * crew-local-policy — per-worktree permission allowlists and sandboxed launch
 * arguments for local `claude -p` and `codex exec` lanes.
 *
 * Enforces F1 safety bounds:
 *   - `claude -p` gets a per-worktree path-scoped tool allowlist, isolated
 *     `--setting-sources ""` and explicit `--tools`, explicit `--disallowedTools`
 *     blocking merge bypasses, host file writes/reads via git flags and escapes,
 *     `dontAsk` permission mode, disabled MCP/hooks, and `--max-budget-usd`.
 *   - `codex exec` always runs with `--sandbox workspace-write`, `-C <worktree>`,
 *     network access off, `approval_policy="never"`, `--json`, and without the
 *     user's MCP servers, apps and plugins.
 */
import * as path from 'node:path';
import { resolveClaudeCommand, type ClaudeCommand } from '../../lib/claude-bin';
import { codexCatalogOverrideArgs } from '../../lib/codex-model-catalog';
import { codexServiceArgs, hasCodexServiceArgs } from '../../lib/codex-services';
import { CODEX_EFFORT_LEVELS, type CodexEffort } from '../../lib/model-catalog';

export const DEFAULT_CODEX_LANE_EFFORT: CodexEffort = 'high';
const CODEX_EFFORT_SET = new Set<string>(CODEX_EFFORT_LEVELS);

/** Validate an unattended Codex lane's reasoning effort (defaults to high; always rejects persistent). */
export function validateCodexLaneEffort(raw?: string | null): CodexEffort {
  if (raw == null || raw.trim() === '') return DEFAULT_CODEX_LANE_EFFORT;
  const val = raw.trim().toLowerCase();
  if (val === 'persistent') {
    throw new CrewValidationError(
      'UNSAFE_LAUNCH_ARGS',
      'refused: codex lane cannot use model_reasoning_effort="persistent" (unattended workers require a fixed effort level such as high)',
    );
  }
  if (!CODEX_EFFORT_SET.has(val)) {
    throw new CrewValidationError(
      'UNSAFE_LAUNCH_ARGS',
      `refused: codex lane effort ${JSON.stringify(raw)} is not a supported fixed effort level (${CODEX_EFFORT_LEVELS.join(', ')})`,
    );
  }
  return val as CodexEffort;
}
import {
  CrewValidationError,
  validateModelId,
  validateSessionId,
  type LocalHarness,
} from './crew-local-types';

/** Safe repo-local shell prefixes allowed inside a Claude worktree by default. */
export const DEFAULT_WORKTREE_BASH_ALLOWLIST: readonly string[] = Object.freeze([
  'Bash(git status:*)',
  'Bash(git diff:*)',
  'Bash(git log:*)',
  'Bash(git add:*)',
  'Bash(git commit:*)',
  'Bash(git branch --show-current:*)',
  'Bash(git branch --list:*)',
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

/** Built-in Claude tools permitted in a local worktree (explicitly excludes WebFetch/WebSearch/Agent). */
export const CLAUDE_ALLOWED_BUILTIN_TOOLS = 'Read,Edit,Write,Glob,Grep,Bash';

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
  'Bash(git -c *)',
  'Bash(git --config*)',
  'Bash(git --git-dir*)',
  'Bash(git --work-tree*)',
  'Bash(git branch -f:*)',
  'Bash(git branch --force:*)',
  'Bash(git branch -D:*)',
  'Bash(git branch -d:*)',
  'Bash(git branch -m:*)',
  'Bash(git branch -M:*)',
  'Bash(git diff --no-index:*)',
  'Bash(git diff *--no-index*)',
  'Bash(git diff *--output*)',
  'Bash(git diff *-o *)',
  'Bash(git show *--output*)',
  'Bash(git log *--output*)',
  'Bash(git commit *-F*)',
  'Bash(git commit *--file*)',
  'Bash(sudo:*)',
  'Bash(rm -rf /:*)',
  'Bash(rm -rf ~:*)',
  'Bash(curl:*)',
  'Bash(wget:*)',
]);

const SAFE_BASH_PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]*(?: [A-Za-z0-9._:@=+-]+)*$/;
const FORBIDDEN_COMMAND_ROOTS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'csh', 'fish', 'cmd', 'powershell', 'pwsh',
  'sudo', 'su', 'doas', 'ssh', 'scp', 'rsync', 'nc', 'netcat', 'curl', 'wget',
  'eval', 'exec', 'env', 'xargs', 'find', 'python', 'python3', 'node', 'ruby', 'perl',
  'chmod', 'chown', 'kill', 'pkill', 'killall', 'dd', 'mkfs', 'mount', 'umount', 'rm', 'gh',
]);

// Commands with dangerous global flags or subcommands require a strict positive allowlist (no leading global flags).
const POSITIVE_SUBCOMMAND_ALLOWLIST: Record<string, readonly RegExp[]> = {
  git: [
    /^git status(?: |$)/,
    /^git log(?: |$)/,
    /^git show(?: |$)/,
    /^git diff(?: |$)/,
    /^git add(?: |$)/,
    /^git commit(?: |$)/,
    /^git rev-parse(?: |$)/,
    /^git branch (?:--show-current|--list)(?: |$)/,
  ],
  bun: [/^bun (?:test|run)(?: |$)/],
  npm: [/^npm (?:test|run)(?: |$)/],
  pnpm: [/^pnpm (?:test|run)(?: |$)/],
  yarn: [/^yarn (?:test|run)(?: |$)/],
  cargo: [/^cargo (?:test|check|clippy|build)(?: |$)/],
  go: [/^go (?:test|vet|build)(?: |$)/],
};

const FORBIDDEN_GIT_LONG_FLAGS = [
  '--config', '--git-dir', '--work-tree', '--no-index', '--output', '--file',
] as const;
const FORBIDDEN_GIT_SHORT_FLAGS = ['-c', '-o', '-F'] as const;

function hasForbiddenGitFlag(prefix: string): boolean {
  const tokens = prefix.split(' ');
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i]!;
    for (const lf of FORBIDDEN_GIT_LONG_FLAGS) {
      if (tok === lf || tok.startsWith(`${lf}=`)) return true;
    }
    for (const sf of FORBIDDEN_GIT_SHORT_FLAGS) {
      if (tok === sf || tok.startsWith(sf)) return true;
    }
  }
  return false;
}

const UNSAFE_WORKTREE_CHARS_RE = /[\x00-\x1f\x7f,*?\[\]{}()]/;
const SCOPED_FILE_TOOL_RE = /^(?:Read|Edit|Write|Glob|Grep)\(\/\/([^\x00-\x1f\x7f,*?\[\]{}()]+)\/\*\*\)$/;
const SCOPED_BASH_TOOL_RE = /^Bash\(([^,()\x00-\x1f\x7f]+):\*\)$/;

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
  effort?: string | null;
  allowBash?: readonly string[];
  resumeSessionId?: string | null;
  env?: NodeJS.ProcessEnv;
}

function forwardSlashes(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '');
}

const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;

function resolveWorktreePath(worktreePath: string): string {
  return WINDOWS_DRIVE_RE.test(worktreePath) ? path.win32.resolve(worktreePath) : path.resolve(worktreePath);
}

/** Validate and normalize a user-supplied --allow-bash command prefix into `Bash(<prefix>:*)`. */
export function validateBashAllowPattern(raw: string): string {
  const trimmed = raw.trim();
  const unwrapped = trimmed.startsWith('Bash(') && trimmed.endsWith(')')
    ? trimmed.slice(5, -1).trim()
    : trimmed;
  const prefix = unwrapped.replace(/:\*$/, '').replace(/\s+\*$/, '').replace(/\s+/g, ' ').trim();
  if (!prefix || prefix.length > 80) {
    throw new CrewValidationError(
      'UNSAFE_ALLOW_BASH',
      `--allow-bash entry ${JSON.stringify(raw)} must be a non-empty command prefix <= 80 chars`,
    );
  }
  if (/[/\\,()'"*;|&`$<>\x00-\x1f]/.test(prefix) || !SAFE_BASH_PREFIX_RE.test(prefix)) {
    throw new CrewValidationError(
      'UNSAFE_ALLOW_BASH',
      `--allow-bash entry ${JSON.stringify(raw)} contains forbidden path, delimiter, or shell syntax`,
    );
  }
  const root = prefix.split(' ')[0]!.toLowerCase().replace(/\.exe$/, '');
  if (FORBIDDEN_COMMAND_ROOTS.has(root)) {
    throw new CrewValidationError(
      'UNSAFE_ALLOW_BASH',
      `--allow-bash entry ${JSON.stringify(raw)} is refused by F1 safety bounds (unrestricted shell, system tool, network, or merge bypass)`,
    );
  }
  const allowedSubcmds = POSITIVE_SUBCOMMAND_ALLOWLIST[root];
  if (allowedSubcmds) {
    const lc = prefix.toLowerCase();
    if (!allowedSubcmds.some((re) => re.test(lc))) {
      throw new CrewValidationError(
        'UNSAFE_ALLOW_BASH',
        `--allow-bash entry ${JSON.stringify(raw)} is refused by F1 safety bounds (${root} only permits safe test/status subcommands with no leading flags)`,
      );
    }
    if (root === 'git' && hasForbiddenGitFlag(prefix)) {
      throw new CrewValidationError(
        'UNSAFE_ALLOW_BASH',
        `--allow-bash entry ${JSON.stringify(raw)} contains a forbidden git flag`,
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
  const resolved = resolveWorktreePath(worktreePath);
  if (UNSAFE_WORKTREE_CHARS_RE.test(resolved) || resolved.split(/[\\/]/).includes('..')) {
    throw new CrewValidationError(
      'UNSAFE_WORKTREE_PATH',
      `worktree path ${JSON.stringify(resolved)} contains glob, traversal, or delimiter characters that cannot be safely scoped in --allowedTools`,
    );
  }
  const norm = forwardSlashes(resolved);
  const drive = /^([A-Za-z]):\//.exec(norm);
  const fileScope = drive
    ? `//${drive[1]!.toLowerCase()}${norm.slice(2)}/**`
    : norm.startsWith('/') ? `/${norm}/**` : `//${norm}/**`;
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

export function buildWorkerBoundaryPrompt(opts: Pick<LaunchBuildOptions, 'harness' | 'laneId' | 'worktree' | 'branch' | 'planned' | 'allowBash'>): string {
  const scope = opts.planned.length > 0 ? opts.planned.join(', ') : '(worktree files only)';
  const commitLine = opts.harness === 'codex'
    ? '- Never run git merge, gh pr merge, or force-push. Leave verified edits in this worktree (Codex workspace-write keeps linked .git metadata read-only; if git commit is blocked by the sandbox, leave clean verified files for the operator to commit).'
    : '- Never run git merge, gh pr merge, or force-push. Leave verified commits on this branch.';
  const shell = [...DEFAULT_WORKTREE_BASH_ALLOWLIST.map((rule) => rule.slice('Bash('.length, -':*)'.length)), ...(opts.allowBash ?? [])];
  const shellLines = opts.harness === 'codex' ? [] : [
    `- Your shell runs only commands that begin with: ${[...new Set(shell)].join(', ')}. Loops, heredocs and anything else are denied, and one denial doesn't mean the shell is off. Read files with Read, Glob and Grep.`,
    '- Commit with git add <files>, then git commit -m "<message>"; git commit -F is denied.',
  ];
  return [
    `Local worker lane: ${opts.laneId}`,
    `Worktree: ${path.resolve(opts.worktree)} (branch: ${opts.branch})`,
    `Planned files: ${scope}`,
    'Boundaries:',
    '- Edit files inside this worktree only; stay within your planned files when listed.',
    commitLine,
    ...shellLines,
    '- The controller handles merging exclusively through gstack-ship-queue.',
  ].join('\n');
}

function flagValues(args: readonly string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === flag && i + 1 < args.length) out.push(args[++i]!);
    else if (a.startsWith(`${flag}=`)) out.push(a.slice(flag.length + 1));
  }
  return out;
}

function validateAllowedToolEntry(entry: string): void {
  const fileMatch = SCOPED_FILE_TOOL_RE.exec(entry);
  if (fileMatch) {
    const scopePath = fileMatch[1]!;
    if (!scopePath.split('/').includes('..')) return;
  }
  if (DEFAULT_WORKTREE_BASH_ALLOWLIST.includes(entry)) return;
  const m = SCOPED_BASH_TOOL_RE.exec(entry);
  if (m) {
    validateBashAllowPattern(m[1]!);
    return;
  }
  throw new CrewValidationError('UNSAFE_LAUNCH_ARGS', `refused: --allowedTools entry ${JSON.stringify(entry)} violates F1 worktree allowlist`);
}

/** Fail-closed invariant check on constructed argv before spawning any local worker. */
export function assertSafeLaunchArgs(harness: LocalHarness, args: readonly string[]): void {
  if (harness === 'claude') {
    for (const tok of args) {
      if (tok === '--dangerously-skip-permissions' || tok.startsWith('--dangerously-skip-permissions=') || tok === 'bypassPermissions' || tok === '--permission-mode=bypassPermissions') {
        throw new CrewValidationError('UNSAFE_LAUNCH_ARGS', 'refused: claude lane may never bypass permissions');
      }
    }
    const permModes = flagValues(args, '--permission-mode');
    if (permModes.length === 0 || permModes.some((m) => m !== 'dontAsk')) {
      throw new CrewValidationError('UNSAFE_LAUNCH_ARGS', 'refused: claude lane must use --permission-mode dontAsk');
    }
    const settingSources = flagValues(args, '--setting-sources');
    if (settingSources.length === 0 || settingSources.some((s) => s !== '')) {
      throw new CrewValidationError('UNSAFE_LAUNCH_ARGS', 'refused: claude lane must isolate settings with --setting-sources ""');
    }
    const toolsSpecs = flagValues(args, '--tools');
    if (toolsSpecs.length === 0 || toolsSpecs.some((t) => t !== CLAUDE_ALLOWED_BUILTIN_TOOLS)) {
      throw new CrewValidationError('UNSAFE_LAUNCH_ARGS', 'refused: claude lane must restrict built-in tools with --tools');
    }
    const allowSpecs = flagValues(args, '--allowedTools');
    if (allowSpecs.length === 0) {
      throw new CrewValidationError('UNSAFE_LAUNCH_ARGS', 'refused: claude lane requires worktree-scoped --allowedTools');
    }
    for (const spec of allowSpecs) {
      const entries = spec.split(',');
      if (entries.length === 0) throw new CrewValidationError('UNSAFE_LAUNCH_ARGS', 'refused: empty --allowedTools');
      for (const entry of entries) validateAllowedToolEntry(entry);
    }
    if (flagValues(args, '--max-budget-usd').length === 0) {
      throw new CrewValidationError('UNSAFE_LAUNCH_ARGS', 'refused: claude lane requires --max-budget-usd');
    }
    return;
  }

  for (const tok of args) {
    if (tok.includes('danger-full-access') || tok === '--dangerously-bypass-approvals-and-sandbox' || tok.startsWith('--dangerously-bypass-approvals-and-sandbox=')) {
      throw new CrewValidationError('UNSAFE_LAUNCH_ARGS', 'refused: codex lane may never run outside workspace-write sandbox');
    }
  }
  const sandboxes = [...flagValues(args, '--sandbox'), ...flagValues(args, '-s')];
  if (sandboxes.length === 0 || sandboxes.some((s) => s !== 'workspace-write')) {
    throw new CrewValidationError('UNSAFE_LAUNCH_ARGS', 'refused: codex lane must pass --sandbox workspace-write');
  }
  const configs = flagValues(args, '-c');
  if (!configs.includes('sandbox_workspace_write.network_access=false')) {
    throw new CrewValidationError('UNSAFE_LAUNCH_ARGS', 'refused: codex lane must disable sandbox network access');
  }
  if (!hasCodexServiceArgs(args)) {
    throw new CrewValidationError('UNSAFE_LAUNCH_ARGS', "refused: codex lane must switch off the user's mcp_servers, apps and plugins (lib/codex-services.ts)");
  }
  const effortConfigs = configs
    .map((c) => /^model_reasoning_effort\s*=\s*(.+)$/.exec(c)?.[1]?.trim())
    .filter((v): v is string => v !== undefined);
  if (effortConfigs.length === 0) {
    throw new CrewValidationError('UNSAFE_LAUNCH_ARGS', 'refused: codex lane must pin a fixed -c model_reasoning_effort=<level>');
  }
  for (const rawVal of effortConfigs) {
    const unquoted = rawVal.replace(/^(['"])(.*)\1$/, '$2').trim().toLowerCase();
    if (unquoted === 'persistent') {
      throw new CrewValidationError('UNSAFE_LAUNCH_ARGS', 'refused: codex lane may never run with model_reasoning_effort="persistent"');
    }
    if (!CODEX_EFFORT_SET.has(unquoted)) {
      throw new CrewValidationError('UNSAFE_LAUNCH_ARGS', `refused: codex lane model_reasoning_effort=${rawVal} is not an allowed fixed level`);
    }
  }
}

/** Build the safe, non-interactive CLI invocation for either `claude -p` or `codex exec`. */
export function buildLaunchSpec(opts: LaunchBuildOptions): LaunchSpec {
  const env = opts.env ?? process.env;
  const resolvedWorktree = path.resolve(opts.worktree);
  const boundary = buildWorkerBoundaryPrompt(opts);
  const model = validateModelId(opts.model);
  const resumeSessionId = validateSessionId(opts.resumeSessionId);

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
      '--setting-sources', '',
      '--tools', CLAUDE_ALLOWED_BUILTIN_TOOLS,
      '--allowedTools', policy.allowedTools.join(','),
      '--disallowedTools', policy.disallowedTools.join(','),
      '--strict-mcp-config',
      '--mcp-config', '{"mcpServers":{}}',
      '--settings', policy.settingsJson,
      '--max-budget-usd', opts.spendCapUsd.toFixed(4),
      '--append-system-prompt', boundary,
      ...(model ? [`--model=${model}`] : []),
      ...(resumeSessionId ? [`--resume=${resumeSessionId}`] : []),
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
  const effort = validateCodexLaneEffort(opts.effort);
  const args = [
    ...cmd.argsPrefix,
    'exec',
    '-',
    '-C', resolvedWorktree,
    '--sandbox', 'workspace-write',
    '--json',
    '-c', 'approval_policy="never"',
    '-c', 'sandbox_workspace_write.network_access=false',
    ...codexServiceArgs({ codexBin: cmd.command, codexArgsPrefix: cmd.argsPrefix, cwd: resolvedWorktree, env }),
    '-c', `model_reasoning_effort="${effort}"`,
    ...(model ? [`--model=${model}`] : []),
  ];
  args.push(...codexCatalogOverrideArgs({
    model: model ?? undefined,
    fallbackConfigModel: true,
    args,
    env,
    codexBin: cmd.command,
    codexArgsPrefix: cmd.argsPrefix,
  }));
  assertSafeLaunchArgs('codex', args);
  return {
    harness: 'codex',
    command: cmd.command,
    args,
    cwd: resolvedWorktree,
    stdinPrompt: `${boundary}\n\nTask:\n${opts.prompt}`,
  };
}
