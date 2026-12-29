import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { atomicWriteSync } from '../fs-atomic';
import { auditFormulaCells, parseCsvBytes, verifyCsvAgainstOracle, type CsvOracleSpec, type CsvVerificationResult } from '../csv-verify';
import { VoicePreviewError } from '../result-codes-voice-preview';
import {
  abortPendingIntent,
  admitVoiceEnvelope,
  recordSessionIntent,
  type IntakeRejectCode,
  type VoiceEnvelope,
  type VoiceSession,
} from './intake';
import { applyFollowUpIntent, parseIntent, resolveClarification, type IntentSpec } from './intent';
import {
  applyFixtureEdits,
  createIsolatedFixtureRepo,
  runIsolationCanaries,
  startFixtureServer,
  type FixtureServerHandle,
  type IsolatedSandbox,
  type IsolationCanaryResult,
  type MobileViewportSpec,
} from './isolated-runner';
import {
  captureAuthenticatedMobileCsv,
  loadFixtureManifest,
  type AuthenticatedMobileCaptureResult,
  type FixtureAppManifest,
} from './mobile-capture';
import {
  HMAC_KEY_FILE,
  REVOCATION_POLICY_NOTICE,
  assertPrivateAccessMode,
  confirmCutover,
  mintRedeemToken,
  readPreviewState,
  redactPreviewSecrets,
  redactPreviewText,
  resolvePreviewStateDir,
  stageRevision,
  startPreviewGateServer,
  teardownGate,
  type PortPublisher,
  type PreviewAccessMode,
  type PreviewGateServer,
} from './preview-gate';
import { transcribeVoiceAudio, type RecordedTranscriptFixture, type SttRequest } from './stt';

export const DEFAULT_MOBILE_VIEWPORTS: readonly MobileViewportSpec[] = [
  { label: 'iphone-15-touch', width: 393, height: 659, deviceName: 'iPhone 15' },
  { label: 'mobile-390x844', width: 390, height: 844 },
  { label: 'mobile-375x812', width: 375, height: 812 },
];

const LABEL_RE = /^[a-z0-9_-]+$/i;
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const FORBIDDEN_EXTRA_ARGS = new Set(['--unix', '--port', '--env-file', '--config', '--preload', '--cwd', '--inspect', '--inspect-brk']);

export interface VoicePreviewBuilderContext {
  sandbox: IsolatedSandbox;
  intent: IntentSpec;
  revision: number;
  manifest: FixtureAppManifest;
}

export type VoicePreviewBuilderFn = (
  ctx: VoicePreviewBuilderContext,
) => Promise<{ edits?: Record<string, string>; extraServerArgs?: string[] } | void>;

export interface VoicePreviewOperationOptions {
  envelope: Partial<VoiceEnvelope>;
  hmacKey: string | Buffer;
  fixtureSourceDir: string;
  stateDir?: string;
  ledgerPath?: string;
  audioBytes?: Uint8Array | Buffer;
  audioPath?: string;
  sttAdapter?: 'recorded' | 'local_onnx';
  recordedFixture?: RecordedTranscriptFixture;
  accessMode?: string;
  localOnly?: boolean;
  publisher?: PortPublisher;
  gateServer?: PreviewGateServer;
  keepAlive?: boolean;
  ttlMs?: number;
  redeemTtlMs?: number;
  viewports?: readonly MobileViewportSpec[];
  filterValue?: string;
  oracle?: CsvOracleSpec;
  builder?: VoicePreviewBuilderFn;
  runCanaries?: boolean;
  verifyWithMobileBrowser?: boolean;
  allowUnverifiedCutoverForTest?: boolean;
  requireOsIsolation?: boolean;
  forbiddenCheckoutRoot?: string;
  browseBinOverride?: string;
  nowMs?: number;
}

export interface VoicePreviewBuildArtifact {
  revision: number;
  previousRevision: number | null;
  generation: number;
  accessMode: PreviewAccessMode;
  gateBaseUrl: string;
  publishUrl: string;
  redeemPath: string;
  redeemUrl: string;
  localRedeemUrl: string;
  redeemExpiresAt: number;
  isolationMode: FixtureServerHandle['isolationMode'];
  canary: IsolationCanaryResult | null;
  mobileCaptures: AuthenticatedMobileCaptureResult[];
  csvVerification: CsvVerificationResult | null;
  debugBundlePath: string;
  evidenceTier: 'tier1_offline_emulation';
  tier2RealPhoneRequired: true;
  revocationNotice: string;
  cleanup: () => Promise<void>;
}

