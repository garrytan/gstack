/**
 * pregate/pin-command — `gstack-pregate pin <path>... --source <text> --reason <text> [--accept <id>]... [--into <index>] [--json]`
 * (GST-4446). Prints the allowlist pin entry for tracked files on disk: each file's SHA-256 (only when its bytes are
 * provably the bytes git diffs, lib/pregate/pins.ts) and the finding ids the secrets scan reports in them, with an
 * evidence block (count per id and masked previews) for the policy PR, whose reviewer otherwise sees only hashes. It
 * refuses (PREGATE_PIN_REFUSED) a file that holds a configured credential's value (env.value), the scanner's own
 * refusal (engine.*), or a provider-format key or private key not named by --accept. Read-only: it never writes the
 * policy. The entry counts only once it lands on the base branch, in its own PR, before the PR that adds the bytes.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EXIT } from '../headless-artifacts';
import { resultLineWithDocs } from '../result-codes';
import { displayPath } from './allowlist';
import { addedLines, LEXICAL_CONTEXT_SOURCE, scanReadings, scannableReadings, uniqueFindings } from './checks/secrets';
import { MAX_PINNED_FILES, PREGATE_CONFIG_PATH, isPinEntry, pinPathError, type AllowlistEntry, type PinEntry } from './config';
import { GENERIC_PIN_IDS, hashPinnable, maskedPreview } from './pins';

const PREVIEWS = 5;

function refuse(what: string, json: boolean): number {
  const line = resultLineWithDocs('gstack-pregate pin', 'PREGATE_PIN_REFUSED', what);
  process.stderr.write(line + '\n');
  if (json) process.stdout.write(JSON.stringify({ ok: false, code: 'PREGATE_PIN_REFUSED', detail: what }) + '\n');
  return EXIT.refused;
}

function usage(why: string): number {
  process.stderr.write(`gstack-pregate pin: ${why}; usage: gstack-pregate pin <path>... --source "<upstream repository@commit and the command that built it>" --reason "<why its findings are benign>" [--accept <id>]... [--into <allowlist index>] [--json]\n`);
  return EXIT.usage;
}

/** The working-tree policy's allowlist, for --into and the already-pinned note; null when absent or unreadable. */
function workingAllowlist(root: string): AllowlistEntry[] | null {
  try { const o = JSON.parse(fs.readFileSync(path.join(root, PREGATE_CONFIG_PATH), 'utf8')); return Array.isArray(o?.allowlist) ? o.allowlist : null; } catch { return null; }
}

