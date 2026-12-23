/**
 * Pre-refusal observer preload for dry-run non-dispatch verification.
 *
 * Loaded via Bun `--preload` before the target entrypoint executes so that
 * in-process dispatch (`release()`, `logShipCall()`), child process spawns
 * (including absolute paths), filesystem mutations (including write-then-restore),
 * and outbound network attempts are recorded independently of the dry-run guard.
 */
import { plugin } from 'bun';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const req = createRequire(import.meta.url);
const cjsFs = req('node:fs') as Record<string, any>;
const cjsCp = req('node:child_process') as Record<string, any>;
const cjsHttp = req('node:http') as Record<string, any>;
const cjsHttps = req('node:https') as Record<string, any>;

const logPath = process.env.GSTACK_DRY_RUN_OBSERVER_LOG;
const nonce = process.env.GSTACK_DRY_RUN_OBSERVER_NONCE ?? '';
const inertRelease = process.env.GSTACK_DRY_RUN_INERT_RELEASE === '1';
const blockNetwork = process.env.GSTACK_DRY_RUN_BLOCK_NETWORK === '1';

const origAppendFileSync: (...args: any[]) => any = cjsFs.appendFileSync.bind(cjsFs);

function emit(ev: Record<string, unknown>): void {
  if (!logPath) return;
  origAppendFileSync(logPath, `${JSON.stringify({ ts: Date.now(), nonce, ...ev })}\n`);
}

function resolveTargetPath(target: unknown): string | null {
  if (typeof target === 'string') return path.resolve(target);
  if (target instanceof URL) return target.protocol === 'file:' ? path.resolve(fileURLToPath(target)) : path.resolve(target.pathname);
  if (Buffer.isBuffer(target)) return path.resolve(target.toString('utf8'));
  if (typeof target === 'object' && target !== null && 'name' in target && typeof (target as { name?: unknown }).name === 'string') {
    return path.resolve((target as { name: string }).name);
  }
  return null;
}

function recordFs(kind: 'fs_write' | 'fs_mkdir', op: string, target: unknown): void {
  const resolved = resolveTargetPath(target);
  if (!resolved) {
    emit({ kind, op, path: 'unresolved-target' });
    return;
  }
  if (logPath && resolved === path.resolve(logPath)) return;
  emit({ kind, op, path: resolved });
}

function isWriteFlag(flags: unknown): boolean {
  if (typeof flags === 'number') {
    const O_WRONLY = cjsFs.constants?.O_WRONLY ?? 1;
    const O_RDWR = cjsFs.constants?.O_RDWR ?? 2;
    const O_CREAT = cjsFs.constants?.O_CREAT ?? 64;
    const O_TRUNC = cjsFs.constants?.O_TRUNC ?? 512;
    const O_APPEND = cjsFs.constants?.O_APPEND ?? 1024;
    return Boolean(flags & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND));
  }
  return /[wa+]/.test(String(flags ?? 'r'));
}

emit({ kind: 'observer_attached', pid: process.pid });

function wrapFsWrite(name: string, argIndex = 0, kind: 'fs_write' | 'fs_mkdir' = 'fs_write'): void {
  const orig = cjsFs[name];
  if (typeof orig !== 'function') return;
  cjsFs[name] = function (...args: any[]) {
    recordFs(kind, name, args[argIndex]);
    return orig.apply(cjsFs, args);
  };
}

for (const name of [
  'writeFileSync',
  'appendFileSync',
  'unlinkSync',
  'rmSync',
  'truncateSync',
  'writeFile',
  'appendFile',
  'unlink',
  'rm',
  'truncate',
  'createWriteStream',
]) {
  wrapFsWrite(name, 0, 'fs_write');
}
wrapFsWrite('renameSync', 1, 'fs_write');
wrapFsWrite('rename', 1, 'fs_write');
wrapFsWrite('copyFileSync', 1, 'fs_write');
wrapFsWrite('copyFile', 1, 'fs_write');
wrapFsWrite('mkdirSync', 0, 'fs_mkdir');
wrapFsWrite('mkdir', 0, 'fs_mkdir');

const origOpenSync: (...args: any[]) => any = cjsFs.openSync.bind(cjsFs);
cjsFs.openSync = function (file: any, flags?: any, ...rest: any[]) {
  if (isWriteFlag(flags)) recordFs('fs_write', 'openSync', file);
  return origOpenSync(file, flags, ...rest);
};