export interface VoicePreviewResult {
  schema_version: 1;
  ok: boolean;
  status: 'built' | 'awaiting_clarification' | 'cancelled' | 'rejected' | 'failed';
  code?: IntakeRejectCode | string;
  reason?: string;
  session?: VoiceSession;
  transcript?: string;
  intent?: IntentSpec;
  heardIntentSummary?: string;
  questionId?: string;
  question?: string;
  expiresAtMs?: number;
  buildsLaunched: number;
  artifact?: VoicePreviewBuildArtifact;
  stageTimingsMs: Record<string, number>;
  evidenceTier: 'tier1_offline_emulation';
  tier2RealPhoneRequired: true;
  revocationNotice: string;
}

interface PreCutoverVerification {
  ok: true;
  captures: AuthenticatedMobileCaptureResult[];
  csvVerification: CsvVerificationResult | null;
  inspectHeaders?: string[];
  inspectRows?: string[][];
}

function collectHmacSecrets(hmacKey: string | Buffer, stateDir?: string, extra: readonly string[] = []): string[] {
  const secrets = new Set<string>();
  const add = (s: string) => { if (s && s.length >= 6) secrets.add(s); };
  if (typeof hmacKey === 'string') {
    add(hmacKey);
  } else {
    add(hmacKey.toString('utf8'));
    add(hmacKey.toString('hex'));
    add(hmacKey.toString('base64'));
  }
  if (stateDir) {
    try {
      const keyFile = path.join(stateDir, HMAC_KEY_FILE);
      if (fs.existsSync(keyFile) && !fs.lstatSync(keyFile).isSymbolicLink()) {
        const raw = fs.readFileSync(keyFile);
        add(raw.toString('hex'));
        add(raw.toString('base64'));
        add(raw.toString('utf8').trim());
      }
    } catch { /* ignore */ }
  }
  for (const s of extra) add(s);
  return Array.from(secrets);
}

function resolveTranscript(
  opts: VoicePreviewOperationOptions,
  admitAction: 'new_session' | 'clarification_reply' | 'follow_up_voice' | 'cancelled',
): { ok: true; text: string } | { ok: false; code: string; reason: string } {
  if (admitAction === 'clarification_reply' && (opts.envelope.media_kind === 'text' || opts.envelope.media_kind === 'callback_tap')) {
    const text = typeof opts.envelope.text === 'string' ? opts.envelope.text.trim() : '';
    if (!text) return { ok: false, code: 'VOICE_EMPTY_TRANSCRIPT', reason: 'Clarification reply text is empty' };
    return { ok: true, text };
  }
  const adapter = opts.sttAdapter ?? 'recorded';
  const rawSha = opts.envelope.audio_sha256 ?? '';
  const normSha = rawSha.toLowerCase();
  const fixtures: Record<string, RecordedTranscriptFixture> | undefined =
    opts.recordedFixture && normSha ? { [normSha]: opts.recordedFixture } : undefined;
  const req: SttRequest =
    adapter === 'local_onnx'
      ? { mode: 'local_onnx', allowLocalOnnx: true, audioPath: opts.audioPath ?? '', expectedSha256: normSha || undefined }
      : { mode: 'recorded', expectedSha256: normSha, audioBytes: opts.audioBytes, audioPath: opts.audioPath, fixtures };
  const res = transcribeVoiceAudio(req);
  if (!res.ok) return { ok: false, code: res.code, reason: res.reason };
  const trimmed = res.transcript.trim();
  if (!trimmed) return { ok: false, code: 'VOICE_EMPTY_TRANSCRIPT', reason: 'Transcribed speech is empty' };
  return { ok: true, text: trimmed };
}

