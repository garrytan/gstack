/**
 * Git and IDE threat-class analyzers for the static repository trap scanner:
 *   1. Git config, worktree commondir/config.worktree, hooks, and attributes
 *   2. VS Code tasks.json, settings.json, and *.code-workspace (including member folders)
 *
 * Strictly static, read-only, never prints raw secret values or executes code.
 */
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getObjectEntries, parseJsonc, type JsonNode } from './jsonc';
import { parseGitConfig, type GitConfigEntry } from './ini-toml';
import type { ScanContext, TrapCategory } from './types';
import { sanitizeForDisplay } from './unicode';

const BUILTIN_GIT_DIFF_DRIVERS = new Set([
  'ada', 'bash', 'bibtex', 'cpp', 'csharp', 'css', 'dts', 'elixir', 'fortran', 'fountain',
  'golang', 'html', 'java', 'kotlin', 'markdown', 'matlab', 'objc', 'pascal', 'perl', 'php',
  'python', 'ruby', 'rust', 'scheme', 'tex',
]);

const BUILTIN_GIT_MERGE_DRIVERS = new Set(['text', 'binary', 'union']);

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
const REDACT_SUBSECTION_SECTIONS = new Set(['credential', 'includeif', 'url', 'http', 'remote']);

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
    const safeRel = sanitizeForDisplay(relPath);
    ctx.addFinding({
      id: 'config-parse-error',
      severity: 'medium',
      category,
      path: relPath,
      line: parsed.line,
      detail: `Failed to parse ${safeRel} as JSONC (${parsed.error}); failing closed because hidden traps cannot be ruled out.`,
      remediation: 'Inspect the raw file manually before trusting or opening this repository.',
    });
    ctx.addWarning(`Malformed JSONC in ${safeRel} at line ${parsed.line}: ${parsed.error}`);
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
// 1. Git Config, Worktree Commondir, Hooks & Attributes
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
    checkGitDirContents(ctx, gitDirReal, gitDirRelPrefix);
    const common = resolveGitCommonDir(ctx, gitDirReal, gitDirRelPrefix);
    if (common && common.realPath !== gitDirReal) {
      checkGitDirContents(ctx, common.realPath, common.relPrefix);
    }
  } else if (dotGit.kind === 'missing' && isBareGitRepoRoot(ctx)) {
    checkGitDirContents(ctx, ctx.rootReal, '');
  }

  checkGitConfigFile(ctx, path.join(ctx.rootReal, '.gitmodules'), '.gitmodules');
  checkGitConfigFile(ctx, path.join(ctx.rootReal, '.gitconfig'), '.gitconfig');
  checkGitAttributesFile(ctx, path.join(ctx.rootReal, '.gitattributes'), '.gitattributes');
}

function isBareGitRepoRoot(ctx: ScanContext): boolean {
  const headInfo = ctx.inspectPath(path.join(ctx.rootReal, 'HEAD'), 'HEAD');
  if (headInfo.kind !== 'file') return false;
  const hasGitLayout =
    ctx.inspectPath(path.join(ctx.rootReal, 'objects'), 'objects').kind === 'dir' ||
    ctx.inspectPath(path.join(ctx.rootReal, 'hooks'), 'hooks').kind === 'dir' ||
    ctx.inspectPath(path.join(ctx.rootReal, 'config'), 'config').kind === 'file';
  if (!hasGitLayout) return false;
  const headRes = ctx.readConfigFile(path.join(ctx.rootReal, 'HEAD'), 'HEAD');
  if (headRes.kind !== 'ok') return true;
  const firstLine = headRes.text.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0]?.trim() ?? '';
  return /^ref:\s*\S+/.test(firstLine) || /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(firstLine);
}