export function cmdPin(root: string, rest: string[], cwd = process.cwd()): number {
  const json = rest.includes('--json');
  const args: string[] = [];
  const accept = new Set<string>();
  let source: string | undefined, reason: string | undefined, into: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === '--json') continue;
    if (a === '--source') source = rest[++i];
    else if (a === '--reason') reason = rest[++i];
    else if (a === '--accept') accept.add(rest[++i] ?? '');
    else if (a === '--into') into = rest[++i];
    else args.push(a);
  }
  if (!args.length) return usage('name at least one file');
  if (!source?.trim() || /[\0\r\n]/.test(source)) return usage('--source must say on one line where the bytes come from');
  if (!reason?.trim()) return usage('--reason must say why the findings are benign');
  const files: string[] = [];
  for (const a of args) {
    const rel = path.relative(root, path.resolve(cwd, a)).split(path.sep).join('/');
    if (!rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) return refuse(`${displayPath(a)}: it is outside the repository`, json);
    const why = pinPathError(rel);
    if (why) return refuse(`${displayPath(rel)}: ${why}`, json);
    if (!files.includes(rel)) files.push(rel);
  }
  files.sort();
  if (files.length > MAX_PINNED_FILES) return refuse(`${files.length} files: a policy pins at most ${MAX_PINNED_FILES}`, json);
  const state = hashPinnable(root, files);
  const inert = files.filter(f => state.inert.has(f));
  if (inert.length) return refuse(inert.map(f => `${displayPath(f)}: ${state.inert.get(f)}`).join('; '), json);
  const parts: ReturnType<typeof addedLines> = files.map(file => {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    const lines = text.split('\n');
    const keep = LEXICAL_CONTEXT_SOURCE.test(file) && Buffer.byteLength(text) <= 4 * 1024 * 1024 ? { keep: lines.map((_, n) => n + 1) } : {};
    return { file, texts: scannableReadings(text), ...keep, ...(text.includes('\0') ? { binary: true } : {}) };
  });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-pin-'));
  let scan: ReturnType<typeof scanReadings>;
  try { scan = scanReadings(parts, tmp, { repoRoot: root, timeoutMs: 600_000, env: process.env }); } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  if ('failed' in scan) return refuse(`the secrets scan did not finish (${scan.failed.evidence}); an unfinished scan never yields a pin`, json);
  if (!scan.parsedAll) return refuse('gstack-redact printed no JSON report for a file; an unread report never yields a pin', json);
  if (scan.unsplit.size) return refuse(`lines too long to scan: ${[...scan.unsplit].join('; ')}`, json);
  const findings = uniqueFindings(scan.findings);
  const never = findings.filter(f => f.id === 'env.value' || f.id.startsWith('engine.'));
  if (never.length) return refuse(`${[...new Set(never.map(f => `${displayPath(f.file)} (${f.id})`))].join(', ')}: a configured credential's real value (env.value) or the scanner's own refusal (engine.*) is never pinned; remove it`, json);
  const liveHits = findings.filter(f => f.category === 'secret' && !(GENERIC_PIN_IDS as readonly string[]).includes(f.id) && !accept.has(f.id));
  const live = [...new Set(liveHits.map(f => f.id))].sort();
  if (live.length) return refuse(`${[...new Set(liveHits.map(f => `${displayPath(f.file)} (${f.id})`))].join(', ')}: provider-format keys or private keys are pinned only when named: if every one is a placeholder or test key you have read, rerun with ${live.map(id => `--accept ${id}`).join(' ')}; otherwise remove the credential`, json);
  if (!findings.length) { process.stdout.write(`PIN: nothing to pin (the secrets scan reports no findings in ${files.map(displayPath).join(', ')})\n`); return EXIT.ok; }
  const ids = [...new Set(findings.map(f => f.id))].sort();
  const evidence = ids.map(id => {
    const hits = findings.filter(f => f.id === id);
    return { id, count: hits.length, files: new Set(hits.map(f => f.file)).size, previews: hits.slice(0, PREVIEWS).map(f => `${displayPath(f.file)}:${f.line ?? '?'}:${f.col ?? '?'} ${maskedPreview(f.lineText, f.col, findings.filter(o => o.file === f.file && o.line === f.line).map(o => o.col ?? 0))}`) };
  });
  let entry: PinEntry = { findings: ids, files: Object.fromEntries(files.map(f => [f, state.digests.get(f)!])), source: source.trim(), reason: reason.trim() };
  const current = workingAllowlist(root);
  const notes: string[] = [];
  if (into !== undefined) {
    const i = Number(into);
    const target = current?.[i];
    if (!Number.isInteger(i) || !target || !isPinEntry(target)) return usage(`--into ${into} must name a pin entry of the working-tree ${PREGATE_CONFIG_PATH} allowlist`);
    entry = { findings: [...new Set([...target.findings, ...ids])].sort(), files: Object.fromEntries(Object.entries({ ...target.files, ...entry.files }).sort(([a], [b]) => a < b ? -1 : 1)), source: entry.source, reason: entry.reason };
  }
  (current ?? []).forEach((e, i) => {
    if (!isPinEntry(e) || String(i) === into) return;
    for (const f of files) if (Object.hasOwn(e.files, f)) notes.push(`${displayPath(f)} is already pinned by allowlist[${i}]: replace that entry with this output (rerun with --into ${i}) instead of adding a second one`);
  });
  if (json) { process.stdout.write(JSON.stringify({ ok: true, entry, evidence, notes, ...(into !== undefined ? { into: Number(into) } : {}) }) + '\n'); return EXIT.ok; }
  for (const e of evidence) {
    process.stdout.write(`PIN_EVIDENCE: ${e.id} ${e.count} in ${e.files} file${e.files === 1 ? '' : 's'}\n`);
    for (const p of e.previews) process.stdout.write(`PIN_EVIDENCE:   ${p}\n`);
  }
  for (const n of notes) process.stdout.write(`PIN_NOTE: ${n}\n`);
  process.stdout.write(`PIN_ENTRY: ${JSON.stringify(entry)}\n`);
  process.stdout.write(`PIN: ok files=${files.length} findings=${findings.length}${into !== undefined ? ` (replaces allowlist[${into}])` : ''}: land PIN_ENTRY in ${PREGATE_CONFIG_PATH}'s allowlist on the base branch in its own PR, with the PIN_EVIDENCE lines and a link to the commit that carries these bytes in that PR's body, before the PR that adds them (docs/pregate.md#allowlist-pins)\n`);
  return EXIT.ok;
}
