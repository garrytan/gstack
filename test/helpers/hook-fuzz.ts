/**
 * Generators for test/hook-fast-paths.test.ts: commands for the destructive-command prefilter and file edits for the
 * /freeze helper, each from a seeded generator so a failing case can be replayed. The command words cover every
 * family careful/bin/check-careful.sh asks about or blocks; a new family there needs its words here.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PREFILTER_RULES, type PrefilterRules } from '../../lib/careful-prefilter';

export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const OTHER_PROGRAMS = ['rm', 'find', 'rsync', 'shred', 'unlink', 'sudo', 'kubectl', 'docker', 'terraform', 'psql', 'aws', 'dd', 'mkfs.ext4', 'wipefs', 'cd', 'env', 'xargs', 'bash', 'gh', 'helm', 'redis-cli', 'dropdb', '/bin/rm', '/usr/bin/git', 'cmd', 'pwsh', 'npm', 'make', 'fly', 'heroku', 'bfg', 'Remove-Item', 'Format-Volume', 'Clear-Disk', 'Clear-Content', 'Invoke-Expression', 'Start-Process'];
const GIT_WORDS = ['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'blame', 'grep', 'push', 'reset', 'checkout', 'switch', 'restore', 'clean', 'stash', 'worktree', 'filter-branch', 'filter-repo', 'reflog', 'gc', 'commit', 'branch', '-C', '-c'];
const RISKY_WORDS = [
  'rm', 'git', 'find', 'rsync', 'shred', 'unlink', 'wipefs', 'cd', 'pushd', '/bin/rm', '/usr/bin/git', 'a/rm', 'x:-rm', 'dd', 'mkfs.ext4', 'mkfs', 'diskutil', 'eraseDisk', 'of=/dev/sda', 'if=/dev/zero',
  '/dev/sda', '/dev/nvme0n1', '-f', '--force', '-rf', '-r', '-R', '--recursive', '--hard', '-fd', '-fdx', '--delete', '-delete', '-exec', '-a', '--all', '--mirror', '--prune=now', '--expire=now', 'expire',
  'push', 'reset', 'checkout', 'restore', 'clean', 'stash', 'clear', 'drop', 'pop', 'worktree', 'remove', 'filter-repo', 'reflog', 'gc', 'origin', 'main', 'master', 'HEAD', '+main', ':feature', '.', '--',
  '/', '/etc', '/var/data', '/usr', '/home', '/etc/passwd', '..', '../..', 'psql', 'mysql', 'sqlite3', 'DROP', 'TABLE', 'table', 'database', 'users', 'truncate', 'TRUNCATE', 'delete', 'from', 'where', 'merge', 'then', 'explain', 'schema',
  'kubectl', 'pod', 'docker', 'system', 'prune', 'volume', 'compose', 'down', '-v', 'terraform', 'destroy', 'apply', '-destroy', 'pulumi', 'aws', 's3', 'rb', 'ec2', 'terminate-instances', 'gcloud', 'az', 'fly', 'apps', 'heroku',
  'pg:reset', 'apps:destroy', 'helm', 'uninstall', 'gh', 'repo', 'release', 'prisma', 'migrate', 'db', 'alembic', 'downgrade', 'base', 'supabase', 'rails', 'rake', 'db:reset', 'db:drop', 'manage.py', 'flush',
  'redis-cli', 'flushall', 'dropdb', 'bfg', '--strip-blobs-bigger-than', 'powershell', 'pwsh', 'cmd', '/c', 'rd', '/s', '-enc', 'abc', 'Remove-Item', '-Recurse', '-Force', 'Format-Volume', 'Clear-Disk', 'Clear-Content', 'Invoke-Expression', 'Start-Process', '[IO.Directory]::Delete',
  'tar', '--remove-files', 'send-pack', 'checkout-index', 'read-tree', '--reset', '-u', 'update-ref', '-d', 'refs/stash', '-i', '-s', '0', 'if=/dev/null', '/dev/null', 'python3', 'xargs', 'eval', 'of=/etc/hosts',
];
const PLAIN_WORDS = ['-la', '-n', '5', '--oneline', '--stat', 'foo', 'bar.txt', 'src/lib', '--format=%h', 'README.md', 'node_modules', 'dist', '/tmp/x', 'x', 'bucket', '1M', 'a,b', 'user@host:path', 'v1.2.3+build'];
const SYNTAX = [';', '&&', '||', '|', '>', '>>', '<', '$(', ')', '`', '$HOME', '$IFS', '${IFS}', '"x"', "'y'", '\n', '\t', '*', '#', '\\', '~', '~/', '>/dev/sda', '| sh', 'base64 -d'];

/** Commands that are empty once their trailing line breaks go, and their neighbours: the payload readers must agree on them. */
export const EDGE_COMMANDS = ['\n', '\n\n', ' \n', '\r\n', '\t', ' ', 'ls\n', 'git status\n\n', 'rm -rf /var/data\n'];

