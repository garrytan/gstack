/**
 * Merge-train records (docs/ship-policy.md#run-a-merge-train): versioned
 * `train.json`, one attempt record per dispatch, the bisect ledger, READY
 * receipts and the queue freeze, under `$GSTACK_STATE_ROOT/ship-queue/`
 * (lib/state-root.ts resolves the root). Every record is mirrored to origin
 * as a git note under `refs/notes/gstack-trains`, each on a blob named for
 * the record, so a lost machine rebuilds its state with `train status`. A
 * record is written locally before its note, and the note before any remote
 * effect that depends on it.
 */
import { spawnSync } from '../../lib/spawn-sync';
import { isLabSession } from '../../lib/lab-provenance';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { redactFindingSpans } from '../../lib/redact-engine';
import { git, sha256, writeJsonAtomic } from './ship-queue-gate';
import { resolveStateRoot } from '../../lib/state-root';
import type { PlanRecord } from '../../lib/plan-record';
import type { ApprovalRow } from '../../lib/approval-record';
import type { ReadyReview } from '../../lib/ready-review';

export const TRAIN_SCHEMA = 1;
export const NOTES_REF = 'refs/notes/gstack-trains';
export const NOTES_REMOTE_REF = 'refs/notes/gstack-trains-origin';

export type TrainState =
  | 'built' | 'pushed' | 'free-pending' | 'free-red' | 'free-green' | 'dispatch-unknown' | 'dispatch-absent' | 'gate-pending'
  | 'green' | 'red' | 'incomplete' | 'attributed' | 'red-on-main' | 'unattributed' | 'merging' | 'merged' | 'superseded' | 'stale';
/** States after which a train never dispatches again; prune deletes their branches (`stale`: every PR merged or closed outside the train, `train prune --stale`). */
export const TERMINAL_STATES: readonly TrainState[] = ['free-red', 'attributed', 'red-on-main', 'merged', 'superseded', 'stale'];

