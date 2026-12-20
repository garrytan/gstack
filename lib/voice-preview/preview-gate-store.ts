/**
 * M1 atomic 4-step cutover, reconcile, teardown, and local publisher primitives
 * for voice-preview-gate. Re-exports state schema/CAS helpers from preview-gate-state.
 */
import { VoicePreviewError } from '../result-codes-voice-preview';
import {
  DEFAULT_SESSION_TTL_MS,
  REVOCATION_POLICY_NOTICE,
  assertDistinctGatePort,
  assertLoopbackUpstreamUrl,
  assertPrivateAccessMode,
  isExpiredAt,
  loadOrCreateHmacKey,
  mutatePreviewStateCas,
  readPreviewState,
  resolvePreviewStateDir,
  type ConfirmCutoverOptions,
  type ConfirmCutoverResult,
  type PortPublisher,
  type PreviewAccessMode,
  type PreviewGateState,
  type PublishPortRequest,
  type PublishedPortResult,
  type ReconcileOptions,
  type ReconcileResult,
  type RevisionRecord,
  type StageRevisionOptions,
  type TeardownOptions,
  type TeardownResult,
} from './preview-gate-state';

export * from './preview-gate-state';

const LOCAL_HANDLE_PREFIX = 'local-rev-';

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
  const activeHandle = draft.activeRev !== null ? draft.revisions[String(draft.activeRev)]?.publishHandle : undefined;
  const stale = Object.values(draft.revisions).filter(
    (r) => r.rev !== draft.activeRev && Boolean(r.publishHandle && !r.unpublishedAt) && r.publishHandle !== activeHandle,
  );
  if (stale.length > 0) {
    throw new VoicePreviewError(
      'VOICE_PREVIEW_RECONCILE_NEEDED',
      `stale published handles remain on non-active rev(s): ${stale.map((r) => r.rev).join(',')}`,
    );
  }
}

function assertControlGeneration(stateDir: string, expectedControlGen: number, now: () => number): void {
  const current = readPreviewState(stateDir, now);
  if (current.controlGeneration !== expectedControlGen) {
    throw new VoicePreviewError(
      'VOICE_PREVIEW_CAS_CONFLICT',
      `controlGeneration moved from ${expectedControlGen} to ${current.controlGeneration} before publisher mutation`,
    );
  }
}

async function unpublishAllGuarded(
  stateDir: string,
  expectedControlGen: number,
  publisher: PortPublisher,
  handles: Map<string, number>,
  now: () => number,
): Promise<{ succeeded: string[]; firstError: unknown }> {
  const succeeded: string[] = [];
  let firstError: unknown = null;
  for (const [handle, rev] of handles) {
    assertControlGeneration(stateDir, expectedControlGen, now);
    try {
      await publisher.unpublish(handle, rev);
      succeeded.push(handle);
    } catch (err) {
      if (firstError === null) firstError = err;
    }
  }
  return { succeeded, firstError };
}

function collectKnownDropHandles(
  state: PreviewGateState,
  activeRev: number | undefined,
  existingKeep: string | undefined,
): Map<string, number> {
  const drop = new Map<string, number>();
  for (const rec of Object.values(state.revisions)) {
    const isKeep = activeRev !== undefined && rec.rev === activeRev;
    if (!isKeep && rec.publishHandle && !rec.unpublishedAt && rec.publishHandle !== existingKeep) {
      drop.set(rec.publishHandle, rec.rev);
    }
  }
  if (state.pendingCutover?.oldPublishHandle && state.pendingCutover.oldPublishHandle !== existingKeep) {
    drop.set(state.pendingCutover.oldPublishHandle, state.pendingCutover.fromRev ?? 0);
  }
  if (state.pendingCutover?.newPublishHandle && state.pendingCutover.newPublishHandle !== existingKeep) {
    drop.set(state.pendingCutover.newPublishHandle, state.pendingCutover.toRev);
  }
  return drop;
}

