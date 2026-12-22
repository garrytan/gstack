/**
 * approval-record — the per-thread approval record gstack keeps for Capy
 * Captains (capy/skill/gstack/captain.md): one row per answer, with the date,
 * what was asked, the person's exact words, who said them, what the answer
 * covers, what is still pending and the outcome. bin/gstack-approvals is the
 * CLI; /ship pastes `render` into the PR body as `## Approvals` and a crew
 * thread pastes it into its report.
 *
 * The record is display and audit only. It is not an approval citation
 * (lib/approval-citations.ts stays the one enforced mechanism): every cell is
 * escaped so the rendered table cannot be parsed as an `Approved by ...`
 * citation, a mention, an image or hidden HTML.
 *
 * Storage: `<state root>/projects/<slug>/approvals/<branch key>.jsonl`, the
 * branch key being a readable prefix plus a hash of the exact ref (no two
 * branches share a file, and the key is always one contained path segment).
 * On Capy (GSTACK_CAPY=1) the state root is thrown away with the machine, so
 * every write is mirrored: to GSTACK_APPROVALS_DIR when set, else to the
 * `approvals/` directory inside the single mounted Captain drive
 * (`~/.capy/drive/captain-<name>/approvals/<slug>/<branch key>.jsonl`, which every
 * crew thread can read; skipped when more than one `captain-*` drive is mounted),
 * else to the private project-user Drive folder
 * (`<drive>/approvals/<slug>/<branch key>.jsonl`). GSTACK_APPROVALS_MIRROR=0
 * turns the mirror off. Reads take the union of both. A fixture (bun test, or a
 * state root or repository in the temp directory) only mirrors inside the temp
 * directory, links resolved. Every field passes the secret scanner before
 * anything is written.
 */
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from './spawn-sync';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { capyDriveFolder } from './autoplan-checkpoint';
import { reviewedPlan } from './captain-brief';
import { slugFromEnvironment } from './bin-context';
import { firstTitle } from './markdown-sections';
import { scan, type Finding } from './redact-engine';
import type { ResultCodeName } from './result-codes';
import { isLabOriginatedRecord, isLabSession, PROVENANCE_SPOOF_KEYS, stampToolProvenance, type ToolChannel } from './lab-provenance';
import { resolveStateRoot } from './state-root';
import { isSecurityFinding, REDACTED_FINDING, REDACTED_REASON, REDACTED_WORDS } from './security-findings';

export const OUTCOMES = ['approved', 'rejected', 'pending', 'standing'] as const;
export type Outcome = typeof OUTCOMES[number];
export const CAPS = { ask: 300, words: 2000, scope: 300, pending: 300, by: 120, source: 200 } as const;

export interface ApprovalRow {
  schema_version: 1; id: string; date: string; ask: string; words: string; by: string;
  scope: string; pending: string; outcome: Outcome; source: string; branch: string; recorded_at: string;
  /** Set by import when the gate was answered in an agent's own words (--words-by); lib/plan-record.ts refuses such a row as a plan approval. */
  words_by?: string;
  /** Set by gstack-approvals gate only: lib/gate-dispositions.ts's checksum over the row's canonical fields (catches an edit; not authentication). */
  digest?: string;
  tool_channel?: ToolChannel;
  lab_name?: string;
  tool_sha?: string;
}
export type MirrorSource = 'GSTACK_APPROVALS_DIR' | 'captain drive' | 'project-user drive';
/** `mirror` is written and read; `read_also` are the other mirror roots' copies, read so a row mirrored under an earlier rule stays visible. */
/** `mirror_refused` names a mirror a fixture would have written outside its temp root; the write then fails and nothing reaches that Drive. */
export interface StoreLocation { file: string; mirror?: string; mirror_source?: MirrorSource; read_also?: string[]; mirror_refused?: string; branch: string; slug: string; ephemeral: boolean }
export interface RecordError { code: ResultCodeName; message: string }
export type Env = NodeJS.ProcessEnv;

const git = (cwd: string, args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 10_000 });

