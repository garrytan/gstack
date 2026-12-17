/**
 * Opt-in, default-OFF owner emergency-ship approvals (lander local-only store),
 * verification, atomic single-use nonces, and mirrored append-only audit logs.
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
import { classifyFindingOpenState, isValidSkippedVoiceRow, resolveAuthoritativeRowFindings, resolveFindingBlockingAndSeverity } from './review-convergence-approvals';
import { isHardPermanentStopLock, isPermanentConvergenceStop } from './review-convergence-types';
import { isGatePath } from './review-depth';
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
const ASK_RE = /^emergency_ship ([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9]\d*) at g([0-9a-f]{12}) \[([0-9a-f]{8})\]: (\S(?:.*\S)?)$/;
const AGENT_OR_RELAY_ACTOR_RE = /(?:^gstack\b|\b(?:agent|bot|captain|minder|relay|relayed|telegram|wintermute|subagent|claude|gemini|codex|opus|neon|astra|capy-ai|via)\b|\b[A-Z][A-Z0-9]*-[1-9]\d*\b)/i;
const SPOOFED_WORDS_RE = /^\s*(?:APPROVED\s*:|relayed\s+from|via\s+telegram|via\s+wintermute)/i;
const HOME_PATH_RE = /(?<![\w.~-])(?:\/(?:home|Users)\/[^\s/\\"']+\/|\/root\/|[A-Za-z]:[\\/]Users[\\/])/i;
const CRITICAL_SEV_RE = /^\[?(?:CRITICAL|P0)\]?$/i;

const FORBIDDEN_EXACT = new Set([
  '.github/codeowners', 'codeowners', 'docs/codeowners', 'package.json', 'bun.lock', 'bun.lockb',
  'lib/emergency-ship.ts', 'lib/approval-record.ts', 'lib/approval-citations.ts', 'lib/approval-classes.ts',
  'lib/agent-notes.ts', 'lib/autoplan-checkpoint.ts', 'lib/bun-isolation.ts', 'lib/docs-audit-read.ts',
  'lib/gate-dispositions.ts', 'lib/sealed-guard.ts', 'lib/security-findings.ts', 'lib/script-invocation.ts',
  'lib/plan-record.ts', 'lib/headless-artifacts.ts', 'lib/run-evidence.ts', 'lib/run-manifest.ts',
  'lib/outside-voice-record.ts', 'lib/release-stamp.ts', 'lib/restamp.ts', 'lib/test-lane-exception.ts',
  'lib/ci-carry.ts', 'lib/squash-message.ts', 'lib/branch-review-rounds.ts', 'lib/branch-review-starts.ts',
  'lib/pr-receipt-footer.ts', 'lib/pr-review-history.ts', 'lib/no-stop.ts', 'lib/breaker.ts', 'lib/ruled-notes.ts',
  'lib/ship-run-record.ts', 'lib/ship-patch.ts', 'lib/land-docs-only.ts', 'lib/state-root.ts', 'lib/spawn-sync.ts',
  'lib/bin-context.ts', 'lib/gh-poll.ts', 'lib/vorflux-guard.ts', 'lib/result-codes.ts',
  'bin/gstack-approvals', 'bin/gstack-ship-receipt', 'bin/gstack-ship-queue', 'bin/gstack-ship-policy',
  'bin/gstack-ship-release', 'bin/gstack-ship-run', 'bin/gstack-diff-scope', 'bin/gstack-redact',
  'bin/gstack-redact-prepush', 'bin/gstack-ci-carry', 'bin/gstack-no-stop', 'bin/gstack-merge-queue',
]);
const FORBIDDEN_PREFIXES = [
  '.github/workflows/', '.github/actions/', '.github/scripts/', '.github/docker/', '.gstack/',
  'lib/pregate/', 'lib/gate-diff/', 'lib/merge-queue/', 'lib/merge-train/', 'lib/review-', 'lib/result-codes-',
  'lib/ship-policy', 'lib/ship-queue', 'lib/ship-receipt', 'lib/land-merged-', 'lib/redact-',
  'scripts/ci-', 'scripts/e2e-shard-reuse', 'scripts/test-free-shards', 'crew/lib/ship-',
  'bin/gstack-pregate', 'bin/gstack-gate', 'bin/gstack-ci-gate', 'bin/gstack-verify-gate',
  'bin/gstack-review-', 'bin/gstack-state-root', 'bin/gstack-paths',
];
const FORBIDDEN_DIRS = new Set(['.github/workflows', '.github/actions', '.github/scripts', '.github/docker', '.gstack', 'lib/pregate', 'lib/gate-diff']);
const BROAD_WILDCARD_PREFIXES = new Set(['', '.', '.github', '.gstack', 'scripts', 'lib', 'bin', 'crew', 'crew/lib']);

const fail = <T>(code: EmergencyCode, resultCode: ResultCodeName, detail: string): EmergencyOutcome<T> =>
  ({ ok: false, code, resultCode, message: `${code}: ${detail}` });

function gitExec(cwd: string, args: string[]): { ok: boolean; out: string; err: string } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 30_000, maxBuffer: 32 * 1024 * 1024 });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr ?? r.error?.message ?? '').trim() };
}

/** Relocate a StoreLocation into the lander's local-only emergency-ship-approvals/ store (never trusting shared Drive mirrors for emergency approvals). */
export function emergencyStoreLocation(loc: StoreLocation): StoreLocation {
  const { mirror: _m, mirror_source: _ms, read_also: _ra, ...localOnly } = loc;
  return { ...localOnly, file: path.join(path.dirname(path.dirname(loc.file)), 'emergency-ship-approvals', path.basename(loc.file)) };
}

function normalizeRepoPath(raw: unknown, allowTrim = false): string | null {
  if (typeof raw !== 'string') return null;
  const val = allowTrim ? raw.trim() : raw;
  if (!val || (!allowTrim && val !== val.trim()) || val.includes('\0') || val.includes('\\') || val.startsWith('/')) return null;
  const cleaned = val.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  if (!cleaned) return null;
  return cleaned.split('/').some(seg => !seg || seg === '.' || seg === '..') ? null : cleaned;
}