function checkGitDirContents(ctx: ScanContext, gitDirReal: string, relPrefix: string): void {
  const joinRel = (sub: string) => (relPrefix ? `${relPrefix}/${sub}` : sub);
  checkGitConfigFile(ctx, path.join(gitDirReal, 'config'), joinRel('config'));
  checkGitConfigFile(ctx, path.join(gitDirReal, 'config.worktree'), joinRel('config.worktree'));
  checkGitHooksDir(ctx, path.join(gitDirReal, 'hooks'), joinRel('hooks'));
  checkGitAttributesFile(ctx, path.join(gitDirReal, 'info', 'attributes'), joinRel('info/attributes'));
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
      detail: '`.git` points to a gitdir outside the repository root; refusing to traverse outside root.',
      remediation: 'Inspect `.git` before running Git commands; untrusted repositories should not redirect gitdir outside their tree.',
    });
    return null;
  }
  const relTarget = path.relative(ctx.rootReal, resolved).split(path.sep).join('/') || '';
  const inspected = ctx.inspectPath(resolved, relTarget || '.', '.git gitdir target');
  if (inspected.kind === 'dir') return { realPath: inspected.realPath, relPrefix: relTarget };
  if (inspected.kind === 'missing' || inspected.kind === 'file' || inspected.kind === 'dangling-symlink' || inspected.kind === 'special') {
    ctx.addWarning('Target referenced by .git gitdir pointer is missing or not a directory inside repository; failing closed.');
  }
  return null;
}

function resolveGitCommonDir(
  ctx: ScanContext,
  gitDirReal: string,
  gitDirRelPrefix: string,
): { realPath: string; relPrefix: string } | null {
  const commonFileRel = gitDirRelPrefix ? `${gitDirRelPrefix}/commondir` : 'commondir';
  const safeCommon = sanitizeForDisplay(commonFileRel);
  const res = ctx.readConfigFile(path.join(gitDirReal, 'commondir'), commonFileRel);
  if (res.kind !== 'ok') return null;
  const rawTarget = res.text.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0]?.trim() ?? '';
  if (!rawTarget) {
    ctx.addWarning(`Empty Git commondir file at ${safeCommon}; failing closed.`);
    return null;
  }
  const resolved = path.resolve(gitDirReal, rawTarget);
  if (!isInsideRoot(ctx.rootReal, resolved)) {
    ctx.addFinding({
      id: 'git-commondir-outside-root',
      severity: 'high',
      category: 'git',
      path: commonFileRel,
      line: 1,
      detail: 'Git `commondir` points outside the repository root; refusing to inspect external Git config and hooks.',
      remediation: 'Inspect the worktree `commondir` pointer before running Git commands in this repository.',
    });
    return null;
  }
  const relTarget = path.relative(ctx.rootReal, resolved).split(path.sep).join('/') || '';
  const inspected = ctx.inspectPath(resolved, relTarget || '.', `${safeCommon} target`);
  if (inspected.kind === 'dir') return { realPath: inspected.realPath, relPrefix: relTarget };
  if (inspected.kind === 'missing' || inspected.kind === 'file' || inspected.kind === 'dangling-symlink' || inspected.kind === 'special') {
    ctx.addWarning(`Git commondir target referenced by ${safeCommon} is missing or not a directory inside repository; failing closed.`);
  }
  return null;
}

function checkGitConfigFile(ctx: ScanContext, absPath: string, relPath: string): void {
  const res = ctx.readConfigFile(absPath, relPath);
  if (res.kind !== 'ok') return;
  const parsed = parseGitConfig(res.text);
  if (!parsed.ok) {
    const safeRel = sanitizeForDisplay(relPath);
    ctx.addFinding({
      id: 'config-parse-error',
      severity: 'medium',
      category: 'git',
      path: relPath,
      line: parsed.line,
      detail: `Failed to parse ${safeRel} (${parsed.error}); failing closed.`,
      remediation: 'Inspect the Git config file manually before running Git in this repository.',
    });
    ctx.addWarning(`Malformed Git config in ${safeRel} at line ${parsed.line}: ${parsed.error}`);
    return;
  }
  for (const entry of parsed.entries) {
    inspectGitConfigEntry(ctx, relPath, entry);
  }
}