/** A branch this checkout knows: a local head or an origin remote-tracking ref. */
export function branchExists(cwd: string, branch: string): boolean {
  return [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`].some(ref => git(cwd, ['rev-parse', '--verify', '--quiet', ref]).status === 0);
}

/** One contained path segment for a branch: readable prefix plus a hash of the exact ref. */
export function branchKey(branch: string): string {
  const readable = branch.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '').slice(0, 60) || 'branch';
  return `${readable}-${createHash('sha256').update(branch).digest('hex').slice(0, 10)}`;
}

function contained(root: string, file: string): boolean {
  const rel = path.relative(root, file);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Where a path really lands: the nearest existing ancestor with its links resolved, plus the rest of the path. */
function resolvedTarget(p: string): string {
  const rest: string[] = [];
  for (let cur = path.resolve(p); ; cur = path.dirname(cur)) {
    try { return path.join(fs.realpathSync(cur), ...rest.reverse()); } catch { if (path.dirname(cur) === cur) return path.resolve(p); rest.push(path.basename(cur)); }
  }
}

/**
 * Why this run is a fixture, or undefined: under bun test, or with its state root or repository in the temp directory.
 * A fixture's mirror must resolve inside that temp root, so a test or a probe in a scratch repository never writes
 * the owner's real Drive (GST-3027: a review probe wrote approvals/fx/qa-fixture-*.jsonl into a project-user Drive).
 */
function fixtureReason(env: Env, stateRoot: string, toplevel: string | undefined, tmpRoot: string): string | undefined {
  if (env.NODE_ENV === 'test') return 'running under bun test';
  if (contained(tmpRoot, resolvedTarget(stateRoot))) return `the state root ${stateRoot} is a temporary fixture`;
  if (toplevel && contained(tmpRoot, resolvedTarget(toplevel))) return `the repository ${toplevel} is a temporary fixture`;
  return undefined;
}

/** Where this branch's record lives, and its mirror. */
export function locate(o: { cwd: string; env: Env; branch?: string }): StoreLocation | RecordError {
  let branch = o.branch?.trim();
  if (!branch) {
    const r = git(o.cwd, ['symbolic-ref', '--short', '-q', 'HEAD']);
    branch = r.status === 0 ? r.stdout.trim() : '';
  }
  if (!branch) return { code: 'APPROVAL_RECORD_NO_BRANCH', message: `no branch at ${o.cwd} (detached HEAD or not a git repository)` };
  const stateRoot = resolveStateRoot(o.env);
  const slug = slugFromEnvironment(stateRoot, o.cwd, { scope: 'repository' }) || 'unknown';
  const dir = path.join(stateRoot, 'projects', slug, 'approvals');
  const file = path.join(dir, `${branchKey(branch)}.jsonl`);
  if (!contained(stateRoot, file)) return { code: 'APPROVAL_RECORD_INVALID', message: `record path escapes the state root: ${file}` };
  // Every mirror root this machine can see, best first; the first is written, the rest are read so a
  // row mirrored before the Captain created approvals/ (or under an explicit directory) stays visible.
  let toplevel: string | undefined | null = null;
  const repoTop = () => { if (toplevel === null) { const top = git(o.cwd, ['rev-parse', '--show-toplevel']); toplevel = top.status === 0 ? top.stdout.trim() : undefined; } return toplevel; };
  let roots: Array<[MirrorSource, string]> = [];
  if (o.env.GSTACK_APPROVALS_DIR) roots.push(['GSTACK_APPROVALS_DIR', o.env.GSTACK_APPROVALS_DIR]);
  if (o.env.GSTACK_CAPY === '1' && o.env.GSTACK_APPROVALS_MIRROR !== '0') {
    const captain = captainApprovalsDir(o.env);
    if (captain) roots.push(['captain drive', captain]);
    const folder = capyDriveFolder(o.env, repoTop() ? path.basename(repoTop()!) : undefined);
    if (folder) roots.push(['project-user drive', path.join(path.dirname(folder), 'approvals')]);
  }
  const rel = path.join(slug, `${branchKey(branch)}.jsonl`);
  for (const [, root] of roots) if (!contained(root, path.join(root, rel))) return { code: 'APPROVAL_RECORD_INVALID', message: `mirror path escapes ${root}` };
  let mirror_refused: string | undefined;
  if (roots.length) {
    const tmpRoot = resolvedTarget(os.tmpdir());
    const fixture = fixtureReason(o.env, stateRoot, repoTop(), tmpRoot);
    const escapes = ([, root]: [MirrorSource, string]) => !contained(tmpRoot, resolvedTarget(path.join(root, rel)));
    if (fixture && escapes(roots[0]!)) mirror_refused = `mirror ${path.join(roots[0]![1], rel)} (${roots[0]![0]}) resolves to ${resolvedTarget(path.join(roots[0]![1], rel))}, outside the temp root ${tmpRoot}, and ${fixture}; a fixture never writes a real Drive, so point HOME or GSTACK_APPROVALS_DIR inside the fixture or set GSTACK_APPROVALS_MIRROR=0 (the local row is kept)`;
    if (fixture) roots = roots.filter(r => !escapes(r));
  }
  // In lab mode, never select a shared Capy Drive root (or an external dir outside stateRoot) as writable mirror:
  // demote shared mirrors to read_also so lab sessions observe existing stable approvals without mutating shared Drive.
  let chosen: [MirrorSource, string] | undefined;
  let rest: Array<[MirrorSource, string]>;
  if (mirror_refused) {
    chosen = undefined;
    rest = roots;
  } else if (isLabSession(o.env)) {
    const first = roots[0];
    if (first && first[0] === 'GSTACK_APPROVALS_DIR' && contained(resolvedTarget(stateRoot), resolvedTarget(path.join(first[1], rel)))) {
      chosen = first;
      rest = roots.slice(1);
    } else {
      chosen = undefined;
      rest = roots;
    }
  } else {
    [chosen, ...rest] = roots;
  }
  return {
    file, mirror: chosen ? path.join(chosen[1], rel) : undefined, mirror_source: chosen?.[0], read_also: rest.map(r => path.join(r![1], rel)),
    ...(mirror_refused ? { mirror_refused } : {}), branch, slug, ephemeral: o.env.GSTACK_EPHEMERAL === '1',
  };
}

/**
 * The approvals directory a Captain named for its crew: the `approvals/` directory inside
 * the single mounted Captain drive (`~/.capy/drive/captain-*`). When more than one Captain
 * drive is mounted (even if only one has created `approvals/`), gstack cannot tell which
 * Captain controls this lane, so neither is taken and the private project-user folder stays
 * the mirror unless `GSTACK_APPROVALS_DIR` names the controlling Captain's directory.
 */
export function captainApprovalsDir(env: Env): string | undefined {
  if (env.GSTACK_CAPY !== '1') return undefined;
  const drive = path.join(env.HOME || os.homedir(), '.capy', 'drive');
  let captains: string[];
  try {
    captains = fs.readdirSync(drive)
      .filter(d => d.startsWith('captain-'))
      .map(d => path.join(drive, d))
      .filter(p => {
        try { return fs.statSync(p).isDirectory(); } catch (e: any) {
          if (e?.code !== 'ENOENT' && e?.code !== 'ELOOP') return true;
          try { const l = fs.lstatSync(p); return l.isDirectory() || l.isSymbolicLink(); } catch (le: any) { return le?.code !== 'ENOENT'; }
        }
      });
  } catch { return undefined; }
  if (captains.length !== 1) return undefined;
  const approvals = path.join(captains[0]!, 'approvals');
  try { return fs.statSync(approvals).isDirectory() ? approvals : undefined; } catch { return undefined; }
}

function probeMirrorPath(p: string): 'exists' | 'absent' | 'unreadable' {
  try { fs.lstatSync(p); } catch (err) { return (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'absent' : 'unreadable'; }
  try { fs.statSync(p); return 'exists'; } catch { return 'unreadable'; }
}

function probeMirrorDirEntry(p: string): 'dir' | 'file' | 'absent' | 'unreadable' {
  let lstat: fs.Stats;
  try { lstat = fs.lstatSync(p); } catch (err) { return (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'absent' : 'unreadable'; }
  if (!lstat.isSymbolicLink()) return lstat.isDirectory() ? 'dir' : 'file';
  try { return fs.statSync(p).isDirectory() ? 'dir' : 'file'; } catch { return 'unreadable'; }
}

/** Fail-closed probe of Capy Drive approval mirror paths for a given (slug, branch). */
export function probeCapyDriveApprovalMirrors(
  cwd: string,
  env: Env,
  slug: string,
  branch: string,
): { files: string[]; revocationCaptainFiles: string[]; anchorRoots: string[] } | { error: string } {
  if (env.GSTACK_CAPY !== '1' || env.GSTACK_APPROVALS_MIRROR === '0') {
    return { files: [], revocationCaptainFiles: [], anchorRoots: [] };
  }
  const drive = path.join(env.HOME || os.homedir(), '.capy', 'drive');
  const tmpRoot = resolvedTarget(os.tmpdir());
  const stateRoot = resolveStateRoot(env);
  const topRes = git(cwd, ['rev-parse', '--show-toplevel']);
  const top = topRes.status === 0 ? topRes.stdout.trim() : undefined;
  const underTmp = (p: string) => p === tmpRoot || p.startsWith(tmpRoot + path.sep);
  const isFixture = env.NODE_ENV === 'test' || underTmp(resolvedTarget(stateRoot)) || Boolean(top && underTmp(resolvedTarget(top)));
  if (isFixture && !underTmp(resolvedTarget(drive))) return { files: [], revocationCaptainFiles: [], anchorRoots: [] };
  const driveState = probeMirrorPath(drive);
  if (driveState === 'absent') return { files: [], revocationCaptainFiles: [], anchorRoots: [] };
  if (driveState === 'unreadable') return { error: `unreadable Capy Drive directory ${drive}` };
  let entries: string[];
  try { entries = fs.readdirSync(drive); } catch (err) {
    return { error: `unreadable Capy Drive directory ${drive} (${err instanceof Error ? err.message : String(err)})` };
  }
  const files: string[] = [], revocationCaptainFiles: string[] = [], anchorRoots: string[] = [drive];
  const fileName = `${branchKey(branch)}.jsonl`, captainDirs: string[] = [];
  const allProjectUsers = entries.filter(n => n.startsWith('project-user-'));
  const repoBase = top ? path.basename(top) : undefined;
  const targetProjectUsers = allProjectUsers.length > 1 && repoBase
    ? allProjectUsers.filter(n => n.startsWith(`project-user-${repoBase}-`))
    : allProjectUsers;
  for (const name of entries) {
    if (!name.startsWith('captain-')) continue;
    const capPath = path.join(drive, name);
    const kind = probeMirrorDirEntry(capPath);
    if (kind === 'unreadable') return { error: `unreadable Captain Drive entry ${capPath}` };
    if (kind === 'dir') captainDirs.push(capPath);
  }
  for (const name of targetProjectUsers) {
    const puPath = path.join(drive, name);
    const kind = probeMirrorDirEntry(puPath);
    if (kind === 'unreadable') return { error: `unreadable project-user Drive entry ${puPath}` };
    if (kind === 'dir') {
      const appDir = path.join(puPath, 'approvals');
      const appState = probeMirrorDirEntry(appDir);
      if (appState === 'unreadable' || appState === 'file') return { error: `unreadable approvals directory ${appDir}` };
      if (appState === 'dir') { anchorRoots.push(appDir); files.push(path.join(appDir, slug, fileName)); }
    }
  }
  for (const capDir of captainDirs) {
    const appDir = path.join(capDir, 'approvals');
    const appState = probeMirrorDirEntry(appDir);
    if (appState === 'unreadable' || appState === 'file') return { error: `unreadable Captain approvals directory ${appDir}` };
    if (appState === 'dir') {
      anchorRoots.push(appDir);
      const target = path.join(appDir, slug, fileName);
      if (captainDirs.length === 1) files.push(target);
      else revocationCaptainFiles.push(target);
    }
  }
  return { files, revocationCaptainFiles, anchorRoots };
}

function readRows(file: string | undefined): ApprovalRow[] {
  if (!file || !fs.existsSync(file)) return [];
  const rows: ApprovalRow[] = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { const r = JSON.parse(line); if (r && r.schema_version === 1 && typeof r.id === 'string') rows.push(r as ApprovalRow); } catch { /* a torn tail line is skipped, never repaired */ }
  }
  return rows;
}

export interface ReadResult { rows: ApprovalRow[]; state: 'present' | 'empty' | 'unavailable'; restored: boolean }

/** The union of the local record and its mirror (local wins on the same id), oldest first. */
export function readRecord(loc: StoreLocation): ReadResult {
  const local = readRows(loc.file);
  const mirrored = readRows(loc.mirror);
  const readAlsoRows = (loc.read_also ?? []).flatMap(readRows);
  const byId = new Map<string, ApprovalRow>();
  for (const r of [...readAlsoRows, ...mirrored, ...local]) {
    const prev = byId.get(r.id);
    if (prev && !isLabOriginatedRecord(prev) && isLabOriginatedRecord(r)) continue;
    if (prev && prev.outcome === 'rejected' && r.outcome !== 'rejected') continue;
    byId.set(r.id, r);
  }
  const rows = [...byId.values()].sort((a, b) => String(a.recorded_at ?? '').localeCompare(String(b.recorded_at ?? '')));
  const hasReadAlsoBacking = !loc.mirror_refused && (loc.read_also ?? []).some(p => fs.existsSync(path.dirname(path.dirname(p))));
  const known = fs.existsSync(loc.file)
    || (loc.mirror !== undefined && fs.existsSync(loc.mirror))
    || (loc.read_also ?? []).some(p => fs.existsSync(p));
  const state = rows.length ? 'present' : known || !loc.ephemeral || loc.mirror || hasReadAlsoBacking ? 'empty' : 'unavailable';
  return { rows, state, restored: !fs.existsSync(loc.file) && (mirrored.length > 0 || readAlsoRows.length > 0) };
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function validDate(d: string): boolean {
  if (!DATE_RE.test(d)) return false;
  const t = Date.parse(`${d}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === d;
}

export interface NewRow { ask: string; words: string; by: string; scope: string; pending?: string; outcome?: string; date?: string; source?: string }

export function approvalRowId(
  row: Pick<ApprovalRow, 'source' | 'date' | 'ask' | 'words' | 'by' | 'scope' | 'outcome'>,
  lab: boolean,
  format: 'canonical' | 'legacy' = 'canonical',
): string {
  const fields = [row.source, row.date, row.ask, row.words, row.by];
  if (format === 'canonical') fields.push(row.scope, row.outcome);
  return hashApprovalId(lab ? ['lab', ...fields] : fields);
}

function hashApprovalId(fields: string[]): string {
  return 'a-' + createHash('sha256').update(fields.join('\u0000')).digest('hex').slice(0, 12);
}

/**
 * An autoplan run id as gstack-autoplan mints it: the run directory's name, a hyphen, six random letters (since GST-3015), a hyphen, then a
 * 14-digit time stamp; or as interactive /autoplan minted it before #4402: the branch name, a hyphen, then a YYYYMMDD-HHMMSS stamp that is
 * a real calendar time.
 */
const MINTED_RUN_ID = /^[A-Za-z0-9._-]{1,64}-(?:\d{14}|\d{4}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])-(?:[01]\d|2[0-3])[0-5]\d[0-5]\d)$/;
/** The part of a minted run id the exemption covers: the stamp and, when the name ends in a thread code or issue number, its digits. */
const RUN_ID_STAMP = /(?:(?<!\d)\d{1,6}-)?(?:\d{14}|\d{8}-\d{6})$/;