/** What the screen run itself said (crew/lib/ship-queue-screen.ts), recorded when it was read; absent while the run is pending or unread. */
export interface ScreenVerdictRecord { outcome: 'GREEN' | 'RED' | 'NOT_RUN' | 'INCOMPLETE'; run: number; red: string[]; flaky: string[]; detail: string; read_at: string }
export interface ScreenChoice {
  choice: 'screen' | 'no-screen'; policy: 'narrow' | 'broad' | null; nonce: string | null; run: number | null; merge_sha: string | null;
  /** The scratch branch `ready --screen` pushed when GitHub's merge ref lagged the head (docs/ship-policy.md#run-a-merge-train). */
  branch?: string;
  verdict?: ScreenVerdictRecord;
}
/** A conditional READY (`ready --base-red --fixer <n>`): the receipt's base-red cases and the PR whose merge fixes them. */
export interface BaseRedCondition { cases: string[]; fixer: string; base: string; expires_at: string }
export interface TrainSlot {
  pr: string; head: string; ready_at: string; screen: ScreenChoice;
  /** Conditional slots ride only a generic train whose slot 1 is their fixer. */
  base_red?: BaseRedCondition;
  /** The fixer's READY (`ready --fixes-base-red`): the gate cases T0 may be red on, and only those. */
  fixes_base_red?: string[];
  /** The slot is a wave PR (crew/lib/ship-queue-wave.ts) carrying these constituents at their pins. */
  wave?: { nonce: string; constituents: string[] };
}
/** One prefix a generic train gates (crew/lib/ship-queue-train-gate.ts), on its own train-prefix/<nonce>/t<i> (or s<i>) ref. */
export interface GatedPrefix { index: number; ref: string; commit: string; tree: string; outcome: GateOutcome | null; red: string[]; detail: string | null }
/** A generic train's verdict over its prefixes: slots 1..landable may land; culprit is the held slot's PR. */
export interface GenericVerdict { kind: 'green' | 'attributed' | 'red-on-main' | 'unattributed' | 'incomplete'; landable: number; culprit: string | null; at: string }
/** Written to the record and the notes before train land's first remote effect for a slot. */
export interface LandingRecord { slot: number; mode: 'direct' | 'update'; method: 'squash' | 'merge' | 'rebase'; pin: string; update: string | null; base: string; expected_tree: string; at: string }
export interface TrainPrefix { index: number; commit: string; tree: string; pr: string | null }
/** A stamped prefix S_i (changelog_fragments trains, crew/lib/ship-queue-train-stamp.ts): what slot i publishes, exactly. */
export interface StampedPrefix { index: number; commit: string; tree: string; pr: string; version: string; date: string }
export interface FreeRun { run: number | null; url: string | null; head_sha: string | null; conclusion: string | null; verdict: 'green' | 'red' | 'missing' | 'stale' | 'cancelled' | 'pending' }
export interface TrainRecord {
  schema: 1; kind: 'train'; nonce: string; key: string; repo_key: string; repo: string; base: { ref: string; sha: string }; policy: string;
  slots: TrainSlot[]; held: string[]; prefixes: TrainPrefix[]; head: string; tree: string; branch: string;
  urgent: boolean; repair: boolean; explicit_order?: boolean; state: TrainState; free: FreeRun | null; attempts: string[];
  merged: Array<{ pr: string; sha: string; tree: string; at: string }>; superseded_by: string | null;
  /** S_1..S_k when the base policy declares changelog_fragments; head and tree are then S_k's. Absent on plain trains. */
  stamped?: StampedPrefix[];
  /** Generic trains (a policy train block with gates): every prefix gated; absent on gstack-evals trains, which keep today's rules. */
  gated?: GatedPrefix[];
  verdict?: GenericVerdict;
  landing?: Record<string, LandingRecord>;
  effects: Array<{ at: string; what: string }>; error: string | null; created_at: string; updated_at: string;
}
/** A gate case id a bisect can name: a judge case id holds a space ("<skill>/SKILL.md workflow") and no comma, which joins the cases dispatch input; train bisect, the release bisect and the CI route (crew/scripts/train-gate.ts) share it. */
export const CASE_ID = /^[A-Za-z0-9 _.:/-]{1,128}$/;
export type AttemptPurpose = 'gate' | 'rebuild' | 'infra-redispatch' | 'bisect';
export type GateOutcome = 'PENDING' | 'GREEN' | 'RED' | 'INCOMPLETE';
export interface CasePanel {
  case: string; kind: string; status: string; red_class: string | null; cost_usd: number | null;
  /** Rule 16: a PASS that failed once and passed on its one rerun, with where each ran. */
  flaky?: { first: string; rerun: string };
}
export interface AttemptRecord {
  schema: 1; kind: 'train-attempt'; train: string; id: string; purpose: AttemptPurpose; nonce: string; workflow: string; ref: string;
  inputs: Record<string, string>; state: 'dispatching' | 'unknown' | 'absent' | 'dispatched' | 'completed'; run: { id: number; url: string } | null;
  outcome: GateOutcome | null; detail: string | null; red_cases: string[]; panels: CasePanel[]; infra_eligible: boolean;
  cost_usd: number | null; prefixes: number[]; created_at: string; updated_at: string;
  /** Generic trains: the policy gate index, the run attempt read, both attempts' jobs, the rerun and its FLAKY cases, a reused T0 run. */
  gate?: number; run_attempt?: number; rerun?: 'requested' | 'refused'; jobs?: Array<{ attempt: number; name: string; conclusion: string | null }>;
  flaky?: string[]; reused?: string; tree?: string | null; spend_usd?: number;
  /** A command gate's running process: reconcile marks the attempt absent only once this owner is gone. */
  owner?: { pid: number; host: string };
}
export type PrefixResult = 'red' | 'green';
export interface BisectRecord {
  schema: 1; kind: 'train-bisect'; train: string; cases: string[]; spend_cap: number; spent_usd: number;
  prefixes: Array<{ index: number; sha: string; results: Record<string, PrefixResult>; attempts: string[] }>;
  outcome: null | { kind: 'attributed' | 'red-on-main' | 'unattributed'; all_green: boolean; prs: string[]; patterns: Record<string, string>; at: string };
  updated_at: string;
}
export interface FreezeRecord {
  schema: 1; kind: 'freeze'; repo_key: string; train: string; merged: string[]; unmerged: Array<{ pr: string; head: string }>;
  /** Slots GitHub could not answer for beside a merged one: neither merged nor unmerged (#3519); absent on records written before the field. */
  unreadable?: Array<{ pr: string; head: string }>;
  main: { sha: string; tree: string }; reason: string; backstop: { nonce: string; run: number | null; state: string } | null;
  repair: { pr: string; head: string; train: string | null } | null; created_at: string; cleared_at: string | null; cleared_by: string | null; updated_at: string;
}
/** A constituent of a wave PR (crew/lib/ship-queue-wave.ts): the PR, its pinned head and the wave-branch merge commit whose second parent is that head. */
export interface WaveConstituent {
  pr: string; head: string; merge_commit: string | null;
  /** Files the integrator resolved by hand in this constituent's merge (wave build --continue); absent for a clean merge. */
  resolved?: string[];
}
export type WaveState = 'conflict' | 'built' | 'pushed' | 'superseded' | 'released' | 'settled';
export interface WaveRecord {
  schema: 1; kind: 'wave'; nonce: string; repo_key: string; area: string; base: { ref: string; sha: string }; branch: string;
  constituents: WaveConstituent[]; head: string | null; state: WaveState;
  /** The merge the integrator resolves by hand: the constituent, its files, the worktree under the state root and the commit it merges onto. */
  conflict: { pr: string; files: string[]; worktree: string; pred: string } | null;
  superseded_by: string | null; settled: Array<{ pr: string; outcome: string; at: string }>;
  effects: Array<{ at: string; what: string }>; created_at: string; updated_at: string;
}
export interface ReadyReceipt {
  schema: 1; kind: 'ready'; repo_key: string; pr: string; head: string; base_sha: string; ready_at: string; screen: ScreenChoice; updated_at: string;
  base_red?: BaseRedCondition; fixes_base_red?: string[];
  /** The PR body's Plan line as ready resolved it (lib/plan-record.ts); absent before plan_record or when it did not resolve. */
  plan?: PlanRecord;
  /** The signed non-security gate disposition rows ready's store applied at the head, for a lander on another machine (lib/gate-dispositions.ts). */
  gate_dispositions?: ApprovalRow[];
  /** What ready read of the head's recorded review (lib/ready-review.ts); a landing route refuses a note without it. */
  review?: ReadyReview;
}
/** Which commit's gate run passed these cases; null is every other case of the full gate. `why`: on a reused pass, why it still counts at the record's commit. */
export interface ReleasePass { sha: string; run: number; cases: string[] | null; why?: string }
/** The release gate's verdict on one commit of the gated branch (crew/lib/release-gate.ts), the evidence crew/scripts/release-cut.ts reads. */
export interface ReleaseRecord {
  schema: 1; kind: 'release'; repo_key: string; sha: string; tree: string; branch: string; stable: string | null;
  nonce: string; attempts: number; run: { id: number; url: string; attempt?: number } | null; verdict: 'PENDING' | 'GREEN' | 'RED' | 'INCOMPLETE';
  /** The earlier gated commit whose passes this gate reused; absent or null for a full gate. */
  rerun_from?: string | null;
  passes?: ReleasePass[];
  /** Cases this gate had to run and pass whatever changed: they failed or had no result on an earlier commit. */
  owed?: string[];
  /** Cases that failed on an earlier commit and are gone from the gate, so nothing shows they are fixed: named in the release notes. */
  removed_red?: string[];
  /** Failing cases that also fail on Stable: named in the release notes, never a reason to hold. red_cases are new. */
  existing_red?: string[];
  /** Planned cases the run gave no verdict on. */
  no_result?: string[];
  /** The run of a red gate's failing cases on Stable's commit. */
  stable_check?: { sha: string; nonce: string; dispatched_at: string } | null;
  /** ISO timestamp when gh workflow run accepted this nonce; absent or null while a pre-dispatch send is unconfirmed. */
  dispatched_at?: string | null;
  /** Set to 'dispatch_unconfirmed' past the confirmation window; excluded from automatic re-dispatch while still followed for late verdicts. */
  incomplete_reason?: 'dispatch_unconfirmed' | null;
  red_cases: string[]; flaky: string[]; cost_usd: number | null; detail: string; created_at: string; updated_at: string;
}
/** What `land --pin` merged (docs/ship-policy.md#land-direct): the pin, the base it landed on and the verified merge commit. */
export interface LandNote { schema: 1; kind: 'land'; repo_key: string; pr: string; pin: string; base_sha: string; merge_sha: string; tree: string; landed_at: string; updated_at: string }
export type AnyRecord = TrainRecord | AttemptRecord | BisectRecord | FreezeRecord | ReadyReceipt | WaveRecord | ReleaseRecord | LandNote;

