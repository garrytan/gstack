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
  activeRev: number | null;
  latestRev: number;
  revisions: Record<string, RevisionRecord>;
  consumedTokens: Record<string, number>;
  pendingCutover: PendingCutover | null;
  updatedAt: number;
}

export interface PublishPortRequest {
  rev: number;
  port: number;
  title: string;
  accessMode: string;
}

export interface PublishedPortResult {
  handle: string;
  url: string;
  accessMode: PreviewAccessMode;
}

export interface PortPublisher {
  publish(req: PublishPortRequest): Promise<PublishedPortResult>;
  unpublish(handle: string, rev: number): Promise<void>;
  listPublished?(): Promise<Array<{ handle: string; rev: number }>>;
}

export interface StageRevisionOptions {
  stateDir?: string;
  upstreamUrl: string;
  gatePort?: number;
  title?: string;
  accessMode?: string;
  access_mode?: string;
  ttlMs?: number;
  inspectData?: InspectSheetData;
  expectedGeneration?: number;
  now?: () => number;
}

export interface ConfirmCutoverOptions {
  stateDir?: string;
  rev?: number;
  gatePort?: number;
  publisher?: PortPublisher;
  localOnly?: boolean;
  expectedGeneration?: number;
  now?: () => number;
}

export interface ConfirmCutoverResult {
  rev: number;
  previousRev: number | null;
  generation: number;
  accessMode: PreviewAccessMode;
  publishHandle: string;
  publishUrl: string;
  unpublishedPrevious: boolean;
  state: PreviewGateState;
}

export interface ReconcileOptions {
  stateDir?: string;
  publisher?: PortPublisher;
  localOnly?: boolean;
  now?: () => number;
}

export interface ReconcileResult {
  reconciled: boolean;
  actions: string[];
  activeRev: number | null;
  generation: number;
  unpublishedHandles: string[];
  state: PreviewGateState;
}

export interface TeardownOptions {
  stateDir?: string;
  publisher?: PortPublisher;
  localOnly?: boolean;
  now?: () => number;
}

export interface TeardownResult {
  revokedRevs: number[];
  unpublishedHandles: string[];
  generation: number;
  revocation_notice: string;
  state: PreviewGateState;
}

export interface GateStatusSummary {
  schema_version: 1;
  session_id: string;
  generation: number;
  active_rev: number | null;
  latest_rev: number;
  pending_cutover: PendingCutover | null;
  revisions: Array<{
    rev: number;
    status: RevisionRecord['status'];
    access_mode: PreviewAccessMode;
    expires_at: number;
    expired: boolean;
    published: boolean;
    revoked_reason?: RevisionRecord['revokedReason'];
  }>;
  revocation_notice: string;
}