export function isForbiddenEmergencyPath(rawPath: string): boolean {
  const norm = normalizeRepoPath(rawPath, false);
  if (!norm) return true;
  const lower = norm.toLowerCase();
  return isGatePath(norm) || isGatePath(lower) || /(^|\/)\.github\/workflows(\/|$)/i.test(lower) || FORBIDDEN_EXACT.has(lower) || FORBIDDEN_DIRS.has(lower) || FORBIDDEN_PREFIXES.some(p => lower.startsWith(p));
}

function allowlistEntryValid(raw: unknown): string | null {
  const norm = normalizeRepoPath(raw, true);
  if (!norm || norm === '*' || norm === '**' || norm === '**/*' || isForbiddenEmergencyPath(norm)) return null;
  if (norm.includes('*')) {
    const rawPrefix = norm.slice(0, norm.indexOf('*')).replace(/\/+$/, '');
    const prefix = rawPrefix.toLowerCase();
    if (!prefix || BROAD_WILDCARD_PREFIXES.has(prefix) || isGatePath(rawPrefix + '/x') || isGatePath(prefix + '/x')) return null;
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

const canonicalPinFields = (p: Omit<EmergencyShipPin, 'sha256_digest'>): unknown[] => [
  p.repo, p.pr, p.head_sha, p.tree_sha, p.base_sha, p.nonce, p.issued_at, p.expires_at, p.path_allowlist, p.max_lines, p.skipped_gates, p.allow_skip_targeted_risk, p.revert_owner, p.revert_sla_min, p.post_merge_audit_required, p.post_merge_audit_sla_min, p.owner_user_id, p.auth_channel, p.native_approval_key,
];

export const emergencyPinTag = (pin: Omit<EmergencyShipPin, 'sha256_digest'>): string =>
  createHash('sha256').update(JSON.stringify(canonicalPinFields(pin))).digest('hex').slice(0, 8);

export function emergencyShipDigest(row: Record<string, unknown>, pin: Omit<EmergencyShipPin, 'sha256_digest'>): string {
  const rowFields = ['schema_version', 'id', 'date', 'ask', 'words', 'by', 'scope', 'pending', 'outcome', 'source', 'branch', 'recorded_at'].map(k => row[k] ?? null);
  return 'sha256:' + createHash('sha256').update(JSON.stringify([rowFields, canonicalPinFields(pin)])).digest('hex');
}

export const emergencyShipRowMeta = (pin: Omit<EmergencyShipPin, 'sha256_digest'>, reason: string) => ({
  scope: `emergency_ship ${pin.repo} pr=${pin.pr} ${pin.head_sha} ${pin.tree_sha} ${pin.base_sha}`,
  ask: `emergency_ship ${pin.repo}#${pin.pr} at g${pin.head_sha.slice(0, 12)} [${emergencyPinTag(pin)}]: ${reason}`,
});

export function toReceiptEmergencyShip(row: EmergencyShipRow): ReceiptEmergencyShip {
  const p = row.emergency_ship;
  return { approval_id: row.id, repo: p.repo, pr: p.pr, head_sha: p.head_sha, tree_sha: p.tree_sha, base_sha: p.base_sha, expires_at: p.expires_at, skipped_gates: [...p.skipped_gates], allow_skip_targeted_risk: p.allow_skip_targeted_risk, revert_owner: p.revert_owner, revert_sla_min: p.revert_sla_min, post_merge_audit_required: true, post_merge_audit_sla_min: p.post_merge_audit_sla_min, sha256_digest: p.sha256_digest };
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

const mirrorExpected = (env: Env): boolean =>
  Boolean(env.GSTACK_APPROVALS_DIR) || (env.GSTACK_CAPY === '1' && env.GSTACK_APPROVALS_MIRROR !== '0');

function ensureSafeContainedDir(rootDir: string, targetFile: string): string | null {
  try {
    const absRoot = path.resolve(rootDir);
    const targetDir = path.dirname(path.resolve(targetFile));
    const rel = path.relative(absRoot, targetDir);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return `refusing path outside root ${absRoot}: ${targetFile}`;
    try {
      const rst = fs.lstatSync(absRoot);
      if (rst.isSymbolicLink() || !rst.isDirectory()) return `refusing symlink or non-directory root ${absRoot}`;
    } catch (e: any) {
      if (e?.code !== 'ENOENT') return `cannot inspect root ${absRoot}: ${e?.message ?? String(e)}`;
      fs.mkdirSync(absRoot, { recursive: true, mode: 0o700 });
      const rst = fs.lstatSync(absRoot);
      if (rst.isSymbolicLink() || !rst.isDirectory()) return `refusing symlink or non-directory root ${absRoot}`;
    }
    let cur = absRoot;
    for (const seg of rel ? rel.split(path.sep) : []) {
      cur = path.join(cur, seg);
      try {
        const st = fs.lstatSync(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) return `refusing symlink or non-directory segment ${cur}`;
      } catch (e: any) {
        if (e?.code !== 'ENOENT') return `cannot inspect segment ${cur}: ${e?.message ?? String(e)}`;
        try { fs.mkdirSync(cur, { mode: 0o700 }); } catch (me: any) { if (me?.code !== 'EEXIST') throw me; }
        const st = fs.lstatSync(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) return `refusing symlink or non-directory segment ${cur}`;
      }
    }
    const realRoot = fs.realpathSync(absRoot);
    const realDir = fs.realpathSync(targetDir);
    if (realDir !== realRoot && !realDir.startsWith(realRoot + path.sep)) return `refusing escaped directory ${realDir} outside ${realRoot}`;
    return null;
  } catch (e: any) { return `directory check failed for ${targetFile}: ${e?.message ?? String(e)}`; }
}

function nonceStorageFiles(cwd: string, env: Env, nonce: string, branch?: string): { primary: string; primaryRoot: string; mirror?: string; mirrorRoot?: string; readAlso: string[]; locError?: string } {
  const loc = locate({ cwd, env, ...(branch ? { branch } : {}) });
  const stateRoot = resolveStateRoot(env);
  const slug = 'code' in loc ? branchRoundsPath(cwd, env, branch).slug : loc.slug;
  const hash = createHash('sha256').update(nonce).digest('hex');
  const primary = path.join(stateRoot, 'projects', slug, 'emergency-ship-nonces', `${hash}.json`);
  if ('code' in loc) return { primary, primaryRoot: stateRoot, readAlso: [], ...(mirrorExpected(env) ? { locError: loc.message } : {}) };
  const mirror = loc.mirror && !loc.mirror_refused ? path.join(path.dirname(loc.mirror), 'emergency-ship-nonces', `${hash}.json`) : undefined;
  const mirrorRoot = loc.mirror && !loc.mirror_refused ? path.dirname(path.dirname(loc.mirror)) : undefined;
  const readAlso = loc.read_also ? loc.read_also.map(f => path.join(path.dirname(f), 'emergency-ship-nonces', `${hash}.json`)) : [];
  return { primary, primaryRoot: stateRoot, ...(mirror ? { mirror, mirrorRoot } : {}), readAlso };
}

export function isNonceConsumed(cwd: string, env: Env, nonce: string, branch?: string): boolean {
  const { primary, mirror, readAlso } = nonceStorageFiles(cwd, env, nonce, branch);
  return fs.existsSync(primary) || (mirror !== undefined && fs.existsSync(mirror)) || readAlso.some(f => fs.existsSync(f));
}

function writeExclusiveFile(rootDir: string, file: string, body: string): 'created' | 'exists' | 'error' {
  if (ensureSafeContainedDir(rootDir, file)) return 'error';
  try {
    const existing = fs.lstatSync(file);
    return existing.isSymbolicLink() || !existing.isFile() ? 'error' : 'exists';
  } catch (e: any) { if (e?.code !== 'ENOENT') return 'error'; }
  try {
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(file, flags, 0o600);
    try {
      if (!fs.fstatSync(fd).isFile()) return 'error';
      fs.writeSync(fd, body, undefined, 'utf8');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    return 'created';
  } catch (e: any) { return e?.code === 'EEXIST' ? 'exists' : 'error'; }
}

/** Atomically consume a single-use nonce via O_CREAT|O_EXCL across local and mirror; fails closed on mirror errors. */
export function consumeEmergencyNonce(cwd: string, env: Env, approvalId: string, pin: EmergencyShipPin, branch?: string, now: Date = new Date()): EmergencyOutcome<{ file: string; consumed_at: string }> {
  const { primary, primaryRoot, mirror, mirrorRoot, readAlso, locError } = nonceStorageFiles(cwd, env, pin.nonce, branch);
  if (locError) return fail('EMERGENCY_NONCE_USED', 'QUEUE_NOT_READY', `cannot resolve nonce mirror location: ${locError}`);
  if ((mirror && fs.existsSync(mirror)) || readAlso.some(f => fs.existsSync(f))) {
    return fail('EMERGENCY_NONCE_USED', 'QUEUE_NOT_READY', `emergency approval ${approvalId} nonce was already consumed in mirror`);
  }
  const consumed_at = now.toISOString();
  const payload = JSON.stringify({ approval_id: approvalId, repo: pin.repo, pr: pin.pr, head_sha: pin.head_sha, tree_sha: pin.tree_sha, base_sha: pin.base_sha, nonce_sha256: createHash('sha256').update(pin.nonce).digest('hex'), consumed_at }) + '\n';
  const primaryRes = writeExclusiveFile(primaryRoot, primary, payload);
  if (primaryRes === 'exists') return fail('EMERGENCY_NONCE_USED', 'QUEUE_NOT_READY', `emergency approval ${approvalId} single-use nonce was already consumed`);
  if (primaryRes === 'error') return fail('EMERGENCY_NONCE_USED', 'QUEUE_NOT_READY', `cannot persist single-use nonce consumption at ${primary}`);
  if (mirror && mirrorRoot) {
    const mirrorRes = writeExclusiveFile(mirrorRoot, mirror, payload);
    if (mirrorRes === 'exists') return fail('EMERGENCY_NONCE_USED', 'QUEUE_NOT_READY', `emergency approval ${approvalId} single-use nonce was already consumed on mirror`);
    if (mirrorRes === 'error') {
      try { fs.rmSync(primary, { force: true }); } catch {}
      return fail('EMERGENCY_NONCE_USED', 'QUEUE_NOT_READY', `cannot persist single-use nonce consumption to mirror ${mirror}; failing closed`);
    }
  }
  return { ok: true, value: { file: primary, consumed_at } };
}

function auditFiles(cwd: string, env: Env, branch?: string): { primary: string; primaryRoot: string; mirror?: string; mirrorRoot?: string; locError?: string } {
  const loc = locate({ cwd, env, ...(branch ? { branch } : {}) });
  const stateRoot = resolveStateRoot(env);
  const slug = 'code' in loc ? branchRoundsPath(cwd, env, branch).slug : loc.slug;
  const primary = path.join(stateRoot, 'projects', slug, 'emergency-ship-audit.jsonl');
  if ('code' in loc) return { primary, primaryRoot: stateRoot, ...(mirrorExpected(env) ? { locError: loc.message } : {}) };
  const mirror = loc.mirror && !loc.mirror_refused ? path.join(path.dirname(loc.mirror), 'emergency-ship-audit', 'audit.jsonl') : undefined;
  const mirrorRoot = loc.mirror && !loc.mirror_refused ? path.dirname(path.dirname(loc.mirror)) : undefined;
  return { primary, primaryRoot: stateRoot, ...(mirror ? { mirror, mirrorRoot } : {}) };
}

function appendNoSymlink(rootDir: string, file: string, line: string): string | null {
  const dirErr = ensureSafeContainedDir(rootDir, file);
  if (dirErr) return dirErr;
  try {
    try {
      const st = fs.lstatSync(file);
      if (st.isSymbolicLink() || !st.isFile()) return `refusing symlink or non-regular audit target ${file}`;
    } catch (e: any) { if (e?.code !== 'ENOENT') return `cannot inspect audit target ${file}: ${e?.message ?? String(e)}`; }
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    const fd = fs.openSync(file, flags, 0o600);
    try {
      if (!fs.fstatSync(fd).isFile()) return `refusing non-regular audit target ${file}`;
      fs.writeSync(fd, line, undefined, 'utf8');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    return null;
  } catch (e: any) { return `audit write failed at ${file}: ${e?.message ?? String(e)}`; }
}

function fileHasAudit(file: string, event: string, approvalId: string, mergeSha?: string, requireVerifyOk?: boolean): boolean {
  let raw: string;
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    raw = fs.readFileSync(file, 'utf8');
  } catch { return false; }
  for (const l of raw.split('\n').filter(Boolean)) {
    try {
      const e = JSON.parse(l) as Record<string, unknown>;
      if (e.event === event && e.approval_id === approvalId && (!mergeSha || e.merge_sha === mergeSha) && (!requireVerifyOk || e.verify_ok === true)) return true;
    } catch {}
  }
  return false;
}

export function isEmergencyAuditRecorded(cwd: string, env: Env, event: 'approved' | 'receipt_written' | 'landed', approvalId: string, mergeSha?: string, branch?: string, requireVerifyOk = false): boolean {
  const { primary, mirror, locError } = auditFiles(cwd, env, branch);
  if (locError) return false;
  return [primary, ...(mirror ? [mirror] : [])].every(f => fileHasAudit(f, event, approvalId, mergeSha, requireVerifyOk));
}

const canonicalStableValue = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(canonicalStableValue);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      const val = (v as Record<string, unknown>)[k];
      if (val !== undefined) out[k] = canonicalStableValue(val);
    }
    return out;
  }
  return v;
};

export const receiptReviewDigest = (reviewDepth: unknown, reviewTargeted: unknown): string =>
  'sha256:' + createHash('sha256').update(JSON.stringify(canonicalStableValue({ review_depth: reviewDepth ?? null, review_targeted: reviewTargeted ?? null }))).digest('hex');

/** Verify against the lander's local-only primary emergency-ship audit log that review_depth and review_targeted were locally written and bound by gstack-ship-receipt write (never trusting unsigned PR-body edits or shared mirrors). */
export function hasVerifiedLocalReceiptReview(cwd: string, env: Env, approvalId: string, headSha: string, reviewDepth: unknown, reviewTargeted: unknown, branch?: string): boolean {
  const { primary } = auditFiles(cwd, env, branch);
  const expected = receiptReviewDigest(reviewDepth, reviewTargeted);
  let raw: string;
  try {
    const st = fs.lstatSync(primary);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    raw = fs.readFileSync(primary, 'utf8');
  } catch { return false; }
  for (const l of raw.split('\n').filter(Boolean)) {
    try {
      const e = JSON.parse(l) as Record<string, unknown>;
      if (e.event === 'receipt_written' && e.approval_id === approvalId && e.head_sha === headSha && e.receipt_review_sha256 === expected) return true;
    } catch {}
  }
  return false;
}

export function appendEmergencyAudit(cwd: string, env: Env, event: 'approved' | 'receipt_written' | 'landed', block: ReceiptEmergencyShip, extra: { branch?: string; merge_sha?: string; verify_ok?: boolean; receipt_review_sha256?: string; now?: Date; idempotent?: boolean } = {}): { ok: true } | { ok: false; error: string } {
  const { primary, primaryRoot, mirror, mirrorRoot, locError } = auditFiles(cwd, env, extra.branch);
  if (locError) return { ok: false, error: `cannot resolve audit mirror location: ${locError}` };
  const entry = { approval_id: block.approval_id, repo: block.repo, pr: block.pr, head_sha: block.head_sha, tree_sha: block.tree_sha, base_sha: block.base_sha, expires_at: block.expires_at, skipped_gates: [...block.skipped_gates], allow_skip_targeted_risk: block.allow_skip_targeted_risk, revert_owner: block.revert_owner, revert_sla_min: block.revert_sla_min, post_merge_audit_required: block.post_merge_audit_required, post_merge_audit_sla_min: block.post_merge_audit_sla_min, sha256_digest: block.sha256_digest, schema_version: 1, event, at: (extra.now ?? new Date()).toISOString(), ...(extra.merge_sha ? { merge_sha: extra.merge_sha } : {}), ...(extra.verify_ok !== undefined ? { verify_ok: extra.verify_ok } : {}), ...(extra.receipt_review_sha256 ? { receipt_review_sha256: extra.receipt_review_sha256 } : {}) };
  const line = JSON.stringify(entry) + '\n';
  const targets: Array<[string, string]> = [[primaryRoot, primary], ...(mirror && mirrorRoot ? [[mirrorRoot, mirror] as [string, string]] : [])];
  for (const [rootDir, target] of targets) {
    if (extra.idempotent && fileHasAudit(target, event, block.approval_id, extra.merge_sha, extra.verify_ok === true)) continue;
    const err = appendNoSymlink(rootDir, target, line);
    if (err) return { ok: false, error: err };
  }
  return { ok: true };
}

const isCommitAncestor = (cwd: string, ancestor: string, descendant: string) => gitExec(cwd, ['merge-base', '--is-ancestor', ancestor, descendant]).ok;

const cleanBlockerList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0 && x.trim() !== '?::') : [];