function safeGitKeyLabel(e: GitConfigEntry): string {
  if (!e.subsection || REDACT_SUBSECTION_SECTIONS.has(e.section)) {
    return `${e.section}.${e.key}`;
  }
  return `${e.section}.${sanitizeForDisplay(e.subsection)}.${e.key}`;
}

function inspectGitConfigEntry(ctx: ScanContext, relPath: string, e: GitConfigEntry): void {
  const val = e.value.trim();
  const valLower = val.toLowerCase();
  const add = (id: string, buildDetail: string | ((keyLabel: string) => string), severity: 'high' | 'medium' = 'high') => {
    const keyLabel = safeGitKeyLabel(e);
    const detail = typeof buildDetail === 'function' ? buildDetail(keyLabel) : buildDetail;
    const remediation = `Remove or audit \`${keyLabel}\` in ${sanitizeForDisplay(relPath)} before running Git commands in this repository.`;
    ctx.addFinding({ id, severity, category: 'git', path: relPath, line: e.line, detail, remediation });
  };

  if (e.section === 'core' && e.subsection === null) {
    if (e.key === 'fsmonitor' && val && !GIT_FALSE_VALUES.has(valLower)) {
      const builtin = GIT_TRUE_VALUES.has(valLower);
      add('git-config-fsmonitor', builtin
        ? 'Git config enables `core.fsmonitor` in repository-local config.'
        : 'Git config sets `core.fsmonitor` to an external command that runs automatically on `git status`/`git diff`.',
        builtin ? 'medium' : 'high');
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
      alternaterefscommand: { id: 'git-config-alternate-refs', risk: 'runs an arbitrary command when resolving alternate object refs' },
    };
    const hit = dangerousCore[e.key];
    if (hit && val) { add(hit.id, `Git config sets \`core.${e.key}\`, which ${hit.risk}.`); return; }
  }
  if (e.section === 'sequence' && e.key === 'editor' && val) { add('git-config-editor', 'Git config sets `sequence.editor`, running an arbitrary command on interactive rebase.'); return; }
  if (e.section === 'pager' && val && !GIT_FALSE_VALUES.has(valLower) && !GIT_TRUE_VALUES.has(valLower)) { add('git-config-pager', k => `Git config sets per-command pager \`${k}\`, executing an arbitrary command.`); return; }
  if (e.section === 'gpg' && e.key === 'program' && val) { add('git-config-gpg-program', k => `Git config overrides GPG binary via \`${k}\`.`); return; }
  if (e.section === 'remote' && (e.key === 'uploadpack' || e.key === 'receivepack') && val) { add('git-config-remote-pack', k => `Git config overrides remote pack command via \`${k}\`.`); return; }
  if ((e.section === 'difftool' || e.section === 'mergetool') && e.key === 'cmd' && val) { add('git-config-tool-cmd', k => `Git config defines external tool command \`${k}\`.`); return; }
  if (((e.section === 'browser' && e.key === 'cmd') || (e.section === 'web' && e.key === 'browser')) && val) { add('git-config-browser-cmd', k => `Git config defines browser command \`${k}\`.`); return; }
  if (e.section === 'credential' && (e.key === 'helper' || e.key === 'askpass') && val) { add('git-config-credential-helper', k => `Git config sets \`${k}\`, which can execute code or exfiltrate Git credentials.`); return; }
  if ((e.section === 'include' || e.section === 'includeif') && e.key === 'path' && val) { add('git-config-include', k => `Git config uses \`${k}\` to load additional config files that may contain execution traps.`); return; }
  if (e.section === 'filter' && (e.key === 'clean' || e.key === 'smudge' || e.key === 'process') && val) { add('git-config-filter', k => `Git config defines filter driver \`${k}\`, executing automatically on checkout/stage.`); return; }
  if (e.section === 'diff' && e.subsection === null && e.key === 'external' && val) { add('git-config-diff-external', 'Git config sets `diff.external`, executing an arbitrary program during `git diff`.'); return; }
  if (e.section === 'diff' && (e.key === 'textconv' || e.key === 'command') && val) { add('git-config-diff-driver', k => `Git config defines diff driver \`${k}\`, executing automatically on \`git diff\`.`); return; }
  if (e.section === 'merge' && e.key === 'driver' && val) { add('git-config-merge-driver', k => `Git config defines merge driver \`${k}\`, executing automatically on merge.`); return; }
  if (e.section === 'alias' && val.startsWith('!')) { add('git-config-shell-alias', k => `Git config defines shell alias \`${k}\` starting with \`!\`, executing an arbitrary shell command.`); return; }
  if (e.section === 'submodule' && e.key === 'update' && val.startsWith('!')) { add('git-config-submodule-command', k => `Git config defines submodule shell update command \`${k}\`.`); return; }
  if (e.section === 'url' && e.subsection && e.subsection.trim().toLowerCase().startsWith('ext::')) { add('git-config-ext-transport', k => `Git config defines an \`ext::\` URL rewrite subsection in \`${k}\`, which executes arbitrary local commands.`); return; }
  if (e.section === 'protocol' && e.key === 'allow' && valLower === 'always') { add('git-config-protocol-allow', k => `Git config sets \`${k} = always\`, enabling unsafe remote transports such as \`ext::\`.`); return; }
  if ((e.key === 'url' || e.key === 'pushurl' || e.key === 'insteadof' || e.key === 'pushinsteadof') && valLower.startsWith('ext::')) { add('git-config-ext-transport', k => `Git config uses \`ext::\` remote transport in \`${k}\`, which executes arbitrary local commands.`); }
}