export const HMAC_KEY_FILE = 'preview-hmac.key';
export const STATE_FILE = 'preview-state.json';
const LOCK_FILE = 'preview-state.lock';
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 2_000;
const SENSITIVE_KEY_RE =
  /^(?:token|redeem_?token|preview_?token|cookie|set_?cookie|hmac_?key|signing_?key|secret|authorization|session_?cookie|raw_?token)$/i;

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
  try {
    parsed = new URL(rawUrl);
  } catch {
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

export function redactPreviewText(text: string, extraSecrets: readonly string[] = []): string {
  let out = text;
  for (const secret of extraSecrets) {
    if (!secret || secret.length < 6) continue;
    out = out.split(secret).join('[REDACTED]');
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) out = out.split(encoded).join('[REDACTED]');
  }
  out = out.replace(
    /([?&](?:token|redeem_token|preview_token|sig|signature|key|secret|auth|session)=)([^&\s'"`<>#]+)/gi,
    '$1[REDACTED]',
  );
  out = out.replace(/((?:__gstack_preview|preview_session)=)([^;\s'"`<>]+)/gi, '$1[REDACTED]');
  out = out.replace(/(authorization\s*[:=]\s*(?:bearer|basic)\s+)([^\s'"`,;]+)/gi, '$1[REDACTED]');
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{20,}\b/g, '[REDACTED_TOKEN]');
  out = out.replace(/\b[0-9a-fA-F]{48,}\b/g, '[REDACTED_KEY]');
  return out;
}

export function redactPreviewSecrets<T>(value: T, extraSecrets: readonly string[] = []): T {
  const seen = new WeakSet<object>();
  const walk = (item: unknown): unknown => {
    if (typeof item === 'string') return redactPreviewText(item, extraSecrets);
    if (item === null || typeof item !== 'object') return item;
    if (item instanceof Error) return { name: item.name, message: redactPreviewText(item.message, extraSecrets) };
    if (seen.has(item)) return '[Circular]';
    seen.add(item);
    if (Array.isArray(item)) return item.map(walk);
    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(item as Record<string, unknown>)) {
      result[key] = SENSITIVE_KEY_RE.test(key) && typeof val === 'string' ? '[REDACTED]' : walk(val);
    }
    return result;
  };
  return walk(value) as T;
}

function ensurePrivateStateDir(stateDir: string): void {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(stateDir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', 'preview state directory must be a real non-symlink directory');
  }
}

function assertNotSymlinkIfExists(filePath: string): void {
  if (fs.existsSync(filePath) && fs.lstatSync(filePath).isSymbolicLink()) {
    throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', `refusing symlinked state file: ${path.basename(filePath)}`);
  }
}

export function loadOrCreateHmacKey(stateDir: string): Buffer {
  ensurePrivateStateDir(stateDir);
  const keyPath = path.join(stateDir, HMAC_KEY_FILE);
  assertNotSymlinkIfExists(keyPath);
  if (!fs.existsSync(keyPath)) {
    const generated = crypto.randomBytes(32).toString('hex');
    try {
      atomicWriteSync(keyPath, `${generated}\n`, { mode: 0o600, noReplace: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
  assertNotSymlinkIfExists(keyPath);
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
    activeRev: null,
    latestRev: 0,
    revisions: {},
    consumedTokens: {},
    pendingCutover: null,
    updatedAt: nowMs,
  };
}

export function readPreviewState(stateDir: string, now: () => number = Date.now): PreviewGateState {
  ensurePrivateStateDir(stateDir);
  const statePath = path.join(stateDir, STATE_FILE);
  assertNotSymlinkIfExists(statePath);
  if (!fs.existsSync(statePath)) return emptyState(now());
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Partial<PreviewGateState>;
    if (
      parsed.schema_version !== 1 ||
      typeof parsed.sessionId !== 'string' ||
      typeof parsed.generation !== 'number' ||
      typeof parsed.latestRev !== 'number' ||
      !parsed.revisions ||
      typeof parsed.revisions !== 'object'
    ) {
      throw new Error('invalid schema');
    }
    return {
      schema_version: 1,
      sessionId: parsed.sessionId,
      generation: parsed.generation,
      activeRev: parsed.activeRev ?? null,
      latestRev: parsed.latestRev,
      revisions: parsed.revisions,
      consumedTokens: parsed.consumedTokens && typeof parsed.consumedTokens === 'object' ? parsed.consumedTokens : {},
      pendingCutover: parsed.pendingCutover ?? null,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : now(),
    };
  } catch {
    throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', 'preview-state.json is corrupt or unreadable');
  }
}

function acquireStateLock(stateDir: string): () => void {
  ensurePrivateStateDir(stateDir);
  const lockPath = path.join(stateDir, LOCK_FILE);
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(fd, `${process.pid}\n`);
      fs.closeSync(fd);
      return () => {
        try { fs.unlinkSync(lockPath); } catch { /* best-effort unlock */ }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      try {
        if (Date.now() - fs.statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new VoicePreviewError('VOICE_PREVIEW_CAS_CONFLICT', 'timed out waiting for preview-state.json lock');
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

export function mutatePreviewStateCas(
  stateDir: string,
  mutator: (draft: PreviewGateState) => void | false,
  opts: { expectedGeneration?: number; now?: () => number } = {},
): PreviewGateState {
  const now = opts.now ?? Date.now;
  const release = acquireStateLock(stateDir);
  try {
    const current = readPreviewState(stateDir, now);
    if (opts.expectedGeneration !== undefined && current.generation !== opts.expectedGeneration) {
      throw new VoicePreviewError(
        'VOICE_PREVIEW_CAS_CONFLICT',
        `expected generation ${opts.expectedGeneration}, found ${current.generation}`,
      );
    }
    const next: PreviewGateState = structuredClone(current);
    if (mutator(next) === false) return current;
    next.generation = current.generation + 1;
    next.updatedAt = now();
    const statePath = path.join(stateDir, STATE_FILE);
    assertNotSymlinkIfExists(statePath);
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
      const handle = `local-rev-${req.rev}-port-${req.port}`;
      publishedMap.set(handle, req.rev);
      return { handle, url: `http://127.0.0.1:${req.port}`, accessMode };
    },
    async unpublish(handle: string): Promise<void> {
      publishedMap.delete(handle);
    },
    async listPublished(): Promise<Array<{ handle: string; rev: number }>> {
      return [...publishedMap.entries()].map(([handle, rev]) => ({ handle, rev }));
    },
  };
}

export function stageRevision(opts: StageRevisionOptions): { rev: number; generation: number; state: PreviewGateState } {
  const stateDir = resolvePreviewStateDir(opts.stateDir);
  const accessMode = assertPrivateAccessMode(opts.access_mode ?? opts.accessMode ?? 'private_only');
  const upstreamUrl = assertLoopbackUpstreamUrl(opts.upstreamUrl);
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
      if (draft.pendingCutover) {
        throw new VoicePreviewError('VOICE_PREVIEW_RECONCILE_NEEDED', `pending cutover to rev ${draft.pendingCutover.toRev}`);
      }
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
  const publisher = opts.publisher ?? createLocalPortPublisher();
  let targetRev = opts.rev;
  let prevRev: number | null = null;
  let oldPublishHandle: string | undefined;
  let targetRecord!: RevisionRecord;

  const promoted = mutatePreviewStateCas(
    stateDir,
    (draft) => {
      if (draft.pendingCutover) {
        throw new VoicePreviewError('VOICE_PREVIEW_RECONCILE_NEEDED', `pending cutover to rev ${draft.pendingCutover.toRev}`);
      }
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
      if (rec.expiresAt <= nowMs) {
        throw new VoicePreviewError('VOICE_PREVIEW_EXPIRED', `staged revision ${targetRev} expired before cutover`);
      }
      assertPrivateAccessMode(rec.accessMode);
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
    accessMode: published.accessMode,
    publishHandle: published.handle,
    publishUrl: published.url,
    unpublishedPrevious,
    state: finalized,
  };
}

export async function reconcileGate(opts: ReconcileOptions = {}): Promise<ReconcileResult> {
  const stateDir = resolvePreviewStateDir(opts.stateDir);
  const now = opts.now ?? Date.now;
  const publisher = opts.publisher ?? createLocalPortPublisher();
  const initial = readPreviewState(stateDir, now);
  const actions: string[] = [];
  const unpublishedHandles: string[] = [];
  const nowMs = now();

  let activeRec = initial.activeRev !== null ? initial.revisions[String(initial.activeRev)] : undefined;
  let newHandle: string | undefined;
  if (activeRec && activeRec.expiresAt <= nowMs) {
    actions.push(`expired-active-rev-${activeRec.rev}`);
    activeRec = undefined;
  } else if (initial.pendingCutover?.phase === 'manifest_promoted' && activeRec) {
    assertPrivateAccessMode(activeRec.accessMode);
    const published = await publisher.publish({
      rev: activeRec.rev,
      port: activeRec.gatePort ?? 0,
      title: activeRec.title,
      accessMode: activeRec.accessMode,
    });
    newHandle = published.handle;
    actions.push(`published-rev-${activeRec.rev}`);
  }

  const handlesToDrop = new Map<string, number>();
  const keepHandle = newHandle ?? activeRec?.publishHandle;
  for (const rec of Object.values(initial.revisions)) {
    const isKeep = activeRec !== undefined && rec.rev === activeRec.rev;
    if (!isKeep && rec.publishHandle && !rec.unpublishedAt && rec.publishHandle !== keepHandle) {
      handlesToDrop.set(rec.publishHandle, rec.rev);
    }
  }
  if (initial.pendingCutover?.oldPublishHandle && initial.pendingCutover.oldPublishHandle !== keepHandle) {
    handlesToDrop.set(initial.pendingCutover.oldPublishHandle, initial.pendingCutover.fromRev ?? 0);
  }
  if (publisher.listPublished) {
    for (const item of await publisher.listPublished()) {
      if (item.handle !== keepHandle && (activeRec === undefined || item.rev !== activeRec.rev)) {
        handlesToDrop.set(item.handle, item.rev);
      }
    }
  }
  for (const [handle, rev] of handlesToDrop) {
    await publisher.unpublish(handle, rev);
    unpublishedHandles.push(handle);
    actions.push(`unpublished-${handle}`);
  }

  const reconciled = mutatePreviewStateCas(
    stateDir,
    (draft) => {
      const ts = now();
      for (const rec of Object.values(draft.revisions)) {
        if (activeRec && rec.rev === activeRec.rev) {
          rec.status = 'active';
          if (newHandle) {
            rec.publishHandle = newHandle;
            rec.publishedAt = ts;
          }
          continue;
        }
        if (rec.status === 'active') {
          rec.status = rec.expiresAt <= ts ? 'expired' : 'revoked';
          rec.revokedAt = ts;
          rec.revokedReason = rec.expiresAt <= ts ? 'expired' : 'reconcile';
        }
        if (rec.publishHandle && handlesToDrop.has(rec.publishHandle)) rec.unpublishedAt = ts;
      }
      draft.activeRev = activeRec ? activeRec.rev : null;
      draft.pendingCutover = null;
    },
    { expectedGeneration: initial.generation, now },
  );
  return {
    reconciled: actions.length > 0 || initial.pendingCutover !== null,
    actions,
    activeRev: reconciled.activeRev,
    generation: reconciled.generation,
    unpublishedHandles,
    state: reconciled,
  };
}

export async function teardownGate(opts: TeardownOptions = {}): Promise<TeardownResult> {
  const stateDir = resolvePreviewStateDir(opts.stateDir);
  const now = opts.now ?? Date.now;
  const publisher = opts.publisher ?? createLocalPortPublisher();
  const revokedRevs: number[] = [];
  const handlesToDrop = new Map<string, number>();

  const revokedState = mutatePreviewStateCas(
    stateDir,
    (draft) => {
      const ts = now();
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
  const unpublishedHandles: string[] = [];
  for (const [handle, rev] of handlesToDrop) {
    await publisher.unpublish(handle, rev);
    unpublishedHandles.push(handle);
  }
  const finalState = unpublishedHandles.length
    ? mutatePreviewStateCas(
        stateDir,
        (draft) => {
          const ts = now();
          for (const rec of Object.values(draft.revisions)) {
            if (rec.publishHandle && handlesToDrop.has(rec.publishHandle)) rec.unpublishedAt = ts;
          }
        },
        { expectedGeneration: revokedState.generation, now },
      )
    : revokedState;

  return {
    revokedRevs,
    unpublishedHandles,
    generation: finalState.generation,
    revocation_notice: REVOCATION_POLICY_NOTICE,
    state: finalState,
  };
}

export function getGateStatus(opts: { stateDir?: string; now?: () => number } = {}): GateStatusSummary {
  const stateDir = resolvePreviewStateDir(opts.stateDir);
  const now = opts.now ?? Date.now;
  const state = readPreviewState(stateDir, now);
  const ts = now();
  return {
    schema_version: 1,
    session_id: state.sessionId,
    generation: state.generation,
    active_rev: state.activeRev,
    latest_rev: state.latestRev,
    pending_cutover: state.pendingCutover,
    revisions: Object.values(state.revisions)
      .sort((a, b) => a.rev - b.rev)
      .map((r) => ({
        rev: r.rev,
        status: r.status,
        access_mode: r.accessMode,
        expires_at: r.expiresAt,
        expired: r.expiresAt <= ts,
        published: Boolean(r.publishHandle && !r.unpublishedAt),
        ...(r.revokedReason ? { revoked_reason: r.revokedReason } : {}),
      })),
    revocation_notice: REVOCATION_POLICY_NOTICE,
  };
}