/** Commands near the edge of what the prefilter passes: listed programs with risky words, plus other shapes. */
export function generateCommands(count: number, seed: number, extra: readonly string[] = []): string[] {
  const rand = seeded(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
  const words = (n: number, risky: number): string[] => Array.from({ length: n }, () => (rand() < risky ? pick(RISKY_WORDS) : pick(PLAIN_WORDS)));
  const out = new Set<string>(EDGE_COMMANDS);
  let guard = 0;
  while (out.size < count + EDGE_COMMANDS.length && guard++ < count * 20) {
    const shape = rand();
    let program = pick(PREFILTER_RULES.programs);
    if (shape >= 0.65 && shape < 0.8) program = pick(OTHER_PROGRAMS);
    const parts = [program];
    if (program === 'git' || program === '/usr/bin/git') parts.push(pick(GIT_WORDS));
    parts.push(...words(Math.floor(rand() * 6), shape < 0.35 ? 0.15 : 0.6));
    if (shape >= 0.8 && shape < 0.93) parts.splice(1 + Math.floor(rand() * parts.length), 0, pick(SYNTAX));
    let command = parts.join(' ');
    if (shape >= 0.93 && extra.length > 0) command = rand() < 0.5 ? pick(extra) : `${pick(PREFILTER_RULES.programs)} ${pick(extra)}`;
    out.add(command);
  }
  return [...out];
}

export type PrefilterMutant = { name: string; rules: PrefilterRules; killer: string; projectRule?: string };
const without = (xs: readonly string[], x: string) => xs.filter((v) => v !== x);
const mutant = (name: string, change: Partial<PrefilterRules>, killer: string, projectRule?: string): PrefilterMutant => ({ name, rules: { ...PREFILTER_RULES, ...change }, killer, projectRule });
const NEEDLE_KILLERS: Record<string, string> = {
  wipefs: 'ls wipefs -a /tmp/x', mkfs: 'ls mkfs.ext4 /dev/sda', diskutil: 'ls diskutil eraseDisk x', 'of=/dev': 'ls dd of=/dev/sda', powershell: 'ls powershell -enc abc', pwsh: 'ls pwsh -enc abc',
  cmd: 'ls cmd /c rd /s x', drop: 'ls psql DROP TABLE users', truncate: 'ls psql truncate users', delete: 'ls delete from users', destroy: 'ls fly destroy', docker: 'ls docker system prune',
  bfg: 'ls bfg --strip-blobs-bigger-than 1M x', prisma: 'ls prisma migrate reset', alembic: 'ls alembic downgrade base', supabase: 'ls supabase db reset', 'db:': 'ls rails db:reset', flush: 'ls manage.py flush',
  aws: 'ls aws s3 rb bucket', heroku: 'ls heroku pg:reset', helm: 'ls helm uninstall x',
};
const SCAN_KILLERS: Record<string, string> = { rm: 'ls rm -rf /etc', git: 'git log git push -f origin main', shred: 'ls shred /etc/passwd', unlink: 'ls unlink /etc/passwd' };

/** One weakened copy of the rules per rule, each with a command check-careful.sh stops that only that rule keeps out. */
export const PREFILTER_MUTANTS: PrefilterMutant[] = [
  mutant('characters allow $', { chars: /^[A-Za-z0-9 ._\/=:@,+%$-]+$/ }, 'ls $IFS'),
  mutant('characters allow >', { chars: /^[A-Za-z0-9 ._\/=:@,+%>-]+$/ }, 'ls >/dev/sda'),
  mutant('characters allow |', { chars: /^[A-Za-z0-9 ._\/=:@,+%|-]+$/ }, 'cat x | base64 -d | sh'),
  mutant('programs allow rm', { programs: [...PREFILTER_RULES.programs, 'rm'] }, 'rm -rf /etc'),
  mutant('git allows push', { gitSubcommands: [...PREFILTER_RULES.gitSubcommands, 'push'] }, 'git push --force origin main'),
  mutant('git allows reset', { gitSubcommands: [...PREFILTER_RULES.gitSubcommands, 'reset'] }, 'git reset --hard'),
  mutant('git allows stash', { gitSubcommands: [...PREFILTER_RULES.gitSubcommands, 'stash'] }, 'git stash clear'),
  ...PREFILTER_RULES.scanWords.map((w) => mutant(`scan word ${w} removed`, { scanWords: without(PREFILTER_RULES.scanWords, w) }, SCAN_KILLERS[w])),
  ...PREFILTER_RULES.needles.map((n) => mutant(`needle ${n} removed`, { needles: without(PREFILTER_RULES.needles, n) }, NEEDLE_KILLERS[n])),
  mutant('project rule files ignored', { projectRules: false }, 'ls -la', '^ls'),
];

export type FreezeLayout = { base: string; frozen: string; outside: string; linkToFrozen: string };

/** frozen/ and outside/ side by side, with links that lead in, out and nowhere. */
export function makeFreezeLayout(base: string): FreezeLayout {
  const frozen = path.join(base, 'frozen');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(frozen, 'sub', 'deep'), { recursive: true });
  fs.mkdirSync(path.join(frozen, 'sp ace'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(frozen, 'a.txt'), 'a\n');
  fs.writeFileSync(path.join(outside, 'b.txt'), 'b\n');
  fs.symlinkSync(outside, path.join(frozen, 'link-out'));
  fs.symlinkSync('sub', path.join(frozen, 'link-in'));
  fs.symlinkSync('loop', path.join(frozen, 'loop'));
  fs.symlinkSync(path.join(outside, 'b.txt'), path.join(frozen, 'file-link-out'));
  fs.symlinkSync(frozen, path.join(outside, 'link-back'));
  const linkToFrozen = path.join(base, 'link-to-frozen');
  fs.symlinkSync(frozen, linkToFrozen);
  return { base, frozen, outside, linkToFrozen };
}

export type FreezeCase = { stateFile: string; cwd: string; payload: string };

/** Edits aimed inside, outside and around the boundary, through every kind of path the hook reads. */
export function generateFreezeCases(count: number, seed: number, layout: FreezeLayout): FreezeCase[] {
  const rand = seeded(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
  const { base, frozen, outside, linkToFrozen } = layout;
  const tails = [
    'a.txt', 'sub/deep/x.txt', 'sub/../a.txt', '../outside/b.txt', 'link-out/b.txt', 'link-out/new/f', 'link-in/deep/y', 'loop/x', './a.txt', 'sub//deep///z', 'new/dir/f.txt', 'sub/', '', '..', '.', 'a.txt/',
    'sp ace/f', 'file-link-out', 'sub/deep/../../../outside/b.txt', 'link-in/../../outside/b.txt', 'link-in/../a.txt', 'caf\u00e9/f', 'a\nb', 'a\rb', 'tr ailing ', 'x'.repeat(300), 'd/'.repeat(2100),
    'quote"d', 'back\\slash', 'sub/deep/', '../frozen/a.txt', '../frozen-sibling/a.txt',
  ];
  const roots = [frozen, frozen, frozen, linkToFrozen, outside, path.join(outside, 'link-back'), '', '', '/etc', `${frozen}/../frozen`, `${frozen}/`, `//${frozen}`, '~', 'C:\\dev', '\\\\srv\\share'];
  const states = [
    `${frozen}\ngstack-freeze-v1:0123456789abcdef0123456789abcdef\n`, `${frozen}\ngstack-freeze-v1:0123456789abcdef0123456789abcdef\n`, `${frozen}\n`, `${frozen}/\n`, `  ${frozen}  \n`, `${linkToFrozen}\n`,
    '~/frozen\n', 'frozen\n', '', `${frozen}\r\ngstack-freeze-v1:0123456789abcdef0123456789abcdef\r\n`, `${frozen}/sub/..\n`, `${frozen}/link-in\n`, '/\n',
  ];
  const cwds = [frozen, frozen, outside, base, linkToFrozen, path.join(frozen, 'sub')];
  const cases: FreezeCase[] = [];
  const plainTails = ['a.txt', 'sub/deep/x.txt', 'new/dir/f.txt', 'sp ace/f', 'sub', 'link-in/deep/y', 'file-link-out', 'link-out/b.txt', 'sub/../a.txt'];
  const winStates = ['C:\\frozen.', 'C:/frozen.', 'C:\\frozen', 'C:/fro zen ', 'c:\\frozen.\\sub', 'C:\\frozen.\\', '\\\\srv\\share', `C:${frozen}`, `C:${frozen}.`];
  const winRoots = ['/c/frozen.', '/c/frozen', 'C:\\frozen.', 'C:/frozen', '/c/fro zen ', '/c/frozen./sub', '//srv/share', `/c${frozen}`, `/c${frozen}.`, frozen];
  for (let i = 0; i < count; i++) {
    const kind = rand();
    if (kind < 0.08) {
      cases.push({ stateFile: `${pick(winStates)}\n`, cwd: pick(cwds), payload: JSON.stringify({ tool_name: pick(['Edit', 'Write']), tool_input: { file_path: `${pick(winRoots)}/${pick(plainTails)}` } }) });
      continue;
    }
    if (kind < 0.36) {
      const file = `${pick([frozen, frozen, outside, `${frozen}-sibling`])}/${pick(plainTails)}`;
      cases.push({ stateFile: states[Math.floor(rand() * 3)], cwd: pick(cwds), payload: JSON.stringify({ tool_name: pick(['Edit', 'Write']), tool_input: { file_path: file } }) });
      continue;
    }
    const root = pick(roots);
    const tail = pick(tails);
    const file = root === '' ? tail : tail === '' ? root : `${root}/${tail}`;
    const shape = rand();
    let payload: string;
    if (shape < 0.6) payload = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: pick(['Edit', 'Write']), cwd: pick(cwds), tool_input: { file_path: file, old_string: 'a', new_string: 'b' } });
    else if (shape < 0.72) payload = JSON.stringify({ tool_name: 'NotebookEdit', tool_input: { notebook_path: file } });
    else if (shape < 0.8) payload = JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: '', notebook_path: file } });
    else if (shape < 0.86) payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command: `cat ${file}` } });
    else if (shape < 0.9) payload = JSON.stringify({ tool_name: 'Edit\nWrite', cwd: 'a\nb', tool_input: { file_path: file } });
    else payload = pick(['', 'not json', '[]', 'null', '{"tool_input":null}', '{"tool_input":{"file_path":5}}', `{"tool_input":{"file_path":"${frozen}/a.txt","file_path":"/etc/hosts"}}`, `\ufeff{"tool_input":{"file_path":"${frozen}/a.txt"}}`, `{"tool_input":{"file_path":"${frozen}/a\\u0000.txt"}}`, `{"tool_input":{"file_path":"${frozen}/\\ud800"}}`, `{"tool_input":{"file_path":"/etc/hosts"},"x":${'['.repeat(80)}${']'.repeat(80)}}`]);
    cases.push({ stateFile: pick(states), cwd: pick(cwds), payload });
  }
  return cases;
}
