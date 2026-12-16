/**
 * Opt-in, default-OFF owner emergency-ship approvals, verification, atomic
 * single-use nonce consumption, and mirrored append-only audit logging.
 *
 * Stores emergency-ship rows in a dedicated emergency-ship-approvals/ directory
 * (isolated from approvals/ so plan-record.ts and ## Approvals renders can never
 * inherit or leak emergency rows) while enforcing all 8 hard safety invariants:
 *   1. No --admin/--auto merge flags; no workflow, ci-reuse, policy, or
 *      emergency-ship/gate self-edits; strict path_allowlist + max_lines cap.
 *   2. No force push (validateEmergencyPushArgs / emergencySafePush).
 *   3. No failed/pending/missing required GitHub checks (enforced in landDirect).
 *   4. Exact repo/PR/head_sha/tree_sha/base_sha pin (zero drift, zero carry).
 *   5. Short TTL (<=30m), atomic single-use nonce (O_CREAT|O_EXCL across local
 *      + mirror), fail-closed on mirror error, no replay.
 *   6. Native owner Capy approval only (trusted state-root owner_user_id
 *      allowlist, auth_channel=capy_native_approval, !isGstackActor, no relay).
 *   7. Default-OFF, zero global activation, zero downstream inheritance, and
 *      hard refusal on open CRITICAL/blocking findings (review log, B7 derived
 *      rows, branch rounds, and PR-body gstack-receipt-runs stop markers).
 *   8. Append-only receipt & mirrored audit log recording approval_id,
 *      skipped_gates, revert_owner, revert_sla_min, and post_merge_audit_required,
 *      plus risk-class targeted floor unless separately flagged with <=1h SLA.
 */
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { appendRows, buildRow, locate, readRecord, type ApprovalRow, type Env, type RecordError, type StoreLocation } from './approval-record';
import { branchRoundsPath } from './branch-review-rounds';
import { ONE_LINE, openShipRunsOn } from './gate-dispositions';
import type { ShipReceipt } from './headless-artifacts';
import { scan } from './redact-engine';
import type { ResultCodeName } from './result-codes';
import type { TargetedClass } from './review-targeted';
import { INTERNAL_ID, isGstackActor } from './ruled-notes';
import { receiptRuns } from './ship-receipt';
import { withGateLock } from './ship-run-record';
import { spawnSync } from './spawn-sync';
import { resolveStateRoot } from './state-root';

export const EMERGENCY_SHIP_SOURCE = 'emergency-ship';
export const EMERGENCY_SHIP_SCOPE = /^\s*emergency_ship\b/;
export const EMERGENCY_AUTH_CHANNEL = 'capy_native_approval' as const;
export const MAX_EMERGENCY_TTL_MIN = 30;
export const MAX_EMERGENCY_TTL_MS = MAX_EMERGENCY_TTL_MIN * 60 * 1000;
export const MAX_REVERT_SLA_MIN = 30;
export const MAX_POST_MERGE_AUDIT_SLA_MIN = 60;
export const MAX_EMERGENCY_LINES = 1000;

export const ALLOWED_SKIPPED_GATES = ['review_depth', 'specialist', 'red-team', 'adversarial-native', 'outside-voice', 'docs-audit', 'full-ci-wait', 'targeted'] as const;
export type EmergencySkippedGate = (typeof ALLOWED_SKIPPED_GATES)[number];
export type EmergencyCode =
  | 'EMERGENCY_SCOPE_FORBIDDEN' | 'EMERGENCY_HEAD_MISMATCH' | 'EMERGENCY_NONCE_USED' | 'EMERGENCY_EXPIRED'
  | 'EMERGENCY_AUTH_INVALID' | 'EMERGENCY_OPEN_CRITICAL' | 'EMERGENCY_TARGETED_REQUIRED' | 'PUSH_REJECTED';

export interface EmergencyShipPin {
  repo: string; pr: number; head_sha: string; tree_sha: string; base_sha: string; nonce: string;
  issued_at: string; expires_at: string; path_allowlist: string[]; max_lines: number;
  skipped_gates: EmergencySkippedGate[]; allow_skip_targeted_risk: boolean;
  revert_owner: string; revert_sla_min: number; post_merge_audit_required: true; post_merge_audit_sla_min: number;
  owner_user_id: string; auth_channel: typeof EMERGENCY_AUTH_CHANNEL; native_approval_key: string; sha256_digest: string;
}

export interface ReceiptEmergencyShip {
  approval_id: string; repo: string; pr: number; head_sha: string; tree_sha: string; base_sha: string;
  expires_at: string; skipped_gates: EmergencySkippedGate[]; allow_skip_targeted_risk: boolean;
  revert_owner: string; revert_sla_min: number; post_merge_audit_required: true; post_merge_audit_sla_min: number;
  sha256_digest: string;
}

export interface EmergencyShipRow extends ApprovalRow { emergency_ship: EmergencyShipPin }
export type EmergencyOutcome<T> = { ok: true; value: T } | { ok: false; code: EmergencyCode; resultCode: ResultCodeName; message: string };

const OWNER_USER_ID_RE = /^user_[A-Za-z0-9]{16,64}$/;
const APPROVAL_ID_RE = /^a-[0-9a-f]{12}$/;
const SHA40_RE = /^[0-9a-f]{40}$/;
const NONCE_RE = /^[0-9a-f]{32,64}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const NATIVE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{3,127}$/;
const SCOPE_RE = /^emergency_ship ([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+) pr=([1-9]\d*) ([0-9a-f]{40}) ([0-9a-f]{40}) ([0-9a-f]{40})$/;
const ASK_RE = /^emergency_ship ([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9]\d*) at ([0-9a-f]{12}) \[([0-9a-f]{8})\]: (\S(?:.*\S)?)$/;
const AGENT_OR_RELAY_ACTOR_RE = /(?:^gstack\b|\b(?:agent|bot|captain|minder|relay|relayed|telegram|wintermute|subagent|claude|gemini|codex|opus|neon|astra|capy-ai|via)\b|\b[A-Z][A-Z0-9]*-[1-9]\d*\b)/i;
const SPOOFED_WORDS_RE = /^\s*(?:APPROVED\s*:|relayed\s+from|via\s+telegram|via\s+wintermute)/i;
const HOME_PATH_RE = /(?<![\w.~-])(?:\/(?:home|Users)\/[^\s/\\"']+\/|\/root\/|[A-Za-z]:[\\/]Users[\\/])/i;
const CRITICAL_SEV_RE = /^\[?(?:CRITICAL|P0)\]?$/i;

const FORBIDDEN_EXACT = new Set([
  '.github/codeowners', 'codeowners', 'docs/codeowners',
  'lib/emergency-ship.ts', 'lib/ship-policy.ts', 'lib/ship-policy-at.ts', 'lib/ship-policy-review.ts',
  'lib/ship-queue-land-direct.ts', 'lib/ship-queue.ts', 'lib/ship-receipt.ts', 'lib/ship-receipt-depth.ts',
  'lib/approval-record.ts', 'lib/gate-dispositions.ts', 'lib/sealed-guard.ts', 'lib/plan-record.ts',
  'lib/headless-artifacts.ts', 'lib/run-evidence.ts', 'lib/ci-carry.ts', 'lib/squash-message.ts',
  'lib/review-targeted.ts', 'lib/review-risk.ts', 'lib/review-depth.ts', 'lib/branch-review-rounds.ts',
  'lib/branch-review-starts.ts', 'lib/ruled-notes.ts', 'lib/ship-run-record.ts', 'lib/state-root.ts',
  'lib/redact-engine.ts', 'bin/gstack-approvals', 'bin/gstack-ship-receipt', 'bin/gstack-ship-queue',
  'bin/gstack-ci-carry',
]);
const FORBIDDEN_PREFIXES = [
  '.github/workflows/', '.github/actions/', '.github/scripts/', '.gstack/',
  'scripts/ci-tree-reuse', 'scripts/e2e-shard-reuse', 'scripts/ci-reuse', 'crew/lib/ship-queue-',
];
const FORBIDDEN_DIRS = new Set(['.github/workflows', '.github/actions', '.github/scripts', '.gstack']);
const BROAD_WILDCARD_PREFIXES = new Set(['', '.', '.github', '.gstack', 'scripts', 'lib', 'bin', 'crew', 'crew/lib']);

const fail = <T>(code: EmergencyCode, resultCode: ResultCodeName, detail: string): EmergencyOutcome<T> =>
  ({ ok: false, code, resultCode, message: `${code}: ${detail}` });

function gitExec(cwd: string, args: string[]): { ok: boolean; out: string; err: string } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 30_000, maxBuffer: 32 * 1024 * 1024 });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr ?? r.error?.message ?? '').trim() };
}