function summarizeHeardIntent(intent: IntentSpec): string {
  const parts: string[] = [intent.action];
  if (intent.format) parts.push(`format=${intent.format}`);
  if (intent.rowScope !== 'unspecified') parts.push(`scope=${intent.rowScope}`);
  if (intent.excludedColumns.length > 0) parts.push(`omit=[${intent.excludedColumns.join(',')}]`);
  if (intent.correctionsApplied.length > 0) parts.push(`repairs=${intent.correctionsApplied.length}`);
  return parts.join(' | ');
}

function resolveActiveFilterValue(intent: IntentSpec, manifest: FixtureAppManifest, override?: string): string {
  if (override) return override;
  if (intent.rowScope === 'all_rows' && intent.filters.length === 0) return 'all';
  for (const f of intent.filters) {
    if (f.value && /^[a-z0-9_-]+$/i.test(f.value)) return f.value.toLowerCase();
  }
  return manifest.filterControl.defaultValue;
}

function ensurePrivateBundlesDir(stateDir: string): string {
  const bundlesDir = path.join(stateDir, 'bundles');
  if (fs.existsSync(bundlesDir)) {
    const st = fs.lstatSync(bundlesDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', 'bundles path must be a non-symlink directory');
    }
  } else {
    fs.mkdirSync(bundlesDir, { recursive: true, mode: 0o700 });
  }
  if (process.platform !== 'win32') fs.chmodSync(bundlesDir, 0o700);
  return bundlesDir;
}

function writeRedactedDebugBundle(
  stateDir: string,
  revision: number,
  untrustedPart: Record<string, unknown>,
  verifiedDigests: Record<string, unknown>,
  extraSecrets: readonly string[],
): string {
  const bundlesDir = ensurePrivateBundlesDir(stateDir);
  const outPath = path.join(bundlesDir, `rev-${revision}.json`);
  const safeUntrusted = redactPreviewSecrets(structuredClone(untrustedPart), extraSecrets) as Record<string, unknown>;
  const finalDoc = { ...safeUntrusted, ...verifiedDigests };
  atomicWriteSync(outPath, JSON.stringify(finalDoc, null, 2) + '\n', { mode: 0o600 });
  return outPath;
}

function validatePositiveMs(label: string, val: number | undefined): void {
  if (val === undefined) return;
  if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) {
    throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', `${label} must be a positive finite number`);
  }
}

function validateExtraServerArgs(args: readonly string[] | undefined): void {
  if (!args) return;
  for (const a of args) {
    const lower = a.toLowerCase();
    const key = lower.split('=')[0] ?? lower;
    if (FORBIDDEN_EXTRA_ARGS.has(key)) {
      throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', `Builder extraServerArgs cannot override ${key}`);
    }
  }
}

