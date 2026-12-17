import { spawnSync } from './spawn-sync';

export interface GitBatchObject {
  ok: boolean;
  oid?: string;
  type?: string;
  content?: string;
}

/** Read multiple git objects in one `git cat-file --batch` invocation; returns null on invocation/framing error. */
export function gitCatFileBatch(repoRoot: string, specs: string[]): GitBatchObject[] | null {
  if (specs.some(s => /[\r\n\0]/.test(s))) return null;
  const r = spawnSync('git', ['cat-file', '--batch'], {
    cwd: repoRoot,
    input: specs.join('\n') + '\n',
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0 || !r.stdout) return null;
  const buf = Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.from(r.stdout);
  const out: GitBatchObject[] = [];
  let pos = 0;
  for (let i = 0; i < specs.length; i++) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl < 0) return null;
    const hdr = buf.subarray(pos, nl).toString('utf8');
    pos = nl + 1;
    if (hdr.endsWith(' missing') || hdr.endsWith(' ambiguous')) {
      out.push({ ok: false });
      continue;
    }
    const parts = hdr.split(' ');
    const size = Number(parts[2]);
    if (parts.length < 3 || !Number.isInteger(size) || size < 0 || pos + size > buf.length) return null;
    const type = parts[1];
    const content = type === 'blob' ? buf.subarray(pos, pos + size).toString('utf8').replace(/\n$/, '') : undefined;
    pos += size;
    if (buf[pos] === 0x0a) pos += 1;
    out.push({ ok: true, oid: parts[0], type, content });
  }
  return out;
}

/** Read a ref's tree OID, optional `.gstack/version-path` blob, and default `VERSION` blob in one git call. */
export function readRefVersionObjects(
  repoRoot: string,
  ref: string,
  fallback: (args: string[]) => { ok: boolean; out: string },
): { treeOid: string; pinOut: string; versionShow: (rel: string) => { ok: boolean; out: string } } {
  const batch = gitCatFileBatch(repoRoot, [`${ref}^{tree}`, `${ref}:.gstack/version-path`, `${ref}:VERSION`]);
  const fbOut = (args: string[]) => { const r = fallback(args); return r.ok ? r.out : ''; };
  const treeOid = batch ? (batch[0]?.ok && batch[0].type === 'tree' && batch[0].oid ? batch[0].oid : '') : fbOut(['rev-parse', '--verify', '--quiet', `${ref}^{tree}`]);
  const pinOut = batch ? (batch[1]?.ok && batch[1].type === 'blob' ? (batch[1].content ?? '') : '') : (treeOid ? fbOut(['show', `${treeOid}:.gstack/version-path`]) : '');
  return {
    treeOid,
    pinOut,
    versionShow: (rel: string) => (batch && rel === 'VERSION'
      ? { ok: Boolean(batch[2]?.ok && batch[2].type === 'blob'), out: batch[2]?.content ?? '' }
      : fallback(['show', `${treeOid}:${rel}`])),
  };
}