if (typeof cjsFs.open === 'function') {
  const origOpenCb: (...args: any[]) => any = cjsFs.open.bind(cjsFs);
  cjsFs.open = function (file: any, flags?: any, ...rest: any[]) {
    if (typeof flags !== 'function' && isWriteFlag(flags)) recordFs('fs_write', 'open', file);
    return origOpenCb(file, flags, ...rest);
  };
}

if (cjsFs.promises) {
  const fsPromises = cjsFs.promises as Record<string, any>;
  const wrapPromise = (name: string, argIndex = 0, kind: 'fs_write' | 'fs_mkdir' = 'fs_write') => {
    const orig = fsPromises[name];
    if (typeof orig !== 'function') return;
    fsPromises[name] = function (...args: any[]) {
      recordFs(kind, `promises.${name}`, args[argIndex]);
      return orig.apply(fsPromises, args);
    };
  };
  for (const name of ['writeFile', 'appendFile', 'unlink', 'rm', 'truncate']) wrapPromise(name, 0, 'fs_write');
  wrapPromise('rename', 1, 'fs_write');
  wrapPromise('copyFile', 1, 'fs_write');
  wrapPromise('mkdir', 0, 'fs_mkdir');
  if (typeof fsPromises.open === 'function') {
    const origOpen: (...args: any[]) => any = fsPromises.open.bind(fsPromises);
    fsPromises.open = function (file: any, flags?: any, ...rest: any[]) {
      if (isWriteFlag(flags)) recordFs('fs_write', 'promises.open', file);
      return origOpen(file, flags, ...rest);
    };
  }
}

const origBunWrite = Bun.write.bind(Bun) as (...args: any[]) => any;
(Bun as any).write = function (dest: any, ...rest: any[]) {
  recordFs('fs_write', 'Bun.write', dest);
  return origBunWrite(dest, ...rest);
};

for (const name of ['spawnSync', 'spawn', 'execFileSync', 'execFile', 'fork']) {
  const orig = cjsCp[name];
  if (typeof orig !== 'function') continue;
  cjsCp[name] = function (cmd: any, args?: any, ...rest: any[]) {
    emit({
      kind: 'process_spawn',
      op: name,
      cmd: String(cmd),
      args: Array.isArray(args) ? args.map(String) : [],
    });
    return orig.apply(cjsCp, [cmd, args, ...rest]);
  };
}

for (const name of ['execSync', 'exec']) {
  const orig = cjsCp[name];
  if (typeof orig !== 'function') continue;
  cjsCp[name] = function (cmd: any, ...rest: any[]) {
    emit({ kind: 'process_spawn', op: name, cmd: String(cmd), args: [] });
    return orig.apply(cjsCp, [cmd, ...rest]);
  };
}

const origBunSpawn = Bun.spawn.bind(Bun) as (...args: any[]) => any;
(Bun as any).spawn = function (cmd: any, ...rest: any[]) {
  const arr = Array.isArray(cmd) ? cmd.map(String) : [String(cmd)];
  emit({ kind: 'process_spawn', op: 'Bun.spawn', cmd: arr[0] ?? '', args: arr.slice(1) });
  return origBunSpawn(cmd, ...rest);
};

const origBunSpawnSync = Bun.spawnSync.bind(Bun) as (...args: any[]) => any;
(Bun as any).spawnSync = function (cmd: any, ...rest: any[]) {
  const arr = Array.isArray(cmd) ? cmd.map(String) : [String(cmd)];
  emit({ kind: 'process_spawn', op: 'Bun.spawnSync', cmd: arr[0] ?? '', args: arr.slice(1) });
  return origBunSpawnSync(cmd, ...rest);
};

if (typeof globalThis.fetch === 'function') {
  const origFetch = globalThis.fetch.bind(globalThis) as (...args: any[]) => any;
  (globalThis as any).fetch = function (input: any, ...rest: any[]) {
    const target = typeof input === 'string' ? input : input instanceof URL ? input.toString() : String(input?.url ?? input);
    emit({ kind: 'network_attempt', op: 'fetch', target });
    if (blockNetwork) return Promise.reject(new Error(`Observer blocked outbound fetch: ${target}`));
    return origFetch(input, ...rest);
  };
}

for (const [modName, mod] of [['http', cjsHttp], ['https', cjsHttps]] as const) {
  for (const method of ['request', 'get'] as const) {
    const orig = mod[method];
    if (typeof orig !== 'function') continue;
    mod[method] = function (first: any, ...rest: any[]) {
      const target = typeof first === 'string' ? first : first instanceof URL ? first.toString() : String(first?.href ?? first?.host ?? first?.hostname ?? 'unknown');
      emit({ kind: 'network_attempt', op: `${modName}.${method}`, target });
      if (blockNetwork) throw new Error(`Observer blocked outbound ${modName}.${method}: ${target}`);
      return orig.apply(mod, [first, ...rest]);
    };
  }
}