/** Clock seam for fill-time and record tests (`GSTACK_SHIP_QUEUE_NOW`, ISO-8601). */
export function nowIso(): string {
  const fixed = process.env.GSTACK_SHIP_QUEUE_NOW;
  return fixed && !Number.isNaN(Date.parse(fixed)) ? new Date(fixed).toISOString() : new Date().toISOString();
}

/** An unexpected failure's cause, with secrets withheld, for the record and the error line. */
export function redactCause(message: string): string {
  const text = message.replace(/\s+/g, ' ').slice(0, 400);
  return redactFindingSpans(text) ?? '(cause withheld: it could not be redacted safely)';
}

export function queueRoot(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveStateRoot(env), 'ship-queue');
}
export const trainDir = (nonce: string) => path.join(queueRoot(), 'trains', nonce);
export const trainFile = (nonce: string) => path.join(trainDir(nonce), 'train.json');
const attemptPath = (nonce: string, id: string) => path.join(trainDir(nonce), 'attempts', `${id}.json`);
const bisectPath = (nonce: string) => path.join(trainDir(nonce), 'bisect.json');
const freezePath = (repoKey: string) => path.join(queueRoot(), 'freeze', `${repoKey}.json`);
export const readyPath = (repoKey: string, pr: string, head: string) => path.join(queueRoot(), 'ready', repoKey, `${pr}-${head}.json`);
export const wavePath = (nonce: string) => path.join(queueRoot(), 'waves', `${nonce}.json`);
export const releasePath = (repoKey: string, sha: string) => path.join(queueRoot(), 'release', repoKey, `${sha}.json`);
export const landPath = (repoKey: string, pr: string, pin: string) => path.join(queueRoot(), 'landed', repoKey, `${pr}-${pin}.json`);

/** Hosts that serve GitHub repositories at /<owner>/<repo> (git.capy.ai is Capy's GitHub proxy, set through url.insteadOf). */
const GITHUB_HOSTS = ['github.com', 'www.github.com', 'ssh.github.com', 'git.capy.ai'];
const GITHUB_NETWORK_SCHEMES = new Set(['https', 'http', 'ssh', 'git', 'git+ssh', 'ssh+git']);
const HAS_SPACE_OR_CTRL = /[\s\x00-\x1f\x7f]/;
const GITHUB_SEG_RE = /^[A-Za-z0-9_.-]+$/;

/** Before 1.91.187.0 the key hashed origin's URL with only .git, git@github.com: and trailing slashes normalized. */
const legacyNorm = (url: string) => url.replace(/\.git$/, '').replace(/^git@github\.com:/, 'https://github.com/').replace(/\/+$/, '');

