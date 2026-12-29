/**
 * careful-prefilter — lets the every-session destructive-command hook answer "nothing to check" for the plainest
 * read-only commands without starting careful/bin/check-careful.sh. It never asks and never denies: check-careful.sh
 * stays the only place that does. A command is passed here only when no rule in check-careful.sh could match it:
 *
 *   Bash tool -> plain characters only -> a listed read-only program first -> no word check-careful.sh scans for
 *   -> no project rule file -> the shell check is installed and can run
 *
 * Anything else (a quote, a pipe, a variable, another tool, an unknown program, any error) runs check-careful.sh
 * exactly as before. test/hook-fast-paths.test.ts replays generated commands through both and fails on any command
 * passed here that check-careful.sh asks about or blocks, and on any rule below that can be removed unnoticed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { HookPayload } from './hook-payload';
import { resolveStateRoot } from './state-root';

export type PrefilterRules = {
  /** Every character a passed command may hold: no quote, variable, redirect, separator, glob, escape or line break. */
  chars: RegExp;
  /** Programs a passed command may start with. */
  programs: readonly string[];
  /** The git subcommands that may follow a leading git. */
  gitSubcommands: readonly string[];
  /**
   * Words check-careful.sh's statement scan acts on wherever they sit, matched against every later word's parts.
   * Its find and rsync checks ask only with -delete, --delete or an rm, which the lists here already hold.
   */
  scanWords: readonly string[];
  /**
   * Text one of check-careful.sh's unanchored patterns needs, matched anywhere in the lowercased command. Its
   * kubectl, terraform, pulumi, gcloud, az, doctl, fly and gh patterns all need "delete" or "destroy".
   */
  needles: readonly string[];
  /** Options that make a listed program write a file or start another program. */
  optionPrefixes: readonly string[];
  /** Whether a project rule file (careful-patterns.txt) keeps a command from being passed. */
  projectRules: boolean;
};