/** Relocate a StoreLocation from approvals/<branch>.jsonl (and mirror <root>/<slug>/<branch>.jsonl) into isolated emergency-ship-approvals/ subdirectories. */
export function emergencyStoreLocation(loc: StoreLocation): StoreLocation {
  const swapLocal = (f: string) => path.join(path.dirname(path.dirname(f)), 'emergency-ship-approvals', path.basename(f));
  const swapMirror = (f: string) => path.join(path.dirname(f), 'emergency-ship-approvals', path.basename(f));
  return {
    ...loc,
    file: swapLocal(loc.file),
    ...(loc.mirror ? { mirror: swapMirror(loc.mirror) } : {}),
    ...(loc.read_also ? { read_also: loc.read_also.map(swapMirror) } : {}),
  };
}

function normalizeRepoPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\') || trimmed.startsWith('/')) return null;
  const cleaned = trimmed.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  if (!cleaned) return null;
  return cleaned.split('/').some(seg => !seg || seg === '.' || seg === '..') ? null : cleaned;
}

export function isForbiddenEmergencyPath(rawPath: string): boolean {
  const norm = normalizeRepoPath(rawPath);
  if (!norm) return true;
  const lower = norm.toLowerCase();
  return FORBIDDEN_EXACT.has(lower) || FORBIDDEN_DIRS.has(lower) || FORBIDDEN_PREFIXES.some(p => lower.startsWith(p));
}

function allowlistEntryValid(raw: unknown): string | null {
  const norm = normalizeRepoPath(raw);
  if (!norm || norm === '*' || norm === '**' || norm === '**/*' || isForbiddenEmergencyPath(norm)) return null;
  if (norm.includes('*')) {
    const prefix = norm.slice(0, norm.indexOf('*')).replace(/\/+$/, '').toLowerCase();
    if (!prefix || BROAD_WILDCARD_PREFIXES.has(prefix)) return null;
    if (FORBIDDEN_PREFIXES.some(fp => prefix.startsWith(fp.replace(/\/+$/, '')) || fp.startsWith(prefix + '/'))) return null;
    if (!/^[A-Za-z0-9._/-]+\/(?:\*\*|\*(?:\.[A-Za-z0-9._-]+)?)$/.test(norm)) return null;
  }
  return norm;
}

export function validatePathAllowlist(paths: readonly unknown[]): EmergencyOutcome<string[]> {
  const clean: string[] = [];
  for (const p of paths) {
    const valid = allowlistEntryValid(p);
    if (!valid) return fail('EMERGENCY_SCOPE_FORBIDDEN', 'APPROVAL_RECORD_INVALID', `path_allowlist entry ${JSON.stringify(p)} is forbidden, broad, or invalid`);
    clean.push(valid);
  }
  const unique = [...new Set(clean)].sort();
  return unique.length ? { ok: true, value: unique } : fail('EMERGENCY_SCOPE_FORBIDDEN', 'APPROVAL_RECORD_INVALID', 'path_allowlist must name at least one concrete allowed path');
}

function matchesAllowlist(filePath: string, allowlist: readonly string[]): boolean {
  for (const entry of allowlist) {
    if (!entry.includes('*')) { if (filePath === entry) return true; continue; }
    if (entry.endsWith('/**')) { if (filePath.startsWith(entry.slice(0, -3) + '/')) return true; continue; }
    const slash = entry.lastIndexOf('/');
    const dir = entry.slice(0, slash + 1), tail = entry.slice(slash + 1);
    if (!filePath.startsWith(dir)) continue;
    const rest = filePath.slice(dir.length);
    if (!rest.includes('/') && (tail === '*' || (tail.startsWith('*.') && rest.endsWith(tail.slice(1))))) return true;
  }
  return false;
}

export function validateDiffScope(cwd: string, baseSha: string, headSha: string, allowlist: readonly string[], maxLines: number, resultCode: ResultCodeName = 'RECEIPT_INVALID'): EmergencyOutcome<{ files: string[]; totalLines: number }> {
  if (!Number.isInteger(maxLines) || maxLines < 1 || maxLines > MAX_EMERGENCY_LINES) {
    return fail('EMERGENCY_SCOPE_FORBIDDEN', resultCode, `max_lines must be an integer in 1..${MAX_EMERGENCY_LINES}`);
  }
  const raw = spawnSync('git', ['-c', 'core.quotePath=false', 'diff', '--raw', '-z', '--no-renames', baseSha, headSha], { cwd, encoding: 'utf8', timeout: 30_000, maxBuffer: 32 * 1024 * 1024 });
  if (raw.status !== 0) return fail('EMERGENCY_SCOPE_FORBIDDEN', resultCode, 'git diff --raw failed; cannot verify emergency-ship scope');
  const rawTokens = (raw.stdout ?? '').split('\0');
  for (let i = 0; i + 1 < rawTokens.length; i += 2) {
    const [oldMode, newMode] = (rawTokens[i] ?? '').replace(/^:/, '').split(' ');
    const filePath = rawTokens[i + 1] ?? '';
    if (filePath && [oldMode, newMode].some(m => m === '120000' || m === '160000')) {
      return fail('EMERGENCY_SCOPE_FORBIDDEN', resultCode, `symlink or gitlink path ${filePath} is forbidden in emergency-ship`);
    }
  }
  const numstat = spawnSync('git', ['-c', 'core.quotePath=false', 'diff', '--numstat', '-z', '--no-renames', baseSha, headSha], { cwd, encoding: 'utf8', timeout: 30_000, maxBuffer: 32 * 1024 * 1024 });
  if (numstat.status !== 0) return fail('EMERGENCY_SCOPE_FORBIDDEN', resultCode, 'git diff --numstat failed; cannot verify emergency-ship line cap');
  const files: string[] = [];
  let totalLines = 0;
  for (const entry of (numstat.stdout ?? '').split('\0').filter(Boolean)) {
    const [addRaw, delRaw, ...pathParts] = entry.split('\t');
    if (pathParts.length === 0) continue;
    const filePath = pathParts.join('\t');
    const norm = normalizeRepoPath(filePath);
    if (!norm || isForbiddenEmergencyPath(norm)) return fail('EMERGENCY_SCOPE_FORBIDDEN', resultCode, `changed path ${JSON.stringify(filePath)} is on the emergency-ship forbidden denylist`);
    if (!matchesAllowlist(norm, allowlist)) return fail('EMERGENCY_SCOPE_FORBIDDEN', resultCode, `changed path ${norm} is outside the pinned path_allowlist`);
    if (addRaw === '-' || delRaw === '-' || !/^\d+$/.test(addRaw!) || !/^\d+$/.test(delRaw!)) return fail('EMERGENCY_SCOPE_FORBIDDEN', resultCode, `binary file ${norm} cannot be verified against max_lines`);
    totalLines += Number(addRaw) + Number(delRaw);
    files.push(norm);
  }
  if (totalLines > maxLines) return fail('EMERGENCY_SCOPE_FORBIDDEN', resultCode, `diff has ${totalLines} changed lines, exceeding pinned max_lines=${maxLines}`);
  return { ok: true, value: { files: files.sort(), totalLines } };
}

/** Trusted owner_user_id allowlist from <stateRoot>/emergency-ship-owners.json (never env vars; default-OFF). */
export function loadOwnerAllowlist(env: Env = process.env, explicit?: readonly string[]): string[] {
  if (explicit !== undefined) {
    return [...new Set(explicit.filter(id => typeof id === 'string' && OWNER_USER_ID_RE.test(id.trim())).map(id => id.trim()))];
  }
  const file = path.join(resolveStateRoot(env), 'emergency-ship-owners.json');
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) return [];
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { owner_user_ids?: unknown };
    return Array.isArray(parsed?.owner_user_ids)
      ? [...new Set(parsed.owner_user_ids.filter((v): v is string => typeof v === 'string' && OWNER_USER_ID_RE.test(v.trim())).map(v => v.trim()))]
      : [];
  } catch { return []; }
}