/**
 * A fix-check round grant's scope as the retired gstack-approvals round-grant wrote it (removed in GST-3562 part 4; rows
 * recorded before still render in Approvals tables): its stop= token is the
 * /ship run id, often a PR number, a dash and a short sha (`507-7192673`), which pii.phone.e164 reads as a phone number
 * (harness-evals #507). Only a phone finding that starts inside that token of the scope field is skipped; the reason, the words
 * and every other field, a grant-shaped excerpt pasted into them included, are scanned as usual.
 */
const GRANT_STOP_SCOPE = /^review_round_grant [0-9a-f]{40} pr=[1-9]\d* kind=fix-check stop=([\w.:-]{1,120}) findings=\S+$/;
/** A rendered table row whose Covers cell, the one before Still pending, is a whole GRANT_STOP_SCOPE. */
const GRANT_STOP_ROW = /^\| .* \| (review_round_grant [0-9a-f]{40} pr=[1-9]\d* kind=fix-check stop=)([\w.:-]{1,120}) findings=[^\s|]+ \| (?:[^|\\]|\\.)* \|$/d;

/**
 * A relayed approval's channel provenance token in `--source` (`<channel>:<chat id>:<message id>`, e.g.
 * `telegram:1234567890:42` or a negative Telegram supergroup id `telegram:-1001234567890:42`). Only explicitly
 * allowlisted non-phone numeric-ID channels qualify, so phone-addressed channels (SMS, WhatsApp, iMessage, Signal,
 * etc.) remain scanned as usual. Bare 10+ digit chat/message ids skip `pii.phone.e164`, and Telegram `-100...`
 * supergroup chat ids also skip `pii.cc` when their 13+ digits pass Luhn (#5523).
 */
