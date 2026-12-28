/**
 * codex-services — the Codex settings that keep the user's connected services
 * out of a run gstack starts for its own work (a review, a second opinion, a
 * crew worker). His MCP servers, the apps of his ChatGPT account and the
 * servers that come with plugins stay his: such a run reads text gstack didn't
 * write. His model, sign-in and the other settings stay as they are.
 *
 * `-c mcp_servers={}` switches nothing off: Codex merges it into config.toml.
 * A server is off only when it is named, and naming one that isn't configured
 * is an error, so the names come from `codex mcp list` in the run's folder,
 * which also has the servers of the project's own .codex/config.toml. Servers
 * of a plugin can't be named; without plugins there are none.
 *
 * When Codex can't list them, the run gets --ignore-user-config, and on Windows
 * also when a name has anything but letters, digits, _ and - in it: Codex can
 * start through cmd.exe there. A Codex that doesn't know that flag stops with
 * an error, and nothing was started. `codex review` never knows it, so
 * bin/gstack-codex-probe starts `codex exec review` then.
 */
import * as path from 'node:path';
import { spawnSync } from './spawn-sync';

const WITHOUT_APPS_AND_PLUGINS = ['-c', 'features.apps=false', '-c', 'features.plugins=false'] as const;
/** An HTTP server that doesn't answer takes `codex mcp list` 5 seconds. */
const LIST_TIMEOUT_MS = 10_000;

export interface CodexServicesOptions {
  codexBin?: string;
  codexArgsPrefix?: readonly string[];
  /** The run's own arguments; -C / --cd there names the folder it works in. */
  args?: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

function runFolder(args: readonly string[], cwd: string): string {
  let dir = '';
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    const a = args[i]!;
    if (a === '-C' || a === '--cd') dir = args[++i] ?? '';
    else if (a.startsWith('--cd=')) dir = a.slice('--cd='.length);
    else if (/^-C./.test(a)) dir = a.slice(2);
  }
  return path.resolve(cwd, dir);
}

const isPlain = (name: string) => /^[A-Za-z0-9_-]+$/.test(name);

function tomlKey(name: string): string {
  return isPlain(name) ? name : JSON.stringify(name).replace(/\x7f/g, '\\u007f');
}

/** The configured MCP servers as Codex names them, or null when it can't say. */
function listServers(opts: CodexServicesOptions): string[] | null {
  const env = opts.env ?? process.env;
  const bin = Bun.which(opts.codexBin ?? 'codex', { PATH: env.PATH ?? env.Path ?? '' });
  if (!bin) return null;
  const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
  try {
    const res = spawnSync(useShell && bin.includes(' ') ? `"${bin}"` : bin,
      [...(opts.codexArgsPrefix ?? []), ...WITHOUT_APPS_AND_PLUGINS, 'mcp', 'list', '--json'], {
        cwd: runFolder(opts.args ?? [], opts.cwd ?? process.cwd()), env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
        timeout: LIST_TIMEOUT_MS, killSignal: 'SIGKILL', windowsHide: true, ...(useShell ? { shell: true } : {}),
      });
    if (res.error || res.status !== 0) return null;
    const names = (JSON.parse(res.stdout) as Array<{ name?: unknown }>).map(server => server.name);
    return names.every((name): name is string => typeof name === 'string' && name !== '') ? names : null;
  } catch {
    return null;
  }
}

/** The arguments to put behind `codex exec`. */
export function codexServiceArgs(opts: CodexServicesOptions = {}): string[] {
  const names = listServers(opts);
  if (!names || (process.platform === 'win32' && !names.every(isPlain))) return [...WITHOUT_APPS_AND_PLUGINS, '--ignore-user-config'];
  return [...WITHOUT_APPS_AND_PLUGINS, '-c', `mcp_servers={${names.map(name => `${tomlKey(name)}={enabled=false}`).join(',')}}`];
}

/** Do these arguments switch the services off, by either of the two ways above, with nothing after them that switches one on? */
export function hasCodexServiceArgs(args: readonly string[]): boolean {
  const configs: string[] = [];
  let ignoresUserConfig = false;
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    const a = args[i]!;
    if (a === '-c' || a === '--config') configs.push(args[++i] ?? '');
    else if (a.startsWith('--config=')) configs.push(a.slice('--config='.length));
    else if (a === '--ignore-user-config') ignoresUserConfig = true;
    else if (a === '--enable' || a.startsWith('--enable=')) return false;
  }
  const about = (key: string) => configs.filter(c => c.trimStart().startsWith(key));
  const servers = about('mcp_servers');
  return about('features').every(c => WITHOUT_APPS_AND_PLUGINS.includes(c as never))
    && ['features.apps=false', 'features.plugins=false'].every(c => configs.includes(c))
    && servers.every(c => /^mcp_servers=\{(?:(?:[A-Za-z0-9_-]+|"(?:[^"\\]|\\.)+")=\{enabled=false\}(?:,(?!\})|(?=\})))*\}$/.test(c))
    && (servers.length === 1 || (servers.length === 0 && ignoresUserConfig));
}

if (import.meta.main) {
  // codex-services.ts --codex-bin <codex> -- <the run's arguments>: one argument per line, for bin/gstack-codex-probe.
  const argv = process.argv.slice(2);
  const split = argv.indexOf('--');
  const own = split < 0 ? argv : argv.slice(0, split);
  const at = own.indexOf('--codex-bin');
  process.stdout.write(codexServiceArgs({ codexBin: at < 0 ? undefined : own[at + 1], args: split < 0 ? [] : argv.slice(split + 1) }).map(arg => `${arg}\n`).join(''));
}