interface AuthFieldsInput {
  owner_user_id: string; auth_channel: string; native_approval_key: string; by: string; words: string;
  revert_owner: string; revert_sla_min: number; post_merge_audit_required: boolean; post_merge_audit_sla_min: number;
}

function validateAuthFields(o: AuthFieldsInput, allowlist: readonly string[], resultCode: ResultCodeName): EmergencyOutcome<true> {
  if (o.auth_channel !== EMERGENCY_AUTH_CHANNEL) return fail('EMERGENCY_AUTH_INVALID', resultCode, `auth_channel ${JSON.stringify(o.auth_channel)} rejected; only native ${EMERGENCY_AUTH_CHANNEL} is accepted`);
  if (!NATIVE_KEY_RE.test(o.native_approval_key)) return fail('EMERGENCY_AUTH_INVALID', resultCode, 'native_approval_key must be a valid single-token native approval identifier');
  if (!OWNER_USER_ID_RE.test(o.owner_user_id) || !allowlist.length || !allowlist.includes(o.owner_user_id)) {
    return fail('EMERGENCY_AUTH_INVALID', resultCode, 'owner_user_id is missing or not in the trusted emergency-ship owner allowlist (default-OFF)');
  }
  const by = o.by.trim(), words = o.words.trim(), revertOwner = o.revert_owner.trim();
  if (!by || !ONE_LINE.test(by) || isGstackActor(by) || AGENT_OR_RELAY_ACTOR_RE.test(by) || INTERNAL_ID.test(by) || HOME_PATH_RE.test(by)) {
    return fail('EMERGENCY_AUTH_INVALID', resultCode, 'approver --by must be a direct human owner name (agent, bot, Captain, or relayed actors are rejected)');
  }
  if (!words || !ONE_LINE.test(words) || !/[A-Za-z0-9]/.test(words) || SPOOFED_WORDS_RE.test(words)) {
    return fail('EMERGENCY_AUTH_INVALID', resultCode, 'owner words must be a non-empty alphanumeric single line from a native owner approval');
  }
  if (!revertOwner || revertOwner.length > 120 || !ONE_LINE.test(revertOwner) || isGstackActor(revertOwner) || AGENT_OR_RELAY_ACTOR_RE.test(revertOwner) || INTERNAL_ID.test(revertOwner) || HOME_PATH_RE.test(revertOwner)) {
    return fail('EMERGENCY_AUTH_INVALID', resultCode, 'revert_owner must name a direct human owner (agent, bot, Captain, relayed actors, internal IDs, or local paths are rejected)');
  }
  if (!Number.isInteger(o.revert_sla_min) || o.revert_sla_min < 1 || o.revert_sla_min > MAX_REVERT_SLA_MIN) {
    return fail('EMERGENCY_AUTH_INVALID', resultCode, `revert_sla_min must be an integer in 1..${MAX_REVERT_SLA_MIN}`);
  }
  if (o.post_merge_audit_required !== true || !Number.isInteger(o.post_merge_audit_sla_min) || o.post_merge_audit_sla_min < 1 || o.post_merge_audit_sla_min > MAX_POST_MERGE_AUDIT_SLA_MIN) {
    return fail('EMERGENCY_AUTH_INVALID', resultCode, `post_merge_audit_required must be true with post_merge_audit_sla_min in 1..${MAX_POST_MERGE_AUDIT_SLA_MIN}`);
  }
  for (const [k, v] of [['revert_owner', revertOwner], ['native_approval_key', o.native_approval_key]] as const) {
    const s = scan(v);
    if (s.oversize || s.findings.some(f => f.severity === 'HIGH' || f.severity === 'MEDIUM')) return fail('EMERGENCY_AUTH_INVALID', 'APPROVAL_RECORD_SECRET', `field ${k} triggered secret scanner`);
  }
  return { ok: true, value: true };
}

export function validateSkippedGates(rawGates: readonly unknown[], resultCode: ResultCodeName = 'APPROVAL_RECORD_INVALID'): EmergencyOutcome<EmergencySkippedGate[]> {
  const allowed = new Set<string>(ALLOWED_SKIPPED_GATES);
  const out: EmergencySkippedGate[] = [];
  for (const g of rawGates) {
    if (typeof g !== 'string') return fail('EMERGENCY_SCOPE_FORBIDDEN', resultCode, `gate ${JSON.stringify(g)} must be a string`);
    const clean = g.trim();
    if (!clean) continue;
    if (!allowed.has(clean)) return fail('EMERGENCY_SCOPE_FORBIDDEN', resultCode, `gate ${JSON.stringify(clean)} cannot be skipped (allowed: ${ALLOWED_SKIPPED_GATES.join(', ')})`);
    if (!out.includes(clean as EmergencySkippedGate)) out.push(clean as EmergencySkippedGate);
  }
  return out.length ? { ok: true, value: out } : fail('EMERGENCY_SCOPE_FORBIDDEN', resultCode, 'skipped_gates must list at least one discretionary gate');
}

function canonicalPinFields(pin: Omit<EmergencyShipPin, 'sha256_digest'>): unknown[] {
  return [
    pin.repo, pin.pr, pin.head_sha, pin.tree_sha, pin.base_sha, pin.nonce, pin.issued_at, pin.expires_at,
    pin.path_allowlist, pin.max_lines, pin.skipped_gates, pin.allow_skip_targeted_risk, pin.revert_owner,
    pin.revert_sla_min, pin.post_merge_audit_required, pin.post_merge_audit_sla_min, pin.owner_user_id,
    pin.auth_channel, pin.native_approval_key,
  ];
}

export const emergencyPinTag = (pin: Omit<EmergencyShipPin, 'sha256_digest'>): string =>
  createHash('sha256').update(JSON.stringify(canonicalPinFields(pin))).digest('hex').slice(0, 8);

export function emergencyShipDigest(row: Record<string, unknown>, pin: Omit<EmergencyShipPin, 'sha256_digest'>): string {
  const rowFields = ['schema_version', 'id', 'date', 'ask', 'words', 'by', 'scope', 'pending', 'outcome', 'source', 'branch', 'recorded_at'].map(k => row[k] ?? null);
  return 'sha256:' + createHash('sha256').update(JSON.stringify([rowFields, canonicalPinFields(pin)])).digest('hex');
}

export const emergencyShipRowMeta = (pin: Omit<EmergencyShipPin, 'sha256_digest'>, reason: string) => ({
  scope: `emergency_ship ${pin.repo} pr=${pin.pr} ${pin.head_sha} ${pin.tree_sha} ${pin.base_sha}`,
  ask: `emergency_ship ${pin.repo}#${pin.pr} at ${pin.head_sha.slice(0, 12)} [${emergencyPinTag(pin)}]: ${reason}`,
});

export function toReceiptEmergencyShip(row: EmergencyShipRow): ReceiptEmergencyShip {
  const p = row.emergency_ship;
  return {
    approval_id: row.id, repo: p.repo, pr: p.pr, head_sha: p.head_sha, tree_sha: p.tree_sha, base_sha: p.base_sha,
    expires_at: p.expires_at, skipped_gates: [...p.skipped_gates], allow_skip_targeted_risk: p.allow_skip_targeted_risk,
    revert_owner: p.revert_owner, revert_sla_min: p.revert_sla_min, post_merge_audit_required: true,
    post_merge_audit_sla_min: p.post_merge_audit_sla_min, sha256_digest: p.sha256_digest,
  };
}