async function verifyFixturePreCutover(
  opts: VoicePreviewOperationOptions,
  captureRoot: string,
  serverUrl: string,
  manifest: FixtureAppManifest,
  intent: IntentSpec,
): Promise<PreCutoverVerification | { ok: false; code: string; reason: string }> {
  if (opts.verifyWithMobileBrowser === false) {
    if (!opts.allowUnverifiedCutoverForTest) {
      return { ok: false, code: 'VOICE_MOBILE_VERIFY_REQUIRED', reason: 'Mobile browser CSV verification cannot be skipped before live cutover' };
    }
    return { ok: true, captures: [], csvVerification: null };
  }
  const viewports = opts.viewports ?? DEFAULT_MOBILE_VIEWPORTS;
  if (viewports.length === 0) {
    return { ok: false, code: 'VOICE_MOBILE_VERIFY_FAILED', reason: 'At least one mobile viewport is required for verification' };
  }
  const filterValue = resolveActiveFilterValue(intent, manifest, opts.filterValue);
  const captures: AuthenticatedMobileCaptureResult[] = [];
  for (const vp of viewports) {
    if (!LABEL_RE.test(vp.label)) {
      return { ok: false, code: 'VOICE_MOBILE_VERIFY_FAILED', reason: `Invalid viewport label: ${vp.label}` };
    }
    const outDir = path.join(captureRoot, `verify-${vp.label}`);
    const cap = await captureAuthenticatedMobileCsv({
      url: serverUrl,
      viewport: vp,
      manifest,
      filterValue,
      outDir,
      browseBinOverride: opts.browseBinOverride,
    });
    captures.push(cap);
    if (!cap.ok) {
      return { ok: false, code: 'VOICE_MOBILE_VERIFY_FAILED', reason: `Mobile capture failed on ${vp.label}: ${cap.error ?? 'layout/download check failed'}` };
    }
  }
  const primarySha = captures[0]!.downloadedSha256;
  for (let i = 1; i < captures.length; i += 1) {
    if (captures[i]!.downloadedSha256 !== primarySha) {
      return { ok: false, code: 'VOICE_CSV_VIEWPORT_DIVERGENCE', reason: `Downloaded CSV bytes diverged between ${captures[0]!.viewport.label} and ${captures[i]!.viewport.label}` };
    }
  }
  const primaryBytes = captures[0]!.downloadedBytes;
  const parsed = parseCsvBytes(primaryBytes);
  if (parsed.errors.length > 0) {
    return { ok: false, code: 'VOICE_CSV_PARSE_FAILED', reason: parsed.errors.map((e) => e.message).join('; ') };
  }
  if (parsed.rawRows.length === 0) {
    return { ok: false, code: 'VOICE_CSV_EMPTY_ROWS', reason: 'Downloaded CSV contains zero data rows' };
  }
  const formulaFindings = auditFormulaCells(parsed);
  if (formulaFindings.length > 0) {
    return { ok: false, code: 'VOICE_CSV_FORMULA_UNSAFE', reason: `Unneutralized spreadsheet formula in ${formulaFindings[0]!.column} (row ${formulaFindings[0]!.row})` };
  }
  const lowerHeaders = parsed.headers.map((h) => h.toLowerCase());
  for (const col of intent.excludedColumns) {
    const cLow = col.toLowerCase();
    if (lowerHeaders.includes(cLow)) {
      return { ok: false, code: 'VOICE_CSV_FORBIDDEN_COLUMN', reason: `Excluded column ${col} still present in downloaded CSV` };
    }
    if (cLow.includes('email') && EMAIL_RE.test(primaryBytes.toString('utf8'))) {
      return { ok: false, code: 'VOICE_CSV_EMAIL_LEAK', reason: `Excluded column ${col} pattern leaked in downloaded CSV bytes` };
    }
  }
  let csvVerification: CsvVerificationResult | null = null;
  if (opts.oracle) {
    csvVerification = verifyCsvAgainstOracle(primaryBytes, opts.oracle);
    if (!csvVerification.ok) {
      return { ok: false, code: 'VOICE_CSV_ORACLE_FAILED', reason: csvVerification.violations.map((v) => `${v.code}: ${v.message}`).join('; ') };
    }
  }
  return { ok: true, captures, csvVerification, inspectHeaders: parsed.headers, inspectRows: parsed.rawRows };
}

