/**
 * Persisted state, 0600 HMAC key management, secret redaction, and M1 atomic
 * 4-step cutover / reconcile / teardown primitives for voice-preview-gate.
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
const LOCAL_HANDLE_PREFIX = 'local-rev-';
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

function assertDistinctGatePort(upstreamUrl: string, gatePort: number | undefined): void {
  if (gatePort === undefined || gatePort === 0) return;
  const upPort = Number(new URL(upstreamUrl).port || '80');
  if (upPort === gatePort) {
    throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', 'gatePort must not match the upstream app port');
  }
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
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('revisions must be a record');
  const out: Record<string, RevisionRecord> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) throw new Error('invalid revision entry');
    const r = val as Partial<RevisionRecord>;
    if (
      typeof r.rev !== 'number' || !Number.isInteger(r.rev) ||
      typeof r.upstreamUrl !== 'string' ||
      typeof r.expiresAt !== 'number' || !Number.isFinite(r.expiresAt) ||
      typeof r.createdAt !== 'number' || !Number.isFinite(r.createdAt) ||
      !['staged', 'active', 'revoked', 'expired'].includes(String(r.status))
    ) {
      throw new Error('malformed revision record');
    }
    out[key] = r as RevisionRecord;
  }
  return out;
}

export function readPreviewState(stateDir: string, now: () => number = Date.now): PreviewGateState {
  ensurePrivateStateDir(stateDir);
  const statePath = path.join(stateDir, STATE_FILE);
  if (!assertRegularFileOrMissing(statePath)) return emptyState(now());
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Partial<PreviewGateState>;
    if (
      parsed.schema_version !== 1 ||
      typeof parsed.sessionId !== 'string' ||
      typeof parsed.generation !== 'number' || !Number.isFinite(parsed.generation) ||
      typeof parsed.latestRev !== 'number' || !Number.isInteger(parsed.latestRev)
    ) {
      throw new Error('invalid schema');
    }
    const revisions = validateRevisions(parsed.revisions);
    const consumed =
      parsed.consumedTokens && typeof parsed.consumedTokens === 'object' && !Array.isArray(parsed.consumedTokens)
        ? parsed.consumedTokens
        : {};
    return {
      schema_version: 1,
      sessionId: parsed.sessionId,
      generation: parsed.generation,
      controlGeneration:
        typeof parsed.controlGeneration === 'number' && Number.isFinite(parsed.controlGeneration)
          ? parsed.controlGeneration
          : parsed.generation,
      activeRev: parsed.activeRev ?? null,
      latestRev: parsed.latestRev,
      revisions,
      consumedTokens: consumed,
      pendingCutover: parsed.pendingCutover ?? null,
      updatedAt: typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : now(),
    };
  } catch (err) {
    if (err instanceof VoicePreviewError) throw err;
    throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', 'preview-state.json is corrupt or unreadable');
  }
}

function acquireStateLock(stateDir: string): () => void {
  ensurePrivateStateDir(stateDir);
  const lockPath = path.join(stateDir, LOCK_FILE);
  const lockToken = `${process.pid}:${crypto.randomBytes(8).toString('hex')}\n`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(fd, lockToken);
      fs.closeSync(fd);
      return () => {
        try {
          const st = fs.lstatSync(lockPath);
          if (st.isFile() && !st.isSymbolicLink() && fs.readFileSync(lockPath, 'utf8') === lockToken) {
            fs.unlinkSync(lockPath);
          }
        } catch { /* best-effort owner-checked unlock */ }
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', `cannot acquire state lock (${code ?? 'error'})`);
      }
      let retryWait = true;
      try {
        const st = fs.lstatSync(lockPath);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', 'refusing symlinked or non-file preview-state.lock');
        }
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          const tomb = `${lockPath}.stale.${crypto.randomBytes(4).toString('hex')}`;
          try {
            fs.renameSync(lockPath, tomb);
            try { fs.unlinkSync(tomb); } catch { /* ignore */ }
            retryWait = false;
          } catch { /* another waiter raced eviction */ }
        }
      } catch (statErr) {
        if (statErr instanceof VoicePreviewError) throw statErr;
        if ((statErr as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', 'cannot inspect preview-state.lock');
        }
      }
      if (Date.now() >= deadline) {
        throw new VoicePreviewError('VOICE_PREVIEW_CAS_CONFLICT', 'timed out waiting for preview-state.json lock');
      }
      if (retryWait) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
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

export function createLocalPortPublisher(publishedMap = new Map<string, number>()): PortPublisher {
  return {
    async publish(req: PublishPortRequest): Promise<PublishedPortResult> {
      const accessMode = assertPrivateAccessMode(req.accessMode);
      const handle = `${LOCAL_HANDLE_PREFIX}${req.rev}-port-${req.port}`;
      publishedMap.set(handle, req.rev);
      return { handle, url: `http://127.0.0.1:${req.port}`, accessMode };
    },
    async unpublish(handle: string): Promise<void> {
      if (!handle.startsWith(LOCAL_HANDLE_PREFIX)) {
        throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', `cannot unpublish external handle "${handle}" in local-only mode`);
      }
      publishedMap.delete(handle);
    },
    async listPublished(): Promise<Array<{ handle: string; rev: number }>> {
      return [...publishedMap.entries()].map(([handle, rev]) => ({ handle, rev }));
    },
  };
}

function resolvePublisher(opts: { publisher?: PortPublisher; localOnly?: boolean }): PortPublisher {
  if (opts.publisher) return opts.publisher;
  if (opts.localOnly) return createLocalPortPublisher();
  throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', 'no PortPublisher configured; pass a publisher or --local-only');
}

function assertCleanForCutover(draft: PreviewGateState): void {
  if (draft.pendingCutover) {
    throw new VoicePreviewError('VOICE_PREVIEW_RECONCILE_NEEDED', `pending cutover to rev ${draft.pendingCutover.toRev}`);
  }
  const stale = Object.values(draft.revisions).filter(
    (r) => r.rev !== draft.activeRev && Boolean(r.publishHandle && !r.unpublishedAt),
  );
  if (stale.length > 0) {
    throw new VoicePreviewError(
      'VOICE_PREVIEW_RECONCILE_NEEDED',
      `stale published handles remain on non-active rev(s): ${stale.map((r) => r.rev).join(',')}`,
    );
  }
}

async function unpublishAllBestEffort(
  publisher: PortPublisher,
  handles: Map<string, number>,
): Promise<{ succeeded: string[]; firstError: unknown }> {
  const succeeded: string[] = [];
  let firstError: unknown = null;
  for (const [handle, rev] of handles) {
    try {
      await publisher.unpublish(handle, rev);
      succeeded.push(handle);
    } catch (err) {
      if (firstError === null) firstError = err;
    }
  }
  return { succeeded, firstError };
}

export function stageRevision(opts: StageRevisionOptions): { rev: number; generation: number; state: PreviewGateState } {
  const stateDir = resolvePreviewStateDir(opts.stateDir);
  const accessMode = assertPrivateAccessMode(opts.access_mode ?? opts.accessMode ?? 'private_only');
  const upstreamUrl = assertLoopbackUpstreamUrl(opts.upstreamUrl);
  assertDistinctGatePort(upstreamUrl, opts.gatePort);
  const now = opts.now ?? Date.now;
  const ttlMs = opts.ttlMs ?? DEFAULT_SESSION_TTL_MS;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', 'ttlMs must be a positive number');
  }
  loadOrCreateHmacKey(stateDir);
  let stagedRev = 0;
  const state = mutatePreviewStateCas(
    stateDir,
    (draft) => {
      assertCleanForCutover(draft);
      stagedRev = draft.latestRev + 1;
      draft.latestRev = stagedRev;
      const nowMs = now();
      draft.revisions[String(stagedRev)] = {
        rev: stagedRev,
        upstreamUrl,
        gatePort: opts.gatePort,
        title: opts.title ?? `Voice Preview Rev ${stagedRev}`,
        accessMode,
        status: 'staged',
        createdAt: nowMs,
        expiresAt: nowMs + ttlMs,
        ...(opts.inspectData ? { inspectData: opts.inspectData } : {}),
      };
    },
    { expectedGeneration: opts.expectedGeneration, now },
  );
  return { rev: stagedRev, generation: state.generation, state };
}