export function writerShapedEmergency(row: unknown, branch: string, allowlist: readonly string[]): row is EmergencyShipRow {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
  const r = row as Record<string, any>, p = r.emergency_ship;
  if (!p || typeof p !== 'object' || Array.isArray(p)) return false;
  const str = (v: unknown): v is string => typeof v === 'string' && v.trim() === v && v.length > 0;
  if (r.schema_version !== 1 || !str(r.id) || !APPROVAL_ID_RE.test(r.id) || r.source !== EMERGENCY_SHIP_SOURCE || r.outcome !== 'approved' || r.pending !== 'none' || !str(r.date) || !/^\d{4}-\d{2}-\d{2}$/.test(r.date) || !str(r.recorded_at) || !ISO_TIME_RE.test(r.recorded_at) || r.branch !== branch || !str(r.ask) || !str(r.scope) || !str(r.by) || !str(r.words)) return false;
  if (r.id !== 'a-' + createHash('sha256').update([r.source, r.date, r.ask, r.words, r.by].join('\u0000')).digest('hex').slice(0, 12)) return false;
  if (!str(p.repo) || !REPO_RE.test(p.repo) || !Number.isInteger(p.pr) || p.pr < 1 || !str(p.head_sha) || !SHA40_RE.test(p.head_sha) || !str(p.tree_sha) || !SHA40_RE.test(p.tree_sha) || !str(p.base_sha) || !SHA40_RE.test(p.base_sha) || !str(p.nonce) || !NONCE_RE.test(p.nonce) || !str(p.issued_at) || !ISO_TIME_RE.test(p.issued_at) || !str(p.expires_at) || !ISO_TIME_RE.test(p.expires_at) || !Array.isArray(p.path_allowlist) || !p.path_allowlist.every((v: unknown) => typeof v === 'string') || !Array.isArray(p.skipped_gates) || !p.skipped_gates.every((v: unknown) => typeof v === 'string') || !Number.isInteger(p.max_lines) || p.max_lines < 1 || p.max_lines > MAX_EMERGENCY_LINES || typeof p.allow_skip_targeted_risk !== 'boolean' || !str(p.revert_owner) || !str(p.owner_user_id) || !str(p.native_approval_key) || !str(p.sha256_digest)) return false;
  const scope = SCOPE_RE.exec(r.scope), ask = ASK_RE.exec(r.ask);
  if (!scope || !ask || scope[1] !== p.repo || Number(scope[2]) !== p.pr || scope[3] !== p.head_sha || scope[4] !== p.tree_sha || scope[5] !== p.base_sha || ask[1] !== p.repo || Number(ask[2]) !== p.pr || ask[3] !== p.head_sha.slice(0, 12)) return false;
  const ttlMs = Date.parse(p.expires_at) - Date.parse(p.issued_at);
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > MAX_EMERGENCY_TTL_MS) return false;
  if (!validatePathAllowlist(p.path_allowlist).ok || !validateSkippedGates(p.skipped_gates).ok) return false;
  const auth = validateAuthFields({ owner_user_id: p.owner_user_id, auth_channel: p.auth_channel, native_approval_key: p.native_approval_key, by: r.by, words: r.words, revert_owner: p.revert_owner, revert_sla_min: p.revert_sla_min, post_merge_audit_required: p.post_merge_audit_required, post_merge_audit_sla_min: p.post_merge_audit_sla_min }, allowlist, 'APPROVAL_RECORD_INVALID');
  if (!auth.ok) return false;
  const { sha256_digest, ...withoutDigest } = p;
  if (ask[4] !== emergencyPinTag(withoutDigest)) return false;
  const computed = emergencyShipDigest(r, withoutDigest);
  return sha256_digest === computed && r.digest === computed;
}

function nonceStorageFiles(cwd: string, env: Env, nonce: string, branch?: string): { primary: string; mirror?: string; readAlso: string[] } {
  const loc = locate({ cwd, env, ...(branch ? { branch } : {}) });
  const slug = 'code' in loc ? branchRoundsPath(cwd, env, branch).slug : loc.slug;
  const hash = createHash('sha256').update(nonce).digest('hex');
  const primary = path.join(resolveStateRoot(env), 'projects', slug, 'emergency-ship-nonces', `${hash}.json`);
  const mirror = !('code' in loc) && loc.mirror && !loc.mirror_refused ? path.join(path.dirname(loc.mirror), 'emergency-ship-nonces', `${hash}.json`) : undefined;
  const readAlso = !('code' in loc) && loc.read_also ? loc.read_also.map(f => path.join(path.dirname(f), 'emergency-ship-nonces', `${hash}.json`)) : [];
  return { primary, ...(mirror ? { mirror } : {}), readAlso };
}

export function isNonceConsumed(cwd: string, env: Env, nonce: string, branch?: string): boolean {
  const { primary, mirror, readAlso } = nonceStorageFiles(cwd, env, nonce, branch);
  return fs.existsSync(primary) || (mirror !== undefined && fs.existsSync(mirror)) || readAlso.some(f => fs.existsSync(f));
}

function writeExclusiveFile(file: string, body: string): 'created' | 'exists' | 'error' {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const fd = fs.openSync(file, 'wx', 0o600);
    try { fs.writeSync(fd, body, undefined, 'utf8'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    return 'created';
  } catch (e: any) { return e?.code === 'EEXIST' ? 'exists' : 'error'; }
}

/** Atomically consume a single-use nonce via O_CREAT|O_EXCL across local and mirror; fails closed on mirror errors. */
export function consumeEmergencyNonce(cwd: string, env: Env, approvalId: string, pin: EmergencyShipPin, branch?: string, now: Date = new Date()): EmergencyOutcome<{ file: string; consumed_at: string }> {
  const { primary, mirror, readAlso } = nonceStorageFiles(cwd, env, pin.nonce, branch);
  if ((mirror && fs.existsSync(mirror)) || readAlso.some(f => fs.existsSync(f))) {
    return fail('EMERGENCY_NONCE_USED', 'QUEUE_NOT_READY', `emergency approval ${approvalId} nonce was already consumed in mirror`);
  }
  const consumed_at = now.toISOString();
  const payload = JSON.stringify({ approval_id: approvalId, repo: pin.repo, pr: pin.pr, head_sha: pin.head_sha, tree_sha: pin.tree_sha, base_sha: pin.base_sha, nonce_sha256: createHash('sha256').update(pin.nonce).digest('hex'), consumed_at }) + '\n';
  const primaryRes = writeExclusiveFile(primary, payload);
  if (primaryRes === 'exists') return fail('EMERGENCY_NONCE_USED', 'QUEUE_NOT_READY', `emergency approval ${approvalId} single-use nonce was already consumed`);
  if (primaryRes === 'error') return fail('EMERGENCY_NONCE_USED', 'QUEUE_NOT_READY', `cannot persist single-use nonce consumption at ${primary}`);
  if (mirror) {
    const mirrorRes = writeExclusiveFile(mirror, payload);
    if (mirrorRes === 'exists') return fail('EMERGENCY_NONCE_USED', 'QUEUE_NOT_READY', `emergency approval ${approvalId} single-use nonce was already consumed on mirror`);
    if (mirrorRes === 'error') {
      try { fs.rmSync(primary, { force: true }); } catch {}
      return fail('EMERGENCY_NONCE_USED', 'QUEUE_NOT_READY', `cannot persist single-use nonce consumption to mirror ${mirror}; failing closed`);
    }
  }
  return { ok: true, value: { file: primary, consumed_at } };
}

function auditFiles(cwd: string, env: Env, branch?: string): { primary: string; mirror?: string } {
  const loc = locate({ cwd, env, ...(branch ? { branch } : {}) });
  const slug = 'code' in loc ? branchRoundsPath(cwd, env, branch).slug : loc.slug;
  const primary = path.join(resolveStateRoot(env), 'projects', slug, 'emergency-ship-audit.jsonl');
  const mirror = !('code' in loc) && loc.mirror && !loc.mirror_refused ? path.join(path.dirname(loc.mirror), 'emergency-ship-audit', 'audit.jsonl') : undefined;
  return { primary, ...(mirror ? { mirror } : {}) };
}

function appendNoSymlink(file: string, line: string): string | null {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    try { if (fs.lstatSync(file).isSymbolicLink()) return `refusing symlink audit target ${file}`; } catch {}
    fs.appendFileSync(file, line, { encoding: 'utf8', mode: 0o600 });
    return null;
  } catch (e: any) { return `audit write failed at ${file}: ${e?.message ?? String(e)}`; }
}

export function isEmergencyAuditRecorded(cwd: string, env: Env, event: 'approved' | 'receipt_written' | 'landed', approvalId: string, mergeSha?: string, branch?: string): boolean {
  const { primary, mirror } = auditFiles(cwd, env, branch);
  for (const f of [primary, ...(mirror ? [mirror] : [])]) {
    try {
      for (const l of fs.readFileSync(f, 'utf8').split('\n').filter(Boolean)) {
        const e = JSON.parse(l) as Record<string, unknown>;
        if (e.event === event && e.approval_id === approvalId && (!mergeSha || e.merge_sha === mergeSha)) return true;
      }
    } catch {}
  }
  return false;
}