const RELAYED_CHANNEL_SOURCE = /^(telegram|slack|discord|matrix|mattermost|zulip|teams|irc|feishu|lark|wecom|dingtalk|capy|linear|github):(-?\d{1,20}):(\d{1,20})$/;

/**
 * Validate and secret-scan one row; the error names the field and rule, never the text. `runId` (import only) is a
 * minted autoplan run id and the offset where the importer placed it in each field: pii.phone.e164 and pii.cc read its
 * stamp, alone or with the thread-code digits of the directory name before it, as a phone or card number (GST-2047), so
 * a finding of those two rules that starts inside that stamp part of the id, at that offset, is skipped. Anything else
 * in the field, the rest of the directory name included, and the same id typed anywhere else, is scanned as usual.
 */
export function buildRow(input: NewRow, branch: string, now = new Date(), runId?: { id: string; at: Partial<Record<'ask' | 'source', number>> }, env: Env = process.env): ApprovalRow | RecordError {
  const fields = { ask: input.ask, words: input.words, by: input.by, scope: input.scope, pending: input.pending ?? 'none', source: input.source ?? 'manual' };
  for (const [k, v] of Object.entries(fields)) {
    if (typeof v !== 'string' || !v.trim()) return { code: 'APPROVAL_RECORD_INVALID', message: `--${k} is required` };
    const cap = CAPS[k as keyof typeof CAPS];
    if (v.length > cap) return { code: 'APPROVAL_RECORD_INVALID', message: `--${k} is ${v.length} characters (cap ${cap})` };
  }
  const outcome = (input.outcome ?? 'approved') as Outcome;
  if (!OUTCOMES.includes(outcome)) return { code: 'APPROVAL_RECORD_INVALID', message: `--outcome must be one of ${OUTCOMES.join('|')}` };
  const date = input.date ?? now.toISOString().slice(0, 10);
  if (!validDate(date)) return { code: 'APPROVAL_RECORD_INVALID', message: `--date must be a real YYYY-MM-DD day` };
  for (const [k, v] of Object.entries(fields)) {
    const s = scan(v);
    const at = runId && MINTED_RUN_ID.test(runId.id) ? runId.at[k as 'ask' | 'source'] : undefined;
    const stamp = at === undefined ? 0 : RUN_ID_STAMP.exec(runId!.id)![0].length;
    const inRunId = (f: Finding) => at !== undefined && (f.id === 'pii.phone.e164' || f.id === 'pii.cc') && f.line === 1 && f.col - 1 >= at + runId!.id.length - stamp && f.col - 1 < at + runId!.id.length;
    const stop = k === 'scope' ? GRANT_STOP_SCOPE.exec(v) : null;
    const stopAt = stop ? v.indexOf(' stop=') + ' stop='.length : -1;
    const inStopRun = (f: Finding) => !!stop && f.id === 'pii.phone.e164' && f.line === 1 && f.col - 1 >= stopAt && f.col - 1 < stopAt + stop[1]!.length;
    const relayed = k === 'source' ? RELAYED_CHANNEL_SOURCE.exec(v) : null;
    const relayedIdsAt = relayed ? relayed[1]!.length + 1 : -1;
    const inRelayedSource = (f: Finding) => relayedIdsAt >= 0 && f.line === 1 && (
      (f.id === 'pii.phone.e164' && f.col - 1 >= relayedIdsAt) ||
      (f.id === 'pii.cc' && relayed![1] === 'telegram' && relayed![2]!.startsWith('-100') && f.col - 1 === relayedIdsAt + 1)
    );
    const hits = s.findings.filter(f => (f.severity === 'HIGH' || f.severity === 'MEDIUM') && !inRunId(f) && !inStopRun(f) && !inRelayedSource(f));
    if (s.oversize || hits.length) return { code: 'APPROVAL_RECORD_SECRET', message: `field ${k}: ${s.oversize ? 'oversize input' : [...new Set(hits.map(f => f.id))].join(', ')}` };
  }
  const prov = stampToolProvenance(env);
  const row = { date, ask: fields.ask.trim(), words: fields.words.trim(), by: fields.by.trim(), scope: fields.scope.trim(), pending: fields.pending.trim(), outcome, source: fields.source, branch, recorded_at: now.toISOString(), ...prov };
  return { schema_version: 1, id: approvalRowId(row, prov.tool_channel === 'lab'), ...row };
}