async function publishVerifiedRevision(params: {
  opts: VoicePreviewOperationOptions;
  stateDir: string;
  accessMode: PreviewAccessMode;
  session: VoiceSession;
  intent: IntentSpec;
  transcript: string;
  serverHandle: FixtureServerHandle;
  canary: IsolationCanaryResult | null;
  verified: PreCutoverVerification;
  stageTimingsMs: Record<string, number>;
  teardownLocal: () => Promise<void>;
  setOwnedGate: (gate: PreviewGateServer) => void;
}): Promise<VoicePreviewBuildArtifact> {
  const { opts, stateDir, accessMode, session, intent, transcript, serverHandle, canary, verified, stageTimingsMs } = params;
  const tGateStart = Date.now();
  let gate = opts.gateServer ?? null;
  if (!gate) {
    gate = startPreviewGateServer({ stateDir, now: opts.nowMs ? () => opts.nowMs! : undefined });
    params.setOwnedGate(gate);
  }
  const staged = stageRevision({
    stateDir,
    upstreamUrl: serverHandle.url,
    gatePort: gate.port,
    title: `Voice Preview rev ${readPreviewState(stateDir).latestRev + 1}`,
    accessMode,
    ttlMs: opts.ttlMs,
    inspectData: verified.inspectHeaders
      ? { title: `Revision ${readPreviewState(stateDir).latestRev + 1} Export`, csvHeaders: verified.inspectHeaders, csvRows: verified.inspectRows }
      : undefined,
    now: opts.nowMs ? () => opts.nowMs! : undefined,
  });
  try {
    const cutover = await confirmCutover({
      stateDir,
      rev: staged.rev,
      gatePort: gate.port,
      publisher: opts.publisher,
      localOnly: opts.localOnly === true,
      expectedGeneration: staged.generation,
      now: opts.nowMs ? () => opts.nowMs! : undefined,
    });
    const minted = mintRedeemToken({
      stateDir,
      rev: cutover.rev,
      redeemTtlMs: opts.redeemTtlMs,
      now: opts.nowMs ? () => opts.nowMs! : undefined,
    });
    stageTimingsMs.gate_cutover = Date.now() - tGateStart;
    const localRedeemUrl = `${gate.baseUrl}${minted.redeemPath}`;
    const externalBase = cutover.publishUrl ? cutover.publishUrl.replace(/\/+$/, '') : gate.baseUrl;
    const redeemUrl = `${externalBase}${minted.redeemPath}`;
    const secrets = collectHmacSecrets(opts.hmacKey, stateDir, [minted.token]);
    const debugBundlePath = writeRedactedDebugBundle(
      stateDir,
      cutover.rev,
      {
        schema_version: 1,
        session_id: session.session_id,
        revision: cutover.rev,
        previous_revision: cutover.previousRev,
        generation: cutover.generation,
        access_mode: cutover.accessMode,
        evidence_tier: 'tier1_offline_emulation',
        tier2_real_phone_required: true,
        revocation_notice: REVOCATION_POLICY_NOTICE,
        transcript,
        heard_intent: summarizeHeardIntent(intent),
        corrections_applied: intent.correctionsApplied,
        isolation_mode: serverHandle.isolationMode,
        canary_ok: canary?.ok ?? null,
        stage_timings_ms: stageTimingsMs,
      },
      {
        mobile_captures: verified.captures.map((c) => ({
          viewport: c.viewport.label,
          ok: c.ok,
          viewportApplied: c.viewportApplied,
          scrollWidth: c.scrollWidth,
          innerWidth: c.innerWidth,
          minTapTargetWidth: c.minTapTargetWidth,
          minTapTargetHeight: c.minTapTargetHeight,
          downloadedSha256: c.downloadedSha256,
          inspectMatchesDownload: c.inspectMatchesDownload ?? null,
          parsedRowCardsCount: c.parsedRowCardsCount,
        })),
        csv_verification: verified.csvVerification
          ? { ok: verified.csvVerification.ok, sha256: verified.csvVerification.sha256, headers: verified.csvVerification.headers, rowCount: verified.csvVerification.rowCount }
          : null,
      },
      secrets,
    );
    const isolationMode = serverHandle.isolationMode;
    if (opts.keepAlive === false) {
      await teardownGate({ stateDir, publisher: opts.publisher, localOnly: opts.localOnly === true, now: opts.nowMs ? () => opts.nowMs! : undefined });
      await params.teardownLocal();
    }
    return {
      revision: cutover.rev,
      previousRevision: cutover.previousRev,
      generation: cutover.generation,
      accessMode: cutover.accessMode,
      gateBaseUrl: gate.baseUrl,
      publishUrl: cutover.publishUrl,
      redeemPath: minted.redeemPath,
      redeemUrl,
      localRedeemUrl,
      redeemExpiresAt: minted.expiresAt,
      isolationMode,
      canary,
      mobileCaptures: verified.captures,
      csvVerification: verified.csvVerification,
      debugBundlePath,
      evidenceTier: 'tier1_offline_emulation',
      tier2RealPhoneRequired: true,
      revocationNotice: REVOCATION_POLICY_NOTICE,
      cleanup: params.teardownLocal,
    };
  } catch (postErr) {
    try {
      const current = readPreviewState(stateDir, opts.nowMs ? () => opts.nowMs! : undefined);
      if (current.activeRev === staged.rev || current.pendingCutover?.toRev === staged.rev) {
        await teardownGate({ stateDir, publisher: opts.publisher, localOnly: opts.localOnly === true, now: opts.nowMs ? () => opts.nowMs! : undefined });
      }
    } catch { /* best-effort rollback only if staged.rev already promoted */ }
    throw postErr;
  }
}