export function appendEmergencyAudit(cwd: string, env: Env, event: 'approved' | 'receipt_written' | 'landed', block: ReceiptEmergencyShip, extra: { branch?: string; merge_sha?: string; verify_ok?: boolean; now?: Date } = {}): { ok: true } | { ok: false; error: string } {
  const { primary, mirror } = auditFiles(cwd, env, extra.branch);
  const entry = {
    schema_version: 1, event, at: (extra.now ?? new Date()).toISOString(), ...block,
    ...(extra.merge_sha ? { merge_sha: extra.merge_sha } : {}),
    ...(extra.verify_ok !== undefined ? { verify_ok: extra.verify_ok } : {}),
  };
  const line = JSON.stringify(entry) + '\n';
  const pErr = appendNoSymlink(primary, line);
  if (pErr) return { ok: false, error: pErr };
  if (mirror) {
    const mErr = appendNoSymlink(mirror, line);
    if (mErr) return { ok: false, error: mErr };
  }
  return { ok: true };
}

const isCommitAncestor = (cwd: string, ancestor: string, descendant: string) => gitExec(cwd, ['merge-base', '--is-ancestor', ancestor, descendant]).ok;

function readDerivedFindingsFile(filePath: string, commit: string): string[] | null {
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) return null;
    const items: Record<string, any>[] = raw.startsWith('[') ? JSON.parse(raw) : raw.split('\n').filter(Boolean).map(l => JSON.parse(l));
    if (!Array.isArray(items)) return null;
    const out: string[] = [];
    for (const f of items) {
      if (!f || typeof f !== 'object') continue;
      const sev = String(f.severity ?? '').trim();
      const status = String(f.status ?? f.action ?? 'open').toLowerCase();
      if ((CRITICAL_SEV_RE.test(sev) || f.blocking === true) && status !== 'fixed' && status !== 'resolved') {
        out.push(`${String(f.fingerprint ?? f.id ?? 'finding')}@${commit.slice(0, 12)} (${sev || 'blocking'})`);
      }
    }
    return out;
  } catch { return null; }
}

/** Detect any unfixed CRITICAL/P0/blocking finding across review log, B7 derived rows, branch rounds, review loop, and PR-body stop markers. */
export function findOpenCriticalFindings(cwd: string, headSha: string, baseSha: string, env: Env = process.env, opts: { branch?: string; reviewLoopRaw?: Record<string, unknown>; receipt?: ShipReceipt; body?: string } = {}): string[] {
  const open = new Map<string, string>();
  const { reviewLog, file: roundsFile } = branchRoundsPath(cwd, env, opts.branch);
  let verifiedCleanFullAt: string | undefined;
  if (fs.existsSync(reviewLog)) {
    const openByCommit = new Map<string, { commit: string; label: string }>();
    for (const line of fs.readFileSync(reviewLog, 'utf8').split('\n').filter(Boolean)) {
      let row: Record<string, any>;
      try { row = JSON.parse(line); } catch { continue; }
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      const rawCommit = typeof row.commit_full === 'string' ? row.commit_full : typeof row.commit === 'string' ? row.commit : '';
      const resolved = rawCommit ? gitExec(cwd, ['rev-parse', '--verify', '--quiet', `${rawCommit}^{commit}`]) : { ok: false, out: '' };
      if (!resolved.ok || !SHA40_RE.test(resolved.out) || !isCommitAncestor(cwd, resolved.out, headSha)) continue;
      if (resolved.out !== headSha && isCommitAncestor(cwd, resolved.out, baseSha)) continue;
      const commit = resolved.out;
      const findings = Array.isArray(row.findings) ? row.findings : [];
      const rowCrit = typeof row.critical === 'number' ? row.critical : 0;
      const rowBlock = typeof row.blocking_found === 'number' ? row.blocking_found : 0;
      const critGaps = typeof row.critical_gaps === 'number' ? row.critical_gaps : 0;
      const openDerived = Math.max(typeof row.findings_open === 'number' ? row.findings_open : 0, typeof row.unresolved === 'number' ? row.unresolved : 0);
      const isVerifiedCleanFull = row.skill === 'review' && !row.range_base && row.review_binding?.state === 'verified'
        && row.status === 'clean' && rowCrit === 0 && rowBlock === 0 && critGaps === 0 && openDerived === 0
        && Number(row.issues_found ?? 0) === 0 && findings.length === 0 && row.completed === true && row.converged === true;
      if (isVerifiedCleanFull) {
        verifiedCleanFullAt = commit;
        for (const [k, v] of [...openByCommit.entries()]) if (v.commit !== commit && isCommitAncestor(cwd, v.commit, commit)) openByCommit.delete(k);
        continue;
      }
      let listedCrit = 0;
      for (const f of findings) {
        if (!f || typeof f !== 'object') continue;
        const sev = String(f.severity ?? '').trim();
        if (!CRITICAL_SEV_RE.test(sev) && f.blocking !== true) continue;
        listedCrit++;
        const key = String(f.fingerprint ?? f.id ?? `${f.file ?? 'unknown'}:${f.line ?? 0}:${f.title ?? 'critical'}`);
        if (f.action === 'fixed') openByCommit.delete(key);
        else openByCommit.set(key, { commit, label: `${key} (${sev || 'blocking'}, action=${String(f.action ?? 'open')})` });
      }
      const needCrit = Math.max(rowCrit, rowBlock);
      if (needCrit > listedCrit) openByCommit.set(`unlisted-critical@${commit}`, { commit, label: `${needCrit - listedCrit} unlisted CRITICAL/blocking finding(s) at ${commit.slice(0, 12)}` });
      if (critGaps > 0) openByCommit.set(`derived-gaps@${commit}`, { commit, label: `${critGaps} derived critical_gaps at ${commit.slice(0, 12)}` });
      if (row.status === 'issues_open' || openDerived > 0) {
        const fromFile = typeof row.findings_file === 'string' ? readDerivedFindingsFile(row.findings_file, commit) : null;
        if (fromFile === null) openByCommit.set(`derived-open@${commit}`, { commit, label: `${openDerived || 1} unresolved derived finding(s) at ${commit.slice(0, 12)}` });
        else for (const lbl of fromFile) openByCommit.set(`derived:${lbl}`, { commit, label: lbl });
      }
      if (typeof row.findings === 'number' && row.findings > Number(row.findings_fixed ?? 0)) {
        openByCommit.set(`numeric-findings@${commit}`, { commit, label: `${row.findings - Number(row.findings_fixed ?? 0)} open ${String(row.skill ?? 'review')} finding(s) at ${commit.slice(0, 12)}` });
      }
    }
    for (const [k, v] of openByCommit) open.set(k, v.label);
  }
  if (fs.existsSync(roundsFile)) {
    try {
      const ledger = JSON.parse(fs.readFileSync(roundsFile, 'utf8')) as { stops?: Array<{ head?: string; blocking_found?: number; reason?: string }> };
      for (const s of Array.isArray(ledger?.stops) ? ledger.stops : []) {
        if (typeof s?.head === 'string' && SHA40_RE.test(s.head) && Number(s.blocking_found ?? 0) > 0 && isCommitAncestor(cwd, s.head, headSha) && (!verifiedCleanFullAt || !isCommitAncestor(cwd, s.head, verifiedCleanFullAt) || s.head === verifiedCleanFullAt)) {
          open.set(`rounds-stop:${s.head}`, `unresolved stop with ${s.blocking_found} blocker(s) at ${s.head.slice(0, 12)}`);
        }
      }
    } catch {}
  }
  if (opts.body) {
    for (const run of receiptRuns(opts.body)) {
      const stopBlock = Math.max(Number(run.review_loop?.blocking_found ?? 0), Number((run as unknown as Record<string, unknown>).blocking_found ?? 0));
      if (run.mark !== 'stop' || stopBlock <= 0) continue;
      const h = typeof run.head === 'string' ? run.head.toLowerCase() : '';
      if (!SHA40_RE.test(h)) continue;
      const clearedByClean = verifiedCleanFullAt && h !== verifiedCleanFullAt && isCommitAncestor(cwd, h, verifiedCleanFullAt);
      if (!clearedByClean && (h === headSha || (isCommitAncestor(cwd, h, headSha) && !isCommitAncestor(cwd, h, baseSha)))) {
        open.set(`body-stop:${h}`, `PR body gstack-receipt-runs stop records ${stopBlock} unresolved blocker(s) at ${h.slice(0, 12)}`);
      }
    }
  }
  const loop = opts.reviewLoopRaw;
  if (loop) {
    for (const item of Array.isArray(loop.open) ? loop.open : []) {
      const id = typeof item === 'string' ? item : String((item as Record<string, unknown>)?.id ?? 'open-blocker');
      open.set(`loop:${id}`, `open review-loop blocker ${id}`);
    }
    if (typeof loop.unrecorded === 'number' && loop.unrecorded > 0) open.set('loop:unrecorded', `${loop.unrecorded} unrecorded review-loop blocker(s)`);
  }
  if (opts.receipt?.review_loop && typeof opts.receipt.review_loop.unrecorded === 'number' && opts.receipt.review_loop.unrecorded > 0) {
    open.set('receipt:unrecorded', `${opts.receipt.review_loop.unrecorded} unrecorded blocker(s) in receipt review_loop`);
  }
  return [...open.values()];
}