export async function confirmCutover(opts: ConfirmCutoverOptions): Promise<ConfirmCutoverResult> {
  const stateDir = resolvePreviewStateDir(opts.stateDir);
  const now = opts.now ?? Date.now;
  const publisher = resolvePublisher(opts);
  let targetRev = opts.rev;
  let prevRev: number | null = null;
  let oldPublishHandle: string | undefined;
  let targetRecord!: RevisionRecord;

  const promoted = mutatePreviewStateCas(
    stateDir,
    (draft) => {
      assertCleanForCutover(draft);
      if (targetRev === undefined) {
        const staged = Object.values(draft.revisions).filter((r) => r.status === 'staged').sort((a, b) => b.rev - a.rev);
        if (!staged.length) throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', 'no staged revision to confirm');
        targetRev = staged[0]!.rev;
      }
      const rec = draft.revisions[String(targetRev)];
      if (!rec || rec.status !== 'staged') {
        throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', `revision ${targetRev} is not staged`);
      }
      const nowMs = now();
      if (isExpiredAt(rec.expiresAt, nowMs)) {
        throw new VoicePreviewError('VOICE_PREVIEW_EXPIRED', `staged revision ${targetRev} expired before cutover`);
      }
      assertPrivateAccessMode(rec.accessMode);
      assertDistinctGatePort(rec.upstreamUrl, opts.gatePort ?? rec.gatePort);
      prevRev = draft.activeRev !== null && draft.activeRev !== targetRev ? draft.activeRev : null;
      if (prevRev !== null) {
        const prev = draft.revisions[String(prevRev)];
        if (prev) {
          prev.status = 'revoked';
          prev.revokedAt = nowMs;
          prev.revokedReason = 'superseded';
          oldPublishHandle = prev.publishHandle;
        }
      }
      rec.status = 'active';
      if (opts.gatePort !== undefined) rec.gatePort = opts.gatePort;
      draft.activeRev = targetRev;
      draft.pendingCutover = {
        fromRev: prevRev,
        toRev: targetRev,
        phase: 'manifest_promoted',
        startedAt: nowMs,
        ...(oldPublishHandle ? { oldPublishHandle } : {}),
      };
      targetRecord = structuredClone(rec);
    },
    { expectedGeneration: opts.expectedGeneration, now },
  );

  assertPrivateAccessMode(targetRecord.accessMode);
  const published = await publisher.publish({
    rev: targetRecord.rev,
    port: targetRecord.gatePort ?? 0,
    title: targetRecord.title,
    accessMode: targetRecord.accessMode,
  });
  const cutoverStartedAt = promoted.pendingCutover?.startedAt;
  let validatedMode: PreviewAccessMode;
  try {
    validatedMode = assertPrivateAccessMode(published.accessMode);
    mutatePreviewStateCas(
      stateDir,
      (draft) => {
        if (draft.pendingCutover?.toRev !== targetRecord.rev || draft.pendingCutover.startedAt !== cutoverStartedAt) {
          throw new VoicePreviewError('VOICE_PREVIEW_CAS_CONFLICT', 'pending cutover changed before port publish completed');
        }
        const rec = draft.revisions[String(targetRecord.rev)];
        if (rec) {
          rec.publishHandle = published.handle;
          rec.publishedAt = now();
        }
        draft.pendingCutover.phase = 'port_published';
        draft.pendingCutover.newPublishHandle = published.handle;
      },
      { now },
    );
  } catch (err) {
    try { await publisher.unpublish(published.handle, targetRecord.rev); } catch { /* rollback best-effort */ }
    throw err;
  }

  let unpublishedPrevious = false;
  if (oldPublishHandle && oldPublishHandle !== published.handle && prevRev !== null) {
    await publisher.unpublish(oldPublishHandle, prevRev);
    unpublishedPrevious = true;
  }
  const finalized = mutatePreviewStateCas(
    stateDir,
    (draft) => {
      if (draft.pendingCutover?.toRev !== targetRecord.rev || draft.pendingCutover.startedAt !== cutoverStartedAt) {
        throw new VoicePreviewError('VOICE_PREVIEW_CAS_CONFLICT', 'pending cutover changed before prior port unpublish completed');
      }
      if (prevRev !== null && unpublishedPrevious) {
        const prev = draft.revisions[String(prevRev)];
        if (prev) prev.unpublishedAt = now();
      }
      draft.pendingCutover = null;
    },
    { now },
  );
  return {
    rev: targetRecord.rev,
    previousRev: prevRev,
    generation: finalized.generation,
    accessMode: validatedMode,
    publishHandle: published.handle,
    publishUrl: published.url,
    unpublishedPrevious,
    state: finalized,
  };
}

