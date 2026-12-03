/**
 * diff-parts — one `git diff` read with no output buffer to fill (GST-4003).
 *
 * A pipe read with spawnSync stops at its maxBuffer: harness-evals#616's added lines came to 255.7 MB against the secrets
 * scan's 256 MiB, so a slightly larger results PR could not be scanned at all. Here git writes to a private file (mode
 * 0600 in a 0700 directory, removed afterwards), and the caller gets it back in parts of about `partBytes`, each ending
 * where the next `diff --` header starts. Inside a hunk every line starts with ' ', '+', '-', '\\' or '@@', and git quotes
 * a name holding a newline, so a line starting `diff --` is always a file header: each file's section arrives whole in one
 * part, and the parts joined are git's output byte for byte. A per-file parser fed every part in order therefore sees
 * what it saw on the whole text.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { spawnSync } from './spawn-sync';
import { resolveStateRoot } from './state-root';

export const DIFF_PART_BYTES = 64 * 1024 * 1024;
export const DIFF_LINE_CHUNK_BYTES = 1024 * 1024;
const HEADER = Buffer.from('\ndiff --');

export interface DiffRun { cwd: string; timeout: number; env?: NodeJS.ProcessEnv }
export type DiffRead = { ok: true } | { ok: false; why: string };
export type DiffPatchId = { ok: true; patchId: string } | { ok: false; why: string };

const spawnWhy = (r: ReturnType<typeof spawnSync>) =>
  r.error?.message ?? (r.status === null ? `killed by ${r.signal}` : `exit ${r.status}: ${String(r.stderr ?? '').trim().split('\n').pop() ?? ''}`);

/** A private 0700 scratch directory in TMPDIR, else under gstack's absolute state root when it lies outside `run.cwd`. */
function mkDiffDir(run: DiffRun): { ok: true; dir: string } | { ok: false; why: string } {
  let why = 'cannot create temp dir';
  const fallback = path.join(resolveStateRoot(), 'tmp');
  const inCwd = !path.relative(path.resolve(run.cwd), fallback).startsWith('..');
  const bases = path.isAbsolute(fallback) && !inCwd ? [os.tmpdir(), fallback] : [os.tmpdir()];
  for (const base of bases) {
    let dir: string | undefined;
    try {
      if (base === fallback) fs.mkdirSync(base, { recursive: true, mode: 0o700 });
      dir = fs.mkdtempSync(path.join(base, 'gstack-diff-'));
      fs.chmodSync(dir, 0o700);
      return { ok: true, dir };
    } catch (e) {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
      why = (e as Error).message.split('\n')[0] || why;
    }
  }
  return { ok: false, why };
}

function withDiffFile<T>(args: readonly string[], run: DiffRun, read: (file: string) => { ok: true; value: T } | { ok: false; why: string }): { ok: true; value: T } | { ok: false; why: string } {
  const mk = mkDiffDir(run);
  if (!mk.ok) return mk;
  const dir = mk.dir;
  try {
    const file = path.join(dir, 'out.diff');
    const fd = fs.openSync(file, 'w', 0o600);
    let r: ReturnType<typeof spawnSync>;
    try { r = spawnSync('git', [...args], { cwd: run.cwd, env: run.env, stdio: ['ignore', fd, 'pipe'], encoding: 'utf8', timeout: run.timeout }); } finally { fs.closeSync(fd); }
    if (r.error || r.status !== 0) return { ok: false, why: spawnWhy(r) };
    return read(file);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** Run `git <args>` and hand each part of its stdout to `each` in order; a git that did not finish (an exit, a kill, a timeout) is not ok. */
export function gitDiffInParts(args: readonly string[], run: DiffRun, each: (part: string) => void, partBytes = DIFF_PART_BYTES): DiffRead {
  const res = withDiffFile(args, run, file => {
    const input = fs.openSync(file, 'r');
    try {
      const pending: Buffer[] = [];
      let held = 0;
      let tail = Buffer.alloc(0);
      for (;;) {
        const chunk = Buffer.alloc(Math.max(1, partBytes));
        const n = fs.readSync(input, chunk, 0, chunk.length, null);
        if (n <= 0) break;
        const read = chunk.subarray(0, n);
        const seen = Buffer.concat([tail, read]);
        let cut = -1;
        for (let at = seen.indexOf(HEADER); at >= 0; at = seen.indexOf(HEADER, at + 1)) cut = held - tail.length + at + 1;
        pending.push(read);
        held += n;
        tail = Buffer.from(seen.subarray(Math.max(0, seen.length - HEADER.length + 1)));
        if (cut <= 0) continue;
        const all = Buffer.concat(pending, held);
        each(all.subarray(0, cut).toString('utf8'));
        pending.splice(0, pending.length, Buffer.from(all.subarray(cut)));
        held -= cut;
      }
      if (held) each(Buffer.concat(pending, held).toString('utf8'));
    } finally { fs.closeSync(input); }
    return { ok: true, value: undefined };
  });
  return res.ok ? { ok: true } : res;
}

/** Run `git <args>` to a private file and stream its stdout line by line in fixed chunks, with no pipe maxBuffer or whole-file string allocation. */
export function gitDiffLines(args: readonly string[], run: DiffRun, onLine: (line: string) => void, chunkBytes = DIFF_LINE_CHUNK_BYTES): DiffRead {
  const res = withDiffFile(args, run, file => {
    const input = fs.openSync(file, 'r');
    try {
      const decoder = new StringDecoder('utf8');
      const buf = Buffer.allocUnsafe(Math.max(1, chunkBytes));
      let carry = '';
      for (;;) {
        const n = fs.readSync(input, buf, 0, buf.length, null);
        if (n <= 0) break;
        const text = carry + decoder.write(buf.subarray(0, n));
        let start = 0;
        for (let nl = text.indexOf('\n'); nl >= 0; nl = text.indexOf('\n', start)) {
          onLine(text.slice(start, nl));
          start = nl + 1;
        }
        carry = text.slice(start);
      }
      const tail = carry + decoder.end();
      if (tail) onLine(tail);
    } finally { fs.closeSync(input); }
    return { ok: true, value: undefined };
  });
  return res.ok ? { ok: true } : res;
}

/** Run `git <args>` to a private file and pipe that file straight into `git patch-id --verbatim`, with zero stdout buffering in JS. */
export function gitDiffPatchId(args: readonly string[], run: DiffRun): DiffPatchId {
  const res = withDiffFile(args, run, file => {
    if (fs.statSync(file).size === 0) return { ok: true, value: '' };
    const input = fs.openSync(file, 'r');
    let pid: ReturnType<typeof spawnSync>;
    try {
      pid = spawnSync('git', ['patch-id', '--verbatim'], { cwd: run.cwd, env: run.env, stdio: [input, 'pipe', 'pipe'], encoding: 'utf8', timeout: run.timeout });
    } finally { fs.closeSync(input); }
    if (pid.error || pid.status !== 0) return { ok: false, why: spawnWhy(pid) };
    return { ok: true, value: String(pid.stdout ?? '').trim().split(/\s+/)[0] ?? '' };
  });
  return res.ok ? { ok: true, patchId: res.value } : res;
}

/** Fold per-part maps from a per-file parser into one, in the order the whole text would have built it. */
export function mergeParts<T>(into: Map<string, T[]>, part: Map<string, T[]>): void {
  for (const [k, v] of part) { const have = into.get(k); if (have) for (const x of v) have.push(x); else into.set(k, v); }
}