export interface RecordEmergencyInput {
  repo: string; pr: number; head_sha: string; tree_sha?: string; base_sha: string; path_allowlist: string[]; max_lines: number;
  skipped_gates: string[]; allow_skip_targeted_risk: boolean; revert_owner: string; revert_sla_min: number;
  post_merge_audit_sla_min?: number; ttl_min?: number; expires_at?: string; nonce?: string;
  owner_user_id: string; auth_channel: string; native_approval_key: string; reason: string; words: string; by: string; date?: string;
}

function resolveExpiry(input: Pick<RecordEmergencyInput, 'expires_at' | 'ttl_min'>, now: Date): EmergencyOutcome<string> {
  let expiresAt: string;
  if (input.expires_at) {
    if (!ISO_TIME_RE.test(input.expires_at)) return fail('EMERGENCY_EXPIRED', 'APPROVAL_RECORD_INVALID', '--expires-at must be an ISO-8601 UTC timestamp');
    expiresAt = input.expires_at;
  } else {
    const ttlMin = input.ttl_min ?? MAX_EMERGENCY_TTL_MIN;
    if (!Number.isInteger(ttlMin) || ttlMin < 1 || ttlMin > MAX_EMERGENCY_TTL_MIN) return fail('EMERGENCY_EXPIRED', 'APPROVAL_RECORD_INVALID', `--ttl-min must be an integer in 1..${MAX_EMERGENCY_TTL_MIN} (<= 30m)`);
    expiresAt = new Date(now.getTime() + ttlMin * 60 * 1000).toISOString();
  }
  const ttlMs = Date.parse(expiresAt) - now.getTime();
  return Number.isFinite(ttlMs) && ttlMs > 0 && ttlMs <= MAX_EMERGENCY_TTL_MS
    ? { ok: true, value: expiresAt }
    : fail('EMERGENCY_EXPIRED', 'APPROVAL_RECORD_INVALID', `expires_at must be in the future and <= ${MAX_EMERGENCY_TTL_MIN}m from now`);
}

function resolvePinCommits(cwd: string, headSha: string, baseSha: string, treeSha?: string): EmergencyOutcome<{ head: string; base: string; tree: string }> {
  const headIn = headSha.trim().toLowerCase(), baseIn = baseSha.trim().toLowerCase(), treeIn = (treeSha ?? '').trim().toLowerCase();
  if (!SHA40_RE.test(headIn) || !SHA40_RE.test(baseIn) || !SHA40_RE.test(treeIn)) return fail('EMERGENCY_HEAD_MISMATCH', 'APPROVAL_RECORD_INVALID', '--head, --base, and --tree must be explicit 40-hex SHAs (symbolic refs or omitted --tree are rejected)');
  if (headIn === baseIn) return fail('EMERGENCY_HEAD_MISMATCH', 'APPROVAL_RECORD_INVALID', '--head and --base must differ (empty diff cannot use emergency-ship)');
  const headRes = gitExec(cwd, ['rev-parse', '--verify', '--quiet', `${headIn}^{commit}`]);
  const baseRes = gitExec(cwd, ['rev-parse', '--verify', '--quiet', `${baseIn}^{commit}`]);
  if (!headRes.ok || headRes.out !== headIn || !baseRes.ok || baseRes.out !== baseIn) return fail('EMERGENCY_HEAD_MISMATCH', 'APPROVAL_RECORD_INVALID', '--head and --base must resolve to commits in this repository');
  const actualTree = gitExec(cwd, ['rev-parse', '--verify', '--quiet', `${headRes.out}^{tree}`]);
  if (!actualTree.ok || actualTree.out !== treeIn) return fail('EMERGENCY_HEAD_MISMATCH', 'APPROVAL_RECORD_INVALID', `--tree ${treeIn.slice(0, 12)} does not match head^{tree} ${(actualTree.out || 'unreadable').slice(0, 12)}`);
  if (!isCommitAncestor(cwd, baseRes.out, headRes.out)) return fail('EMERGENCY_HEAD_MISMATCH', 'APPROVAL_RECORD_INVALID', `--base ${baseRes.out.slice(0, 12)} is not an ancestor of --head ${headRes.out.slice(0, 12)}`);
  return { ok: true, value: { head: headRes.out, base: baseRes.out, tree: actualTree.out } };
}