function collectRoundsBlockers(roundsFile: string, headSha: string, headTree: string, baseSet: Set<string>, resolveCommit: (raw: string) => string, clearedByClean: (h: string) => boolean, open: Map<string, string>): void {
  try {
    const st = fs.lstatSync(roundsFile);
    if (st.isSymbolicLink() || !st.isFile()) { open.set('rounds:unsafe', 'review-rounds ledger is a symlink or non-regular file'); return; }
  } catch (e: any) {
    if (e?.code === 'ENOENT') return;
    open.set('rounds:unreadable', 'review-rounds ledger cannot be inspected');
    return;
  }
  let ledger: Record<string, any>;
  try { ledger = JSON.parse(fs.readFileSync(roundsFile, 'utf8')); } catch { open.set('rounds:corrupt', 'review-rounds ledger is corrupt or unreadable'); return; }
  if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)) { open.set('rounds:invalid', 'review-rounds ledger is malformed'); return; }
  if (ledger.external_prior_hard_stop_locked === true) {
    open.set('rounds:external-hard-stop', 'review-rounds ledger records a permanent external PR hard stop lock');
  }
  for (const s of Array.isArray(ledger.stops) ? ledger.stops : []) {
    const rawH = typeof s?.head === 'string' ? s.head.trim() : '';
    const h = resolveCommit(rawH) || rawH.toLowerCase();
    const tr = typeof s?.tree === 'string' ? s.tree.toLowerCase() : '';
    const blockers = cleanBlockerList(s?.unresolved_blockers);
    const legacyCount = typeof s?.blocking_found === 'number' ? s.blocking_found : 0;
    const hasUnlocated = Array.isArray(s?.unresolved_blockers) && s.unresolved_blockers.includes('?::');
    const hardPerm = isHardPermanentStopLock(s ?? {});
    const permStop = hardPerm || isPermanentConvergenceStop(s ?? {});
    if (!blockers.length && legacyCount <= 0 && !hasUnlocated && !permStop) continue;
    if (!hardPerm && SHA40_RE.test(h) && h !== headSha && tr !== headTree && baseSet.has(h)) continue;
    if (permStop) {
      open.set(`rounds-stop:${h || 'unknown'}`, `permanent stop lock (${String(s?.reason ?? 'stop')}) at ${(h || 'branch').slice(0, 12)}`);
      continue;
    }
    if (!clearedByClean(h)) open.set(`rounds-stop:${h || 'unknown'}`, `unresolved stop with ${blockers.length || legacyCount || 1} blocker(s) at ${(h || 'branch').slice(0, 12)}`);
  }
  for (const r of Array.isArray(ledger.rounds) ? ledger.rounds : []) {
    const rawH = typeof r?.head === 'string' ? r.head.trim() : '';
    const h = resolveCommit(rawH) || rawH.toLowerCase();
    const tr = typeof r?.tree === 'string' ? r.tree.toLowerCase() : '';
    const blockers = cleanBlockerList(r?.blocking_open);
    if (!blockers.length && r?.unlocated_blocking !== true) continue;
    if (SHA40_RE.test(h) && h !== headSha && tr !== headTree && baseSet.has(h)) continue;
    if (!clearedByClean(h)) open.set(`rounds-open:${r.id ?? h}`, `unresolved round blocker(s) at ${(h || 'branch').slice(0, 12)}`);
  }
}