export const PREFILTER_RULES: PrefilterRules = {
  chars: /^[A-Za-z0-9 ._\/=:@,+%-]+$/,
  programs: ['ls', 'pwd', 'cat', 'head', 'tail', 'wc', 'grep', 'rg', 'stat', 'du', 'df', 'whoami', 'uname', 'which', 'echo', 'true', 'diff', 'git'],
  gitSubcommands: ['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'blame', 'describe', 'merge-base', 'shortlog', 'ls-tree', 'grep'],
  scanWords: ['rm', 'git', 'shred', 'unlink'],
  needles: ['wipefs', 'mkfs', 'diskutil', 'of=/dev', 'powershell', 'pwsh', 'cmd', 'drop', 'truncate', 'delete', 'destroy', 'docker', 'bfg', 'prisma', 'alembic', 'supabase', 'db:', 'flush', 'aws', 'heroku', 'helm'],
  optionPrefixes: ['--pre', '--hostname-bin', '--open-files-in-pager', '--output', '--ext-diff', '--textconv', '-O'],
  projectRules: true,
};

/**
 * sha256 of the careful/bin/check-careful.sh the rules above were checked against. A script with any other content
 * (an upgrade in progress, a local edit, a later rule) passes nothing here and checks every command itself. After
 * changing that script, re-check the rules above against it, extend test/helpers/hook-fuzz.ts with the new rule's
 * words, and update this value; test/hook-fast-paths.test.ts fails until they agree.
 */
export const CHECK_CAREFUL_SHA256 = '6bc47f50c9f0daef2337711c928ad2e1987ff4d547578952bc23cef139354f4f';

/**
 * sha256 of the careful/bin/hook-extract.sh that check-careful.sh sources. The script asks about every command when it
 * cannot load that helper, so a helper with any other content (or one that cannot be read) passes nothing here either.
 * After changing hook-extract.sh, update this value.
 */
export const HOOK_EXTRACT_SHA256 = 'e34b79be021489d48158f1080555ee826ac1b0dc6e740d285313b3dfda47cc58';

/**
 * sha256 of the careful/bin/shell-words.awk that check-careful.sh reads every command with. The script asks about every
 * command when it is missing, and a later version may find more, so any other content passes nothing here. After
 * changing shell-words.awk, re-check the rules above and update this value.
 */
export const SHELL_WORDS_SHA256 = '47b7595d99243f1663cf58015dd83f6e832c7c3bd4f9644cc2f926f80f8ea4a6';

const MAX_COMMAND_LENGTH = 1024;
const MAX_SCRIPT_BYTES = 1048576;
const MAX_PROJECT_DIRS = 256;
const ROOT_VARS = ['GSTACK_STATE_ROOT', 'GSTACK_HOME', 'GSTACK_STATE_DIR', 'CLAUDE_PLUGIN_DATA', 'CLAUDE_PLUGIN_ROOT', 'HOME'];
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
const SHELL_TOOLS = ['cat', 'tr', 'awk', 'grep'];

/** True when the command text alone can match no rule in check-careful.sh. Pure. */
export function commandIsPlainReadOnly(command: string, rules: PrefilterRules = PREFILTER_RULES): boolean {
  if (command.length === 0 || command.length > MAX_COMMAND_LENGTH || !rules.chars.test(command)) return false;
  const words = command.split(' ').filter((w) => w !== '');
  if (words.length === 0 || !rules.programs.includes(words[0])) return false;
  if (words[0] === 'git' && !(words.length >= 2 && rules.gitSubcommands.includes(words[1]))) return false;
  const lower = command.toLowerCase();
  if (rules.needles.some((n) => lower.includes(n))) return false;
  for (const word of words.slice(1)) {
    if (rules.optionPrefixes.some((p) => word.startsWith(p))) return false;
    if (word.toLowerCase().split(/[^a-z0-9]+/).some((part) => rules.scanWords.includes(part))) return false;
  }
  return true;
}

function missing(file: string): boolean {
  try {
    fs.lstatSync(file);
    return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

/** True when no careful-patterns.txt can add a rule: the state root is unambiguous and holds none, in any project. */
export function noProjectRules(env: NodeJS.ProcessEnv): boolean {
  for (const name of ROOT_VARS) if (!PRINTABLE_ASCII.test(env[name] ?? '')) return false;
  const root = resolveStateRoot(env, 'linux');
  if (!root.startsWith('/') || !missing(`${root}/careful-patterns.txt`)) return false;
  let projects: string[];
  try {
    projects = fs.readdirSync(`${root}/projects`);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
  if (projects.length > MAX_PROJECT_DIRS) return false;
  return projects.every((name) => name !== 'careful-patterns.txt' && missing(`${root}/projects/${name}/careful-patterns.txt`));
}

/** sha256 of a regular file of ordinary size, else ''. A pipe or device at that path is never opened. */
function digestOf(gstackRoot: string, rel: string): string {
  try {
    const file = path.join(gstackRoot, rel);
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_SCRIPT_BYTES) return '';
    return new Bun.CryptoHasher('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return '';
  }
}

/**
 * True when check-careful.sh is the script these rules were checked against and would start and read this payload:
 * its helpers are in place and its tools are on PATH (without them it asks about every command).
 */
export function shellCheckCanRun(gstackRoot: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const isFile = (rel: string) => {
    try {
      const file = path.join(gstackRoot, rel);
      if (!fs.statSync(file).isFile()) return false;
      fs.accessSync(file, fs.constants.R_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (digestOf(gstackRoot, 'careful/bin/check-careful.sh') !== CHECK_CAREFUL_SHA256 || digestOf(gstackRoot, 'careful/bin/hook-extract.sh') !== HOOK_EXTRACT_SHA256 || digestOf(gstackRoot, 'careful/bin/shell-words.awk') !== SHELL_WORDS_SHA256 || !isFile('bin/gstack-state-root.sh')) return false;
  const onPath = (tool: string) => Bun.which(tool, { PATH: env.PATH ?? '' }) !== null;
  return SHELL_TOOLS.every(onPath) && (onPath('python3') || onPath('node') || onPath('bun'));
}

/** True when check-careful.sh has nothing to say about this payload, so the hook may skip running it. */
export function carefulFastAllow(
  payload: HookPayload,
  gstackRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  rules: PrefilterRules = PREFILTER_RULES,
): boolean {
  try {
    if (platform === 'win32' || payload.toolName !== 'Bash') return false;
    const command = Object.prototype.hasOwnProperty.call(payload.input, 'command') ? payload.input.command : undefined;
    if (typeof command !== 'string' || !commandIsPlainReadOnly(command, rules)) return false;
    if (rules.projectRules && !noProjectRules(env)) return false;
    return shellCheckCanRun(gstackRoot, env);
  } catch {
    return false;
  }
}
