import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from '../spawn-sync';

export type EgressIsolationMode = 'netns' | 'proxy_env';
export type FsIsolationMode = 'mntns' | 'env_only';

let cachedNetnsProbe: boolean | null = null;
let cachedMntnsProbe: boolean | null = null;

export function isRelativeSubpath(rel: string): boolean {
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

export function isInsideRoot(candidatePath: string, rootPath: string): boolean {
  const realCandidate = fs.realpathSync(candidatePath);
  const realRoot = fs.realpathSync(rootPath);
  return isRelativeSubpath(path.relative(realRoot, realCandidate));
}

export function probeLinuxNetnsIsolation(): boolean {
  if (cachedNetnsProbe !== null) return cachedNetnsProbe;
  if (process.platform !== 'linux') {
    cachedNetnsProbe = false;
    return false;
  }
  const probe = spawnSync('unshare', ['-rn', 'true'], { encoding: 'utf8', timeout: 3000 });
  cachedNetnsProbe = probe.status === 0 && !probe.error;
  return cachedNetnsProbe;
}

export function probeLinuxMountNetnsIsolation(): boolean {
  if (cachedMntnsProbe !== null) return cachedMntnsProbe;
  if (process.platform !== 'linux') {
    cachedMntnsProbe = false;
    return false;
  }
  const tmpProbe = fs.mkdtempSync(path.join('/tmp', 'gstack-mnt-probe-'));
  try {
    const sh = 'mount -t tmpfs -o ro,size=1m tmpfs "$1" && true';
    const probe = spawnSync(
      'unshare',
      ['--user', '--map-root-user', '--mount', '--net', '--pid', '--fork', '--mount-proc', '--kill-child=SIGKILL', 'sh', '-c', sh, '--', tmpProbe],
      { encoding: 'utf8', timeout: 3000 },
    );
    cachedMntnsProbe = probe.status === 0 && !probe.error;
    return cachedMntnsProbe;
  } finally {
    fs.rmSync(tmpProbe, { recursive: true, force: true });
  }
}

function resolveExecutablePath(command: string): string {
  if (path.isAbsolute(command)) {
    return fs.existsSync(command) ? fs.realpathSync(command) : command;
  }
  const which = Bun.which(command);
  if (which && fs.existsSync(which)) {
    return fs.realpathSync(which);
  }
  return command;
}

export function computeMaskedHostDirs(
  workRoot: string,
  forbiddenCheckoutRoot?: string,
  hostHomeOverride?: string,
): string[] {
  const candidates: string[] = [];
  const hostHome = hostHomeOverride ?? os.homedir();
  if (hostHome && fs.existsSync(hostHome)) candidates.push(fs.realpathSync(hostHome));
  if (forbiddenCheckoutRoot && fs.existsSync(forbiddenCheckoutRoot)) {
    candidates.push(fs.realpathSync(forbiddenCheckoutRoot));
  }
  const workReal = fs.realpathSync(workRoot);
  // Sort shallowest first so parent masks automatically cover nested children (e.g. ~/src/gstack inside $HOME).
  candidates.sort((a, b) => a.length - b.length);
  const dirs: string[] = [];
  for (const dir of candidates) {
    if (isRelativeSubpath(path.relative(dir, workReal))) continue;
    if (dirs.some((kept) => isRelativeSubpath(path.relative(kept, dir)))) continue;
    dirs.push(dir);
  }
  return dirs;
}

function ensureBindPlaceholder(tmpDir: string): string {
  const bindPlaceholder = path.join(tmpDir, '.exec-bin');
  try {
    fs.writeFileSync(bindPlaceholder, '', { flag: 'wx', mode: 0o700 });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'EEXIST') throw err;
  }
  return bindPlaceholder;
}

/**
 * Builds an OS-isolated exec invocation using Linux user+mount+PID+network namespaces.
 * Masks every host directory in `maskedDirs` with an empty read-only tmpfs and isolates
 * `/proc` via `--pid --fork --mount-proc --kill-child` so untrusted fixture code cannot
 * access host HOME credentials or the active repository checkout directly or via `/proc/<ppid>/root`.
 */
export function buildNamespaceExec(opts: {
  command: string;
  args: string[];
  workRoot: string;
  tmpDir: string;
  maskedDirs: string[];
  useNetns: boolean;
  useMntns: boolean;
}): { cmd: string; args: string[] } {
  if (!opts.useNetns && !opts.useMntns) {
    return { cmd: opts.command, args: opts.args };
  }
  if (opts.useNetns && !opts.useMntns) {
    return { cmd: 'unshare', args: ['-rn', opts.command, ...opts.args] };
  }

  const realCmd = resolveExecutablePath(opts.command);
  const cmdInsideMasked = opts.maskedDirs.some(
    (d) => fs.existsSync(realCmd) && isInsideRoot(realCmd, d),
  );
  const bindPlaceholder = cmdInsideMasked ? ensureBindPlaceholder(opts.tmpDir) : '';

  const nsFlags = [
    '--user',
    '--map-root-user',
    '--mount',
    ...(opts.useNetns ? ['--net'] : []),
    '--pid',
    '--fork',
    '--mount-proc',
    '--kill-child=SIGKILL',
  ];
  const preludeLines: string[] = ['set -e'];
  if (cmdInsideMasked) {
    preludeLines.push('mount --bind "$1" "$2"');
    preludeLines.push('TARGET_BIN="$2"');
    preludeLines.push('shift 2');
  } else {
    preludeLines.push('TARGET_BIN="$1"');
    preludeLines.push('shift 1');
  }
  preludeLines.push('MASK_COUNT="$1"; shift 1');
  preludeLines.push('i=0');
  preludeLines.push('while [ "$i" -lt "$MASK_COUNT" ]; do');
  preludeLines.push('  mount -t tmpfs -o ro,size=1m tmpfs "$1"');
  preludeLines.push('  shift 1');
  preludeLines.push('  i=$((i + 1))');
  preludeLines.push('done');
  preludeLines.push('exec "$TARGET_BIN" "$@"');

  const shArgs: string[] = [
    ...nsFlags,
    'sh',
    '-c',
    preludeLines.join('\n'),
    '--',
    ...(cmdInsideMasked ? [realCmd, bindPlaceholder] : [realCmd]),
    String(opts.maskedDirs.length),
    ...opts.maskedDirs,
    ...opts.args,
  ];
  return { cmd: 'unshare', args: shArgs };
}

export function startUnixSocketHttpBridge(socketPath: string): {
  port: number;
  url: string;
  stop: () => void;
} {
  const proxy = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const reqUrl = new URL(req.url);
      const targetUrl = `http://localhost${reqUrl.pathname}${reqUrl.search}`;
      const init: RequestInit & { unix: string } = {
        method: req.method,
        headers: req.headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer(),
        unix: socketPath,
      };
      return await fetch(targetUrl, init);
    },
  });
  return {
    port: proxy.port ?? 0,
    url: `http://127.0.0.1:${proxy.port}`,
    stop: () => proxy.stop(true),
  };
}

export function pickHostHomeSentinel(hostHome: string): string | null {
  if (!hostHome || !fs.existsSync(hostHome)) return null;
  const preferred = ['.gstack', '.bashrc', '.profile', '.gitconfig', '.ssh'];
  for (const name of preferred) {
    const candidate = path.join(hostHome, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  try {
    const first = fs.readdirSync(hostHome)[0];
    return first ? path.join(hostHome, first) : null;
  } catch {
    return null;
  }
}