function parseGithubOwnerRepo(rawPath: string): readonly [string, string] | null {
  if (!rawPath || /[?#\\]/.test(rawPath) || HAS_SPACE_OR_CTRL.test(rawPath)) return null;
  const segs = rawPath.replace(/\/+$/, '').split('/');
  if (segs.length !== 2) return null;
  const owner = segs[0]!;
  const repo = segs[1]!.replace(/\.git$/i, '');
  if (!owner || !repo || owner === '.' || owner === '..' || repo === '.' || repo === '..') return null;
  if (!GITHUB_SEG_RE.test(owner) || !GITHUB_SEG_RE.test(repo)) return null;
  return [owner.toLowerCase(), repo.toLowerCase()];
}

/** A remote URL as https://github.com/<owner>/<repo> when it names a GitHub repository in any form (scp, ssh, http(s), credentials, proxy host); otherwise credential-stripped legacy form. */
export function normalizeRemoteUrl(url: string): string {
  const raw = url.trim();
  const schemeIdx = raw.indexOf('://');
  if (schemeIdx > 0 && /^[A-Za-z][A-Za-z0-9+.-]*$/.test(raw.slice(0, schemeIdx))) {
    const scheme = raw.slice(0, schemeIdx).toLowerCase();
    const rest = raw.slice(schemeIdx + 3);
    if (!HAS_SPACE_OR_CTRL.test(raw) && GITHUB_NETWORK_SCHEMES.has(scheme)) {
      const slashIdx = rest.indexOf('/');
      const auth = slashIdx > 0 ? rest.slice(0, slashIdx) : '';
      if (auth && !/[?#\\]/.test(auth)) {
        const hostPort = auth.slice(auth.lastIndexOf('@') + 1);
        const hp = /^([^:]+)(?::([1-9]\d{0,4}))?$/.exec(hostPort);
        const port = hp?.[2] ? Number(hp[2]) : null;
        if (hp && (port === null || port <= 65535) && GITHUB_HOSTS.includes(hp[1]!.toLowerCase())) {
          const parsed = parseGithubOwnerRepo(rest.slice(slashIdx + 1));
          if (parsed) return `https://github.com/${parsed[0]}/${parsed[1]}`;
        }
      }
    }
    const stripped = scheme !== 'file'
      ? raw.replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/?#\\\s\x00-\x1f\x7f]*@/, '$1')
      : raw;
    return stripped.replace(/([^/])\.git$/, '$1').replace(/\/+$/, '');
  }
  const colonIdx = raw.indexOf(':');
  if (!HAS_SPACE_OR_CTRL.test(raw) && colonIdx > 0) {
    const auth = raw.slice(0, colonIdx);
    if (!/[/\\?#]/.test(auth)) {
      const host = auth.slice(auth.lastIndexOf('@') + 1).toLowerCase();
      if (GITHUB_HOSTS.includes(host)) {
        const afterColon = raw.slice(colonIdx + 1);
        const scpPath = afterColon.startsWith('/') ? afterColon.slice(1) : afterColon;
        const parsed = parseGithubOwnerRepo(scpPath);
        if (parsed) return `https://github.com/${parsed[0]}/${parsed[1]}`;
      }
    }
  }
  return raw.replace(/([^/])\.git$/, '$1').replace(/\/+$/, '');
}

/**
 * The repository's identity, keyed so records of different repositories
 * never mix: a hash of origin's URL normalized to owner/repo, so lanes whose
 * origin names the same GitHub repository in another form share one key.
 * `keys` adds the keys earlier versions wrote for this URL and for the
 * repository's common URL forms; readers accept all of them, writers use `key`.
 */
export function repoIdentity(repoRoot: string): { key: string; url: string; keys: string[] } {
  const raw = git(repoRoot, ['config', '--get', 'remote.origin.url']).out.trim() || repoRoot;
  const url = normalizeRemoteUrl(raw);
  const key = sha256(url).slice(0, 16);
  const gh = /^https:\/\/github\.com\/(.+)$/.exec(url)?.[1];
  const forms = gh ? GITHUB_HOSTS.flatMap(h => ['https', 'http', 'ssh://git@'].map(s => `${s.includes('://') ? s : `${s}://`}${h}/${gh}`)) : [];
  const keys = [...new Set([key, ...[raw, ...forms].map(u => sha256(legacyNorm(u)).slice(0, 16))])];
  return { key, url, keys };
}

function readJson<T>(file: string, kind: string): T | null {
  try { const r = JSON.parse(fs.readFileSync(file, 'utf8')); return r?.schema === TRAIN_SCHEMA && r.kind === kind ? r as T : null; } catch { return null; }
}

export const loadTrain = (nonce: string) => (/^[A-Za-z0-9._-]{1,128}$/.test(nonce) ? readJson<TrainRecord>(trainFile(nonce), 'train') : null);
export const loadAttempt = (nonce: string, id: string) => (/^[A-Za-z0-9._-]{1,64}$/.test(id) ? readJson<AttemptRecord>(attemptPath(nonce, id), 'train-attempt') : null);
export const loadBisect = (nonce: string) => readJson<BisectRecord>(bisectPath(nonce), 'train-bisect');
/** A reader's repo keys: the current key first, then the legacy keys (repoIdentity().keys). */
type RepoKeys = string | readonly string[];
const keyList = (k: RepoKeys): readonly string[] => (typeof k === 'string' ? [k] : k);
const firstOf = <T>(k: RepoKeys, read: (key: string) => T | null): T | null => { for (const key of keyList(k)) { const r = read(key); if (r) return r; } return null; };

export const loadFreeze = (repoKeys: RepoKeys) => firstOf(repoKeys, key => readJson<FreezeRecord>(freezePath(key), 'freeze'));
/** The newest READY note for this head, from the remote's notes and this machine. */
export function newestReady(repoRoot: string, remote: string, repoKeys: RepoKeys, pr: string, head: string): ReadyReceipt | null {
  rebuildFromNotes(repoRoot, remote);
  return loadReady(repoKeys, pr, head);
}
export const loadReady = (repoKeys: RepoKeys, pr: string, head: string) => firstOf(repoKeys, key => readJson<ReadyReceipt>(readyPath(key, pr, head), 'ready'));
export const activeFreeze = (repoKeys: RepoKeys): FreezeRecord | null => firstOf(repoKeys, key => { const f = readJson<FreezeRecord>(freezePath(key), 'freeze'); return f && !f.cleared_at ? f : null; });
/**
 * When a freeze-phase land lock's freeze is over, the cleared_at that proves it: the notes ref fetched, no freeze
 * active, and the last freeze cleared at or after the lock was written. Absence of a record is never proof.
 */
export function freezeLockCleared(repoRoot: string, remote: string, repoKeys: RepoKeys, lock: { phase_at?: string; started_at: string }): string | null {
  if (!rebuildFromNotes(repoRoot, remote).fetched || activeFreeze(repoKeys)) return null;
  const last = loadFreeze(repoKeys);
  return last?.cleared_at && Date.parse(last.cleared_at) >= Date.parse(lock.phase_at ?? lock.started_at) ? last.cleared_at : null;
}

export const loadWave = (nonce: string) => (/^[A-Za-z0-9._-]{1,128}$/.test(nonce) ? readJson<WaveRecord>(wavePath(nonce), 'wave') : null);
/** Every wave of this repository, newest first. */
export function listWaves(repoKeys: RepoKeys): WaveRecord[] {
  const dir = path.join(queueRoot(), 'waves');
  if (!fs.existsSync(dir)) return [];
  const keys = keyList(repoKeys);
  return fs.readdirSync(dir).filter(n => n.endsWith('.json')).map(n => loadWave(n.slice(0, -5))).filter((w): w is WaveRecord => !!w && keys.includes(w.repo_key))
    .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.nonce.localeCompare(a.nonce));
}

export function attemptsOf(train: TrainRecord): AttemptRecord[] {
  return train.attempts.map(id => loadAttempt(train.nonce, id)).filter((a): a is AttemptRecord => !!a);
}

/** Every train of this repository, newest first. */
export function listTrains(repoKeys: RepoKeys): TrainRecord[] {
  const dir = path.join(queueRoot(), 'trains');
  if (!fs.existsSync(dir)) return [];
  const keys = keyList(repoKeys);
  return fs.readdirSync(dir).map(n => loadTrain(n)).filter((t): t is TrainRecord => !!t && keys.includes(t.repo_key))
    .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.nonce.localeCompare(a.nonce));
}

export function recordPath(r: AnyRecord): string {
  if (r.kind === 'train') return trainFile(r.nonce);
  if (r.kind === 'train-attempt') return attemptPath(r.train, r.id);
  if (r.kind === 'train-bisect') return bisectPath(r.train);
  if (r.kind === 'freeze') return freezePath(r.repo_key);
  if (r.kind === 'wave') return wavePath(r.nonce);
  if (r.kind === 'release') return releasePath(r.repo_key, r.sha);
  if (r.kind === 'land') return landPath(r.repo_key, r.pr, r.pin);
  return readyPath(r.repo_key, r.pr, r.head);
}

export function noteName(r: AnyRecord): string {
  if (r.kind === 'train') return `gstack-trains:train:${r.nonce}`;
  if (r.kind === 'train-attempt') return `gstack-trains:attempt:${r.train}:${r.id}`;
  if (r.kind === 'train-bisect') return `gstack-trains:bisect:${r.train}`;
  if (r.kind === 'freeze') return `gstack-trains:freeze:${r.repo_key}`;
  if (r.kind === 'wave') return `gstack-trains:wave:${r.nonce}`;
  if (r.kind === 'release') return `gstack-trains:release:${r.repo_key}:${r.sha}`;
  if (r.kind === 'land') return `gstack-trains:land:${r.repo_key}:${r.pr}:${r.pin}`;
  return `gstack-trains:ready:${r.repo_key}:${r.pr}:${r.head}`;
}

const NOTES_IDENTITY = { GIT_AUTHOR_NAME: 'gstack-ship-queue', GIT_AUTHOR_EMAIL: 'ship-queue@gstack.local', GIT_COMMITTER_NAME: 'gstack-ship-queue', GIT_COMMITTER_EMAIL: 'ship-queue@gstack.local' };
const notesEnv = () => ({ ...process.env, ...NOTES_IDENTITY });

export function isPartialRemote(repoRoot: string, remote: string): boolean {
  const escaped = remote.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const cfg = git(repoRoot, ['config', '--get-regexp', '-z', `^remote\\.${escaped}\\.(partialclonefilter|promisor)$`]);
  if (!cfg.ok || !cfg.out) return false;
  let lastFilter = '';
  let lastPromisor: string | undefined;
  for (const rec of cfg.out.split('\0')) {
    if (!rec) continue;
    const nl = rec.indexOf('\n');
    const key = (nl < 0 ? rec : rec.slice(0, nl)).toLowerCase();
    const hasVal = nl >= 0;
    const val = hasVal ? rec.slice(nl + 1).trim() : '';
    if (key.endsWith('.partialclonefilter')) lastFilter = val;
    else if (key.endsWith('.promisor')) lastPromisor = hasVal ? val : 'true';
  }
  if (lastFilter) return true;
  if (lastPromisor === undefined) return false;
  if (/^(?:true|yes|on)$/i.test(lastPromisor)) return true;
  if (/^(?:false|no|off|)$/i.test(lastPromisor)) return false;
  const num = Number(lastPromisor);
  return Number.isFinite(num) && num !== 0;
}
const partialFetchArgs = (repoRoot: string, remote: string): string[] => (isPartialRemote(repoRoot, remote) ? ['--no-filter'] : []);

/** Fetch origin's notes and fold them into the local notes ref (the local side wins a same-record conflict). */
export function fetchNotes(repoRoot: string, remote = 'origin'): { ok: boolean; detail: string } {
  const partial = isPartialRemote(repoRoot, remote);
  const f = git(repoRoot, ['fetch', '--no-tags', '-q', ...(partial ? ['--no-filter'] : []), remote, `+${NOTES_REF}:${NOTES_REMOTE_REF}`]);
  if (!f.ok) {
    const absent = /couldn't find remote ref|no such ref/i.test(f.err);
    return { ok: absent, detail: absent ? `${remote} has no ${NOTES_REF} yet` : `git fetch ${NOTES_REF} failed: ${f.err.slice(0, 160)}` };
  }
  let fetched = git(repoRoot, ['rev-parse', '--verify', '--quiet', NOTES_REMOTE_REF]).out;
  if (!fetched) return { ok: false, detail: `git fetch ${NOTES_REF} succeeded but ${NOTES_REMOTE_REF} could not be resolved` };
  if (partial) {
    const miss = git(repoRoot, ['rev-list', '--objects', '--missing=print', '--no-object-names', '-1', fetched]);
    if (!miss.ok) return { ok: false, detail: `git rev-list ${NOTES_REF} failed: ${miss.err.slice(0, 160)}` };
    if (miss.out.split('\n').some(l => l.startsWith('?'))) {
      const rf = git(repoRoot, ['fetch', '--no-tags', '-q', '--refetch', '--no-filter', remote, `+${NOTES_REF}:${NOTES_REMOTE_REF}`]);
      if (!rf.ok) return { ok: false, detail: `git fetch --refetch ${NOTES_REF} failed: ${rf.err.slice(0, 160)}` };
      fetched = git(repoRoot, ['rev-parse', '--verify', '--quiet', NOTES_REMOTE_REF]).out;
      if (!fetched) return { ok: false, detail: `git fetch --refetch ${NOTES_REF} succeeded but ${NOTES_REMOTE_REF} could not be resolved` };
    }
  }
  const local = git(repoRoot, ['rev-parse', '--verify', '--quiet', NOTES_REF]).out;
  if (!local) {
    const upd = git(repoRoot, ['update-ref', NOTES_REF, fetched]);
    return upd.ok ? { ok: true, detail: 'notes fetched' } : { ok: false, detail: `git update-ref ${NOTES_REF} failed: ${upd.err.slice(0, 160)}` };
  }
  if (local === fetched || git(repoRoot, ['merge-base', '--is-ancestor', fetched, local]).ok) return { ok: true, detail: 'notes current' };
  const m = git(repoRoot, ['notes', `--ref=${NOTES_REF}`, 'merge', '-q', '-s', 'ours', NOTES_REMOTE_REF], notesEnv());
  return m.ok ? { ok: true, detail: 'notes merged' } : { ok: false, detail: `git notes merge failed: ${m.err.slice(0, 160)}` };
}

function addNote(repoRoot: string, r: AnyRecord): boolean {
  const blob = git(repoRoot, ['hash-object', '-w', '--stdin'], undefined, noteName(r));
  if (!blob.ok) return false;
  return git(repoRoot, ['notes', `--ref=${NOTES_REF}`, 'add', '-f', '-F', '-', blob.out], notesEnv(), JSON.stringify(r)).ok;
}

/**
 * Whether the remote's notes ref holds the local notes tip: fetched back after
 * a push, because a push can exit 0 without the ref moving (a proxy that drops
 * the update), and a later writer's push may have moved it past the tip.
 */
function remoteHoldsNotes(repoRoot: string, remote: string): { ok: boolean; detail: string } {
  const tip = git(repoRoot, ['rev-parse', '--verify', '--quiet', NOTES_REF]).out;
  const f = git(repoRoot, ['fetch', '--no-tags', '-q', ...partialFetchArgs(repoRoot, remote), remote, `+${NOTES_REF}:${NOTES_REMOTE_REF}`]);
  if (!f.ok) return { ok: false, detail: /couldn't find remote ref|no such ref/i.test(f.err) ? `the push exited 0 but ${remote} has no ${NOTES_REF}` : `${remote} ${NOTES_REF} could not be read back after the push: ${f.err.slice(0, 160)}` };
  const fetched = git(repoRoot, ['rev-parse', '--verify', '--quiet', NOTES_REMOTE_REF]).out;
  if (tip && (fetched === tip || git(repoRoot, ['merge-base', '--is-ancestor', tip, fetched]).ok)) return { ok: true, detail: '' };
  return { ok: false, detail: `the push exited 0 but ${remote} ${NOTES_REF} is ${fetched.slice(0, 12) || 'absent'}, which does not hold the local notes ${tip.slice(0, 12)}` };
}

/**
 * Write records locally, then as notes, then push the notes ref (fetch,
 * merge and retry on a race) and read origin back to confirm it holds them.
 * A failed or unconfirmed push leaves the local records and notes for the
 * next write to carry, and says so.
 */
export function persist(repoRoot: string, records: AnyRecord[], opts: { push?: boolean; remote?: string } = {}): { pushed: boolean; detail: string } {
  if (isLabSession(process.env)) return { pushed: false, detail: 'LAB_PR_MUTATION_REFUSED: refusing to write or push shared merge-queue train records from an experimental lab session' };
  for (const r of records) writeJsonAtomic(recordPath(r), r);
  if (!records.every(r => addNote(repoRoot, r))) return { pushed: false, detail: 'could not write the notes locally' };
  if (opts.push === false) return { pushed: false, detail: 'notes written locally (not pushed)' };
  const remote = opts.remote ?? 'origin';
  let last = '';
  for (let i = 0; i < 3; i++) {
    const p = git(repoRoot, ['push', '-q', remote, `${NOTES_REF}:${NOTES_REF}`]);
    const held = p.ok ? remoteHoldsNotes(repoRoot, remote) : null;
    if (held?.ok) return { pushed: true, detail: `notes pushed to ${remote} ${NOTES_REF}` };
    last = held ? held.detail : p.err.slice(0, 160);
    const f = fetchNotes(repoRoot, remote);
    if (!f.ok) return { pushed: false, detail: f.detail };
  }
  return { pushed: false, detail: `git push ${NOTES_REF} failed after 3 tries: ${last}` };
}

/**
 * Atomically claim a release record transition on `remote`'s `NOTES_REF` using
 * compare-and-swap (`--force-with-lease`): fetches the remote notes tip, verifies
 * the remote note for `rec` still satisfies `expected(remoteRec)`, applies `rec`
 * onto the fetched tip, and pushes conditionally. Retries up to 3 times if an
 * unrelated note moved the ref; returns `conflict` if another writer already
 * mutated `rec`'s own note so concurrent CLI runs never double-dispatch.
 */
export function persistExclusive(
  repoRoot: string,
  rec: ReleaseRecord,
  opts: { remote?: string; expected: (remoteRec: ReleaseRecord | null) => boolean },
): { status: 'claimed' | 'conflict' | 'error'; detail: string; remoteRec?: ReleaseRecord | null } {
  const remote = opts.remote ?? 'origin';
  const blob = git(repoRoot, ['hash-object', '-w', '--stdin'], undefined, noteName(rec));
  if (!blob.ok || !blob.out) return { status: 'error', detail: 'could not hash note target locally' };
  const suffix = `${process.pid}-${randomBytes(6).toString('hex')}`;
  const tempRef = `refs/notes/gstack-claim-${suffix}`;
  const tempRemoteRef = `refs/notes/gstack-claim-remote-${suffix}`;
  const fetchExtra = partialFetchArgs(repoRoot, remote);
  let last = '';
  try {
    for (let i = 0; i < 3; i++) {
      const f = git(repoRoot, ['fetch', '--no-tags', '-q', ...fetchExtra, remote, `+${NOTES_REF}:${tempRemoteRef}`]);
      const absent = !f.ok && /couldn't find remote ref|no such ref/i.test(f.err);
      if (!f.ok && !absent) return { status: 'error', detail: `git fetch ${NOTES_REF} failed: ${f.err.slice(0, 160)}` };
      const remoteTip = absent ? '' : git(repoRoot, ['rev-parse', '--verify', '--quiet', tempRemoteRef]).out;
      let remoteRec: ReleaseRecord | null = null;
      if (remoteTip) {
        const listed = git(repoRoot, ['notes', `--ref=${tempRemoteRef}`, 'list', blob.out]);
        if (listed.ok && listed.out) {
          const shown = git(repoRoot, ['cat-file', 'blob', listed.out]);
          if (!shown.ok) return { status: 'error', detail: `cannot read remote release note ${listed.out.slice(0, 12)}` };
          try {
            const parsed = JSON.parse(shown.out) as { kind?: unknown };
            if (parsed && parsed.kind === 'release') remoteRec = parsed as ReleaseRecord;
          } catch {
            return { status: 'error', detail: `corrupt remote release note for ${rec.sha.slice(0, 12)}` };
          }
        } else if (!listed.ok && listed.err && !/no note found/i.test(listed.err)) {
          return { status: 'error', detail: `git notes list failed: ${listed.err.slice(0, 160)}` };
        }
      }
      if (!opts.expected(remoteRec)) {
        return { status: 'conflict', detail: 'another writer already updated this release record on remote', remoteRec };
      }
      if (remoteTip) {
        const upd = git(repoRoot, ['update-ref', tempRef, remoteTip]);
        if (!upd.ok) return { status: 'error', detail: `cannot prepare private claim ref ${tempRef}` };
      } else {
        git(repoRoot, ['update-ref', '-d', tempRef]);
      }
      if (!git(repoRoot, ['notes', `--ref=${tempRef}`, 'add', '-f', '-F', '-', blob.out], notesEnv(), JSON.stringify(rec)).ok) {
        return { status: 'error', detail: 'could not stage the release note on private ref' };
      }
      const candidateOid = git(repoRoot, ['rev-parse', '--verify', '--quiet', tempRef]).out;
      if (!candidateOid) return { status: 'error', detail: 'could not resolve staged release note commit' };
      const p = git(repoRoot, ['push', '-q', `--force-with-lease=${NOTES_REF}:${remoteTip}`, remote, `${candidateOid}:${NOTES_REF}`]);
      if (!p.ok) { last = p.err.slice(0, 160); continue; }
      const vf = git(repoRoot, ['fetch', '--no-tags', '-q', ...fetchExtra, remote, `+${NOTES_REF}:${tempRemoteRef}`]);
      if (!vf.ok) { last = `could not verify remote ${NOTES_REF} after push: ${vf.err.slice(0, 160)}`; continue; }
      const verifiedTip = git(repoRoot, ['rev-parse', '--verify', '--quiet', tempRemoteRef]).out;
      if (!verifiedTip || (verifiedTip !== candidateOid && !git(repoRoot, ['merge-base', '--is-ancestor', candidateOid, verifiedTip]).ok)) {
        last = `the push exited 0 but ${remote} ${NOTES_REF} is ${verifiedTip.slice(0, 12) || 'absent'}, which does not hold ${candidateOid.slice(0, 12)}`;
        continue;
      }
      writeJsonAtomic(recordPath(rec), rec);
      const localTip = git(repoRoot, ['rev-parse', '--verify', '--quiet', NOTES_REF]).out;
      if (!localTip || localTip === remoteTip || git(repoRoot, ['merge-base', '--is-ancestor', localTip, verifiedTip]).ok) {
        git(repoRoot, ['update-ref', NOTES_REF, verifiedTip]);
      } else if (!git(repoRoot, ['merge-base', '--is-ancestor', verifiedTip, localTip]).ok) {
        git(repoRoot, ['notes', `--ref=${NOTES_REF}`, 'merge', '-q', '-s', 'theirs', tempRemoteRef], notesEnv());
      }
      return { status: 'claimed', detail: `notes claimed on ${remote} ${NOTES_REF}` };
    }
    return { status: 'error', detail: `exclusive push to ${NOTES_REF} failed after 3 tries: ${last}` };
  } finally {
    git(repoRoot, ['update-ref', '-d', tempRef]);
    git(repoRoot, ['update-ref', '-d', tempRemoteRef]);
  }
}

function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']';
  if (v && typeof v === 'object') {
    const entries = Object.entries(v as Record<string, unknown>)
      .filter(([, val]) => val !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return '{' + entries.map(([k, val]) => `${JSON.stringify(k)}:${canonicalJson(val)}`).join(',') + '}';
  }
  return JSON.stringify(v);
}

/** Semantic equality for two READY receipts, ignoring timestamps (ready_at, updated_at). */
export function sameReadyPayload(a: ReadyReceipt, b: ReadyReceipt): boolean {
  const payload = (r: ReadyReceipt) => ({
    schema: r.schema, kind: r.kind, repo_key: r.repo_key, pr: r.pr, head: r.head, base_sha: r.base_sha, screen: r.screen,
    ...(r.base_red ? { base_red: r.base_red } : {}),
    ...(r.fixes_base_red ? { fixes_base_red: r.fixes_base_red } : {}),
    ...(r.plan ? { plan: r.plan } : {}),
    ...(r.gate_dispositions ? { gate_dispositions: r.gate_dispositions } : {}),
    ...(r.review ? { review: r.review } : {}),
  });
  return canonicalJson(payload(a)) === canonicalJson(payload(b));
}

function readRemoteReadyNote(repoRoot: string, remote: string, receipt: ReadyReceipt): ReadyReceipt | null {
  const f = git(repoRoot, ['fetch', '--no-tags', '-q', ...partialFetchArgs(repoRoot, remote), remote, `+${NOTES_REF}:${NOTES_REMOTE_REF}`]);
  if (!f.ok) return null;
  const target = git(repoRoot, ['hash-object', '--stdin'], undefined, noteName(receipt));
  if (!target.ok || !target.out.trim()) return null;
  const listed = git(repoRoot, ['notes', `--ref=${NOTES_REMOTE_REF}`, 'list', target.out.trim()]);
  if (!listed.ok || !listed.out.trim()) return null;
  const blob = git(repoRoot, ['cat-file', 'blob', listed.out.trim()]);
  if (!blob.ok) return null;
  const parsed = parseNote(blob.out);
  return parsed?.kind === 'ready' ? parsed : null;
}

/** Compare-and-swap fast-forward of the local notes ref; fails closed if a concurrent writer moved the ref. */
export function tryFastForwardNotesRef(repoRoot: string, remoteTip: string, expectedLocalTip: string): boolean {
  const expectedOld = expectedLocalTip || '0'.repeat(remoteTip.length);
  return git(repoRoot, ['update-ref', NOTES_REF, remoteTip, expectedOld]).ok;
}

/**
 * Idempotently persist a READY receipt: when the remote already holds an equivalent READY note for (pr, head)
 * with the same semantic payload and the local notes ref has no unpushed or diverged commits, preserve the
 * recorded timestamps and skip redundant git notes commits and pushes. When the local notes ref has diverged
 * (for example, a prior rejected local edit or unrelated pending notes), fall through to persist() with the
 * canonical remote payload so this PR's local note is reconciled without dropping unrelated pending notes.
 */
export function persistReadyReceipt(
  repoRoot: string,
  repoKeys: RepoKeys,
  receipt: ReadyReceipt,
  opts: { push?: boolean; remote?: string } = {},
): { pushed: boolean; unchanged: boolean; detail: string; receipt: ReadyReceipt } {
  const remote = opts.remote ?? 'origin';
  const prior = loadReady(repoKeys, receipt.pr, receipt.head);
  const remoteRec = opts.push === false ? null : readRemoteReadyNote(repoRoot, remote, receipt);
  if (remoteRec && sameReadyPayload(remoteRec, receipt)) {
    const localTip = git(repoRoot, ['rev-parse', '--verify', '--quiet', NOTES_REF]).out.trim();
    const remoteTip = git(repoRoot, ['rev-parse', '--verify', '--quiet', NOTES_REMOTE_REF]).out.trim();
    const localMatchesOrBehind = !localTip || (!!remoteTip && git(repoRoot, ['merge-base', '--is-ancestor', localTip, remoteTip]).ok);
    if (localMatchesOrBehind) {
      const refSynced = !remoteTip || localTip === remoteTip || tryFastForwardNotesRef(repoRoot, remoteTip, localTip);
      if (refSynced) {
        const file = recordPath(remoteRec);
        const localText = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
        const expectedText = JSON.stringify(remoteRec, null, 2) + '\n';
        if (localText !== expectedText) writeJsonAtomic(file, remoteRec);
        return { pushed: true, unchanged: true, detail: `notes current on ${remote} ${NOTES_REF}; already recorded`, receipt: remoteRec };
      }
    }
    const p = persist(repoRoot, [remoteRec], opts);
    return { ...p, unchanged: false, receipt: remoteRec };
  }
  const next: ReadyReceipt = { ...receipt, ready_at: prior?.ready_at ?? remoteRec?.ready_at ?? receipt.ready_at };
  const p = persist(repoRoot, [next], opts);
  return { ...p, unchanged: false, receipt: next };
}

/**
 * QUEUE_READY_NOTE_UNPUSHED: `land --pin` reads the READY note on the remote, so a READY receipt written only here is
 * not READY (reports/GSTA-461.md item 19). The train and plain ready paths both refuse with it.
 */
export function readyNoteUnpushed(pr: string, head: string, remote: string, detail: string): { code: 'QUEUE_READY_NOTE_UNPUSHED'; message: string } {
  return { code: 'QUEUE_READY_NOTE_UNPUSHED', message: `the READY receipt for #${pr} at ${head.slice(0, 12)} is written locally, but ${remote} does not hold its note on ${NOTES_REF} (${detail}); land reads that note, so this head is not READY` };
}

function newerOrMissing(r: AnyRecord): boolean {
  try {
    const cur = JSON.parse(fs.readFileSync(recordPath(r), 'utf8'));
    return !(typeof cur.updated_at === 'string' && cur.updated_at >= r.updated_at);
  } catch { return true; }
}

export function parseNote(text: string): AnyRecord | null {
  try {
    const r = JSON.parse(text);
    const ids = /^[A-Za-z0-9._-]{1,128}$/;
    if (r?.schema !== TRAIN_SCHEMA || typeof r.updated_at !== 'string') return null;
    if (r.kind === 'train' && ids.test(r.nonce)) return r;
    if ((r.kind === 'train-attempt' && ids.test(r.train) && ids.test(r.id)) || (r.kind === 'train-bisect' && ids.test(r.train))) return r;
    if (r.kind === 'freeze' && ids.test(r.repo_key)) return r;
    if (r.kind === 'wave' && ids.test(r.nonce) && ids.test(r.repo_key) && Array.isArray(r.constituents)) return r;
    if (r.kind === 'release' && ids.test(r.repo_key) && /^[0-9a-f]{40,64}$/.test(r.sha)) return r;
    if (r.kind === 'land' && ids.test(r.repo_key) && /^\d+$/.test(r.pr) && /^[0-9a-f]{40,64}$/.test(r.pin)) return r;
    if (r.kind === 'ready' && ids.test(r.repo_key) && /^\d+$/.test(r.pr) && /^[0-9a-f]{40,64}$/.test(r.head)) return r;
  } catch {}
  return null;
}

/**
 * Remove records from the notes ref (`train forget`): each named note is
 * removed locally, then the ref is pushed under an exact lease on the remote
 * tip this call fetched, so a concurrent writer's push is never overwritten
 * (a rejected lease returns `pushed: false` and nothing is deleted locally).
 * Names are note names (noteName); a name with no note is reported missing.
 */
export function forgetNotes(repoRoot: string, names: string[], remote = 'origin'): { removed: string[]; missing: string[]; failed: string[]; pushed: boolean; lease: string | null; detail: string } {
  const f = fetchNotes(repoRoot, remote);
  if (!f.ok) return { removed: [], missing: [], failed: [], pushed: false, lease: null, detail: f.detail };
  const lease = git(repoRoot, ['rev-parse', '--verify', '--quiet', NOTES_REMOTE_REF]).out || null;
  const before = git(repoRoot, ['rev-parse', '--verify', '--quiet', NOTES_REF]).out || null;
  const listed = git(repoRoot, ['notes', `--ref=${NOTES_REF}`, 'list']).out.split('\n').map(l => l.split(' ')[1]).filter(Boolean);
  const removed: string[] = [];
  const missing: string[] = [];
  const failed: string[] = [];
  const restore = () => { if (before) git(repoRoot, ['update-ref', NOTES_REF, before]); };
  for (const name of names) {
    const blob = git(repoRoot, ['hash-object', '--stdin'], undefined, name).out;
    if (!listed.includes(blob)) { missing.push(name); continue; }
    if (git(repoRoot, ['notes', `--ref=${NOTES_REF}`, 'remove', blob], notesEnv()).ok) removed.push(name); else failed.push(name);
  }
  if (failed.length) { restore(); return { removed: [], missing, failed, pushed: false, lease, detail: `git notes remove failed for ${failed.join(', ')}; the local notes ref was restored` }; }
  if (!removed.length) return { removed, missing, failed, pushed: false, lease, detail: 'no note to remove' };
  const p = git(repoRoot, ['push', '-q', lease ? `--force-with-lease=${NOTES_REF}:${lease}` : `--force-with-lease=${NOTES_REF}`, remote, `${NOTES_REF}:${NOTES_REF}`]);
  if (!p.ok) restore();
  return { removed, missing, failed, pushed: p.ok, lease, detail: p.ok ? `notes pushed to ${remote} ${NOTES_REF} (lease ${lease?.slice(0, 12) ?? 'new ref'})` : `git push ${NOTES_REF} rejected: ${p.err.replace(/\s+/g, ' ').trim().slice(0, 160)}; the local notes ref was restored` };
}

/**
 * The text of each blob, in order, from one `git cat-file --batch` process. Sizes are bytes, so the
 * output is split as a Buffer before decoding; a missing or non-blob object yields no text. Null when
 * the process fails, times out or overruns its buffer, so no partial read passes for a complete one.
 */
function readBlobs(repoRoot: string, blobs: string[]): string[] | null {
  const r = spawnSync('git', ['cat-file', '--batch', '--buffer'], { cwd: repoRoot, input: blobs.join('\n') + '\n', timeout: 120_000, maxBuffer: 256 * 1024 * 1024 });
  if (r.error || r.status !== 0) return null;
  const out = r.stdout;
  const texts: string[] = [];
  for (let i = 0; i < out.length;) {
    const nl = out.indexOf(10, i);
    if (nl < 0) break;
    const [, type, size] = out.subarray(i, nl).toString('utf8').split(' ');
    if (size === undefined) { i = nl + 1; continue; }
    const end = nl + 1 + Number(size);
    if (type === 'blob') texts.push(out.subarray(nl + 1, end).toString('utf8'));
    i = end + 1;
  }
  return texts;
}

/** Rebuild local records from the notes ref: a note whose record is missing locally, or newer than the local copy, is written. */
export function rebuildFromNotes(repoRoot: string, remote = 'origin'): { restored: number; read: number; detail: string; fetched: boolean } {
  const f = fetchNotes(repoRoot, remote);
  const list = git(repoRoot, ['notes', `--ref=${NOTES_REF}`, 'list']);
  if (!list.ok || !list.out.trim()) return { restored: 0, read: 0, detail: f.detail, fetched: f.ok };
  const texts = readBlobs(repoRoot, list.out.split('\n').map(l => l.split(' ')[0]!).filter(Boolean));
  if (!texts) return { restored: 0, read: 0, detail: `git cat-file --batch failed reading ${NOTES_REF}; no note was read`, fetched: false };
  const records = texts.map(parseNote).filter((r): r is AnyRecord => !!r);
  const fresh = records.filter(newerOrMissing);
  for (const r of fresh) writeJsonAtomic(recordPath(r), r);
  return { restored: fresh.length, read: records.length, detail: f.detail, fetched: f.ok };
}