export async function reconcileGate(opts: ReconcileOptions = {}): Promise<ReconcileResult> {
  const stateDir = resolvePreviewStateDir(opts.stateDir);
  const now = opts.now ?? Date.now;
  const publisher = resolvePublisher(opts);
  const initial = readPreviewState(stateDir, now);
  const actions: string[] = [];
  const nowMs = now();

  let activeRec = initial.activeRev !== null ? initial.revisions[String(initial.activeRev)] : undefined;
  let newHandle: string | undefined;
  let expectedControlGen = initial.controlGeneration;
  if (activeRec && isExpiredAt(activeRec.expiresAt, nowMs)) {
    actions.push(`expired-active-rev-${activeRec.rev}`);
    activeRec = undefined;
  }

  // Unpublish superseded/orphaned handles before retrying publish so repeated publish failures never keep old ports live.
  const preDrop = new Map<string, number>();
  const existingKeep = activeRec?.publishHandle;
  for (const rec of Object.values(initial.revisions)) {
    const isKeep = activeRec !== undefined && rec.rev === activeRec.rev;
    if (!isKeep && rec.publishHandle && !rec.unpublishedAt && rec.publishHandle !== existingKeep) {
      preDrop.set(rec.publishHandle, rec.rev);
    }
  }
  if (initial.pendingCutover?.oldPublishHandle && initial.pendingCutover.oldPublishHandle !== existingKeep) {
    preDrop.set(initial.pendingCutover.oldPublishHandle, initial.pendingCutover.fromRev ?? 0);
  }
  if (publisher.listPublished) {
    for (const item of await publisher.listPublished()) {
      if (!existingKeep || item.handle !== existingKeep) preDrop.set(item.handle, item.rev);
    }
  }
  const preUnpub = await unpublishAllBestEffort(publisher, preDrop);
  for (const h of preUnpub.succeeded) actions.push(`unpublished-${h}`);

  if (preUnpub.succeeded.length > 0) {
    const droppedSet = new Set(preUnpub.succeeded);
    const afterPre = mutatePreviewStateCas(
      stateDir,
      (draft) => {
        const ts = now();
        for (const rec of Object.values(draft.revisions)) {
          if (rec.publishHandle && droppedSet.has(rec.publishHandle)) rec.unpublishedAt = ts;
        }
      },
      { expectedControlGeneration: expectedControlGen, now },
    );
    expectedControlGen = afterPre.controlGeneration;
  }
  if (preUnpub.firstError) throw preUnpub.firstError;

  if (initial.pendingCutover?.phase === 'manifest_promoted' && activeRec) {
    assertPrivateAccessMode(activeRec.accessMode);
    const published = await publisher.publish({
      rev: activeRec.rev,
      port: activeRec.gatePort ?? 0,
      title: activeRec.title,
      accessMode: activeRec.accessMode,
    });
    try {
      assertPrivateAccessMode(published.accessMode);
      newHandle = published.handle;
      const afterPub = mutatePreviewStateCas(
        stateDir,
        (draft) => {
          const rec = draft.revisions[String(activeRec!.rev)];
          if (rec) {
            rec.publishHandle = published.handle;
            rec.publishedAt = now();
          }
          if (draft.pendingCutover) {
            draft.pendingCutover.phase = 'port_published';
            draft.pendingCutover.newPublishHandle = published.handle;
          }
        },
        { expectedControlGeneration: expectedControlGen, now },
      );
      expectedControlGen = afterPub.controlGeneration;
      actions.push(`published-rev-${activeRec.rev}`);
    } catch (err) {
      try { await publisher.unpublish(published.handle, activeRec.rev); } catch { /* rollback best-effort */ }
      throw err;
    }
  }

  // Final sweep of any remaining live handles != keepHandle (catches orphaned duplicate handles for activeRec.rev).
  const keepHandle = newHandle ?? activeRec?.publishHandle;
  const postDrop = new Map<string, number>();
  if (publisher.listPublished) {
    for (const item of await publisher.listPublished()) {
      if (keepHandle ? item.handle !== keepHandle : true) postDrop.set(item.handle, item.rev);
    }
  }
  const postUnpub = await unpublishAllBestEffort(publisher, postDrop);
  for (const h of postUnpub.succeeded) actions.push(`unpublished-${h}`);
  const allUnpublished = [...preUnpub.succeeded, ...postUnpub.succeeded];
  const allDroppedSet = new Set(allUnpublished);

  const reconciled = mutatePreviewStateCas(
    stateDir,
    (draft) => {
      const ts = now();
      for (const rec of Object.values(draft.revisions)) {
        if (activeRec && rec.rev === activeRec.rev) {
          rec.status = 'active';
          continue;
        }
        if (rec.status === 'active') {
          rec.status = isExpiredAt(rec.expiresAt, ts) ? 'expired' : 'revoked';
          rec.revokedAt = ts;
          rec.revokedReason = isExpiredAt(rec.expiresAt, ts) ? 'expired' : 'reconcile';
        }
        if (rec.publishHandle && allDroppedSet.has(rec.publishHandle)) rec.unpublishedAt = ts;
      }
      draft.activeRev = activeRec ? activeRec.rev : null;
      if (!postUnpub.firstError) draft.pendingCutover = null;
    },
    { expectedControlGeneration: expectedControlGen, now },
  );
  if (postUnpub.firstError) throw postUnpub.firstError;
  return {
    reconciled: actions.length > 0 || initial.pendingCutover !== null,
    actions,
    activeRev: reconciled.activeRev,
    generation: reconciled.generation,
    unpublishedHandles: allUnpublished,
    state: reconciled,
  };
}