async function rollbackPublishedHandle(
  stateDir: string,
  publisher: PortPublisher,
  handle: string,
  rev: number,
  protectedHandle: string | undefined,
  now: () => number,
): Promise<void> {
  try {
    const latest = readPreviewState(stateDir, now);
    const activeHandle = latest.activeRev !== null ? latest.revisions[String(latest.activeRev)]?.publishHandle : undefined;
    if (handle === activeHandle) return;
  } catch {
    if (protectedHandle && handle === protectedHandle) return;
  }
  try { await publisher.unpublish(handle, rev); } catch { /* rollback best-effort */ }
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
  let recorded!: PreviewGateState;
  try {
    validatedMode = assertPrivateAccessMode(published.accessMode);
    recorded = mutatePreviewStateCas(
      stateDir,
      (draft) => {
        if (
          draft.pendingCutover?.phase !== 'manifest_promoted' ||
          draft.pendingCutover.toRev !== targetRecord.rev ||
          draft.pendingCutover.startedAt !== cutoverStartedAt
        ) {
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
      { expectedControlGeneration: promoted.controlGeneration, now },
    );
  } catch (err) {
    await rollbackPublishedHandle(stateDir, publisher, published.handle, targetRecord.rev, oldPublishHandle, now);
    throw err;
  }

  let unpublishedPrevious = false;
  const transferredHandle = Boolean(oldPublishHandle && oldPublishHandle === published.handle);
  if (oldPublishHandle && !transferredHandle && prevRev !== null) {
    assertControlGeneration(stateDir, recorded.controlGeneration, now);
    await publisher.unpublish(oldPublishHandle, prevRev);
    unpublishedPrevious = true;
  }
  const finalized = mutatePreviewStateCas(
    stateDir,
    (draft) => {
      if (
        draft.pendingCutover?.phase !== 'port_published' ||
        draft.pendingCutover.toRev !== targetRecord.rev ||
        draft.pendingCutover.startedAt !== cutoverStartedAt
      ) {
        throw new VoicePreviewError('VOICE_PREVIEW_CAS_CONFLICT', 'pending cutover changed before prior port unpublish completed');
      }
      if (prevRev !== null && (unpublishedPrevious || transferredHandle)) {
        const prev = draft.revisions[String(prevRev)];
        if (prev && !prev.unpublishedAt) prev.unpublishedAt = now();
      }
      draft.pendingCutover = null;
    },
    { expectedControlGeneration: recorded.controlGeneration, now },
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
  const actions: string[] = [];
  let hadInitialPending = false;
  let initialPhase: 'manifest_promoted' | 'port_published' | null = null;

  // Claim a write-ahead fence and bump controlGeneration before any publisher I/O so concurrent cutovers cannot race listPublished/unpublish.
  const fenced = mutatePreviewStateCas(
    stateDir,
    (draft) => {
      const ts = now();
      hadInitialPending = draft.pendingCutover !== null;
      initialPhase = draft.pendingCutover?.phase ?? null;
      if (!draft.pendingCutover) {
        const curActive = draft.activeRev !== null ? draft.revisions[String(draft.activeRev)] : undefined;
        const liveActive = curActive && !isExpiredAt(curActive.expiresAt, ts) ? curActive : undefined;
        draft.pendingCutover = {
          fromRev: liveActive ? liveActive.rev : null,
          toRev: liveActive ? liveActive.rev : 0,
          phase: 'port_published',
          startedAt: ts,
          ...(liveActive?.publishHandle ? { newPublishHandle: liveActive.publishHandle } : {}),
        };
      }
    },
    { now },
  );

  let expectedControlGen = fenced.controlGeneration;
  let activeRec = fenced.activeRev !== null ? fenced.revisions[String(fenced.activeRev)] : undefined;
  let newHandle: string | undefined;
  if (activeRec && isExpiredAt(activeRec.expiresAt, now())) {
    actions.push(`expired-active-rev-${activeRec.rev}`);
    activeRec = undefined;
  }

  const existingKeep = activeRec?.publishHandle;
  const preDrop = collectKnownDropHandles(fenced, activeRec?.rev, existingKeep);
  if (publisher.listPublished) {
    for (const item of await publisher.listPublished()) {
      if (!existingKeep || item.handle !== existingKeep) preDrop.set(item.handle, item.rev);
    }
  }
  const preUnpub = await unpublishAllGuarded(stateDir, expectedControlGen, publisher, preDrop, now);
  for (const h of preUnpub.succeeded) actions.push(`unpublished-${h}`);

  if (preUnpub.succeeded.length > 0) {
    const droppedSet = new Set(preUnpub.succeeded);
    const afterPre = mutatePreviewStateCas(
      stateDir,
      (draft) => {
        const ts = now();
        for (const rec of Object.values(draft.revisions)) {
          if (!(activeRec && rec.rev === activeRec.rev) && rec.publishHandle && droppedSet.has(rec.publishHandle)) {
            rec.unpublishedAt = ts;
          }
        }
      },
      { expectedControlGeneration: expectedControlGen, now },
    );
    expectedControlGen = afterPre.controlGeneration;
  }
  if (preUnpub.firstError) throw preUnpub.firstError;

  if (initialPhase === 'manifest_promoted' && activeRec) {
    assertPrivateAccessMode(activeRec.accessMode);
    assertControlGeneration(stateDir, expectedControlGen, now);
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
          if (rec) { rec.publishHandle = published.handle; rec.publishedAt = now(); }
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
      await rollbackPublishedHandle(stateDir, publisher, published.handle, activeRec.rev, existingKeep, now);
      throw err;
    }
  }

  const keepHandle = newHandle ?? activeRec?.publishHandle;
  const postDrop = new Map<string, number>();
  if (publisher.listPublished) {
    for (const item of await publisher.listPublished()) {
      if (keepHandle ? item.handle !== keepHandle : true) postDrop.set(item.handle, item.rev);
    }
  }
  const postUnpub = await unpublishAllGuarded(stateDir, expectedControlGen, publisher, postDrop, now);
  for (const h of postUnpub.succeeded) actions.push(`unpublished-${h}`);
  const allUnpublished = [...preUnpub.succeeded, ...postUnpub.succeeded];
  const allDroppedSet = new Set(allUnpublished);

  const reconciled = mutatePreviewStateCas(
    stateDir,
    (draft) => {
      const ts = now();
      for (const rec of Object.values(draft.revisions)) {
        if (activeRec && rec.rev === activeRec.rev) { rec.status = 'active'; continue; }
        if (rec.status === 'active') {
          rec.status = isExpiredAt(rec.expiresAt, ts) ? 'expired' : 'revoked';
          rec.revokedAt = ts;
          rec.revokedReason = isExpiredAt(rec.expiresAt, ts) ? 'expired' : 'reconcile';
        }
        if (
          rec.publishHandle && !rec.unpublishedAt &&
          (allDroppedSet.has(rec.publishHandle) || (keepHandle && rec.publishHandle === keepHandle))
        ) {
          rec.unpublishedAt = ts;
        }
      }
      draft.activeRev = activeRec ? activeRec.rev : null;
      if (!postUnpub.firstError) draft.pendingCutover = null;
    },
    { expectedControlGeneration: expectedControlGen, now },
  );
  if (postUnpub.firstError) throw postUnpub.firstError;
  return {
    reconciled: actions.length > 0 || hadInitialPending,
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
      const prevActiveRev = draft.activeRev;
      const prevActiveHandle = prevActiveRev !== null ? draft.revisions[String(prevActiveRev)]?.publishHandle : undefined;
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
      if (!draft.pendingCutover) {
        draft.pendingCutover = {
          fromRev: prevActiveRev,
          toRev: 0,
          phase: 'manifest_promoted',
          startedAt: ts,
          ...(prevActiveHandle ? { oldPublishHandle: prevActiveHandle } : {}),
        };
      }
    },
    { now },
  );

  if (publisher.listPublished) {
    for (const item of await publisher.listPublished()) handlesToDrop.set(item.handle, item.rev);
  }
  const { succeeded, firstError } = await unpublishAllGuarded(stateDir, revokedState.controlGeneration, publisher, handlesToDrop, now);
  const droppedSet = new Set(succeeded);
  if (firstError) {
    if (succeeded.length > 0) {
      try {
        mutatePreviewStateCas(
          stateDir,
          (draft) => {
            const ts = now();
            for (const rec of Object.values(draft.revisions)) {
              if (rec.publishHandle && droppedSet.has(rec.publishHandle)) rec.unpublishedAt = ts;
            }
          },
          { expectedControlGeneration: revokedState.controlGeneration, now },
        );
      } catch { /* preserve primary unpublish error while pendingCutover keeps gate fenced */ }
    }
    throw firstError;
  }

  const finalState = mutatePreviewStateCas(
    stateDir,
    (draft) => {
      const ts = now();
      for (const rec of Object.values(draft.revisions)) {
        if (rec.publishHandle && droppedSet.has(rec.publishHandle)) rec.unpublishedAt = ts;
      }
      draft.pendingCutover = null;
    },
    { expectedControlGeneration: revokedState.controlGeneration, now },
  );

  return {
    revokedRevs,
    unpublishedHandles: succeeded,
    generation: finalState.generation,
    revocation_notice: REVOCATION_POLICY_NOTICE,
    state: finalState,
  };
}
