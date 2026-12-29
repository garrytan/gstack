/**
 * Persisted state schema, strict validation, 0600 HMAC key management,
 * and file-locked compare-and-swap persistence for voice-preview-gate.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteSync } from '../fs-atomic';
import { resolveStateRoot } from '../state-root';
import { VoicePreviewError } from '../result-codes-voice-preview';

export const DEFAULT_REDEEM_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_SESSION_TTL_MS = 60 * 60 * 1000;
export const PREVIEW_COOKIE_NAME = '__gstack_preview';
export const ALLOWED_PRIVATE_ACCESS_MODES = ['private_only', 'org', 'people'] as const;
export type PreviewAccessMode = (typeof ALLOWED_PRIVATE_ACCESS_MODES)[number];
export const REVOCATION_POLICY_NOTICE =
  'Revocation immediately stops all further retrieval from this preview; it cannot recall copies previously downloaded to a local device.';

export interface InspectSheetData {
  title?: string;
  csvHeaders?: readonly string[];
  csvRows?: readonly (readonly string[])[];
  notes?: readonly string[];
}

export interface RevisionRecord {
  rev: number;
  upstreamUrl: string;
  gatePort?: number;
  title: string;
  accessMode: PreviewAccessMode;
  status: 'staged' | 'active' | 'revoked' | 'expired';
  createdAt: number;
  expiresAt: number;
  revokedAt?: number;
  revokedReason?: 'superseded' | 'teardown' | 'reconcile' | 'expired';
  publishHandle?: string;
  publishedAt?: number;
  unpublishedAt?: number;
  inspectData?: InspectSheetData;
}

export interface PendingCutover {
  fromRev: number | null;
  toRev: number;
  phase: 'manifest_promoted' | 'port_published';
  startedAt: number;
  oldPublishHandle?: string;
  newPublishHandle?: string;
}

export interface PreviewGateState {
  schema_version: 1;
  sessionId: string;
  generation: number;
  controlGeneration: number;
  activeRev: number | null;
  latestRev: number;
  revisions: Record<string, RevisionRecord>;
  consumedTokens: Record<string, number>;
  pendingCutover: PendingCutover | null;
  updatedAt: number;
}

export interface PublishPortRequest { rev: number; port: number; title: string; accessMode: string; }
export interface PublishedPortResult { handle: string; url: string; accessMode: PreviewAccessMode; }
export interface PortPublisher {
  publish(req: PublishPortRequest): Promise<PublishedPortResult>;
  unpublish(handle: string, rev: number): Promise<void>;
  listPublished?(): Promise<Array<{ handle: string; rev: number }>>;
}

export interface StageRevisionOptions {
  stateDir?: string; upstreamUrl: string; gatePort?: number; title?: string;
  accessMode?: string; access_mode?: string; ttlMs?: number; inspectData?: InspectSheetData;
  expectedGeneration?: number; now?: () => number;
}
export interface ConfirmCutoverOptions {
  stateDir?: string; rev?: number; gatePort?: number; publisher?: PortPublisher;
  localOnly?: boolean; expectedGeneration?: number; now?: () => number;
}
export interface ConfirmCutoverResult {
  rev: number; previousRev: number | null; generation: number; accessMode: PreviewAccessMode;
  publishHandle: string; publishUrl: string; unpublishedPrevious: boolean; state: PreviewGateState;
}
export interface ReconcileOptions { stateDir?: string; publisher?: PortPublisher; localOnly?: boolean; now?: () => number; }
export interface ReconcileResult {
  reconciled: boolean; actions: string[]; activeRev: number | null; generation: number;
  unpublishedHandles: string[]; state: PreviewGateState;
}
export interface TeardownOptions { stateDir?: string; publisher?: PortPublisher; localOnly?: boolean; now?: () => number; }
export interface TeardownResult {
  revokedRevs: number[]; unpublishedHandles: string[]; generation: number;
  revocation_notice: string; state: PreviewGateState;
}

export const HMAC_KEY_FILE = 'preview-hmac.key';
export const STATE_FILE = 'preview-state.json';
const LOCK_FILE = 'preview-state.lock';
const EVICT_LOCK_SUFFIX = '.evict';
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 2_000;

export function isExpiredAt(expiresAt: unknown, nowMs: number): boolean {
  return !(typeof expiresAt === 'number' && Number.isFinite(expiresAt) && nowMs < expiresAt);
}

export function resolvePreviewStateDir(stateDir?: string): string {
  return stateDir ? path.resolve(stateDir) : path.join(resolveStateRoot(), 'voice-preview');
}

export function assertPrivateAccessMode(mode: unknown): PreviewAccessMode {
  const normalized = typeof mode === 'string' ? mode.trim().toLowerCase() : '';
  if ((ALLOWED_PRIVATE_ACCESS_MODES as readonly string[]).includes(normalized)) {
    return normalized as PreviewAccessMode;
  }
  const shown = normalized || String(mode ?? 'unset');
  throw new VoicePreviewError(
    'VOICE_PREVIEW_PUBLIC_FORBIDDEN',
    `access_mode "${shown}" is forbidden; allowed private modes: ${ALLOWED_PRIVATE_ACCESS_MODES.join(', ')}`,
  );
}

export function assertLoopbackUpstreamUrl(rawUrl: string): string {
  let parsed: URL;
  try { parsed = new URL(rawUrl); } catch {
    throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', 'upstream URL is malformed');
  }
  if (parsed.protocol !== 'http:' || parsed.username || parsed.password) {
    throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', 'upstream URL must be plain http:// without credentials');
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', 'upstream URL must target loopback IPv4 (127.0.0.1 or localhost)');
  }
  return parsed.origin;
}

export function assertDistinctGatePort(upstreamUrl: string, gatePort: number | undefined): void {
  if (gatePort === undefined || gatePort === 0) return;
  const upPort = Number(new URL(upstreamUrl).port || '80');
  if (upPort === gatePort) {
    throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', 'gatePort must not match the upstream app port');
  }
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function ensurePrivateStateDir(stateDir: string): void {
  try {
    const existing = fs.lstatSync(stateDir);
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', 'preview state directory must be a real non-symlink directory');
    }
    if (process.platform !== 'win32' && (existing.mode & 0o077) !== 0) {
      fs.chmodSync(stateDir, 0o700);
    }
    return;
  } catch (err) {
    if (err instanceof VoicePreviewError) throw err;
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', 'cannot inspect preview state directory');
    }
  }
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(stateDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', 'preview state directory must be a real non-symlink directory');
    }
  } catch (err) {
    if (err instanceof VoicePreviewError) throw err;
    throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', 'failed to create preview state directory');
  }
}

function assertRegularFileOrMissing(filePath: string): boolean {
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', `refusing non-regular or symlinked state file: ${path.basename(filePath)}`);
    }
    return true;
  } catch (err) {
    if (err instanceof VoicePreviewError) throw err;
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', `cannot inspect state file: ${path.basename(filePath)}`);
  }
}

export function loadOrCreateHmacKey(stateDir: string): Buffer {
  ensurePrivateStateDir(stateDir);
  const keyPath = path.join(stateDir, HMAC_KEY_FILE);
  if (!assertRegularFileOrMissing(keyPath)) {
    const generated = crypto.randomBytes(32).toString('hex');
    try {
      atomicWriteSync(keyPath, `${generated}\n`, { mode: 0o600, noReplace: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
  if (!assertRegularFileOrMissing(keyPath)) {
    throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', 'persisted preview HMAC signing key is missing');
  }
  const hex = fs.readFileSync(keyPath, 'utf8').trim();
  if (!/^[0-9a-f]{64,}$/i.test(hex)) {
    throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', 'persisted preview HMAC signing key is malformed');
  }
  return Buffer.from(hex, 'hex');
}

function emptyState(nowMs: number): PreviewGateState {
  return {
    schema_version: 1,
    sessionId: crypto.randomBytes(12).toString('hex'),
    generation: 0,
    controlGeneration: 0,
    activeRev: null,
    latestRev: 0,
    revisions: {},
    consumedTokens: {},
    pendingCutover: null,
    updatedAt: nowMs,
  };
}

function validateRevisions(raw: unknown): Record<string, RevisionRecord> {
  if (!isPlainObject(raw)) throw new Error('revisions must be a record');
  const out: Record<string, RevisionRecord> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (!isPlainObject(val)) throw new Error('invalid revision entry');
    const r = val as Partial<RevisionRecord>;
    if (
      typeof r.rev !== 'number' || !Number.isInteger(r.rev) || r.rev <= 0 ||
      key !== String(r.rev) ||
      typeof r.upstreamUrl !== 'string' ||
      typeof r.title !== 'string' ||
      typeof r.expiresAt !== 'number' || !Number.isFinite(r.expiresAt) ||
      typeof r.createdAt !== 'number' || !Number.isFinite(r.createdAt) ||
      !['staged', 'active', 'revoked', 'expired'].includes(String(r.status)) ||
      (r.publishHandle !== undefined && typeof r.publishHandle !== 'string') ||
      (r.unpublishedAt !== undefined && (typeof r.unpublishedAt !== 'number' || !Number.isFinite(r.unpublishedAt)))
    ) {
      throw new Error('malformed revision record');
    }
    assertLoopbackUpstreamUrl(r.upstreamUrl);
    assertPrivateAccessMode(r.accessMode);
    out[key] = r as RevisionRecord;
  }
  return out;
}

function validateConsumedTokens(raw: unknown): Record<string, number> {
  if (!isPlainObject(raw)) throw new Error('consumedTokens must be a record');
  for (const exp of Object.values(raw)) {
    if (typeof exp !== 'number' || !Number.isFinite(exp)) throw new Error('malformed consumedTokens entry');
  }
  return raw as Record<string, number>;
}

function validatePendingCutover(raw: unknown): PendingCutover | null {
  if (raw === null) return null;
  if (!isPlainObject(raw)) throw new Error('pendingCutover must be null or object');
  const p = raw as Partial<PendingCutover>;
  const validFrom = p.fromRev === null || (typeof p.fromRev === 'number' && Number.isInteger(p.fromRev) && p.fromRev > 0);
  if (
    !validFrom ||
    typeof p.toRev !== 'number' || !Number.isInteger(p.toRev) || p.toRev < 0 ||
    (p.phase !== 'manifest_promoted' && p.phase !== 'port_published') ||
    typeof p.startedAt !== 'number' || !Number.isFinite(p.startedAt) ||
    (p.oldPublishHandle !== undefined && typeof p.oldPublishHandle !== 'string') ||
    (p.newPublishHandle !== undefined && typeof p.newPublishHandle !== 'string')
  ) {
    throw new Error('malformed pendingCutover');
  }
  return p as PendingCutover;
}

export function readPreviewState(stateDir: string, now: () => number = Date.now): PreviewGateState {
  ensurePrivateStateDir(stateDir);
  const statePath = path.join(stateDir, STATE_FILE);
  if (!assertRegularFileOrMissing(statePath)) return emptyState(now());
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Partial<PreviewGateState>;
    if (
      !isPlainObject(parsed) ||
      parsed.schema_version !== 1 ||
      typeof parsed.sessionId !== 'string' || !parsed.sessionId ||
      typeof parsed.generation !== 'number' || !Number.isInteger(parsed.generation) || parsed.generation < 0 ||
      typeof parsed.latestRev !== 'number' || !Number.isInteger(parsed.latestRev) || parsed.latestRev < 0 ||
      (parsed.activeRev !== null && (typeof parsed.activeRev !== 'number' || !Number.isInteger(parsed.activeRev) || parsed.activeRev <= 0)) ||
      (parsed.controlGeneration !== undefined &&
        (typeof parsed.controlGeneration !== 'number' || !Number.isInteger(parsed.controlGeneration) || parsed.controlGeneration < 0)) ||
      typeof parsed.updatedAt !== 'number' || !Number.isFinite(parsed.updatedAt)
    ) {
      throw new Error('invalid schema');
    }
    return {
      schema_version: 1,
      sessionId: parsed.sessionId,
      generation: parsed.generation,
      controlGeneration: parsed.controlGeneration ?? parsed.generation,
      activeRev: parsed.activeRev,
      latestRev: parsed.latestRev,
      revisions: validateRevisions(parsed.revisions),
      consumedTokens: validateConsumedTokens(parsed.consumedTokens),
      pendingCutover: validatePendingCutover(parsed.pendingCutover),
      updatedAt: parsed.updatedAt,
    };
  } catch (err) {
    if (err instanceof VoicePreviewError) throw err;
    throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', 'preview-state.json is corrupt or unreadable');
  }
}

function makeLockRelease(lockPath: string, lockToken: string): () => void {
  return () => {
    try {
      const st = fs.lstatSync(lockPath);
      if (st.isFile() && !st.isSymbolicLink() && fs.readFileSync(lockPath, 'utf8') === lockToken) {
        fs.unlinkSync(lockPath);
      }
    } catch { /* best-effort owner-checked unlock */ }
  };
}