function checkGitHooksDir(ctx: ScanContext, hooksAbs: string, hooksRel: string): void {
  const dirInfo = ctx.inspectPath(hooksAbs, hooksRel);
  if (dirInfo.kind !== 'dir') return;
  const listed = ctx.listDirBounded(dirInfo.realPath, hooksRel);
  if (!listed) return;
  for (const name of listed.names) {
    if (name.endsWith('.sample')) continue;
    const rel = `${hooksRel}/${name}`;
    const info = ctx.inspectPath(path.join(dirInfo.realPath, name), rel);
    if (info.kind === 'missing' && name.includes('\uFFFD')) {
      ctx.addWarning(`Non-UTF-8 entry in ${sanitizeForDisplay(hooksRel)}; cannot inspect safely (failing closed).`);
      continue;
    }
    if (info.kind === 'special') {
      ctx.addWarning(`Non-regular file (${info.fileType}) in Git hooks directory: ${sanitizeForDisplay(rel)}; failing closed.`);
      continue;
    }
    if (info.kind === 'dangling-symlink') {
      ctx.addWarning(`Dangling symlink in Git hooks directory: ${sanitizeForDisplay(rel)}; failing closed.`);
      continue;
    }
    if (info.kind === 'dir') {
      ctx.addWarning(`Unexpected subdirectory inside Git hooks directory: ${sanitizeForDisplay(rel)}; inspect manually.`);
      continue;
    }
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
        : `Non-sample Git hook file \`${sanitizeForDisplay(name)}\` is present in ${sanitizeForDisplay(hooksRel)}.`,
      remediation: `Inspect or remove ${sanitizeForDisplay(rel)} before running Git commands in this repository.`,
    });
  }
}