async function buildVerifyAndPublish(
  opts: VoicePreviewOperationOptions,
  session: VoiceSession,
  intent: IntentSpec,
  transcript: string,
  stageTimingsMs: Record<string, number>,
): Promise<{ ok: true; artifact: VoicePreviewBuildArtifact } | { ok: false; code: string; reason: string }> {
  const accessMode = assertPrivateAccessMode(opts.accessMode ?? 'people');
  validatePositiveMs('ttlMs', opts.ttlMs);
  validatePositiveMs('redeemTtlMs', opts.redeemTtlMs);
  const stateDir = resolvePreviewStateDir(opts.stateDir);
  const secrets = collectHmacSecrets(opts.hmacKey, stateDir);
  const tBuildStart = Date.now();
  let sandbox: IsolatedSandbox | null = null;
  let captureRoot: string | null = null;
  let serverHandle: FixtureServerHandle | null = null;
  let ownedGate: PreviewGateServer | null = null;

  const teardownLocal = async () => {
    const srv = serverHandle; serverHandle = null;
    if (srv) { try { await srv.stop(); } catch { /* ignore */ } }
    const gate = ownedGate; ownedGate = null;
    if (gate) { try { gate.stop(); } catch { /* ignore */ } }
    const cap = captureRoot; captureRoot = null;
    if (cap) { try { fs.rmSync(cap, { recursive: true, force: true }); } catch { /* ignore */ } }
    const sb = sandbox; sandbox = null;
    if (sb) { try { sb.cleanup(); } catch { /* ignore */ } }
  };

  try {
    sandbox = createIsolatedFixtureRepo({
      fixtureDir: opts.fixtureSourceDir,
      forbiddenCheckoutRoot: opts.forbiddenCheckoutRoot,
    });
    captureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-cap-'));
    if (process.platform !== 'win32') fs.chmodSync(captureRoot, 0o700);
    const manifest = loadFixtureManifest(sandbox.repoDir);
    let canary: IsolationCanaryResult | null = null;
    if (opts.runCanaries !== false) {
      canary = await runIsolationCanaries(sandbox);
      if (!canary.ok) {
        await teardownLocal();
        return { ok: false, code: 'VOICE_SANDBOX_CANARY_FAILED', reason: 'Isolation or egress canary failed closed' };
      }
    }
    const candidateRev = readPreviewState(stateDir).latestRev + 1;
    const resolvedFilter = resolveActiveFilterValue(intent, manifest, opts.filterValue);
    const extraArgs: string[] = [manifest.revisionFlag, String(candidateRev)];
    if (manifest.defaultFilterFlag && /^[a-z0-9_-]+$/i.test(resolvedFilter)) {
      extraArgs.push(manifest.defaultFilterFlag, resolvedFilter);
    }
    if (intent.excludedColumns.length > 0) extraArgs.push(manifest.omitColumnsFlag, intent.excludedColumns.join(','));
    if (opts.builder) {
      const buildOut = await opts.builder({ sandbox, intent, revision: candidateRev, manifest });
      validateExtraServerArgs(buildOut?.extraServerArgs);
      if (buildOut?.edits && Object.keys(buildOut.edits).length > 0) {
        applyFixtureEdits(sandbox, Object.entries(buildOut.edits).map(([relativePath, content]) => ({ relativePath, content })));
      }
      if (buildOut?.extraServerArgs?.length) extraArgs.push(...buildOut.extraServerArgs);
    }
    serverHandle = await startFixtureServer(sandbox, {
      entryFile: manifest.entryFile,
      args: extraArgs,
      requireOsIsolation: opts.requireOsIsolation,
    });
    stageTimingsMs.build_and_start = Date.now() - tBuildStart;

    const tVerifyStart = Date.now();
    const verified = await verifyFixturePreCutover(opts, captureRoot, serverHandle.url, manifest, intent);
    stageTimingsMs.verify_pre_cutover = Date.now() - tVerifyStart;
    if (!verified.ok) {
      await teardownLocal();
      return { ok: false, code: verified.code, reason: redactPreviewText(verified.reason, secrets) };
    }
    const artifact = await publishVerifiedRevision({
      opts, stateDir, accessMode, session, intent, transcript, serverHandle, canary, verified, stageTimingsMs, teardownLocal,
      setOwnedGate: (g) => { ownedGate = g; },
    });
    return { ok: true, artifact };
  } catch (err) {
    await teardownLocal();
    const msg = redactPreviewText(err instanceof Error ? err.message : String(err), secrets);
    if (err instanceof VoicePreviewError) return { ok: false, code: err.code, reason: msg };
    return { ok: false, code: 'VOICE_PREVIEW_BUILD_ERROR', reason: msg };
  }
}