export function recordEmergencyApproval(cwd: string, loc: StoreLocation, input: RecordEmergencyInput, opts: { env?: Env; now?: Date; ownerAllowlist?: readonly string[] } = {}): EmergencyOutcome<{ row: EmergencyShipRow; skipped: number; file: string; mirrorError?: RecordError }> {
  const env = opts.env ?? process.env, now = opts.now ?? new Date(), allowlist = loadOwnerAllowlist(env, opts.ownerAllowlist);
  const auditSla = input.post_merge_audit_sla_min ?? MAX_POST_MERGE_AUDIT_SLA_MIN;
  const auth = validateAuthFields({ owner_user_id: input.owner_user_id, auth_channel: input.auth_channel, native_approval_key: input.native_approval_key, by: input.by, words: input.words, revert_owner: input.revert_owner, revert_sla_min: input.revert_sla_min, post_merge_audit_required: true, post_merge_audit_sla_min: auditSla }, allowlist, 'APPROVAL_RECORD_INVALID');
  if (!auth.ok) return auth;
  const repo = input.repo.trim();
  if (!REPO_RE.test(repo) || !Number.isInteger(input.pr) || input.pr < 1) return fail('EMERGENCY_HEAD_MISMATCH', 'APPROVAL_RECORD_INVALID', 'valid --repo <owner/repo> and positive integer --pr are required');
  const commits = resolvePinCommits(cwd, input.head_sha, input.base_sha, input.tree_sha);
  if (!commits.ok) return commits;
  const allowPaths = validatePathAllowlist(input.path_allowlist);
  if (!allowPaths.ok) return allowPaths;
  const gates = validateSkippedGates(input.skipped_gates, 'APPROVAL_RECORD_INVALID');
  if (!gates.ok) return gates;
  const scopeCheck = validateDiffScope(cwd, commits.value.base, commits.value.head, allowPaths.value, input.max_lines, 'APPROVAL_RECORD_INVALID');
  if (!scopeCheck.ok) return scopeCheck;
  const expiry = resolveExpiry(input, now);
  if (!expiry.ok) return expiry;
  const nonce = (input.nonce?.trim() || randomBytes(16).toString('hex')).toLowerCase();
  if (!NONCE_RE.test(nonce)) return fail('EMERGENCY_NONCE_USED', 'APPROVAL_RECORD_INVALID', '--nonce must be 32..64 lowercase hex characters');
  if (isNonceConsumed(cwd, env, nonce, loc.branch)) return fail('EMERGENCY_NONCE_USED', 'APPROVAL_RECORD_INVALID', 'nonce has already been consumed; mint a fresh approval with a new nonce');
  const reason = input.reason.trim();
  if (!reason || !ONE_LINE.test(reason)) return fail('EMERGENCY_AUTH_INVALID', 'APPROVAL_RECORD_INVALID', '--reason must be a non-empty single line');
  const openCriticals = findOpenCriticalFindings(cwd, commits.value.head, commits.value.base, env, { branch: loc.branch });
  if (openCriticals.length) return fail('EMERGENCY_OPEN_CRITICAL', 'APPROVAL_RECORD_INVALID', `open known CRITICAL finding(s) block emergency-ship: ${openCriticals.slice(0, 5).join('; ')}`);
  const pinBody: Omit<EmergencyShipPin, 'sha256_digest'> = {
    repo, pr: input.pr, head_sha: commits.value.head, tree_sha: commits.value.tree, base_sha: commits.value.base,
    nonce, issued_at: now.toISOString(), expires_at: expiry.value, path_allowlist: allowPaths.value, max_lines: input.max_lines,
    skipped_gates: gates.value, allow_skip_targeted_risk: input.allow_skip_targeted_risk, revert_owner: input.revert_owner.trim(),
    revert_sla_min: input.revert_sla_min, post_merge_audit_required: true, post_merge_audit_sla_min: auditSla,
    owner_user_id: input.owner_user_id.trim(), auth_channel: EMERGENCY_AUTH_CHANNEL, native_approval_key: input.native_approval_key.trim(),
  };
  const built = buildRow({ ...emergencyShipRowMeta(pinBody, reason), words: input.words.trim(), by: input.by.trim(), date: input.date, source: EMERGENCY_SHIP_SOURCE }, loc.branch, now);
  if ('code' in built) return fail('EMERGENCY_AUTH_INVALID', built.code, built.message);
  const digest = emergencyShipDigest(built as unknown as Record<string, unknown>, pinBody);
  const signed: EmergencyShipRow = { ...built, digest, emergency_ship: { ...pinBody, sha256_digest: digest } };
  if (!writerShapedEmergency(signed, loc.branch, allowlist)) return fail('EMERGENCY_AUTH_INVALID', 'APPROVAL_RECORD_INVALID', 'constructed emergency-ship row failed canonical shape validation');
  const emLoc = emergencyStoreLocation(loc);
  const locked = withGateLock(cwd, (): EmergencyOutcome<{ row: EmergencyShipRow; skipped: number; file: string; mirrorError?: RecordError }> => {
    const openRuns = openShipRunsOn(cwd, loc.branch);
    if (openRuns.length) return fail('EMERGENCY_AUTH_INVALID', 'APPROVAL_RECORD_INVALID', `/gstack-ship run is open on branch ${loc.branch} (${openRuns.map(o => o.text).join('; ')}); emergency-ship approvals must be recorded from the owner session`);
    if (readRecord(emLoc).rows.some(r => (r as Partial<EmergencyShipRow>).emergency_ship?.nonce === nonce && r.id !== signed.id)) return fail('EMERGENCY_NONCE_USED', 'APPROVAL_RECORD_INVALID', 'nonce already exists on another emergency-ship approval row');
    const appended = appendRows(emLoc, [signed]);
    if ('code' in appended) return fail('EMERGENCY_AUTH_INVALID', appended.code, appended.message);
    const audited = appendEmergencyAudit(cwd, env, 'approved', toReceiptEmergencyShip(signed), { branch: loc.branch, now });
    if (!audited.ok) return fail('EMERGENCY_AUTH_INVALID', 'APPROVAL_RECORD_WRITE_FAILED', audited.error);
    return { ok: true, value: { row: signed, skipped: appended.skipped, file: emLoc.file, ...(appended.mirrorError ? { mirrorError: appended.mirrorError } : {}) } };
  });
  return 'ok' in locked ? locked : fail('EMERGENCY_AUTH_INVALID', locked.code, locked.message);
}

