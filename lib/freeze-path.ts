/**
 * freeze-path — where a file path really lands, for /freeze's edit boundary. One resolver for both hosts: the Codex
 * apply_patch hook (hosts/codex/hooks/codex-freeze-hook.ts) decides with it, and the Claude Code hook
 * (freeze/bin/check-freeze.sh) uses it through hosts/claude/hooks/freeze-precheck.ts to skip its slower shell walk
 * when a path has no symlink, no ".." and no Windows shape. Mirrors _resolve_path in freeze/bin/check-freeze.sh:
 * components are walked left to right, a symlink at any depth is replaced by its target, and null means the landing
 * spot cannot be worked out (the caller fails closed).
 */
import * as fs from 'node:fs';

const MAX_SYMLINK_HOPS = 40;
const MAX_RESOLVE_BUDGET = 8192;

export function isWinShapedForNormalize(p: string, isWinHost: boolean): boolean {
  if (isWinHost) return true;
  return /^[A-Za-z]:([\\/]|$)/.test(p) || /^\\\\[^\\/]/.test(p);
}

export function normalizeHookPath(raw: string, isWinHost: boolean): string {
  if (!isWinShapedForNormalize(raw, isWinHost)) return raw;
  let out = raw.replace(/\\/g, '/');
  if (/^[A-Za-z]:(\/|$)/.test(out)) {
    out = `/${out[0].toLowerCase()}${out.slice(2)}`;
  } else if (/^\/cygdrive\/[A-Za-z](\/|$)/.test(out)) {
    out = out.slice('/cygdrive'.length);
  }
  return out;
}

function toOsPath(normPath: string, isWinHost: boolean): string {
  if (!isWinHost) return normPath;
  if (/^\/[A-Za-z](\/|$)/.test(normPath)) {
    return `${normPath[1]}:${normPath.slice(2) || '/'}`;
  }
  return normPath;
}

export function resolveBoundaryPath(
  raw: string,
  mode: 'physical' | 'lexical',
  win: boolean,
  isWinHost: boolean,
  followFinalSymlink = true,
): string | null {
  const probe = !(win && !isWinHost);
  let lead = '';
  const cur: string[] = [];
  let min = 0;
  let hops = 0;
  let budget = raw.length;
  let queue: string[] = [];
  let reroot = true;
  let rem = raw;

  const parseRoot = (input: string): boolean => {
    lead = '';
    cur.length = 0;
    min = 0;
    let s = input;
    if (s.startsWith('///')) {
      if (win) return false;
      while (s.startsWith('/')) s = s.slice(1);
    } else if (s.startsWith('//') && s.length > 2 && s[2] !== '/') {
      if (win) {
        lead = '/';
        min = 2;
      }
      s = s.slice(2);
    } else {
      while (s.startsWith('/')) s = s.slice(1);
      if (win && /^[A-Za-z](\/|$)/.test(s)) min = 1;
    }
    queue = s ? s.split('/') : [];
    return true;
  };

  while (true) {
    if (reroot) {
      reroot = false;
      if (!parseRoot(rem)) return null;
    }
    if (queue.length === 0) break;
    const part = queue.shift()!;
    if (win && lead === '/' && cur.length < 2) {
      if (!part || part === '.' || part === '..' || part === '?') return null;
    }
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (cur.length > min) cur.pop();
      continue;
    }
    if (win && (part.endsWith('.') || part.endsWith(' '))) return null;

    const isFinalLeaf = !followFinalSymlink && !queue.some((p) => p !== '' && p !== '.');
    if (mode === 'lexical' || !probe || isFinalLeaf) {
      cur.push(part);
      continue;
    }

    const candidate = `${lead}/${cur.length ? `${cur.join('/')}/${part}` : part}`;
    const osCandidate = toOsPath(candidate, isWinHost);
    let isLink = false;
    try {
      isLink = fs.lstatSync(osCandidate).isSymbolicLink();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES') return null;
      isLink = false;
    }
    if (!isLink) {
      cur.push(part);
      continue;
    }

    hops++;
    if (hops > MAX_SYMLINK_HOPS) return null;
    let target: string;
    try {
      target = fs.readlinkSync(osCandidate);
    } catch (err) {
      void err;
      return null;
    }
    if (!target || /[\r\n\0]/.test(target)) return null;
    if (win) {
      if (/^[A-Za-z]:(?![\\/])/.test(target) || target === '\\' || /^\\(?!\\)/.test(target)) return null;
      target = normalizeHookPath(target, isWinHost);
    }
    budget += target.length;
    if (budget > MAX_RESOLVE_BUDGET) return null;
    if (target.startsWith('/')) {
      if (win && /^\/{2,}$/.test(target)) return null;
      const trimmed = target.replace(/\/+$/, '');
      rem = queue.length ? `${trimmed}/${queue.join('/')}` : (trimmed || '/');
      reroot = true;
    } else {
      const trimmed = target.replace(/\/+$/, '');
      const targetParts = trimmed ? trimmed.split('/') : [];
      queue = [...targetParts, ...queue];
    }
  }

  let out = cur.length ? `${lead}/${cur.join('/')}` : (lead || '/');
  if (mode === 'physical' && probe) {
    const existing = !followFinalSymlink && cur.length > 0 ? cur.slice(0, -1) : [...cur];
    const tail: string[] = !followFinalSymlink && cur.length > 0 ? [cur[cur.length - 1]] : [];
    while (existing.length > 0) {
      const probePath = toOsPath(`${lead}/${existing.join('/')}`, isWinHost);
      let isDir = false;
      try {
        isDir = fs.statSync(probePath).isDirectory();
      } catch (err) {
        void err;
        isDir = false;
      }
      if (isDir) {
        try {
          const real = fs.realpathSync(probePath);
          if (/[\r\n\0]/.test(real)) return null;
          const normReal = normalizeHookPath(real, isWinHost).replace(/\/+$/, '');
          out = tail.length ? `${normReal}/${tail.join('/')}` : (normReal || '/');
        } catch (err) {
          void err;
          out = `${lead}/${existing.join('/')}${tail.length ? '/' + tail.join('/') : ''}`;
        }
        break;
      }
      tail.unshift(existing.pop()!);
    }
    if (existing.length === 0) {
      out = tail.length ? `${lead}/${tail.join('/')}` : (lead || '/');
    }
  }
  return normalizeHookPath(out || '/', isWinHost);
}

export function isInsideFreeze(resolved: string, freezeDir: string, caseInsensitive: boolean): boolean {
  const r = caseInsensitive ? resolved.toLowerCase() : resolved;
  const f = caseInsensitive ? freezeDir.toLowerCase() : freezeDir;
  if (f === '/') return r.startsWith('/');
  const prefix = f.endsWith('/') ? f.slice(0, -1) : f;
  return r === prefix || r.startsWith(`${prefix}/`);
}
