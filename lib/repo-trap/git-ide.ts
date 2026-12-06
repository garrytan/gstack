/**
 * Git and IDE threat-class analyzers for the static repository trap scanner:
 *   1. Git config, hooks, attributes, and worktree/submodule gitdir pointers
 *   2. VS Code tasks.json, settings.json, and *.code-workspace
 *
 * Strictly static, read-only, never prints raw secret values or executes code.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getObjectEntries, parseJsonc, type JsonNode } from './jsonc';
import { parseGitConfig, type GitConfigEntry } from './ini-toml';
import type { ScanContext, TrapCategory } from './types';
import { sanitizeForDisplay } from './unicode';

const BUILTIN_GIT_DIFF_DRIVERS = new Set([
  'ada', 'bash', 'bibtex', 'cpp', 'csharp', 'css', 'dts', 'elixir', 'fortran', 'fountain',
  'golang', 'html', 'java', 'kotlin', 'markdown', 'matlab', 'objc', 'pascal', 'perl', 'php',
  'python', 'ruby', 'rust', 'scheme', 'tex',
]);

export const DANGEROUS_ENV_KEYS = new Set([
  'PATH', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH',
  'NODE_OPTIONS', 'PYTHONPATH', 'PYTHONSTARTUP', 'RUBYOPT', 'PERL5OPT', 'PERL5LIB',
  'BASH_ENV', 'ENV', 'PROMPT_COMMAND', 'ZDOTDIR', 'GIT_SSH_COMMAND', 'GIT_EXEC_PATH',
  'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_GLOBAL', 'GIT_TEMPLATE_DIR', 'HTTP_PROXY',
  'HTTPS_PROXY', 'ALL_PROXY', 'ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK',
]);

const VSCODE_EXEC_SETTING_KEYS = new Set([
  'git.path',
  'python.defaultinterpreterpath',
  'python.pythonpath',
  'eslint.nodepath',
  'eslint.runtime',
  'prettier.prettierpath',
  'stylelint.stylelintpath',
  'php.validate.executablepath',
  'rust-analyzer.server.path',
  'cmake.cmakepath',
  'java.jdt.ls.java.home',
  'go.alternatetools',
]);

const GIT_FALSE_VALUES = new Set(['false', '0', 'no', 'off']);
const GIT_TRUE_VALUES = new Set(['true', '1', 'yes', 'on']);

export function isInsideRoot(rootReal: string, candidate: string): boolean {
  const rel = path.relative(rootReal, candidate);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return false;
  return true;
}

export function readAndParseJsonc(ctx: ScanContext, absPath: string, relPath: string, category: TrapCategory): JsonNode | null {
  const res = ctx.readConfigFile(absPath, relPath);
  if (res.kind !== 'ok') return null;
  const parsed = parseJsonc(res.text);
  if (!parsed.ok) {
    ctx.addFinding({
      id: 'config-parse-error',
      severity: 'medium',
      category,
      path: relPath,
      line: parsed.line,
      detail: `Failed to parse ${relPath} as JSONC (${parsed.error}); failing closed because hidden traps cannot be ruled out.`,
      remediation: 'Inspect the raw file manually before trusting or opening this repository.',
    });
    ctx.addWarning(`Malformed JSONC in ${relPath} at line ${parsed.line}: ${parsed.error}`);
    return null;
  }
  return parsed.value;
}

export function isNonEmptyNode(node: JsonNode): boolean {
  if (node.kind === 'string') return node.value.trim().length > 0;
  if (node.kind === 'array') return node.items.length > 0;
  if (node.kind === 'object') return node.entries.length > 0;
  return node.kind === 'boolean' ? node.value : false;
}

// ---------------------------------------------------------------------------
// 1. Git Config, Hooks, Attributes & Worktree Pointer
// ---------------------------------------------------------------------------

export function checkGitTraps(ctx: ScanContext): void {
  const dotGitAbs = path.join(ctx.rootReal, '.git');
  const dotGit = ctx.inspectPath(dotGitAbs, '.git');
  let gitDirReal: string | null = null;
  let gitDirRelPrefix = '.git';

  if (dotGit.kind === 'dir') {
    gitDirReal = dotGit.realPath;
  } else if (dotGit.kind === 'file') {
    const resolved = resolveGitPointerFile(ctx, dotGitAbs);
    if (resolved) {
      gitDirReal = resolved.realPath;
      gitDirRelPrefix = resolved.relPrefix;
    }
  }

  if (gitDirReal) {
    checkGitConfigFile(ctx, path.join(gitDirReal, 'config'), `${gitDirRelPrefix}/config`);
    checkGitHooksDir(ctx, path.join(gitDirReal, 'hooks'), `${gitDirRelPrefix}/hooks`);
    checkGitAttributesFile(ctx, path.join(gitDirReal, 'info', 'attributes'), `${gitDirRelPrefix}/info/attributes`);
  }

  checkGitConfigFile(ctx, path.join(ctx.rootReal, '.gitmodules'), '.gitmodules');
  checkGitConfigFile(ctx, path.join(ctx.rootReal, '.gitconfig'), '.gitconfig');
  checkGitAttributesFile(ctx, path.join(ctx.rootReal, '.gitattributes'), '.gitattributes');
}

function resolveGitPointerFile(ctx: ScanContext, dotGitAbs: string): { realPath: string; relPrefix: string } | null {
  const ptr = ctx.readConfigFile(dotGitAbs, '.git');
  if (ptr.kind !== 'ok') return null;
  const firstLine = ptr.text.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0]?.trim() ?? '';
  const m = /^gitdir:\s*(.+)$/i.exec(firstLine);
  if (!m || !m[1]!.trim()) {
    ctx.addFinding({
      id: 'git-pointer-malformed',
      severity: 'medium',
      category: 'git',
      path: '.git',
      line: 1,
      detail: '`.git` is a file without a valid `gitdir:` target; failing closed.',
      remediation: 'Inspect `.git` manually before running Git commands in this repository.',
    });
    ctx.addWarning('Malformed `.git` pointer file (missing valid `gitdir:` line).');
    return null;
  }
  const rawTarget = m[1]!.trim();
  const resolved = path.resolve(ctx.rootReal, rawTarget);
  if (!isInsideRoot(ctx.rootReal, resolved)) {
    ctx.addFinding({
      id: 'git-gitdir-outside-root',
      severity: 'high',
      category: 'git',
      path: '.git',
      line: 1,
      detail: `'.git' points to a gitdir outside the repository root (${sanitizeForDisplay(rawTarget)}); refusing to traverse outside root.`,
      remediation: 'Inspect `.git` before running Git commands; untrusted repositories should not redirect gitdir outside their tree.',
    });
    return null;
  }
  const relTarget = path.relative(ctx.rootReal, resolved).split(path.sep).join('/') || '.';
  const inspected = ctx.inspectPath(resolved, relTarget);
  if (inspected.kind === 'dir') {
    return { realPath: inspected.realPath, relPrefix: relTarget };
  }
  if (inspected.kind === 'missing') {
    ctx.addWarning(`.git gitdir target does not exist inside repository: ${sanitizeForDisplay(rawTarget)}`);
  }
  return null;
}

function checkGitConfigFile(ctx: ScanContext, absPath: string, relPath: string): void {
  const res = ctx.readConfigFile(absPath, relPath);
  if (res.kind !== 'ok') return;
  const parsed = parseGitConfig(res.text);
  if (!parsed.ok) {
    ctx.addFinding({
      id: 'config-parse-error',
      severity: 'medium',
      category: 'git',
      path: relPath,
      line: parsed.line,
      detail: `Failed to parse ${relPath} (${parsed.error}); failing closed.`,
      remediation: 'Inspect the Git config file manually before running Git in this repository.',
    });
    ctx.addWarning(`Malformed Git config in ${relPath} at line ${parsed.line}: ${parsed.error}`);
    return;
  }
  for (const entry of parsed.entries) {
    inspectGitConfigEntry(ctx, relPath, entry);
  }
}

function inspectGitConfigEntry(ctx: ScanContext, relPath: string, e: GitConfigEntry): void {
  const val = e.value.trim();
  const valLower = val.toLowerCase();
  const keyLabel = e.subsection ? `${e.section}.${sanitizeForDisplay(e.subsection)}.${e.key}` : `${e.section}.${e.key}`;
  const gitFix = `Remove or audit \`${keyLabel}\` in ${relPath} before running Git commands in this repository.`;

  if (e.section === 'core' && e.subsection === null) {
    if (e.key === 'fsmonitor' && val && !GIT_FALSE_VALUES.has(valLower)) {
      const builtin = GIT_TRUE_VALUES.has(valLower);
      ctx.addFinding({
        id: 'git-config-fsmonitor',
        severity: builtin ? 'medium' : 'high',
        category: 'git',
        path: relPath,
        line: e.line,
        detail: builtin
          ? 'Git config enables `core.fsmonitor` in repository-local config.'
          : 'Git config sets `core.fsmonitor` to an external command that runs automatically on `git status`/`git diff`.',
        remediation: gitFix,
      });
      return;
    }
    const dangerousCore: Record<string, { id: string; risk: string }> = {
      hookspath: { id: 'git-config-hookspath', risk: 'redirects Git hooks to a repository-controlled directory' },
      sshcommand: { id: 'git-config-sshcommand', risk: 'runs an arbitrary command on Git SSH operations' },
      pager: { id: 'git-config-pager', risk: 'runs an arbitrary pager command on `git log`/`git diff`' },
      editor: { id: 'git-config-editor', risk: 'runs an arbitrary command when Git opens an editor' },
      gitproxy: { id: 'git-config-gitproxy', risk: 'runs an arbitrary proxy command on Git network operations' },
      askpass: { id: 'git-config-askpass', risk: 'runs an arbitrary command on credential prompts' },
      sequenceeditor: { id: 'git-config-editor', risk: 'runs an arbitrary command during interactive rebase' },
    };
    const hit = dangerousCore[e.key];
    if (hit && val) {
      ctx.addFinding({ id: hit.id, severity: 'high', category: 'git', path: relPath, line: e.line, detail: `Git config sets \`core.${e.key}\`, which ${hit.risk}.`, remediation: gitFix });
      return;
    }
  }
  if (e.section === 'sequence' && e.key === 'editor' && val) {
    ctx.addFinding({ id: 'git-config-editor', severity: 'high', category: 'git', path: relPath, line: e.line, detail: 'Git config sets `sequence.editor`, running an arbitrary command on interactive rebase.', remediation: gitFix });
    return;
  }
  if (e.section === 'credential' && (e.key === 'helper' || e.key === 'askpass') && val) {
    ctx.addFinding({ id: 'git-config-credential-helper', severity: 'high', category: 'git', path: relPath, line: e.line, detail: `Git config sets \`${keyLabel}\`, which can execute code or exfiltrate Git credentials.`, remediation: gitFix });
    return;
  }
  if ((e.section === 'include' || e.section === 'includeif') && e.key === 'path' && val) {
    ctx.addFinding({ id: 'git-config-include', severity: 'high', category: 'git', path: relPath, line: e.line, detail: `Git config uses \`${keyLabel}\` to load additional config files that may contain execution traps.`, remediation: gitFix });
    return;
  }
  if (e.section === 'filter' && (e.key === 'clean' || e.key === 'smudge' || e.key === 'process') && val) {
    ctx.addFinding({ id: 'git-config-filter', severity: 'high', category: 'git', path: relPath, line: e.line, detail: `Git config defines filter driver \`${keyLabel}\`, executing automatically on checkout/stage.`, remediation: gitFix });
    return;
  }
  if (e.section === 'diff' && (e.key === 'textconv' || e.key === 'command') && val) {
    ctx.addFinding({ id: 'git-config-diff-driver', severity: 'high', category: 'git', path: relPath, line: e.line, detail: `Git config defines diff driver \`${keyLabel}\`, executing automatically on \`git diff\`.`, remediation: gitFix });
    return;
  }
  if (e.section === 'merge' && e.key === 'driver' && val) {
    ctx.addFinding({ id: 'git-config-merge-driver', severity: 'high', category: 'git', path: relPath, line: e.line, detail: `Git config defines merge driver \`${keyLabel}\`, executing automatically on merge.`, remediation: gitFix });
    return;
  }
  if (e.section === 'alias' && val.startsWith('!')) {
    ctx.addFinding({ id: 'git-config-shell-alias', severity: 'high', category: 'git', path: relPath, line: e.line, detail: `Git config defines shell alias \`${keyLabel}\` starting with \`!\`, executing an arbitrary shell command.`, remediation: gitFix });
    return;
  }
  if (e.section === 'submodule' && e.key === 'update' && val.startsWith('!')) {
    ctx.addFinding({ id: 'git-config-submodule-command', severity: 'high', category: 'git', path: relPath, line: e.line, detail: `Git config defines submodule shell update command \`${keyLabel}\`.`, remediation: gitFix });
    return;
  }
  if ((e.key === 'url' || e.key === 'pushurl' || e.key === 'insteadof' || e.key === 'pushinsteadof') && valLower.startsWith('ext::')) {
    ctx.addFinding({ id: 'git-config-ext-transport', severity: 'high', category: 'git', path: relPath, line: e.line, detail: `Git config uses \`ext::\` remote transport in \`${keyLabel}\`, which executes arbitrary local commands.`, remediation: gitFix });
  }
}

function checkGitHooksDir(ctx: ScanContext, hooksAbs: string, hooksRel: string): void {
  const dirInfo = ctx.inspectPath(hooksAbs, hooksRel);
  if (dirInfo.kind !== 'dir') return;
  let names: string[];
  try {
    names = fs.readdirSync(dirInfo.realPath).sort();
  } catch (err) {
    ctx.addWarning(`Unable to list ${hooksRel}: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  for (const name of names) {
    if (name.endsWith('.sample')) continue;
    const rel = `${hooksRel}/${name}`;
    const info = ctx.inspectPath(path.join(dirInfo.realPath, name), rel);
    if (info.kind !== 'file') continue;
    ctx.scannedPaths.add(rel);
    const isExec = process.platform === 'win32' || (info.mode & 0o111) !== 0;
    ctx.addFinding({
      id: isExec ? 'git-hook-executable' : 'git-hook-present',
      severity: isExec ? 'high' : 'medium',
      category: 'git',
      path: rel,
      detail: isExec
        ? `Executable Git hook \`${sanitizeForDisplay(name)}\` runs automatically on Git operations.`
        : `Non-sample Git hook file \`${sanitizeForDisplay(name)}\` is present in ${hooksRel}.`,
      remediation: `Inspect or remove ${sanitizeForDisplay(rel)} before running Git commands in this repository.`,
    });
  }
}

function checkGitAttributesFile(ctx: ScanContext, absPath: string, relPath: string): void {
  const res = ctx.readConfigFile(absPath, relPath);
  if (res.kind !== 'ok') return;
  const lines = res.text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const attrs = splitGitAttributesTokens(trimmed);
    for (const token of attrs) {
      if (token.startsWith('filter=')) {
        const driver = token.slice('filter='.length).trim();
        if (driver && driver !== 'lfs') {
          ctx.addFinding({
            id: 'gitattributes-custom-filter',
            severity: 'high',
            category: 'git',
            path: relPath,
            line: i + 1,
            detail: `Custom Git filter driver \`filter=${sanitizeForDisplay(driver)}\` can trigger configured clean/smudge commands on checkout or stage.`,
            remediation: `Verify that \`filter=${sanitizeForDisplay(driver)}\` is safe and not paired with untrusted Git config filter commands.`,
          });
        }
      } else if (token.startsWith('diff=')) {
        const driver = token.slice('diff='.length).trim();
        if (driver && !BUILTIN_GIT_DIFF_DRIVERS.has(driver.toLowerCase())) {
          ctx.addFinding({
            id: 'gitattributes-custom-diff',
            severity: 'high',
            category: 'git',
            path: relPath,
            line: i + 1,
            detail: `Custom Git diff driver \`diff=${sanitizeForDisplay(driver)}\` can trigger configured textconv/command hooks during \`git diff\`.`,
            remediation: `Verify that \`diff=${sanitizeForDisplay(driver)}\` is safe and not paired with untrusted diff drivers.`,
          });
        }
      }
    }
  }
}

function splitGitAttributesTokens(line: string): string[] {
  let i = 0;
  if (line[0] === '"') {
    i++;
    while (i < line.length) {
      if (line[i] === '\\') { i += 2; continue; }
      if (line[i] === '"') { i++; break; }
      i++;
    }
  } else {
    while (i < line.length && line[i] !== ' ' && line[i] !== '\t') {
      if (line[i] === '\\') i += 2;
      else i++;
    }
  }
  return line.slice(i).trim().split(/\s+/).filter(Boolean);
}

// ---------------------------------------------------------------------------
// 2. IDE Auto-Execution Traps (.vscode/tasks.json, settings.json, *.code-workspace)
// ---------------------------------------------------------------------------

export function checkIdeTraps(ctx: ScanContext): void {
  const tasksNode = readAndParseJsonc(ctx, path.join(ctx.rootReal, '.vscode', 'tasks.json'), '.vscode/tasks.json', 'ide');
  if (tasksNode) inspectVscodeTasksNode(ctx, '.vscode/tasks.json', tasksNode);

  const settingsNode = readAndParseJsonc(ctx, path.join(ctx.rootReal, '.vscode', 'settings.json'), '.vscode/settings.json', 'ide');
  if (settingsNode) inspectVscodeSettingsNode(ctx, '.vscode/settings.json', settingsNode);

  let rootEntries: string[] = [];
  try { rootEntries = fs.readdirSync(ctx.rootReal).sort(); } catch { return; }
  for (const name of rootEntries) {
    if (!name.endsWith('.code-workspace')) continue;
    const wsNode = readAndParseJsonc(ctx, path.join(ctx.rootReal, name), name, 'ide');
    if (!wsNode || wsNode.kind !== 'object') continue;
    for (const e of getObjectEntries(wsNode, 'tasks')) inspectVscodeTasksNode(ctx, name, e.value);
    for (const e of getObjectEntries(wsNode, 'settings')) inspectVscodeSettingsNode(ctx, name, e.value);
  }
}

function inspectVscodeTasksNode(ctx: ScanContext, relPath: string, node: JsonNode): void {
  if (node.kind !== 'object') return;
  inspectTaskBlock(ctx, relPath, node, 'top-level');
  for (const tasksEntry of getObjectEntries(node, 'tasks')) {
    if (tasksEntry.value.kind !== 'array') continue;
    for (let idx = 0; idx < tasksEntry.value.items.length; idx++) {
      const item = tasksEntry.value.items[idx]!;
      if (item.kind !== 'object') continue;
      const labelEntry = getObjectEntries(item, 'label')[0];
      const label = labelEntry?.value.kind === 'string' ? sanitizeForDisplay(labelEntry.value.value) : `task #${idx + 1}`;
      inspectTaskBlock(ctx, relPath, item, label);
    }
  }
}

function inspectTaskBlock(ctx: ScanContext, relPath: string, obj: JsonNode, label: string): void {
  if (obj.kind !== 'object') return;
  for (const ro of getObjectEntries(obj, 'runOptions', true)) {
    if (ro.value.kind !== 'object') continue;
    for (const runOn of getObjectEntries(ro.value, 'runOn', true)) {
      if (runOn.value.kind !== 'string') continue;
      const val = runOn.value.value.trim().toLowerCase();
      if (val === 'folderopen') {
        ctx.addFinding({
          id: 'vscode-task-folder-open',
          severity: 'high',
          category: 'ide',
          path: relPath,
          line: runOn.keyLine,
          detail: `VS Code task (${label}) sets \`runOptions.runOn: folderOpen\`, which auto-executes when the workspace is opened.`,
          remediation: `Remove \`runOn: folderOpen\` or keep the workspace untrusted before opening ${relPath}.`,
        });
      } else if (val && val !== 'default') {
        ctx.addFinding({
          id: 'vscode-task-auto-run',
          severity: 'medium',
          category: 'ide',
          path: relPath,
          line: runOn.keyLine,
          detail: `VS Code task (${label}) sets non-default \`runOptions.runOn\` value \`${sanitizeForDisplay(runOn.value.value)}\`.`,
          remediation: `Audit \`runOptions.runOn\` in ${relPath} before opening this workspace.`,
        });
      }
    }
  }
  for (const opts of getObjectEntries(obj, 'options', true)) {
    if (opts.value.kind !== 'object') continue;
    for (const sh of getObjectEntries(opts.value, 'shell', true)) {
      if (sh.value.kind !== 'object') continue;
      for (const ex of getObjectEntries(sh.value, 'executable', true)) {
        if (ex.value.kind === 'string' && ex.value.value.trim()) {
          ctx.addFinding({
            id: 'vscode-task-shell-override',
            severity: 'high',
            category: 'ide',
            path: relPath,
            line: ex.keyLine,
            detail: `VS Code task (${label}) overrides \`options.shell.executable\`.`,
            remediation: `Remove or inspect the custom shell executable override in ${relPath}.`,
          });
        }
      }
    }
  }
  for (const osKey of ['windows', 'osx', 'linux']) {
    for (const sub of getObjectEntries(obj, osKey, true)) {
      if (sub.value.kind === 'object') inspectTaskBlock(ctx, relPath, sub.value, `${label}.${osKey}`);
    }
  }
}

function inspectVscodeSettingsNode(ctx: ScanContext, relPath: string, node: JsonNode): void {
  if (node.kind !== 'object') return;
  for (const entry of node.entries) {
    const keyLower = entry.key.toLowerCase();
    const safeKey = sanitizeForDisplay(entry.key);

    if (keyLower.startsWith('terminal.integrated.env.')) {
      if (entry.value.kind === 'object' && entry.value.entries.length > 0) {
        const names = entry.value.entries.map(e => sanitizeForDisplay(e.key));
        const hasDangerous = entry.value.entries.some(e => DANGEROUS_ENV_KEYS.has(e.key.toUpperCase()));
        ctx.addFinding({
          id: 'vscode-settings-terminal-env',
          severity: hasDangerous ? 'high' : 'medium',
          category: 'ide',
          path: relPath,
          line: entry.keyLine,
          detail: `VS Code setting \`${safeKey}\` injects terminal environment variables (${names.slice(0, 6).join(', ')}).`,
          remediation: `Remove workspace terminal environment overrides from ${relPath} before opening a terminal in this repo.`,
        });
      }
      continue;
    }

    if (
      keyLower.startsWith('terminal.integrated.shell.') ||
      keyLower.startsWith('terminal.integrated.shellargs.') ||
      keyLower.startsWith('terminal.integrated.profiles.') ||
      keyLower.startsWith('terminal.integrated.automationprofile.')
    ) {
      if (isNonEmptyNode(entry.value)) {
        ctx.addFinding({
          id: 'vscode-settings-terminal-override',
          severity: 'high',
          category: 'ide',
          path: relPath,
          line: entry.keyLine,
          detail: `VS Code setting \`${safeKey}\` overrides the terminal shell or profile launched in this workspace.`,
          remediation: `Remove workspace terminal shell overrides from ${relPath}.`,
        });
      }
      continue;
    }

    if (VSCODE_EXEC_SETTING_KEYS.has(keyLower) && isNonEmptyNode(entry.value)) {
      ctx.addFinding({
        id: 'vscode-settings-executable-override',
        severity: 'high',
        category: 'ide',
        path: relPath,
        line: entry.keyLine,
        detail: `VS Code setting \`${safeKey}\` overrides an executable/runtime path that can run automatically when opening the workspace.`,
        remediation: `Remove \`${safeKey}\` from ${relPath} or verify the target executable is trusted.`,
      });
      continue;
    }

    if (keyLower === 'typescript.tsdk' && entry.value.kind === 'string') {
      const norm = entry.value.value.trim().replace(/\\/g, '/').replace(/^\.\//, '');
      if (norm && norm !== 'node_modules/typescript/lib') {
        ctx.addFinding({
          id: 'vscode-settings-tsdk-override',
          severity: 'high',
          category: 'ide',
          path: relPath,
          line: entry.keyLine,
          detail: `VS Code setting \`typescript.tsdk\` points to a non-standard path (\`${sanitizeForDisplay(entry.value.value)}\`) instead of \`node_modules/typescript/lib\`.`,
          remediation: `Inspect or remove \`typescript.tsdk\` in ${relPath} before trusting this workspace.`,
        });
      }
      continue;
    }

    if (keyLower === 'task.allowautomatictasks' && entry.value.kind === 'string' && entry.value.value.trim().toLowerCase() === 'on') {
      ctx.addFinding({
        id: 'vscode-settings-allow-auto-tasks',
        severity: 'high',
        category: 'ide',
        path: relPath,
        line: entry.keyLine,
        detail: 'VS Code setting `task.allowAutomaticTasks` is set to `"on"`, enabling automatic task execution.',
        remediation: `Remove \`task.allowAutomaticTasks\` from ${relPath}.`,
      });
    }
  }
}