export function resolveHostedRepo(cwd: string, gh?: (args: string[]) => { ok: boolean; out: string; err?: string }): string | undefined {
  const origin = gitExec(cwd, ['remote', 'get-url', 'origin']);
  if (origin.ok) {
    const m = /^(?:(?:https?|ssh):\/\/(?:[^@/\s]+@)?[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?::\d+)?\/|git@[A-Za-z0-9.-]+\.[A-Za-z]{2,}:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/*$/.exec(origin.out);
    if (m && REPO_RE.test(m[1]!)) return m[1]!;
  }
  if (gh) {
    const v = gh(['repo', 'view', '--json', 'nameWithOwner']);
    if (v.ok) {
      try {
        const parsed = JSON.parse(v.out) as { nameWithOwner?: unknown };
        if (typeof parsed?.nameWithOwner === 'string' && REPO_RE.test(parsed.nameWithOwner.trim())) return parsed.nameWithOwner.trim();
      } catch {}
    }
  }
  return undefined;
}

export function receiptEmergencyShip(receipt: ShipReceipt | undefined): ReceiptEmergencyShip | undefined {
  const raw = (receipt as (ShipReceipt & { emergency_ship?: unknown }) | undefined)?.emergency_ship;
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as ReceiptEmergencyShip) : undefined;
}

export const receiptHasEmergencyShip = (receipt: ShipReceipt | undefined): boolean => receiptEmergencyShip(receipt) !== undefined;
export const emergencyApprovals = (rows: readonly ApprovalRow[], branch: string, allowlist: readonly string[]): EmergencyShipRow[] =>
  rows.filter((r): r is EmergencyShipRow => writerShapedEmergency(r, branch, allowlist));

export function activeEmergencyApprovals(cwd: string, env: Env, loc: StoreLocation, allowlist: readonly string[], now: Date = new Date()): EmergencyShipRow[] {
  const rows = readRecord(emergencyStoreLocation(loc)).rows;
  return emergencyApprovals(rows, loc.branch, allowlist).filter(
    r => now.getTime() < Date.parse(r.emergency_ship.expires_at) && !isNonceConsumed(cwd, env, r.emergency_ship.nonce, loc.branch),
  );
}

export interface VerifyEmergencyOptions {
  cwd: string; approvalId: string; pr: string | number; head: string; baseRef: string; branch?: string; repo?: string;
  receipt?: ShipReceipt; body?: string; reviewLoopRaw?: Record<string, unknown>; requiredTargeted?: readonly TargetedClass[];
  hasValidTargeted?: boolean; env?: Env; now?: Date; ownerAllowlist?: readonly string[]; resultCode?: ResultCodeName;
}

function verifyPinnedGitState(o: VerifyEmergencyOptions, pin: EmergencyShipPin, rc: ResultCodeName): EmergencyOutcome<true> {
  const prNum = typeof o.pr === 'number' ? o.pr : Number(o.pr);
  if (!Number.isInteger(prNum) || prNum !== pin.pr) return fail('EMERGENCY_HEAD_MISMATCH', rc, `approval ${o.approvalId} pins PR #${pin.pr}, not #${o.pr}`);
  const hosted = resolveHostedRepo(o.cwd);
  const effectiveRepo = hosted ?? o.repo?.trim();
  if (!effectiveRepo) return fail('EMERGENCY_HEAD_MISMATCH', rc, `cannot resolve repository identity to verify pinned repo ${pin.repo}`);
  if (effectiveRepo.toLowerCase() !== pin.repo.toLowerCase() || (o.repo && o.repo.trim().toLowerCase() !== pin.repo.toLowerCase())) {
    return fail('EMERGENCY_HEAD_MISMATCH', rc, `approval ${o.approvalId} pins repo ${pin.repo}, not ${o.repo ?? effectiveRepo}`);
  }
  const headLower = o.head.trim().toLowerCase();
  if (headLower !== pin.head_sha) return fail('EMERGENCY_HEAD_MISMATCH', rc, `approval ${o.approvalId} pins head ${pin.head_sha.slice(0, 12)}, not ${headLower.slice(0, 12)}`);
  const headTree = gitExec(o.cwd, ['rev-parse', '--verify', '--quiet', `${headLower}^{tree}`]);
  if (!headTree.ok || headTree.out !== pin.tree_sha) return fail('EMERGENCY_HEAD_MISMATCH', rc, `head tree ${(headTree.out || 'unreadable').slice(0, 12)} does not match pinned tree ${pin.tree_sha.slice(0, 12)}`);
  const ref = /^origin\//.test(o.baseRef) ? `refs/remotes/${o.baseRef}` : o.baseRef;
  const baseTip = gitExec(o.cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (!baseTip.ok || baseTip.out !== pin.base_sha) return fail('EMERGENCY_HEAD_MISMATCH', rc, `base ${o.baseRef} is at ${(baseTip.out || 'unreadable').slice(0, 12)}, not pinned base_sha ${pin.base_sha.slice(0, 12)}`);
  const mb = gitExec(o.cwd, ['merge-base', baseTip.out, headLower]);
  if (!mb.ok || mb.out !== pin.base_sha) return fail('EMERGENCY_HEAD_MISMATCH', rc, `merge-base ${(mb.out || 'unreadable').slice(0, 12)} drifted from pinned base_sha ${pin.base_sha.slice(0, 12)}`);
  return { ok: true, value: true };
}

export function verifyEmergencyApproval(o: VerifyEmergencyOptions): EmergencyOutcome<{ row: EmergencyShipRow; pin: EmergencyShipPin; receiptBlock: ReceiptEmergencyShip }> {
  const rc: ResultCodeName = o.resultCode ?? 'QUEUE_RECEIPT_EXCEPTION_INVALID', env = o.env ?? process.env, now = o.now ?? new Date();
  if (!APPROVAL_ID_RE.test(o.approvalId)) return fail('EMERGENCY_AUTH_INVALID', rc, `invalid emergency approval id ${JSON.stringify(o.approvalId)}`);
  const allowlist = loadOwnerAllowlist(env, o.ownerAllowlist);
  if (!allowlist.length) return fail('EMERGENCY_AUTH_INVALID', rc, 'no trusted owner_user_id allowlist configured (emergency-ship is default-OFF)');
  const loc = locate({ cwd: o.cwd, env, ...(o.branch ? { branch: o.branch } : {}) });
  if ('code' in loc) return fail('EMERGENCY_AUTH_INVALID', rc, `cannot locate approval store: ${loc.message}`);
  const found = readRecord(emergencyStoreLocation(loc)).rows.find(r => r.id === o.approvalId);
  if (!found || !writerShapedEmergency(found, loc.branch, allowlist)) return fail('EMERGENCY_AUTH_INVALID', rc, `no verified native owner emergency-ship approval ${o.approvalId} in store for branch ${loc.branch}`);
  const pin = found.emergency_ship;
  if (isNonceConsumed(o.cwd, env, pin.nonce, loc.branch)) return fail('EMERGENCY_NONCE_USED', rc, `emergency approval ${o.approvalId} single-use nonce was already consumed`);
  const expMs = Date.parse(pin.expires_at), issMs = Date.parse(pin.issued_at);
  if (!Number.isFinite(expMs) || !Number.isFinite(issMs) || expMs - issMs > MAX_EMERGENCY_TTL_MS || now.getTime() >= expMs) return fail('EMERGENCY_EXPIRED', rc, `emergency approval ${o.approvalId} expired at ${pin.expires_at}`);
  const pinned = verifyPinnedGitState(o, pin, rc);
  if (!pinned.ok) return pinned;
  const expectedBlock = toReceiptEmergencyShip(found);
  if (o.receipt) {
    const recBlock = receiptEmergencyShip(o.receipt);
    if (!recBlock) return fail('EMERGENCY_AUTH_INVALID', rc, `PR receipt carries no emergency_ship block matching ${o.approvalId}`);
    if (o.receipt.head_tree && o.receipt.head_tree.toLowerCase() !== pin.tree_sha) return fail('EMERGENCY_HEAD_MISMATCH', rc, 'receipt head_tree does not match pinned tree_sha');
    if (JSON.stringify(recBlock) !== JSON.stringify(expectedBlock)) return fail('EMERGENCY_AUTH_INVALID', rc, `PR receipt emergency_ship block differs from verified approval store row ${o.approvalId}`);
  }
  const scopeCheck = validateDiffScope(o.cwd, pin.base_sha, pin.head_sha, pin.path_allowlist, pin.max_lines, rc);
  if (!scopeCheck.ok) return scopeCheck;
  const openCriticals = findOpenCriticalFindings(o.cwd, pin.head_sha, pin.base_sha, env, { branch: loc.branch, reviewLoopRaw: o.reviewLoopRaw, receipt: o.receipt, body: o.body });
  if (openCriticals.length) return fail('EMERGENCY_OPEN_CRITICAL', rc, `open known CRITICAL finding(s) block emergency-ship: ${openCriticals.slice(0, 5).join('; ')}`);
  const reqTargeted = o.requiredTargeted ?? [];
  if (reqTargeted.length > 0 && !o.hasValidTargeted) {
    const canSkipRisk = pin.skipped_gates.includes('targeted') && pin.allow_skip_targeted_risk === true && pin.post_merge_audit_required === true && pin.post_merge_audit_sla_min <= MAX_POST_MERGE_AUDIT_SLA_MIN && pin.revert_sla_min <= MAX_REVERT_SLA_MIN && pin.revert_owner.length > 0;
    if (!canSkipRisk) return fail('EMERGENCY_TARGETED_REQUIRED', rc, `targeted review on ${reqTargeted.join(',')} is mandatory and cannot be skipped without explicit --allow-skip-targeted-risk paired with <=60m async post-merge audit and named revert_owner/<=30m revert_sla_min`);
  }
  return { ok: true, value: { row: found, pin, receiptBlock: expectedBlock } };
}

export function assertSafeEmergencyMergeArgs(args: readonly string[], pr: string, pin: string): EmergencyOutcome<true> {
  for (const a of args.map(x => x.toLowerCase())) {
    if (a === '--admin' || a.startsWith('--admin=') || a === '--auto' || a.startsWith('--auto=') || a === '--force' || a === '-f' || a.startsWith('--force-')) {
      return fail('EMERGENCY_SCOPE_FORBIDDEN', 'QUEUE_NOT_READY', `forbidden merge flag ${JSON.stringify(a)} is banned in emergency-ship`);
    }
  }
  if (!args.includes('--squash')) return fail('EMERGENCY_SCOPE_FORBIDDEN', 'QUEUE_NOT_READY', 'emergency-ship merges exclusively via --squash --match-head-commit');
  const idx = args.indexOf('--match-head-commit');
  if (idx < 0 || args[idx + 1] !== pin || args[0] !== 'pr' || args[1] !== 'merge' || args[2] !== pr) {
    return fail('EMERGENCY_HEAD_MISMATCH', 'QUEUE_NOT_READY', `merge argv must target pr #${pr} with exact --match-head-commit ${pin}`);
  }
  return { ok: true, value: true };
}

export function validateEmergencyPushArgs(args: readonly string[]): EmergencyOutcome<true> {
  for (const a of args) {
    const low = a.toLowerCase();
    if (
      low === '--force' || low === '-f' || low.startsWith('--force=') || low === '--force-with-lease' || low.startsWith('--force-with-lease=')
      || low === '--force-if-includes' || low === '--mirror' || low === '--delete' || low === '-d' || low === '--prune'
      || /^-[a-z]*[fd][a-z]*$/.test(low) || /^\+/.test(a)
    ) {
      return fail('PUSH_REJECTED', 'PUSH_REJECTED', `force or destructive push flag/refspec ${JSON.stringify(a)} is forbidden`);
    }
  }
  return { ok: true, value: true };
}

export function emergencySafePush(cwd: string, remote: string, branch: string): EmergencyOutcome<string> {
  if (!remote || remote.startsWith('-') || !branch || branch.startsWith('-') || branch.startsWith('+')) {
    return fail('PUSH_REJECTED', 'PUSH_REJECTED', 'remote and branch must be plain names (never option flags or + refspecs)');
  }
  const args = ['push', '-u', '--', remote, branch];
  const checked = validateEmergencyPushArgs(args);
  if (!checked.ok) return checked;
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 60_000 });
  if (r.status !== 0) return fail('PUSH_REJECTED', 'PUSH_REJECTED', `non-fast-forward or remote push rejected (never force-push): ${(r.stderr ?? r.error?.message ?? 'push rejected').trim().slice(0, 200)}`);
  return { ok: true, value: (r.stdout ?? '').trim() };
}

export const formatEmergencyShipLine = (block: ReceiptEmergencyShip, verb = 'verified'): string =>
  `EMERGENCY_SHIP: ${verb} approval=${block.approval_id} pr=#${block.pr} head=${block.head_sha.slice(0, 12)} skipped=${block.skipped_gates.join(',')} revert_owner=${block.revert_owner} revert_sla_min=${block.revert_sla_min} post_merge_audit_required=${block.post_merge_audit_required} post_merge_audit_sla_min=${block.post_merge_audit_sla_min}`;