/** Detect any unfixed CRITICAL/P0/blocking finding across review log, B7 derived rows, branch rounds, review loop, and PR-body stop markers. */
export function findOpenCriticalFindings(cwd: string, headSha: string, baseSha: string, env: Env = process.env, opts: { branch?: string; reviewLoopRaw?: Record<string, unknown>; receipt?: ShipReceipt; body?: string } = {}): string[] {
  const open = new Map<string, string>();
  const { reviewLog, file: roundsFile } = branchRoundsPath(cwd, env, opts.branch);
  const headTree = gitExec(cwd, ['rev-parse', '--verify', '--quiet', `${headSha}^{tree}`]).out;
  const branchCommits = new Set(gitExec(cwd, ['rev-list', `${baseSha}..${headSha}`]).out.split('\n').filter(Boolean));
  branchCommits.add(headSha);
  const baseCommits = new Set(gitExec(cwd, ['rev-list', '--max-count=5000', baseSha]).out.split('\n').filter(Boolean));
  const shaCache = new Map<string, string>(), treeCache = new Map<string, string>();
  const resolveCommit = (raw: string) => {
    if (!raw) return '';
    if (shaCache.has(raw)) return shaCache.get(raw)!;
    const out = SHA40_RE.test(raw.toLowerCase()) ? raw.toLowerCase() : gitExec(cwd, ['rev-parse', '--verify', '--quiet', `${raw}^{commit}`]).out;
    shaCache.set(raw, out);
    return out;
  };
  const treeOf = (sha: string) => {
    if (!sha) return '';
    if (!treeCache.has(sha)) treeCache.set(sha, gitExec(cwd, ['rev-parse', '--verify', '--quiet', `${sha}^{tree}`]).out);
    return treeCache.get(sha)!;
  };
  const isAnc = (a: string, d: string) => a === d || isCommitAncestor(cwd, a, d);
  const verifiedCleanCommits = new Set<string>();
  const clearedByClean = (h: string): boolean => {
    if (!SHA40_RE.test(h)) return false;
    for (const c of verifiedCleanCommits) if (c !== h && isAnc(h, c)) return true;
    return false;
  };
  const stateRoot = resolveStateRoot(env);
  let reviewLogText: string | null = null;
  try {
    const st = fs.lstatSync(reviewLog);
    if (st.isSymbolicLink() || !st.isFile()) open.set('review-log:unsafe', 'review log is a symlink or non-regular file');
    else reviewLogText = fs.readFileSync(reviewLog, 'utf8');
  } catch (e: any) {
    if (e?.code !== 'ENOENT') open.set('review-log:unreadable', `review log unreadable: ${e?.message ?? String(e)}`);
  }
  if (reviewLogText !== null) {
    const openByCommit = new Map<string, { commit: string; label: string }>();
    const logLines = reviewLogText.split('\n');
    for (let idx = 0; idx < logLines.length; idx++) {
      const line = logLines[idx]!.trim();
      if (!line) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { open.set(`review-log:corrupt:${idx + 1}`, `corrupt JSONL line ${idx + 1} in review log`); continue; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { open.set(`review-log:malformed:${idx + 1}`, `non-object JSONL line ${idx + 1} in review log`); continue; }
      const row = parsed as Record<string, any>;
      const rawCommit = typeof row.commit_full === 'string' && row.commit_full.trim() ? row.commit_full.trim() : typeof row.commit === 'string' ? row.commit.trim() : '';
      const commit = resolveCommit(rawCommit);
      const rowTree = typeof row.tree === 'string' ? row.tree.toLowerCase() : '';
      if (SHA40_RE.test(commit) && commit !== headSha && rowTree !== headTree && baseCommits.has(commit)) continue;
      const commitKey = SHA40_RE.test(commit) ? commit : (rawCommit.toLowerCase() || `line-${idx + 1}`);
      if (row.blocking_found !== undefined && (typeof row.blocking_found !== 'number' || !Number.isFinite(row.blocking_found) || row.blocking_found < 0)) {
        openByCommit.set(`invalid-blocking-found:${commitKey}:${idx + 1}`, { commit: commitKey, label: `invalid blocking_found count on review log line ${idx + 1}` });
        if (SHA40_RE.test(commit)) verifiedCleanCommits.delete(commit);
        continue;
      }
      if (row.findings_file !== undefined && row.findings_file !== null && (typeof row.findings_sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(row.findings_sha256.trim()))) {
        openByCommit.set(`missing-findings-sha:${commitKey}:${idx + 1}`, { commit: commitKey, label: `derived findings_file on review log line ${idx + 1} lacks valid findings_sha256` });
        if (SHA40_RE.test(commit)) verifiedCleanCommits.delete(commit);
        continue;
      }
      if (typeof row.status === 'string' && row.status.trim().toLowerCase() === 'skipped' && isValidSkippedVoiceRow(row)) continue;
      const resolved = resolveAuthoritativeRowFindings(row, stateRoot, cwd);
      if (!resolved.ok) {
        openByCommit.set(`unverified-row:${commitKey}:${idx + 1}`, { commit: commitKey, label: `review log line ${idx + 1} at ${commitKey.slice(0, 12)} failed authoritative verification (${resolved.reason})` });
        if (SHA40_RE.test(commit)) verifiedCleanCommits.delete(commit);
        continue;
      }
      const rowBlock = typeof row.blocking_found === 'number' ? row.blocking_found : 0;
      const commitTree = SHA40_RE.test(commit) ? treeOf(commit) : '';
      const binding = row.review_binding;
      const cleanTree = Boolean(commitTree) && row.dirty !== true && row.scope !== 'scoped' && row.scope !== 'fix-range'
        && (!row.tree || String(row.tree).toLowerCase() === commitTree) && (!row.wtree || String(row.wtree).toLowerCase() === commitTree)
        && binding?.state === 'verified' && String(binding.start_wtree ?? '').toLowerCase() === commitTree && String(binding.end_wtree ?? '').toLowerCase() === commitTree;
      const isVerifiedCleanFull = SHA40_RE.test(commit) && branchCommits.has(commit) && row.skill === 'review' && !row.range_base && cleanTree
        && row.status === 'clean' && rowBlock === 0 && Number(row.critical ?? 0) === 0 && Number(row.critical_gaps ?? 0) === 0
        && Number(row.findings_open ?? 0) === 0 && Number(row.unresolved ?? 0) === 0 && Number(row.issues_found ?? 0) === 0
        && resolved.findings.length === 0 && row.completed === true && row.converged === true;
      if (isVerifiedCleanFull) {
        verifiedCleanCommits.add(commit);
        for (const [k, v] of [...openByCommit.entries()]) if (SHA40_RE.test(v.commit) && v.commit !== commit && isAnc(v.commit, commit)) openByCommit.delete(k);
        continue;
      }
      let addedOpen = false;
      let listedOpenBlocking = 0;
      for (const f of resolved.findings) {
        const { isBlocking, severity } = resolveFindingBlockingAndSeverity(f);
        const rawSev = typeof f.severity === 'string' ? f.severity.trim() : '';
        if (!isBlocking && severity !== 'critical' && !CRITICAL_SEV_RE.test(rawSev) && f.blocking !== true) continue;
        const state = classifyFindingOpenState(f);
        const key = String(f.fingerprint ?? f.finding_id ?? f.id ?? `${f.path ?? f.file ?? 'unknown'}:${f.line ?? 0}:${f.title ?? 'critical'}`);
        if (state.isClosed) {
          const prev = openByCommit.get(key);
          if (!prev || (SHA40_RE.test(prev.commit) && SHA40_RE.test(commit) && isAnc(prev.commit, commit))) openByCommit.delete(key);
        } else {
          listedOpenBlocking++;
          openByCommit.set(key, { commit: commitKey, label: `${key} (${rawSev || severity || 'blocking'}, status=${String(f.status ?? f.action ?? 'open')})` });
          addedOpen = true;
        }
      }
      if (rowBlock > listedOpenBlocking) {
        openByCommit.set(`unlisted-blocking:${commitKey}:${idx + 1}`, { commit: commitKey, label: `${rowBlock - listedOpenBlocking} unlisted blocking_found at ${commitKey.slice(0, 12)}` });
        addedOpen = true;
      }
      if (addedOpen && SHA40_RE.test(commit)) verifiedCleanCommits.delete(commit);
    }
    for (const [k, v] of openByCommit) open.set(k, v.label);
  }
  collectRoundsBlockers(roundsFile, headSha, headTree, baseCommits, resolveCommit, clearedByClean, open);
  if (opts.body) {
    for (const run of receiptRuns(opts.body)) {
      if (run.mark !== 'stop') continue;
      const stopBlock = Math.max(Number(run.review_loop?.blocking_found ?? 0), Number((run as unknown as Record<string, unknown>).blocking_found ?? 0));
      const stopLike = { source: 'stop' as const, mark: run.mark, reason: run.reason, explicit_human_stop: run.explicit_human_stop, review_loop: run.review_loop };
      const hardPerm = isHardPermanentStopLock(stopLike);
      const permStop = hardPerm || isPermanentConvergenceStop(stopLike);
      if (!permStop && stopBlock <= 0) continue;
      const rawH = typeof run.head === 'string' ? run.head.trim() : '';
      const h = resolveCommit(rawH) || rawH.toLowerCase();
      const tr = typeof (run as unknown as Record<string, unknown>).tree === 'string' ? String((run as unknown as Record<string, unknown>).tree).toLowerCase() : '';
      if (!hardPerm && SHA40_RE.test(h) && h !== headSha && tr !== headTree && baseCommits.has(h)) continue;
      if (permStop) {
        open.set(`body-stop:${h || 'unknown'}`, `PR body gstack-receipt-runs records permanent stop lock (${run.reason ?? (run.explicit_human_stop ? 'explicit_human_stop' : 'stop')}) at ${(h || 'branch').slice(0, 12)}`);
        continue;
      }
      if (!clearedByClean(h)) open.set(`body-stop:${h || 'unknown'}`, `PR body gstack-receipt-runs stop records ${stopBlock} unresolved blocker(s) at ${(h || 'branch').slice(0, 12)}`);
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
    const audited = appendEmergencyAudit(cwd, env, 'approved', toReceiptEmergencyShip(signed), { branch: loc.branch, now });
    if (!audited.ok) return fail('EMERGENCY_AUTH_INVALID', 'APPROVAL_RECORD_WRITE_FAILED', audited.error);
    const appended = appendRows(emLoc, [signed]);
    if ('code' in appended) return fail('EMERGENCY_AUTH_INVALID', appended.code, appended.message);
    return { ok: true, value: { row: signed, skipped: appended.skipped, file: emLoc.file } };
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

const MAX_CLOCK_SKEW_MS = 60_000;
const isTimeWindowValid = (pin: EmergencyShipPin, nowMs: number): boolean => {
  const expMs = Date.parse(pin.expires_at), issMs = Date.parse(pin.issued_at);
  return Number.isFinite(expMs) && Number.isFinite(issMs) && issMs <= nowMs + MAX_CLOCK_SKEW_MS && expMs - issMs > 0 && expMs - issMs <= MAX_EMERGENCY_TTL_MS && nowMs < expMs && expMs - nowMs <= MAX_EMERGENCY_TTL_MS + MAX_CLOCK_SKEW_MS;
};

export function activeEmergencyApprovals(cwd: string, env: Env, loc: StoreLocation, allowlist: readonly string[], now: Date = new Date()): EmergencyShipRow[] {
  const rows = readRecord(emergencyStoreLocation(loc)).rows;
  return emergencyApprovals(rows, loc.branch, allowlist).filter(
    r => isTimeWindowValid(r.emergency_ship, now.getTime()) && !isNonceConsumed(cwd, env, r.emergency_ship.nonce, loc.branch),
  );
}

const RECEIPT_EMERGENCY_KEYS = ['allow_skip_targeted_risk', 'approval_id', 'base_sha', 'expires_at', 'head_sha', 'post_merge_audit_required', 'post_merge_audit_sla_min', 'pr', 'repo', 'revert_owner', 'revert_sla_min', 'sha256_digest', 'skipped_gates', 'tree_sha'] as const;
const sameReceiptEmergencyBlock = (a: ReceiptEmergencyShip, b: ReceiptEmergencyShip): boolean => {
  const keysA = Object.keys(a).sort();
  if (keysA.length !== RECEIPT_EMERGENCY_KEYS.length || keysA.some((k, i) => k !== RECEIPT_EMERGENCY_KEYS[i])) return false;
  return RECEIPT_EMERGENCY_KEYS.every(k => JSON.stringify(a[k]) === JSON.stringify(b[k]));
};

/** Verify a post-merge PR-body emergency_ship block strictly against the lander's local approval store and PR/head/repo before trusting it for audit/parent verification. */
export function verifyResumedEmergencyBlock(cwd: string, env: Env, recBlock: ReceiptEmergencyShip | undefined, branch: string, bind: { pr: number; head: string; repo?: string }): { pin: EmergencyShipPin; receiptBlock: ReceiptEmergencyShip } | null {
  if (!recBlock || typeof recBlock.approval_id !== 'string' || !APPROVAL_ID_RE.test(recBlock.approval_id)) return null;
  if (!Number.isInteger(bind.pr) || bind.pr < 1 || !SHA40_RE.test(bind.head)) return null;
  if (recBlock.pr !== bind.pr || recBlock.head_sha !== bind.head) return null;
  const hosted = resolveHostedRepo(cwd);
  const effectiveRepo = hosted ?? bind.repo?.trim();
  if (!effectiveRepo || effectiveRepo.toLowerCase() !== String(recBlock.repo ?? '').toLowerCase()) return null;
  if (bind.repo && bind.repo.trim().toLowerCase() !== String(recBlock.repo ?? '').toLowerCase()) return null;
  const allowlist = loadOwnerAllowlist(env);
  if (!allowlist.length) return null;
  const loc = locate({ cwd, env, branch });
  if ('code' in loc) return null;
  const found = readRecord(emergencyStoreLocation(loc)).rows.find(r => r.id === recBlock.approval_id);
  if (!found || !writerShapedEmergency(found, loc.branch, allowlist)) return null;
  if (found.emergency_ship.pr !== bind.pr || found.emergency_ship.head_sha !== bind.head || found.emergency_ship.repo.toLowerCase() !== effectiveRepo.toLowerCase()) return null;
  const expected = toReceiptEmergencyShip(found);
  return sameReceiptEmergencyBlock(recBlock, expected) ? { pin: found.emergency_ship, receiptBlock: expected } : null;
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
  if (!isTimeWindowValid(pin, now.getTime())) return fail('EMERGENCY_EXPIRED', rc, `emergency approval ${o.approvalId} is expired or post-dated (issued=${pin.issued_at}, expires=${pin.expires_at})`);
  const pinned = verifyPinnedGitState(o, pin, rc);
  if (!pinned.ok) return pinned;
  const expectedBlock = toReceiptEmergencyShip(found);
  if (o.receipt) {
    const recBlock = receiptEmergencyShip(o.receipt);
    if (!recBlock) return fail('EMERGENCY_AUTH_INVALID', rc, `PR receipt carries no emergency_ship block matching ${o.approvalId}`);
    if (typeof o.receipt.gstack_version !== 'string' || !o.receipt.gstack_version.trim()) return fail('EMERGENCY_AUTH_INVALID', rc, 'emergency-ship receipt must carry gstack_version (legacy exemptions are disabled)');
    if (typeof o.receipt.head_tree !== 'string' || o.receipt.head_tree.toLowerCase() !== pin.tree_sha) return fail('EMERGENCY_HEAD_MISMATCH', rc, 'receipt head_tree is missing or does not match pinned tree_sha');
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
  if (args[0] !== 'pr' || args[1] !== 'merge' || args[2] !== pr) return fail('EMERGENCY_HEAD_MISMATCH', 'QUEUE_NOT_READY', `merge argv must target pr #${pr}`);
  let sawSquash = false, sawPin = false;
  for (let i = 3; i < args.length; i++) {
    const a = args[i]!, low = a.toLowerCase();
    if (low === '--subject' || low === '--body') { if (i + 1 >= args.length) return fail('EMERGENCY_SCOPE_FORBIDDEN', 'QUEUE_NOT_READY', `missing value for ${a}`); i++; continue; }
    if (low === '--match-head-commit') { if (args[i + 1] !== pin) return fail('EMERGENCY_HEAD_MISMATCH', 'QUEUE_NOT_READY', `--match-head-commit must equal ${pin}`); sawPin = true; i++; continue; }
    if (low === '--squash') { sawSquash = true; continue; }
    return fail('EMERGENCY_SCOPE_FORBIDDEN', 'QUEUE_NOT_READY', `disallowed merge flag ${JSON.stringify(a)} in emergency-ship`);
  }
  if (!sawSquash) return fail('EMERGENCY_SCOPE_FORBIDDEN', 'QUEUE_NOT_READY', 'emergency-ship merges exclusively via --squash --match-head-commit');
  if (!sawPin) return fail('EMERGENCY_HEAD_MISMATCH', 'QUEUE_NOT_READY', `merge argv must include --match-head-commit ${pin}`);
  return { ok: true, value: true };
}

const isPlainBranchRef = (b: string): boolean =>
  Boolean(b) && !b.startsWith('-') && !b.startsWith('+') && !b.startsWith('/') && !b.endsWith('/') && !b.endsWith('.lock')
  && !b.includes(':') && !b.includes('..') && !b.includes('@{') && !b.includes('//') && !/[\s\0~^?*[\]\\]/.test(b);

export function validateEmergencyPushArgs(args: readonly string[]): EmergencyOutcome<true> {
  if (args[0] !== 'push') return fail('PUSH_REJECTED', 'PUSH_REJECTED', 'emergency push argv must start with "push"');
  let i = 1;
  if (args[i] === '-u' || args[i] === '--set-upstream') i++;
  if (args[i] === '--') i++;
  if (args.length - i !== 2) {
    return fail('PUSH_REJECTED', 'PUSH_REJECTED', `disallowed push flag or extra argument in ${JSON.stringify(args.slice(1))}`);
  }
  const remote = args[i]!, refspec = args[i + 1]!;
  if (!remote || remote.startsWith('-') || remote.includes(':') || /[\s\0]/.test(remote)) {
    return fail('PUSH_REJECTED', 'PUSH_REJECTED', `invalid remote ${JSON.stringify(remote)} in emergency push`);
  }
  if (refspec.includes(':')) {
    const parts = refspec.split(':');
    if (parts.length !== 2 || parts[0] !== parts[1] || !parts[0]!.startsWith('refs/heads/') || !isPlainBranchRef(parts[0]!.slice('refs/heads/'.length))) {
      return fail('PUSH_REJECTED', 'PUSH_REJECTED', `disallowed push refspec ${JSON.stringify(refspec)}; expected refs/heads/<branch>:refs/heads/<branch>`);
    }
    return { ok: true, value: true };
  }
  if (!isPlainBranchRef(refspec)) {
    return fail('PUSH_REJECTED', 'PUSH_REJECTED', `disallowed push target ${JSON.stringify(refspec)}`);
  }
  return { ok: true, value: true };
}

export function emergencySafePush(cwd: string, remote: string, branch: string): EmergencyOutcome<string> {
  if (!remote || remote.startsWith('-') || /\s/.test(remote) || !branch || branch.startsWith('-') || branch.startsWith('+') || branch.includes(':') || /[\s\0~^?*[\]\\]/.test(branch) || branch.includes('..') || branch.includes('@{')) {
    return fail('PUSH_REJECTED', 'PUSH_REJECTED', 'remote and branch must be plain names (never option flags, colons, or refspecs)');
  }
  if (!gitExec(cwd, ['check-ref-format', '--branch', branch]).ok) return fail('PUSH_REJECTED', 'PUSH_REJECTED', `invalid branch name ${JSON.stringify(branch)}`);
  const ref = `refs/heads/${branch}`;
  const args = ['push', '-u', '--', remote, `${ref}:${ref}`];
  const checked = validateEmergencyPushArgs(args);
  if (!checked.ok) return checked;
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 60_000 });
  if (r.status !== 0) return fail('PUSH_REJECTED', 'PUSH_REJECTED', `non-fast-forward or remote push rejected (never force-push): ${(r.stderr ?? r.error?.message ?? 'push rejected').trim().slice(0, 200)}`);
  return { ok: true, value: (r.stdout ?? '').trim() };
}

export const formatEmergencyShipLine = (block: Partial<ReceiptEmergencyShip>, verb = 'verified'): string =>
  `EMERGENCY_SHIP: ${verb} approval=${String(block.approval_id ?? 'unknown')} pr=#${String(block.pr ?? 0)} head=${String(block.head_sha ?? '').slice(0, 12)} skipped=${Array.isArray(block.skipped_gates) ? block.skipped_gates.join(',') : ''} revert_owner=${String(block.revert_owner ?? '')} revert_sla_min=${String(block.revert_sla_min ?? '')} post_merge_audit_required=${String(block.post_merge_audit_required ?? '')} post_merge_audit_sla_min=${String(block.post_merge_audit_sla_min ?? '')}`;