const RELEASE_SIGNATURE = 'export async function release(argv: readonly string[], cwd: string): Promise<{ text: string; exit: number }> {';
const SHIP_CALL_SIGNATURE = 'export function logShipCall(bin: string, argv: string[] = process.argv.slice(2)): void {';

plugin({
  name: 'dry-run-pre-refusal-observer',
  setup(build) {
    build.onLoad({ filter: /lib[\/\\]ship-release\.ts$/ }, async (args) => {
      const src = await Bun.file(args.path).text();
      if (!src.includes(RELEASE_SIGNATURE)) {
        emit({ kind: 'observer_hook_error', module: 'lib/ship-release.ts', reason: 'release signature not found' });
        throw new Error('Observer failed to hook lib/ship-release.ts: release signature changed');
      }
      if (inertRelease) {
        const helpMatch = src.match(/export const RELEASE_HELP = `([\s\S]*?)`;/);
        const helpText = helpMatch ? helpMatch[1] : 'gstack-ship-release';
        return {
          loader: 'ts',
          contents: `
            import { createRequire } from 'node:module';
            const _rawAppend = createRequire(import.meta.url)('node:fs').appendFileSync;
            export const RELEASE_HELP = ${JSON.stringify(helpText)};
            function _emit(ev: Record<string, unknown>) {
              const p = process.env.GSTACK_DRY_RUN_OBSERVER_LOG;
              if (p) _rawAppend(p, JSON.stringify({ ts: Date.now(), nonce: process.env.GSTACK_DRY_RUN_OBSERVER_NONCE ?? '', ...ev }) + '\\n');
            }
            export async function release(argv: readonly string[], cwd: string): Promise<{ text: string; exit: number }> {
              const [cmd, ...rest] = argv;
              if (!cmd || cmd === '--help' || cmd === '-h' || rest.includes('--help')) {
                _emit({ kind: 'release_help', argv: [...argv], cwd });
                return { text: RELEASE_HELP + '\\n', exit: cmd ? 0 : 2 };
              }
              if (cmd !== 'push' && cmd !== 'finish' && cmd !== 'version' && cmd !== 'accept') {
                _emit({ kind: 'release_unknown', verb: cmd, argv: [...argv], cwd });
                return { text: \`gstack-ship-release: unknown command \${cmd}; run gstack-ship-release --help\\n\`, exit: 2 };
              }
              _emit({ kind: 'release_dispatch', verb: cmd, argv: [...argv], cwd });
              return { text: \`INERT_RELEASE_RECORDED: verb=\${cmd}\\n\`, exit: 0 };
            }
          `,
        };
      }
      return {
        loader: 'ts',
        contents: src.replace(
          RELEASE_SIGNATURE,
          `${RELEASE_SIGNATURE}
            if (process.env.GSTACK_DRY_RUN_OBSERVER_LOG) {
              fs.appendFileSync(process.env.GSTACK_DRY_RUN_OBSERVER_LOG, JSON.stringify({ ts: Date.now(), nonce: process.env.GSTACK_DRY_RUN_OBSERVER_NONCE ?? '', kind: 'release_dispatch', verb: argv[0] ?? '', argv: [...argv], cwd }) + '\\n');
            }`,
        ),
      };
    });

    build.onLoad({ filter: /lib[\/\\]ship-call-log\.ts$/ }, async (args) => {
      const src = await Bun.file(args.path).text();
      if (!src.includes(SHIP_CALL_SIGNATURE)) {
        emit({ kind: 'observer_hook_error', module: 'lib/ship-call-log.ts', reason: 'logShipCall signature not found' });
        throw new Error('Observer failed to hook lib/ship-call-log.ts: logShipCall signature changed');
      }
      return {
        loader: 'ts',
        contents: src.replace(
          SHIP_CALL_SIGNATURE,
          `${SHIP_CALL_SIGNATURE}
            if (process.env.GSTACK_DRY_RUN_OBSERVER_LOG) {
              fs.appendFileSync(process.env.GSTACK_DRY_RUN_OBSERVER_LOG, JSON.stringify({ ts: Date.now(), nonce: process.env.GSTACK_DRY_RUN_OBSERVER_NONCE ?? '', kind: 'ship_call_log', bin, argv: [...argv] }) + '\\n');
            }`,
        ),
      };
    });
  },
});