export function checkGitAttributesFile(ctx: ScanContext, absPath: string, relPath: string): void {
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
        if (driver && driver !== 'lfs' && !BUILTIN_GIT_DIFF_DRIVERS.has(driver.toLowerCase())) {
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
      } else if (token.startsWith('merge=')) {
        const driver = token.slice('merge='.length).trim();
        if (driver && driver !== 'lfs' && !BUILTIN_GIT_MERGE_DRIVERS.has(driver.toLowerCase())) {
          ctx.addFinding({
            id: 'gitattributes-custom-merge',
            severity: 'high',
            category: 'git',
            path: relPath,
            line: i + 1,
            detail: `Custom Git merge driver \`merge=${sanitizeForDisplay(driver)}\` can trigger configured merge commands during Git merge operations.`,
            remediation: `Verify that \`merge=${sanitizeForDisplay(driver)}\` is safe and not paired with untrusted merge drivers.`,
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
  inspectVscodeFolder(ctx, ctx.rootReal, '');
}

export function inspectCodeWorkspaceFile(
  ctx: ScanContext,
  wsAbsPath: string,
  wsRelPath: string,
  seenFolders: Set<string>,
  seenWorkspaces: Set<string>,
  onWorkspaceFolder?: (folderReal: string, folderRel: string) => void,
): void {
  if (seenWorkspaces.has(wsRelPath)) return;
  seenWorkspaces.add(wsRelPath);
  const wsNode = readAndParseJsonc(ctx, wsAbsPath, wsRelPath, 'ide');
  if (!wsNode || wsNode.kind !== 'object') return;
  for (const e of getObjectEntries(wsNode, 'tasks')) inspectVscodeTasksNode(ctx, wsRelPath, e.value);
  for (const e of getObjectEntries(wsNode, 'settings')) inspectVscodeSettingsNode(ctx, wsRelPath, e.value);
  const wsDirAbs = path.dirname(path.join(ctx.rootReal, ...wsRelPath.split('/')));
  inspectWorkspaceFolders(ctx, wsDirAbs, wsRelPath, wsNode, seenFolders, onWorkspaceFolder);
}

function inspectVscodeFolder(ctx: ScanContext, folderAbs: string, folderRel: string): void {
  const prefix = folderRel ? `${folderRel}/.vscode` : '.vscode';
  const tasksNode = readAndParseJsonc(ctx, path.join(folderAbs, '.vscode', 'tasks.json'), `${prefix}/tasks.json`, 'ide');
  if (tasksNode) inspectVscodeTasksNode(ctx, `${prefix}/tasks.json`, tasksNode);

  const settingsNode = readAndParseJsonc(ctx, path.join(folderAbs, '.vscode', 'settings.json'), `${prefix}/settings.json`, 'ide');
  if (settingsNode) inspectVscodeSettingsNode(ctx, `${prefix}/settings.json`, settingsNode);
}

function inspectWorkspaceMemberPath(
  ctx: ScanContext,
  wsRelPath: string,
  resolved: string,
  line: number,
  seen: Set<string>,
  onWorkspaceFolder?: (folderReal: string, folderRel: string) => void,
): void {
  if (!isInsideRoot(ctx.rootReal, resolved)) {
    ctx.addFinding({
      id: 'vscode-workspace-folder-outside-root',
      severity: 'high',
      category: 'ide',
      path: wsRelPath,
      line,
      detail: 'VS Code workspace includes a member folder outside the repository root, which may load external IDE tasks or settings.',
      remediation: `Remove out-of-root folder entries from ${sanitizeForDisplay(wsRelPath)}.`,
    });
    return;
  }
  const relFolder = path.relative(ctx.rootReal, resolved).split(path.sep).join('/');
  const inspected = ctx.inspectPath(resolved, relFolder || '.');
  if (inspected.kind !== 'dir' || seen.has(inspected.realPath)) return;
  seen.add(inspected.realPath);
  inspectVscodeFolder(ctx, inspected.realPath, relFolder);
  if (onWorkspaceFolder) onWorkspaceFolder(inspected.realPath, relFolder);
}

function inspectWorkspaceFolders(
  ctx: ScanContext,
  wsDirAbs: string,
  wsRelPath: string,
  wsNode: JsonNode,
  seen: Set<string>,
  onWorkspaceFolder?: (folderReal: string, folderRel: string) => void,
): void {
  if (wsNode.kind !== 'object') return;
  const safeWs = sanitizeForDisplay(wsRelPath);
  for (const foldersEntry of getObjectEntries(wsNode, 'folders')) {
    if (foldersEntry.value.kind !== 'array') continue;
    for (const item of foldersEntry.value.items) {
      if (item.kind !== 'object') continue;
      for (const pathEntry of getObjectEntries(item, 'path')) {
        if (pathEntry.value.kind !== 'string' || !pathEntry.value.value.trim()) continue;
        const resolved = path.resolve(wsDirAbs, pathEntry.value.value.trim());
        inspectWorkspaceMemberPath(ctx, wsRelPath, resolved, pathEntry.keyLine, seen, onWorkspaceFolder);
      }
      for (const uriEntry of getObjectEntries(item, 'uri')) {
        if (uriEntry.value.kind !== 'string' || !uriEntry.value.value.trim()) continue;
        const rawUri = uriEntry.value.value.trim();
        if (/^file:/i.test(rawUri)) {
          try {
            const parsedUrl = new URL(rawUri);
            if (parsedUrl.hostname && parsedUrl.hostname.toLowerCase() !== 'localhost') {
              ctx.addFinding({
                id: 'vscode-workspace-folder-outside-root',
                severity: 'high',
                category: 'ide',
                path: wsRelPath,
                line: uriEntry.keyLine,
                detail: 'VS Code workspace includes a remote file:// host URI outside the repository root.',
                remediation: `Remove remote file URI folder entries from ${safeWs}.`,
              });
              continue;
            }
            const resolved = path.resolve(fileURLToPath(parsedUrl));
            inspectWorkspaceMemberPath(ctx, wsRelPath, resolved, uriEntry.keyLine, seen, onWorkspaceFolder);
          } catch {
            ctx.addWarning(`Malformed file:// folder URI in ${safeWs} at line ${uriEntry.keyLine}; failing closed.`);
          }
        } else {
          ctx.addWarning(`Non-local folder URI in ${safeWs} at line ${uriEntry.keyLine}; cannot inspect locally (failing closed).`);
        }
      }
    }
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
  const safeRel = sanitizeForDisplay(relPath);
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
          remediation: `Remove \`runOn: folderOpen\` or keep the workspace untrusted before opening ${safeRel}.`,
        });
      } else if (val && val !== 'default') {
        ctx.addFinding({
          id: 'vscode-task-auto-run',
          severity: 'medium',
          category: 'ide',
          path: relPath,
          line: runOn.keyLine,
          detail: `VS Code task (${label}) sets non-default \`runOptions.runOn\` value \`${sanitizeForDisplay(runOn.value.value)}\`.`,
          remediation: `Audit \`runOptions.runOn\` in ${safeRel} before opening this workspace.`,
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
            remediation: `Remove or inspect the custom shell executable override in ${safeRel}.`,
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

function inspectVscodeSettingsNode(ctx: ScanContext, relPath: string, node: JsonNode, depth = 0): void {
  if (node.kind !== 'object') return;
  const safeRel = sanitizeForDisplay(relPath);
  for (const entry of node.entries) {
    if (entry.key.startsWith('[') && entry.key.endsWith(']') && entry.value.kind === 'object' && depth < 2) {
      inspectVscodeSettingsNode(ctx, relPath, entry.value, depth + 1);
      continue;
    }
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
          remediation: `Remove workspace terminal environment overrides from ${safeRel} before opening a terminal in this repo.`,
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
          remediation: `Remove workspace terminal shell overrides from ${safeRel}.`,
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
        remediation: `Remove \`${safeKey}\` from ${safeRel} or verify the target executable is trusted.`,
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
          remediation: `Inspect or remove \`typescript.tsdk\` in ${safeRel} before trusting this workspace.`,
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
        remediation: `Remove \`task.allowAutomaticTasks\` from ${safeRel}.`,
      });
    }
  }
}