export async function teardownGate(opts: TeardownOptions = {}): Promise<TeardownResult> {
  const stateDir = resolvePreviewStateDir(opts.stateDir);
  const now = opts.now ?? Date.now;
  const publisher = resolvePublisher(opts);
  const revokedRevs: number[] = [];
  const handlesToDrop = new Map<string, number>();

  const revokedState = mutatePreviewStateCas(
    stateDir,
    (draft) => {
      const ts = now();
      if (draft.pendingCutover?.oldPublishHandle) {
        handlesToDrop.set(draft.pendingCutover.oldPublishHandle, draft.pendingCutover.fromRev ?? 0);
      }
      if (draft.pendingCutover?.newPublishHandle) {
        handlesToDrop.set(draft.pendingCutover.newPublishHandle, draft.pendingCutover.toRev);
        const target = draft.revisions[String(draft.pendingCutover.toRev)];
        if (target && !target.publishHandle) target.publishHandle = draft.pendingCutover.newPublishHandle;
      }
      for (const rec of Object.values(draft.revisions)) {
        if (rec.status === 'active' || rec.status === 'staged') {
          rec.status = 'revoked';
          rec.revokedAt = ts;
          rec.revokedReason = 'teardown';
          revokedRevs.push(rec.rev);
        }
        if (rec.publishHandle && !rec.unpublishedAt) handlesToDrop.set(rec.publishHandle, rec.rev);
      }
      draft.activeRev = null;
      draft.pendingCutover = null;
    },
    { now },
  );

  if (publisher.listPublished) {
    for (const item of await publisher.listPublished()) handlesToDrop.set(item.handle, item.rev);
  }
  const { succeeded, firstError } = await unpublishAllBestEffort(publisher, handlesToDrop);
  const droppedSet = new Set(succeeded);
  const finalState = succeeded.length
    ? mutatePreviewStateCas(
        stateDir,
        (draft) => {
          const ts = now();
          for (const rec of Object.values(draft.revisions)) {
            if (rec.publishHandle && droppedSet.has(rec.publishHandle)) rec.unpublishedAt = ts;
          }
        },
        { now },
      )
    : revokedState;
  if (firstError) throw firstError;

  return {
    revokedRevs,
    unpublishedHandles: succeeded,
    generation: finalState.generation,
    revocation_notice: REVOCATION_POLICY_NOTICE,
    state: finalState,
  };
}