function matchesTurnMode(mode: 'run' | 'clarify' | 'followup', action: 'new_session' | 'clarification_reply' | 'follow_up_voice'): boolean {
  if (mode === 'run') return action === 'new_session';
  if (mode === 'clarify') return action === 'clarification_reply';
  return action === 'follow_up_voice';
}

async function executeVoiceTurn(
  mode: 'run' | 'clarify' | 'followup',
  opts: VoicePreviewOperationOptions,
): Promise<VoicePreviewResult> {
  const stageTimingsMs: Record<string, number> = {};
  const stateDir = resolvePreviewStateDir(opts.stateDir);
  const secrets = collectHmacSecrets(opts.hmacKey, stateDir);
  const baseMeta = {
    schema_version: 1 as const,
    evidenceTier: 'tier1_offline_emulation' as const,
    tier2RealPhoneRequired: true as const,
    revocationNotice: REVOCATION_POLICY_NOTICE,
  };
  try {
    assertPrivateAccessMode(opts.accessMode ?? 'people');
    validatePositiveMs('ttlMs', opts.ttlMs);
    validatePositiveMs('redeemTtlMs', opts.redeemTtlMs);
  } catch (err) {
    const code = err instanceof VoicePreviewError ? err.code : 'VOICE_PREVIEW_PUBLIC_FORBIDDEN';
    return { ...baseMeta, ok: false, status: 'rejected', code, reason: redactPreviewText(err instanceof Error ? err.message : String(err), secrets), buildsLaunched: 0, stageTimingsMs };
  }

  const ledgerPath = opts.ledgerPath ?? path.join(stateDir, 'intake-ledger.json');
  const tIntake = Date.now();
  const admitted = admitVoiceEnvelope(ledgerPath, opts.envelope, {
    hmacKey: opts.hmacKey,
    audioBytes: opts.audioBytes,
    audioPath: opts.audioPath,
    nowMs: opts.nowMs,
    startNewSession: mode === 'run',
  });
  stageTimingsMs.intake = Date.now() - tIntake;
  if (!admitted.ok) {
    return { ...baseMeta, ok: false, status: 'rejected', code: admitted.code, reason: redactPreviewText(admitted.reason, secrets), session: admitted.session, buildsLaunched: 0, stageTimingsMs };
  }
  if (admitted.action === 'cancelled') {
    return { ...baseMeta, ok: true, status: 'cancelled', session: admitted.session, buildsLaunched: 0, stageTimingsMs };
  }
  if (!matchesTurnMode(mode, admitted.action)) {
    const aborted = abortPendingIntent(ledgerPath, admitted.session.session_id, { nowMs: opts.nowMs });
    return { ...baseMeta, ok: false, status: 'rejected', code: 'VOICE_MODE_MISMATCH', reason: `Command ${mode} does not match admitted action ${admitted.action}`, session: aborted.ok ? aborted.session : admitted.session, buildsLaunched: 0, stageTimingsMs };
  }

  let transcript = '';
  let intent: IntentSpec;
  try {
    const tStt = Date.now();
    const transcribed = resolveTranscript(opts, admitted.action);
    stageTimingsMs.stt = Date.now() - tStt;
    if (!transcribed.ok) {
      const aborted = abortPendingIntent(ledgerPath, admitted.session.session_id, { nowMs: opts.nowMs });
      return { ...baseMeta, ok: false, status: 'failed', code: transcribed.code, reason: redactPreviewText(transcribed.reason, secrets), session: aborted.ok ? aborted.session : admitted.session, buildsLaunched: 0, stageTimingsMs };
    }
    transcript = transcribed.text;
    const tIntent = Date.now();
    if (mode === 'clarify') {
      const resolved = resolveClarification(admitted.session.intent ?? parseIntent(''), transcript, {
        clarificationsUsed: admitted.session.clarifications_used,
        maxClarifications: admitted.session.max_clarifications,
      });
      if (!resolved.ok) {
        const exhausted = recordSessionIntent(ledgerPath, admitted.session.session_id, resolved.spec, { nowMs: opts.nowMs });
        return { ...baseMeta, ok: false, status: 'rejected', code: resolved.code, reason: redactPreviewText(resolved.reason, secrets), session: exhausted.session ?? admitted.session, transcript, intent: resolved.spec, buildsLaunched: 0, stageTimingsMs };
      }
      intent = resolved.spec;
    } else if (mode === 'followup') {
      intent = applyFollowUpIntent(admitted.session.intent, transcript);
    } else {
      intent = parseIntent(transcript);
    }
    stageTimingsMs.intent = Date.now() - tIntent;
  } catch (err) {
    const aborted = abortPendingIntent(ledgerPath, admitted.session.session_id, { nowMs: opts.nowMs });
    return { ...baseMeta, ok: false, status: 'failed', code: 'VOICE_INTENT_ERROR', reason: redactPreviewText(err instanceof Error ? err.message : String(err), secrets), session: aborted.ok ? aborted.session : admitted.session, buildsLaunched: 0, stageTimingsMs };
  }

  if (!intent.needsClarification && intent.action !== 'cancel' && intent.format && intent.format !== 'csv' && !opts.builder) {
    const aborted = abortPendingIntent(ledgerPath, admitted.session.session_id, { nowMs: opts.nowMs });
    return {
      ...baseMeta,
      ok: false,
      status: 'rejected',
      code: 'VOICE_UNSUPPORTED_FORMAT',
      reason: `Only csv export is supported without a custom builder (requested: ${intent.format})`,
      session: aborted.ok ? aborted.session : admitted.session,
      transcript,
      intent,
      buildsLaunched: 0,
      stageTimingsMs,
    };
  }
  const recorded = recordSessionIntent(ledgerPath, admitted.session.session_id, intent, { nowMs: opts.nowMs });
  if (!recorded.ok) {
    return { ...baseMeta, ok: false, status: 'rejected', code: recorded.code, reason: redactPreviewText(recorded.reason, secrets), session: recorded.session, transcript, intent, buildsLaunched: 0, stageTimingsMs };
  }
  if (recorded.state === 'cancelled') {
    return { ...baseMeta, ok: true, status: 'cancelled', session: recorded.session, transcript, intent, buildsLaunched: 0, stageTimingsMs };
  }
  if (recorded.state === 'awaiting_clarification') {
    return { ...baseMeta, ok: true, status: 'awaiting_clarification', session: recorded.session, transcript, intent, heardIntentSummary: summarizeHeardIntent(intent), questionId: recorded.questionId, question: recorded.question, expiresAtMs: recorded.expiresAtMs, buildsLaunched: 0, stageTimingsMs };
  }

  const built = await buildVerifyAndPublish(opts, recorded.session, intent, transcript, stageTimingsMs);
  if (!built.ok) {
    return { ...baseMeta, ok: false, status: 'failed', code: built.code, reason: built.reason, session: recorded.session, transcript, intent, heardIntentSummary: summarizeHeardIntent(intent), buildsLaunched: recorded.session.builds_launched, stageTimingsMs };
  }
  return { ...baseMeta, ok: true, status: 'built', session: recorded.session, transcript, intent, heardIntentSummary: summarizeHeardIntent(intent), buildsLaunched: recorded.session.builds_launched, artifact: built.artifact, stageTimingsMs };
}

export function runVoicePreview(opts: VoicePreviewOperationOptions): Promise<VoicePreviewResult> {
  return executeVoiceTurn('run', opts);
}

export function clarifyVoicePreview(opts: VoicePreviewOperationOptions): Promise<VoicePreviewResult> {
  return executeVoiceTurn('clarify', opts);
}

export function followupVoicePreview(opts: VoicePreviewOperationOptions): Promise<VoicePreviewResult> {
  return executeVoiceTurn('followup', opts);
}