function tryCreateLockFile(lockPath: string, lockToken: string): boolean {
  try {
    const fd = fs.openSync(lockPath, 'wx', 0o600);
    try { fs.writeSync(fd, lockToken); } finally { fs.closeSync(fd); }
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return false;
    throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', `cannot acquire state lock (${code ?? 'error'})`);
  }
}

function tryEvictAndAcquireStaleLock(lockPath: string, lockToken: string, observed: fs.Stats): boolean {
  const evictPath = `${lockPath}${EVICT_LOCK_SUFFIX}`;
  const evictToken = `${process.pid}:${crypto.randomBytes(8).toString('hex')}\n`;
  let observedToken: string | null = null;
  try { observedToken = fs.readFileSync(lockPath, 'utf8'); } catch { return false; }

  let evictFd: number;
  try {
    evictFd = fs.openSync(evictPath, 'wx', 0o600);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EEXIST') {
      throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', `cannot acquire eviction lock (${code ?? 'error'})`);
    }
    try {
      const est = fs.lstatSync(evictPath);
      if (est.isSymbolicLink() || !est.isFile()) {
        throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', 'refusing symlinked or non-file preview-state.lock.evict');
      }
      if (Date.now() - est.mtimeMs > LOCK_STALE_MS * 2) {
        const etomb = `${evictPath}.stale.${crypto.randomBytes(4).toString('hex')}`;
        try { fs.renameSync(evictPath, etomb); try { fs.unlinkSync(etomb); } catch { /* ignore */ } } catch { /* raced */ }
      }
    } catch (e) {
      if (e instanceof VoicePreviewError) throw e;
    }
    return false;
  }

  try {
    try { fs.writeSync(evictFd, evictToken); } finally { fs.closeSync(evictFd); }
    let fresh: fs.Stats;
    let freshToken: string;
    try {
      fresh = fs.lstatSync(lockPath);
      if (fresh.isSymbolicLink() || !fresh.isFile()) {
        throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', 'refusing symlinked or non-file preview-state.lock');
      }
      freshToken = fs.readFileSync(lockPath, 'utf8');
    } catch (e) {
      if (e instanceof VoicePreviewError) throw e;
      return false;
    }
    const sameIdentity =
      freshToken === observedToken &&
      fresh.mtimeMs === observed.mtimeMs &&
      (observed.ino === 0 || (fresh.ino === observed.ino && fresh.dev === observed.dev));
    if (!sameIdentity || Date.now() - fresh.mtimeMs <= LOCK_STALE_MS) return false;

    const tomb = `${lockPath}.stale.${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.renameSync(lockPath, tomb);
      try { fs.unlinkSync(tomb); } catch { /* ignore */ }
    } catch { return false; }
    // Create the replacement lock before releasing evictPath so no concurrent waiter can observe a stale eviction race.
    return tryCreateLockFile(lockPath, lockToken);
  } finally {
    makeLockRelease(evictPath, evictToken)();
  }
}

function acquireStateLock(stateDir: string): () => void {
  ensurePrivateStateDir(stateDir);
  const lockPath = path.join(stateDir, LOCK_FILE);
  const lockToken = `${process.pid}:${crypto.randomBytes(8).toString('hex')}\n`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (true) {
    if (tryCreateLockFile(lockPath, lockToken)) return makeLockRelease(lockPath, lockToken);
    let retryWait = true;
    try {
      const st = fs.lstatSync(lockPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', 'refusing symlinked or non-file preview-state.lock');
      }
      if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
        if (tryEvictAndAcquireStaleLock(lockPath, lockToken, st)) return makeLockRelease(lockPath, lockToken);
      }
    } catch (statErr) {
      if (statErr instanceof VoicePreviewError) throw statErr;
      if ((statErr as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', 'cannot inspect preview-state.lock');
      }
      retryWait = false;
    }
    if (Date.now() >= deadline) {
      throw new VoicePreviewError('VOICE_PREVIEW_CAS_CONFLICT', 'timed out waiting for preview-state.json lock');
    }
    if (retryWait) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}

export function mutatePreviewStateCas(
  stateDir: string,
  mutator: (draft: PreviewGateState) => void | false,
  opts: { expectedGeneration?: number; expectedControlGeneration?: number; bumpControl?: boolean; now?: () => number } = {},
): PreviewGateState {
  const now = opts.now ?? Date.now;
  const release = acquireStateLock(stateDir);
  try {
    const current = readPreviewState(stateDir, now);
    if (opts.expectedGeneration !== undefined && current.generation !== opts.expectedGeneration) {
      throw new VoicePreviewError('VOICE_PREVIEW_CAS_CONFLICT', `expected generation ${opts.expectedGeneration}, found ${current.generation}`);
    }
    if (opts.expectedControlGeneration !== undefined && current.controlGeneration !== opts.expectedControlGeneration) {
      throw new VoicePreviewError(
        'VOICE_PREVIEW_CAS_CONFLICT',
        `expected controlGeneration ${opts.expectedControlGeneration}, found ${current.controlGeneration}`,
      );
    }
    const next: PreviewGateState = structuredClone(current);
    const nowMs = now();
    for (const [jti, expMs] of Object.entries(next.consumedTokens)) {
      if (typeof expMs === 'number' && Number.isFinite(expMs) && expMs <= nowMs) delete next.consumedTokens[jti];
    }
    if (mutator(next) === false) return current;
    next.generation = current.generation + 1;
    if (opts.bumpControl !== false) next.controlGeneration = current.controlGeneration + 1;
    next.updatedAt = nowMs;
    const statePath = path.join(stateDir, STATE_FILE);
    assertRegularFileOrMissing(statePath);
    atomicWriteSync(statePath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    return next;
  } finally {
    release();
  }
}