function readNonV1Lines(file: string | undefined): string[] {
  if (!file || !fs.existsSync(file)) return [];
  const kept: string[] = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const r = JSON.parse(trimmed);
      if (r && typeof r === 'object' && !Array.isArray(r) && typeof r.schema_version === 'number' && r.schema_version !== 1) kept.push(trimmed);
    } catch { /* torn lines are skipped */ }
  }
  return kept;
}

function writeAtomicFsync(filePath: string, payload: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(6).toString('hex')}.tmp`;
  let fd = -1;
  try {
    fd = fs.openSync(tmp, 'w', 0o600);
    fs.writeSync(fd, payload, 0, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = -1;
    fs.renameSync(tmp, filePath);
  } catch (err) {
    if (fd >= 0) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

function appendLinesFsync(filePath: string, lines: readonly string[]): void {
  if (!lines.length) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(filePath, 'a', 0o600);
  try {
    fs.writeSync(fd, lines.join('\n') + '\n', undefined, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Verify every expected row id is durably readable on disk (local store and mirror when active). */
export function verifyPersistedRows(loc: StoreLocation, ids: readonly string[], checkMirror = false): RecordError | undefined {
  if (!ids.length) return undefined;
  const localIds = new Set(readRows(loc.file).map(r => r.id));
  const missingLocal = ids.filter(id => !localIds.has(id));
  if (missingLocal.length) {
    return { code: 'APPROVAL_RECORD_WRITE_FAILED', message: `readback failed on ${loc.file}: missing ${missingLocal.join(', ')}` };
  }
  if (checkMirror && loc.mirror) {
    const mirrorIds = new Set(readRows(loc.mirror).map(r => r.id));
    const missingMirror = ids.filter(id => !mirrorIds.has(id));
    if (missingMirror.length) {
      return { code: 'APPROVAL_RECORD_WRITE_FAILED', message: `readback failed on mirror ${loc.mirror}: missing ${missingMirror.join(', ')}` };
    }
  }
  return undefined;
}

function writeMirror(loc: StoreLocation, rows: ApprovalRow[]): RecordError | undefined {
  if (loc.mirror_refused) return { code: 'APPROVAL_RECORD_WRITE_FAILED', message: loc.mirror_refused };
  if (!loc.mirror) return undefined;
  try {
    const extra = [...new Set(readNonV1Lines(loc.mirror))];
    const lines = [...rows.map(r => JSON.stringify(r)), ...extra];
    writeAtomicFsync(loc.mirror, lines.join('\n') + (lines.length ? '\n' : ''));
    return undefined;
  } catch (e: any) { return { code: 'APPROVAL_RECORD_WRITE_FAILED', message: `mirror ${loc.mirror}: ${e.code ?? e.message} (the local row is kept)` }; }
}

export interface AppendResult { added: ApprovalRow[]; skipped: number; replayedId?: string; mirrorError?: RecordError }

const isSharedDriveMirror = (loc: StoreLocation) => loc.mirror_source === 'captain drive' || loc.mirror_source === 'project-user drive';

/** Append rows not already present (by id) as fsync-flushed appends, verify readback, then mirror the merged record. */
export function appendRows(loc: StoreLocation, rows: ApprovalRow[], env: Env = process.env): AppendResult | RecordError {
  for (const r of rows) {
    if (!r || r.schema_version !== 1 || typeof r.scope !== 'string' || typeof r.source !== 'string') {
      return { code: 'APPROVAL_RECORD_INVALID', message: 'approval row must have schema_version 1, scope and source' };
    }
  }
  const inLab = isLabSession(env);
  if (!inLab && rows.some(r => isLabOriginatedRecord(r))) {
    return { code: 'APPROVAL_RECORD_INVALID', message: 'refusing to append a lab-originated approval row in a stable session' };
  }
  const existingAuth = readRecord(loc).rows.filter(r => inLab || !isLabOriginatedRecord(r));
  const have = new Set(existingAuth.map(r => r.id));
  const latestByKey = new Map<string, ApprovalRow>();
  for (const r of existingAuth) {
    if (typeof r.scope === 'string') latestByKey.set(`${r.branch}\0${r.scope.trim()}`, r);
  }
  const prov = stampToolProvenance(env);
  const fresh: ApprovalRow[] = [];
  let replayedId: string | undefined;
  for (const r of rows) {
    const key = `${r.branch}\0${r.scope.trim()}`;
    const prev = latestByKey.get(key);
    const isReplayBatch = r.source === 'gate' || /^autoplan:/i.test(r.source);
    const transitionBack = have.has(r.id) && !isReplayBatch && prev !== undefined && prev.outcome !== r.outcome;
    if (have.has(r.id) && !transitionBack) {
      if (rows.length === 1) replayedId = prev && approvalRowId(prev, isLabOriginatedRecord(prev)) === r.id ? prev.id : r.id;
      continue;
    }
    const clean: Record<string, unknown> = { ...(r as unknown as Record<string, unknown>) };
    for (const k of PROVENANCE_SPOOF_KEYS) delete clean[k];
    let effRecordedAt = r.recorded_at;
    if (!isReplayBatch && prev && prev.outcome !== r.outcome) {
      const prevMs = Date.parse(prev.recorded_at), curMs = Date.parse(effRecordedAt);
      if (Number.isFinite(prevMs) && (!Number.isFinite(curMs) || curMs <= prevMs)) {
        effRecordedAt = new Date(prevMs + 1).toISOString();
      }
    }
    let effId = r.id;
    if (transitionBack) {
      let salt = 0;
      while (have.has(effId)) {
        effId = hashApprovalId([r.id, effRecordedAt, String(salt++)]);
      }
    }
    const nextRow = { ...clean, ...prov, id: effId, recorded_at: effRecordedAt } as unknown as ApprovalRow;
    have.add(nextRow.id);
    latestByKey.set(key, nextRow);
    fresh.push(nextRow);
  }
  try {
    appendLinesFsync(loc.file, fresh.map(r => JSON.stringify(r)));
  } catch (e: any) { return { code: 'APPROVAL_RECORD_WRITE_FAILED', message: `${loc.file}: ${e.code ?? e.message}` }; }
  if (fresh.length) {
    const localReadbackErr = verifyPersistedRows(loc, fresh.map(r => r.id), false);
    if (localReadbackErr) return localReadbackErr;
  }
  // Never mirror lab-originated rows into shared Capy Drive or outside the isolated lab state root.
  const canMirrorInLab = !inLab || (loc.mirror !== undefined && !isSharedDriveMirror(loc) && contained(resolvedTarget(resolveStateRoot(env)), resolvedTarget(loc.mirror)));
  const allRows = readRecord(loc).rows;
  let mirrorError = !canMirrorInLab
    ? undefined
    : writeMirror(loc, inLab ? allRows : allRows.filter(r => !isLabOriginatedRecord(r)));
  if (!mirrorError && canMirrorInLab && loc.mirror && fresh.length) {
    const mirroredIds = (inLab ? fresh : fresh.filter(r => !isLabOriginatedRecord(r))).map(r => r.id);
    mirrorError = verifyPersistedRows(loc, mirroredIds, true);
  }
  return { added: fresh, skipped: rows.length - fresh.length, ...(replayedId ? { replayedId } : {}), ...(mirrorError ? { mirrorError } : {}) };
}

/** Re-mirror the merged record (after a failed mirror write, or to restore a local copy from the mirror). */
export function syncRecord(loc: StoreLocation, env: Env = process.env): { rows: number; error?: RecordError } {
  const inLab = isLabSession(env);
  const { rows } = readRecord(loc);
  try {
    const extra = [...new Set(readNonV1Lines(loc.file))];
    const lines = [...rows.map(r => JSON.stringify(r)), ...extra];
    fs.mkdirSync(path.dirname(loc.file), { recursive: true, mode: 0o700 });
    const tmp = `${loc.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, lines.join('\n') + (lines.length ? '\n' : ''), { mode: 0o600 });
    fs.renameSync(tmp, loc.file);
  } catch (e: any) { return { rows: rows.length, error: { code: 'APPROVAL_RECORD_WRITE_FAILED', message: `${loc.file}: ${e.code ?? e.message}` } }; }
  const canMirrorInLab = !inLab || (loc.mirror !== undefined && !isSharedDriveMirror(loc) && contained(resolvedTarget(resolveStateRoot(env)), resolvedTarget(loc.mirror)));
  const error = !canMirrorInLab
    ? undefined
    : writeMirror(loc, inLab ? rows : rows.filter(r => !isLabOriginatedRecord(r)));
  return { rows: rows.length, ...(error ? { error } : {}) };
}

/** One Markdown table cell: no row breaks, mentions, images, links, HTML, code spans or citation-shaped text. */
export function cell(text: string, cap = 400): string {
  const clipped = text.length > cap ? text.slice(0, cap - 1).trimEnd() + '…' : text;
  return clipped
    .replace(/\r?\n+/g, ' ')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/@/g, '&#64;').replace(/\`/g, '&#96;').replace(/\[/g, '&#91;').replace(/\]/g, '&#93;').replace(/!/g, '&#33;')
    .replace(/\|/g, '\\|')
    .replace(/(approved)(\s+)(by)/gi, '$1&#32;$3');
}

/** The rendered table's header row and the footer's closing words; lib/ship-receipt-prose.ts recognizes the block by them. */
export const APPROVALS_TABLE_HEADER = '| Date | Asked | Exact words | Outcome | Covers | Still pending |';
export const APPROVALS_FOOTER_END = '(display only; not an approval citation).';

export type RepoVisibility = 'public' | 'private' | 'unknown';

/**
 * The repository's visibility as GitHub reports it through gh, for the repository gh acts on by default (GH_REPO, its
 * default repo, an upstream remote) and for the origin remote a PR is opened against, plus `target` when a command publishes to an
 * explicit --repo: private only when every one asked is private, public when any is public, and unknown for anything gh cannot answer.
 */
export function repoVisibility(cwd: string, env: Env = process.env, target?: string): RepoVisibility {
  const ask = (repo: string[]): RepoVisibility => {
    const r = spawnSync('gh', ['repo', 'view', ...repo, '--json', 'visibility', '-q', '.visibility'], { cwd, env, encoding: 'utf8', timeout: 15_000 });
    if (r.status !== 0) return 'unknown';
    const v = (r.stdout ?? '').trim().toLowerCase();
    return v === 'private' || v === 'internal' ? 'private' : v === 'public' ? 'public' : 'unknown';
  };
  const origin = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd, env, encoding: 'utf8', timeout: 15_000 });
  const slug = origin.status === 0 ? /([^/:]+\/[^/]+?)(?:\.git)?\/*$/.exec(origin.stdout.trim())?.[1] : undefined;
  const seen = [ask([]), ...(slug ? [ask([slug])] : []), ...(target ? [ask([target])] : [])];
  return seen.includes('public') ? 'public' : seen.every(v => v === 'private') ? 'private' : 'unknown';
}

/**
 * Full rows only where the repository is known private, or --full asks for them and GitHub does not report it public;
 * --redacted forces the redacted block anywhere, for a private repository that may go public.
 * A PR description keeps every earlier version in its edit history, so a public or unknown repository gets the
 * redacted block: whether anything was approved and an opaque id of the record (a hash of its row ids), nothing else.
 */
export function renderMode(visibility: RepoVisibility, full: boolean, redacted = false): 'full' | 'redacted' {
  if (redacted) return 'redacted';
  return visibility === 'private' || (full && visibility === 'unknown') ? 'full' : 'redacted';
}

const LOCAL_PATH = /(?<![\w.~/\\])(?:file:\/{1,2}[^\s|,;'"()<>]+|(?:~[\w.-]*|\$HOME|\$\{HOME\}|%USERPROFILE%|[A-Za-z]:)[\\/][^\s|,;'"()<>]+|\\\\[^\s\\|,;'"()<>]+\\[^\s|,;'"()<>]+|(?:[\w.-]+[\\/])*\.capy[\\/]drive[\\/][^\s|,;'"()<>]+|\/[^\s/\\|,;'"()<>]+\/[^\s|,;'"()<>]*)/gi;
const HOME_DIR = /^(?:(?:~[\w.-]*|\$HOME|\$\{HOME\}|%USERPROFILE%)[\\/]?|\/(?:home|Users)\/[^/]+\/?|[A-Za-z]:[\\/]Users[\\/][^\\/]+[\\/]?)$/i;

/**
 * A table cell with each local path replaced by `…/<file name>` (a bare home directory by `~`): absolute, home
 * (`~`, `~user`, `$HOME`, `%USERPROFILE%`), Windows-drive, UNC and `file:` paths, also glued onto a `:` or `-` (a `://` scheme prefix is never a path), and Drive-relative ones
 * (`.capy/drive/…`). The file name tells a reader what the approval counted; the directories above it name the
 * machine, the user and the Drive scope (`project-user-<project>-<person>`). A path cut by a space keeps the words
 * after the space. `gstack-approvals list` keeps the full path.
 */
export function pathLabels(text: string): string {
  return text.replace(LOCAL_PATH, m => {
    const tail = /[.:]*$/.exec(m)![0];
    const p = m.slice(0, m.length - tail.length).replace(/^file:\/*(?:localhost)?(?=\/)/i, '');
    if (HOME_DIR.test(p)) return '~' + tail;
    const name = p.split(/[\\/]/).filter(Boolean).pop();
    return name ? `…/${name}${tail}` : m;
  });
}

/** A ruled_note or gate_disposition row for a security-class finding, as the full table may show it: no fingerprint, reason or owner words (GST-3076). */
function publicRow(r: ApprovalRow): ApprovalRow {
  const fp = /^(?:ruled_note|gate_disposition) (\S+) /.exec(r.scope)?.[1];
  if (!fp || !isSecurityFinding(fp)) return r;
  const ask = r.ask.indexOf(': ') < 0 ? r.ask : r.ask.slice(0, r.ask.indexOf(': '));
  return { ...r, ask: `${ask.replace(fp, REDACTED_FINDING)}: ${REDACTED_REASON}`, scope: r.scope.replace(fp, REDACTED_FINDING), words: REDACTED_WORDS };
}

export function renderRecord(read: ReadResult, loc: StoreLocation, o: { heading?: boolean; mode?: 'full' | 'redacted' } = {}): string {
  const head = o.heading === false ? [] : ['## Approvals', ''];
  if (o.mode === 'redacted' && read.rows.length) {
    const approved = read.rows.some(r => r.outcome === 'approved' || r.outcome === 'standing');
    const id = 'r-' + createHash('sha256').update(read.rows.map(r => r.id).sort().join('\n')).digest('hex').slice(0, 12);
    return [...head, `Approved: ${approved ? 'yes' : 'no'} (record ${id}). The full approval record stays private.`, ''].join('\n');
  }
  if (read.state === 'unavailable') return [...head, `Record unavailable on this machine: no approval record for branch ${cell(loc.branch)} here, and the state root is ephemeral with no Drive mirror, so this is not proof that nothing was approved.`, ''].join('\n');
  if (!read.rows.length) return [...head, `No approvals recorded for branch ${cell(loc.branch)}.`, ''].join('\n');
  const lines = [APPROVALS_TABLE_HEADER, '|---|---|---|---|---|---|'];
  for (const row of read.rows) {
    const r = publicRow(row);
    const outcome = r.outcome === 'standing' ? 'standing approval' : r.outcome;
    lines.push(`| ${r.date} | ${cell(pathLabels(r.ask))} | “${cell(r.words, 280)}” (${cell(r.by)}) | ${outcome} | ${cell(pathLabels(r.scope))} | ${cell(pathLabels(r.pending))} |`);
  }
  return [...head, ...lines, '', `Source: gstack-approvals record for ${cell(loc.branch)} ${APPROVALS_FOOTER_END}`, ''].join('\n');
}

/**
 * Where a rendered Approvals table shows a fix-check grant's stop= run id (GST-3246): the 1-based line and column span of that token in
 * each row whose Covers cell is a whole GRANT_STOP_SCOPE, inside a table that opens with APPROVALS_TABLE_HEADER and its rule line and
 * closes on renderRecord's Source footer. gstack-post skips a pii.phone.e164 finding only inside such a span, so the same digits in any
 * other cell, in prose or in a table without that footer still report.
 */
export function approvalsGrantStopSpans(text: string): Array<{ line: number; from: number; to: number }> {
  const lines = text.split('\n');
  const spans: Array<{ line: number; from: number; to: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] !== APPROVALS_TABLE_HEADER || lines[i + 1] !== '|---|---|---|---|---|---|') continue;
    let end = i + 2;
    while (end < lines.length && lines[end]!.startsWith('| ')) end++;
    const footer = lines[end + 1] ?? '';
    if (lines[end] !== '' || !footer.startsWith('Source: gstack-approvals record for ') || !footer.endsWith(APPROVALS_FOOTER_END)) continue;
    for (let j = i + 2; j < end; j++) {
      const m = GRANT_STOP_ROW.exec(lines[j]!);
      if (m) spans.push({ line: j + 1, from: m.indices![2]![0] + 1, to: m.indices![2]![1] });
    }
    i = end + 1;
  }
  return spans;
}

interface DecisionLike { id?: string; run?: string; title?: string; status?: string; chosen?: string | null; recommended?: string | null; gate_rev?: number; answered_at?: string; answered_by?: string; reply?: string; owner_reply?: string; answer_words?: string; words_by?: string; carried_from?: string; label?: string; chosen_text?: string;
  carried_gate_from?: string; carried_gate_rev?: number; carried_answered_by?: string; carried_under?: string; carry_check?: string }

const stripRef = (t: string) => t.replace(/\s*\[[^\]]*\]\s*$/, '').trim();

/**
 * The run id an autoplan run directory answers to: run.json's, else the newest run its gate rows carry (an interactive
 * /autoplan writes no run.json and appends every run to the same directory, #4402), else the directory name.
 */
export function autoplanRunId(runDir: string, run: Record<string, any>, rows: readonly { run?: unknown }[]): string {
  if (run.run ?? run.id) return String(run.run ?? run.id);
  const newest = [...rows].reverse().find(r => typeof r.run === 'string' && r.run.length > 0)?.run;
  return typeof newest === 'string' ? newest : path.basename(runDir);
}

/**
 * Rows for every answered gate in an autoplan run: one row per answer event (gate_rev, time, answerer), covering
 * the items it settled. Item answers carried from an earlier revision were recorded when first given and are skipped;
 * a whole gate carried forward (lib/autoplan-carry.ts) gets its own row naming the revision its words came from. Ids are stable,
 * so a rerun (or a retry after an interrupted import) adds nothing twice.
 */
export function importAutoplan(runDir: string, branch: string, by?: string, env: Env = process.env): ApprovalRow[] | RecordError {
  const file = path.join(runDir, 'decisions.jsonl');
  if (!fs.existsSync(file)) return { code: 'BRIEF_INPUT_MISSING', message: `decisions.jsonl not in ${runDir}` };
  const rows: DecisionLike[] = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { return { code: 'ARTIFACT_MALFORMED_JSONL', message: `decisions.jsonl has a line that is not JSON` }; }
  }
  const runFile = path.join(runDir, 'run.json');
  let run: Record<string, any> = {};
  if (fs.existsSync(runFile)) {
    try { run = JSON.parse(fs.readFileSync(runFile, 'utf8')); } catch (e: any) { return { code: 'ARTIFACT_INVALID_JSON', message: `run.json in ${runDir} is unreadable (${e?.message ?? e}); an approval names the run it came from` }; }
  }
  if (run.ceo_only || run.status === 'reviewed') return { code: 'CEO_ONLY_NO_GATE', message: `${runDir} is a CEO-only run (status ${run.status}): it has no gate and was never approved` };
  const plan = reviewedPlan(runDir, run);
  const planTitle = firstTitle(plan.text) ?? 'the plan';
  const planSha = plan.sha;
  const runId = autoplanRunId(runDir, run, rows);
  const own = (run.run ?? run.id) || !rows.some(r => r.run === runId) ? rows : rows.filter(r => r.run === runId);
  const answered = own.filter(r => r.status && r.status !== 'pending' && r.answered_at && !r.carried_from);
  if (!answered.length) return { code: 'APPROVAL_IMPORT_UNANSWERED', message: `no answered gate in ${runDir}` };
  const groups = new Map<string, DecisionLike[]>();
  for (const r of answered) {
    const k = [r.gate_rev, r.answered_at, r.answered_by].join('|');
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const out: ApprovalRow[] = [];
  for (const group of groups.values()) {
    const first = group[0]!;
    const rev = first.gate_rev ?? 0;
    const p1 = group.find(r => (r.label ?? '').toLowerCase() === 'p1' || (r.id ?? '').endsWith('-p1'));
    const outcome: Outcome = !p1 ? 'pending' : p1.chosen === 'a' || p1.chosen === 'b' ? 'approved' : p1.chosen === 'e' ? 'rejected' : 'pending';
    const items = group.filter(r => r !== p1);
    const changed = items.filter(r => r.chosen && r.recommended && r.chosen !== r.recommended);
    const stillPending = own.filter(r => r.gate_rev === rev && r.status === 'pending');
    const answerer = first.answered_by ?? 'unknown';
    const carried = p1?.carried_gate_from ? p1 : undefined;
    const relayed = carried?.carried_answered_by && carried.carried_answered_by !== 'human' ? `, relayed by ${carried.carried_answered_by}` : '';
    const who = first.words_by ? `${first.words_by}, its own decision (not the owner's words)`
      : carried ? `${by ?? 'the owner'} (words from gate_rev ${carried.carried_gate_rev}${relayed}), carried forward by gstack-autoplan`
      : answerer === 'human' ? (by ? `${by}, typed at the gate` : 'the owner, typed at the gate') : `${by ?? 'the owner'}, relayed by ${answerer}`;
    const unseen = items.filter(r => r.carried_under).map(r => stripRef(r.title ?? ''));
    const checked = [...new Set(items.map(r => r.carry_check).filter((c): c is string => !!c))];
    const scope = [`the reviewed plan (sha256 ${planSha}), ${changed.length ? `${changed.length} recommendation(s) changed: ${changed.map(r => stripRef(r.title ?? '')).join('; ')}` : 'every recommendation taken'}`,
      unseen.length ? `taken under "do it", not seen by the owner: ${unseen.join('; ')}` : '', checked.length ? `post-cap delta checked by ${checked.join(', ')}` : ''].filter(Boolean).join('; ');
    const askHead = `Approve the plan "${planTitle}" (autoplan run `;
    const built = buildRow({
      ask: `${askHead}${runId}, ${carried ? `gate_rev ${rev} carried forward from gate_rev ${carried.carried_gate_rev}, ` : ''}${items.length + (p1 ? 1 : 0)} decisions)`.slice(0, CAPS.ask),
      words: first.owner_reply ?? first.answer_words ?? first.reply ?? '(no words recorded)',
      by: who.slice(0, CAPS.by),
      scope: scope.slice(0, CAPS.scope),
      pending: (stillPending.length ? `${stillPending.length} decision(s) unanswered: ${stillPending.map(r => stripRef(r.title ?? '')).join('; ')}` : outcome === 'pending' ? 'the plan approval itself' : 'none').slice(0, CAPS.pending),
      outcome,
      date: first.answered_at!.slice(0, 10),
      source: `autoplan:${runId}@gate_rev=${rev}`,
    }, branch, new Date(first.answered_at!), { id: runId, at: { ask: askHead.length, source: 'autoplan:'.length } }, env);
    if ('code' in built) return built;
    out.push(first.words_by ? { ...built, words_by: first.words_by } : built);
  }
  return out;
}
