import { afterAll, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { verifyCsvAgainstOracle, type CsvOracleSpec } from '../lib/csv-verify';
import { spawnSync } from '../lib/spawn-sync';
import { compareVoiceVsOrdinaryHandoff, runVoicePreviewDoctor } from '../lib/voice-preview/doctor';
import { computeAudioSha256, signVoiceEnvelope, type UnsignedVoiceEnvelope } from '../lib/voice-preview/intake';
import { hasPlaywrightChromiumCache, resolveBrowseBinary, resolveSystemChromiumPath } from '../lib/voice-preview/isolated-runner';
import { captureAuthenticatedMobileCsv, loadFixtureManifest } from '../lib/voice-preview/mobile-capture';
import {
  clarifyVoicePreview,
  followupVoicePreview,
  runVoicePreview,
} from '../lib/voice-preview/orchestrator';
import {
  REVOCATION_POLICY_NOTICE,
  createLocalPortPublisher,
  mintRedeemToken,
  readPreviewState,
  startPreviewGateServer,
  teardownGate,
} from '../lib/voice-preview/preview-gate';
import { ALL_CONTACT_COLUMNS, SYNTHETIC_CONTACTS } from './fixtures/voice-preview/contacts-app/data';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const CONTACTS_FIXTURE_DIR = path.join(REPO_ROOT, 'test/fixtures/voice-preview/contacts-app');
const CLI_BIN = path.join(REPO_ROOT, 'bin/gstack-voice-preview');
const HMAC_KEY = 'test-e2e-voice-preview-hmac-key-0123456789abcdef';
const FAKE_OGG_BYTES = Buffer.from('OggS\x00\x02synthetic-voice-note-e2e-payload', 'binary');
const FAKE_OGG_SHA = computeAudioSha256(FAKE_OGG_BYTES);
const BROWSE_BIN = resolveBrowseBinary();
const HAS_MOBILE_BROWSER = Boolean(
  process.platform !== 'win32' && BROWSE_BIN && (hasPlaywrightChromiumCache() || resolveSystemChromiumPath() || process.env.GSTACK_CHROMIUM_PATH),
);

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
});

function makeSignedVoiceEnvelope(
  overrides: Partial<UnsignedVoiceEnvelope> & { update_id: number; message_id: number },
  hmacKey: string | Buffer = HMAC_KEY,
) {
  const base: UnsignedVoiceEnvelope = {
    schema_version: 1,
    update_id: overrides.update_id,
    chat_id: overrides.chat_id ?? 'chat-e2e-1',
    message_id: overrides.message_id,
    sent_at_ms: overrides.sent_at_ms ?? Date.now(),
    media_kind: overrides.media_kind ?? 'voice_note',
    sender_id: overrides.sender_id ?? 'owner-1',
    sender_verified_owner: overrides.sender_verified_owner ?? true,
    is_forwarded: overrides.is_forwarded ?? false,
    is_quoted: overrides.is_quoted ?? false,
    voice_provenance:
      overrides.media_kind && overrides.media_kind !== 'voice_note'
        ? overrides.voice_provenance
        : overrides.voice_provenance ?? { source: 'recorded_fixture', mime_type: 'audio/ogg', duration_seconds: 6, filename: 'clip.ogg' },
    audio_sha256: overrides.media_kind && overrides.media_kind !== 'voice_note' ? overrides.audio_sha256 : overrides.audio_sha256 ?? FAKE_OGG_SHA,
    text: overrides.text,
    session_id: overrides.session_id,
    reply_to_question_id: overrides.reply_to_question_id,
  };
  return signVoiceEnvelope(base, hmacKey);
}

function buildContactsOracle(omitColumns: string[]): CsvOracleSpec {
  const omitted = new Set(omitColumns.map((c) => c.toLowerCase()));
  const expectedColumns = ALL_CONTACT_COLUMNS.filter((c) => !omitted.has(c));
  const activeRows = SYNTHETIC_CONTACTS.filter((r) => r.status === 'active');
  const hiddenRows = SYNTHETIC_CONTACTS.filter((r) => r.status !== 'active');
  const expectedRows = activeRows.map((row) => {
    const rec: Record<string, string> = {};
    for (const col of expectedColumns) rec[col] = String(row[col]);
    return rec;
  });
  return {
    expectedColumns,
    expectedRows,
    forbiddenColumns: omitColumns,
    excludedValues: hiddenRows.map((r) => r.name),
    requireFormulaSafe: true,
    forbidEmailPattern: omitted.has('email'),
    acceptNeutralizedExpected: true,
  };
}

async function redeemToCookie(redeemUrl: string): Promise<{ cookie: string; status: number; location: string | null }> {
  const res = await fetch(redeemUrl, { redirect: 'manual' });
  const setCookie = res.headers.get('set-cookie') ?? '';
  const cookie = setCookie.split(';')[0] ?? '';
  return { cookie, status: res.status, location: res.headers.get('location') };
}

// Waits until a --serve process has written its redeem URL. One that ended first never will: fail then, with what it said.
async function waitForRedeemUrl(child: ChildProcess, redeemOut: string): Promise<void> {
  let said = '';
  child.stdout?.on('data', (c) => { said += String(c); });
  child.stderr?.on('data', (c) => { said += String(c); });
  const deadline = Date.now() + 45_000;
  while (!fs.existsSync(redeemOut) && Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`the preview process ended with exit code ${child.exitCode} before it was live:\n${said}`);
    await Bun.sleep(100);
  }
}

async function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const ended = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.kill('SIGTERM');
  await ended;
}

describe('voice-preview end-to-end orchestrator, doctor, baseline, and CLI', () => {
  test('doctor preflight, CLI help/usage/public-ban/redaction/local-only fail-closed checks', () => {
    const tmp = makeTempDir('vp-cli-');
    const doc = runVoicePreviewDoctor({ stateDir: path.join(tmp, 'ro-state') });
    expect(doc.external_api_spend_usd).toBe(0);
    expect(doc.evidence_tier).toBe('tier1_offline_emulation');
    expect(doc.tier2_real_phone_required).toBe(true);
    expect(fs.existsSync(path.join(tmp, 'ro-state'))).toBe(false);

    const helpOk = spawnSync(process.execPath, [...bunIsolationArgs(), CLI_BIN, '--help'], { encoding: 'utf8', timeout: 10_000 });
    expect(helpOk.status).toBe(0);
    const bogusHelp = spawnSync(process.execPath, [...bunIsolationArgs(), CLI_BIN, 'bogus', '--help'], { encoding: 'utf8', timeout: 10_000 });
    expect(bogusHelp.status).toBe(2);
    const leakProbe = spawnSync(process.execPath, [...bunIsolationArgs(), CLI_BIN, '--hmac-key=SUPER_SECRET_LEAK_TOKEN_999'], { encoding: 'utf8', timeout: 10_000 });
    expect(leakProbe.status).toBe(2);
    expect(leakProbe.stderr).not.toContain('SUPER_SECRET_LEAK_TOKEN_999');

    const envPath = path.join(tmp, 'env.json');
    const keyPath = path.join(tmp, 'hmac.key');
    const audioPath = path.join(tmp, 'clip.ogg');
    fs.writeFileSync(keyPath, HMAC_KEY, { mode: 0o600 });
    fs.writeFileSync(audioPath, FAKE_OGG_BYTES);
    fs.writeFileSync(envPath, JSON.stringify(makeSignedVoiceEnvelope({ update_id: 9001, message_id: 1 })));

    const badAdapter = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), CLI_BIN, 'run', '--envelope', envPath, '--fixture', CONTACTS_FIXTURE_DIR, '--hmac-key-file', keyPath, '--stt-adapter', 'bogus'],
      { encoding: 'utf8', timeout: 10_000 },
    );
    expect(badAdapter.status).toBe(2);

    const pubRes = spawnSync(
      process.execPath,
      [
        ...bunIsolationArgs(), CLI_BIN, 'run',
        '--envelope', envPath, '--fixture', CONTACTS_FIXTURE_DIR, '--audio', audioPath,
        '--hmac-key-file', keyPath, '--transcript', 'add CSV export for filtered rows',
        '--access-mode', 'public', '--local-only', '--state-dir', path.join(tmp, 'state'), '--json',
      ],
      { encoding: 'utf8', timeout: 15_000 },
    );
    expect(pubRes.status).toBe(3);
    expect(pubRes.stdout).not.toContain(HMAC_KEY);
    const pubJson = JSON.parse(pubRes.stdout);
    expect(pubJson.ok).toBe(false);
    expect(pubJson.code).toBe('VOICE_PREVIEW_PUBLIC_FORBIDDEN');
  });

  test('manifest security: rejects missing manifest, symlinked manifest, entryFile flags/traversal, and non-string selectors', () => {
    const tmp = makeTempDir('vp-manifest-');
    expect(() => loadFixtureManifest(tmp)).toThrow(/Missing required voice-preview\.manifest\.json/);

    const symDir = path.join(tmp, 'sym');
    fs.mkdirSync(symDir);
    const outsideFile = path.join(tmp, 'secret.txt');
    fs.writeFileSync(outsideFile, 'NOT_JSON_SECRET');
    fs.symlinkSync(outsideFile, path.join(symDir, 'voice-preview.manifest.json'));
    expect(() => loadFixtureManifest(symDir)).toThrow(/regular non-symlink/);

    const badFlagDir = path.join(tmp, 'bad-flag');
    fs.mkdirSync(badFlagDir);
    fs.writeFileSync(path.join(badFlagDir, 'server.ts'), 'export {};');
    fs.writeFileSync(
      path.join(badFlagDir, 'voice-preview.manifest.json'),
      JSON.stringify({ schema_version: 1, entryFile: '--env-file=/etc/passwd', filterControl: { kind: 'click', selectorTemplate: '#a', defaultValue: 'all' }, exportTriggerSelector: '#b' }),
    );
    expect(() => loadFixtureManifest(badFlagDir)).toThrow(/entryFile/);

    fs.writeFileSync(path.join(badFlagDir, '--env-file'), 'export {};');
    fs.writeFileSync(
      path.join(badFlagDir, 'voice-preview.manifest.json'),
      JSON.stringify({ schema_version: 1, entryFile: './--env-file', filterControl: { kind: 'click', selectorTemplate: '#a', defaultValue: 'all' }, exportTriggerSelector: '#b' }),
    );
    expect(() => loadFixtureManifest(badFlagDir)).toThrow(/normalized path/);

    const danglingLink = path.join(tmp, 'dangling-state');
    fs.symlinkSync(path.join(tmp, 'nonexistent-target'), danglingLink);
    const danglingDoc = runVoicePreviewDoctor({ stateDir: danglingLink });
    expect(danglingDoc.checks.find((c) => c.name === 'state_root')?.ok).toBe(false);

    const badSelDir = path.join(tmp, 'bad-sel');
    fs.mkdirSync(badSelDir);
    fs.writeFileSync(path.join(badSelDir, 'server.ts'), 'export {};');
    fs.writeFileSync(
      path.join(badSelDir, 'voice-preview.manifest.json'),
      JSON.stringify({ schema_version: 1, entryFile: 'server.ts', filterControl: { kind: 'click', selectorTemplate: '#a', defaultValue: 'all' }, exportTriggerSelector: '#b', saveCsvSelector: { toString: 'evil' } }),
    );
    expect(() => loadFixtureManifest(badSelDir)).toThrow(/non-empty string/);
  });

  test('directional baseline comparison: voice mid-note repair vs ordinary text handoff and naive first-clause', () => {
    const report = compareVoiceVsOrdinaryHandoff([
      { id: 'repair-1', spokenTranscript: 'Add CSV export for all rows, wait actually only filtered rows', typedBaselineText: 'Add CSV export for filtered rows only', expectedRowScope: 'filtered_only', expectedFormat: 'csv' },
      { id: 'repair-2', spokenTranscript: 'Export every row to CSV — wait no, only what matches the active filter', typedBaselineText: 'Export only filtered rows to CSV', expectedRowScope: 'filtered_only', expectedFormat: 'csv' },
      { id: 'repair-3', spokenTranscript: 'Export all rows as JSON; on second thought make it CSV and only filtered rows', typedBaselineText: 'Export only filtered rows as CSV', expectedRowScope: 'filtered_only', expectedFormat: 'csv' },
    ]);
    expect(report.framing).toBe('directional_feasibility');
    expect(report.perItemWeightPp).toBe(33.3);
    expect(report.caveat.toLowerCase()).toContain('directional');
    expect(report.caveat.toLowerCase()).toContain('not statistical');
    expect(report.ordinaryHandoffSummary.voiceRepairPassRatePct).toBe(100);
    expect(report.ordinaryHandoffSummary.ordinaryTextPassRatePct).toBe(100);
    expect(report.ordinaryHandoffSummary.naiveFirstClausePassRatePct).toBe(0);
    expect(report.ordinaryHandoffSummary.voiceMeetsOrBeatsOrdinary).toBe(true);
    expect(report.ordinaryHandoffSummary.voiceBeatsNaiveByPp).toBe(100);
  });

  test('ambiguous voice note asks once with 0 builds, rejects unsigned/wrong/misplaced replies, and resumes on bound tap reply', async () => {
    const stateDir = makeTempDir('vp-clarify-');
    const misplaced = await clarifyVoicePreview({
      envelope: makeSignedVoiceEnvelope({ update_id: 200, message_id: 1, chat_id: 'chat-misplaced' }),
      hmacKey: HMAC_KEY,
      fixtureSourceDir: CONTACTS_FIXTURE_DIR,
      stateDir,
      audioBytes: FAKE_OGG_BYTES,
      recordedFixture: { transcript: 'add CSV export for filtered rows' },
      verifyWithMobileBrowser: false,
      allowUnverifiedCutoverForTest: true,
      localOnly: true,
      runCanaries: false,
    });
    expect(misplaced.ok).toBe(false);
    expect(misplaced.code).toBe('VOICE_MODE_MISMATCH');
    expect(misplaced.buildsLaunched).toBe(0);

    const vague = await runVoicePreview({
      envelope: makeSignedVoiceEnvelope({ update_id: 201, message_id: 1, chat_id: 'chat-clarify' }),
      hmacKey: HMAC_KEY,
      fixtureSourceDir: CONTACTS_FIXTURE_DIR,
      stateDir,
      audioBytes: FAKE_OGG_BYTES,
      recordedFixture: { transcript: 'make the list better' },
      verifyWithMobileBrowser: false,
      allowUnverifiedCutoverForTest: true,
      localOnly: true,
      runCanaries: false,
    });
    expect(vague.ok).toBe(true);
    expect(vague.status).toBe('awaiting_clarification');
    expect(vague.buildsLaunched).toBe(0);
    expect(vague.questionId).toBeTruthy();

    const unsigned = await clarifyVoicePreview({
      envelope: {
        schema_version: 1, update_id: 202, chat_id: 'chat-clarify', message_id: 2, sent_at_ms: Date.now(),
        media_kind: 'callback_tap', sender_id: 'owner-1', sender_verified_owner: true, is_forwarded: false, is_quoted: false,
        text: 'Export CSV of only filtered rows', session_id: vague.session!.session_id, reply_to_question_id: vague.questionId!,
      },
      hmacKey: HMAC_KEY,
      fixtureSourceDir: CONTACTS_FIXTURE_DIR,
      stateDir,
      verifyWithMobileBrowser: false,
      allowUnverifiedCutoverForTest: true,
      localOnly: true,
      runCanaries: false,
    });
    expect(unsigned.ok).toBe(false);
    expect(unsigned.code).toBe('VOICE_ENVELOPE_UNSIGNED');
    expect(unsigned.buildsLaunched).toBe(0);

    const wrongQ = await clarifyVoicePreview({
      envelope: makeSignedVoiceEnvelope({
        update_id: 203, message_id: 2, chat_id: 'chat-clarify', media_kind: 'callback_tap',
        text: 'Export CSV of only filtered rows', session_id: vague.session!.session_id, reply_to_question_id: 'wrong-question-id',
      }),
      hmacKey: HMAC_KEY,
      fixtureSourceDir: CONTACTS_FIXTURE_DIR,
      stateDir,
      verifyWithMobileBrowser: false,
      allowUnverifiedCutoverForTest: true,
      localOnly: true,
      runCanaries: false,
    });
    expect(wrongQ.ok).toBe(false);
    expect(wrongQ.code).toBe('VOICE_QUESTION_MISMATCH');
    expect(wrongQ.buildsLaunched).toBe(0);

    const resumed = await clarifyVoicePreview({
      envelope: makeSignedVoiceEnvelope({
        update_id: 204, message_id: 3, chat_id: 'chat-clarify', media_kind: 'callback_tap',
        text: 'Export CSV of only filtered active rows', session_id: vague.session!.session_id, reply_to_question_id: vague.questionId!,
      }),
      hmacKey: HMAC_KEY,
      fixtureSourceDir: CONTACTS_FIXTURE_DIR,
      stateDir,
      verifyWithMobileBrowser: false,
      allowUnverifiedCutoverForTest: true,
      localOnly: true,
      runCanaries: false,
      keepAlive: false,
    });
    expect(resumed.ok).toBe(true);
    expect(resumed.status).toBe('built');
    expect(resumed.buildsLaunched).toBe(1);
    expect(resumed.intent?.rowScope).toBe('filtered_only');
    expect(readPreviewState(stateDir).activeRev).toBeNull();

    // Non-CSV format fails closed without a custom builder
    const jsonReq = await runVoicePreview({
      envelope: makeSignedVoiceEnvelope({ update_id: 205, message_id: 4, chat_id: 'chat-json-unsupported' }),
      hmacKey: HMAC_KEY,
      fixtureSourceDir: CONTACTS_FIXTURE_DIR,
      stateDir,
      audioBytes: FAKE_OGG_BYTES,
      recordedFixture: { transcript: 'Export all rows as JSON' },
      verifyWithMobileBrowser: false,
      allowUnverifiedCutoverForTest: true,
      localOnly: true,
      runCanaries: false,
    });
    expect(jsonReq.ok).toBe(false);
    expect(jsonReq.code).toBe('VOICE_UNSUPPORTED_FORMAT');
    expect(jsonReq.buildsLaunched).toBe(0);

    // Failing publisher during confirmCutover reconciles/tears down pendingCutover cleanly (no wedged state)
    const cutoverFailState = makeTempDir('vp-cutover-fail-');
    const failingPublisher = {
      async publish() { throw new Error('simulated publish outage'); },
      async unpublish() {},
    };
    const failedCut = await runVoicePreview({
      envelope: makeSignedVoiceEnvelope({ update_id: 206, message_id: 1, chat_id: 'chat-cutover-fail' }),
      hmacKey: HMAC_KEY,
      fixtureSourceDir: CONTACTS_FIXTURE_DIR,
      stateDir: cutoverFailState,
      audioBytes: FAKE_OGG_BYTES,
      recordedFixture: { transcript: 'Add CSV export for filtered rows' },
      publisher: failingPublisher,
      verifyWithMobileBrowser: false,
      allowUnverifiedCutoverForTest: true,
      runCanaries: false,
    });
    expect(failedCut.ok).toBe(false);
    expect(readPreviewState(cutoverFailState).pendingCutover).toBeNull();
    expect(readPreviewState(cutoverFailState).activeRev).toBeNull();

    // External publisher URL flows into user-facing redeemUrl while preserving localRedeemUrl
    const extState = makeTempDir('vp-ext-pub-');
    const extPublisher = {
      async publish(req: { rev: number; port: number; title: string; accessMode: string }) {
        return { handle: `ext-${req.rev}`, url: 'https://preview.example.test', accessMode: req.accessMode as 'people' };
      },
      async unpublish() {},
    };
    const extRes = await runVoicePreview({
      envelope: makeSignedVoiceEnvelope({ update_id: 207, message_id: 1, chat_id: 'chat-ext-pub' }),
      hmacKey: HMAC_KEY,
      fixtureSourceDir: CONTACTS_FIXTURE_DIR,
      stateDir: extState,
      audioBytes: FAKE_OGG_BYTES,
      recordedFixture: { transcript: 'Add CSV export for filtered rows' },
      publisher: extPublisher,
      verifyWithMobileBrowser: false,
      allowUnverifiedCutoverForTest: true,
      runCanaries: false,
      keepAlive: false,
    });
    expect(extRes.ok).toBe(true);
    expect(extRes.artifact!.publishUrl).toBe('https://preview.example.test');
    expect(extRes.artifact!.redeemUrl.startsWith('https://preview.example.test/__preview/redeem?token=')).toBe(true);
    expect(extRes.artifact!.localRedeemUrl.startsWith(extRes.artifact!.gateBaseUrl)).toBe(true);
  });

  test.skipIf(!HAS_MOBILE_BROWSER)(
    'CLI happy paths: one-shot verify_only tears down cleanly with no [Circular], --local-only fails closed, and --serve --redeem-out serves live HTTP 200 until SIGTERM',
    async () => {
      const tmp = makeTempDir('vp-cli-happy-');
      const stateOneShot = path.join(tmp, 'state-oneshot');
      const keyPath = path.join(tmp, 'hmac.key');
      const audioPath = path.join(tmp, 'clip.ogg');
      const transcriptPath = path.join(tmp, 'transcript.txt');
      const envPath1 = path.join(tmp, 'env1.json');
      fs.writeFileSync(keyPath, HMAC_KEY, { mode: 0o600 });
      fs.writeFileSync(audioPath, FAKE_OGG_BYTES);
      fs.writeFileSync(transcriptPath, 'Add CSV export for all rows, wait actually only filtered rows');
      fs.writeFileSync(envPath1, JSON.stringify(makeSignedVoiceEnvelope({ update_id: 9101, message_id: 1, chat_id: 'cli-1' })));

      const noLocalOnly = spawnSync(
        process.execPath,
        [...bunIsolationArgs(), CLI_BIN, 'run', '--envelope', envPath1, '--fixture', CONTACTS_FIXTURE_DIR, '--audio', audioPath, '--hmac-key-file', keyPath, '--transcript-file', transcriptPath, '--state-dir', path.join(tmp, 'state-nolocal'), '--json'],
        { encoding: 'utf8', timeout: 60_000 },
      );
      expect(noLocalOnly.status).toBe(3);

      const oneShot = spawnSync(
        process.execPath,
        [...bunIsolationArgs(), CLI_BIN, 'run', '--envelope', envPath1, '--fixture', CONTACTS_FIXTURE_DIR, '--audio', audioPath, '--hmac-key-file', keyPath, '--transcript-file', transcriptPath, '--local-only', '--state-dir', stateOneShot, '--json'],
        { encoding: 'utf8', timeout: 60_000 },
      );
      expect(oneShot.status).toBe(0);
      expect(oneShot.stdout).not.toContain('[Circular]');
      expect(oneShot.stdout).not.toContain(HMAC_KEY);
      const oneJson = JSON.parse(oneShot.stdout);
      expect(oneJson.ok).toBe(true);
      expect(oneJson.mode).toBe('verify_only');
      expect(oneJson.intent?.rowScope).toBe('filtered_only');
      expect(readPreviewState(stateOneShot).activeRev).toBeNull();

      const stateServe = path.join(tmp, 'state-serve');
      const envPath2 = path.join(tmp, 'env2.json');
      const redeemOut = path.join(tmp, 'redeem.url');
      fs.writeFileSync(envPath2, JSON.stringify(makeSignedVoiceEnvelope({ update_id: 9102, message_id: 1, chat_id: 'cli-serve' })));
      const child = spawn(
        process.execPath,
        [...bunIsolationArgs(), CLI_BIN, 'run', '--envelope', envPath2, '--fixture', CONTACTS_FIXTURE_DIR, '--audio', audioPath, '--hmac-key-file', keyPath, '--transcript-file', transcriptPath, '--local-only', '--serve', '--redeem-out', redeemOut, '--state-dir', stateServe, '--json'],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stdout = '';
      child.stdout?.on('data', (c) => { stdout += String(c); });
      try {
        await waitForRedeemUrl(child, redeemOut);
        expect(fs.existsSync(redeemOut)).toBe(true);
        if (process.platform !== 'win32') expect(fs.statSync(redeemOut).mode & 0o777).toBe(0o600);
        const redeemUrl = fs.readFileSync(redeemOut, 'utf8').trim();
        expect(stdout).not.toContain(redeemUrl);
        const auth = await redeemToCookie(redeemUrl);
        expect(auth.status).toBe(302);
        const liveRes = await fetch(new URL('/', redeemUrl), { headers: { cookie: auth.cookie } });
        expect(liveRes.status).toBe(200);

        // Supersede rev 1 with rev 2 via a second --serve process; stopping rev 1 MUST NOT revoke rev 2!
        const rev1SessionId = JSON.parse(stdout).session.session_id as string;
        const envPath3 = path.join(tmp, 'env3.json');
        const transcriptPath2 = path.join(tmp, 'transcript2.txt');
        const redeemOut2 = path.join(tmp, 'redeem2.url');
        fs.writeFileSync(transcriptPath2, 'remove email');
        fs.writeFileSync(envPath3, JSON.stringify(makeSignedVoiceEnvelope({ update_id: 9103, message_id: 2, chat_id: 'cli-serve', session_id: rev1SessionId })));
        const child2 = spawn(
          process.execPath,
          [...bunIsolationArgs(), CLI_BIN, 'followup', '--envelope', envPath3, '--fixture', CONTACTS_FIXTURE_DIR, '--audio', audioPath, '--hmac-key-file', keyPath, '--transcript-file', transcriptPath2, '--local-only', '--serve', '--redeem-out', redeemOut2, '--state-dir', stateServe, '--json'],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        );
        try {
          await waitForRedeemUrl(child2, redeemOut2);
          expect(fs.existsSync(redeemOut2)).toBe(true);
          expect(readPreviewState(stateServe).activeRev).toBe(2);

          // Stop superseded rev-1 process — rev 2 MUST stay active and reachable (HTTP 200)!
          await stopProcess(child);
          expect(readPreviewState(stateServe).activeRev).toBe(2);

          const redeemUrl2 = fs.readFileSync(redeemOut2, 'utf8').trim();
          const auth2 = await redeemToCookie(redeemUrl2);
          expect(auth2.status).toBe(302);
          const liveRes2 = await fetch(new URL('/', redeemUrl2), { headers: { cookie: auth2.cookie } });
          expect(liveRes2.status).toBe(200);
        } finally {
          await stopProcess(child2);
        }
      } finally {
        await stopProcess(child);
      }
      expect(readPreviewState(stateServe).activeRev).toBeNull();
    },
    90_000,
  );

  test.skipIf(!HAS_MOBILE_BROWSER)(
    'full Tier 1 contacts-app flow: mid-note repair -> mobile Chromium CSV bytes + oracle -> Buffer HMAC redaction + intact SHA -> follow-up remove email -> prior-viewer HTTP 410 post-cutover and post-wake',
    async () => {
      const stateDir = makeTempDir('vp-e2e-contacts-');
      const bufHmacKey = Buffer.from('buffer-utf8-e2e-hmac-secret-XYZ987654', 'utf8');
      const publishedPorts = new Map<string, number>();
      const publisher = createLocalPortPublisher(publishedPorts);
      let gate = startPreviewGateServer({ stateDir });
      const cleanups: Array<() => Promise<void>> = [];

      try {
        const rev1Oracle = buildContactsOracle([]);
        const rev1 = await runVoicePreview({
          envelope: makeSignedVoiceEnvelope({ update_id: 301, message_id: 1, chat_id: 'chat-contacts', audio_sha256: FAKE_OGG_SHA.toUpperCase() }, bufHmacKey),
          hmacKey: bufHmacKey,
          fixtureSourceDir: CONTACTS_FIXTURE_DIR,
          stateDir,
          audioBytes: FAKE_OGG_BYTES,
          recordedFixture: { transcript: 'Add CSV export to the contacts list for all rows, wait actually only filtered rows' },
          accessMode: 'people',
          publisher,
          gateServer: gate,
          keepAlive: true,
          oracle: rev1Oracle,
          forbiddenCheckoutRoot: REPO_ROOT,
        });
        if (!rev1.ok) throw new Error(`rev1 failed: ${rev1.code} — ${rev1.reason}`);
        expect(rev1.ok).toBe(true);
        expect(rev1.status).toBe('built');
        expect(rev1.intent?.rowScope).toBe('filtered_only');
        expect(rev1.intent?.correctionsApplied.length).toBeGreaterThanOrEqual(1);
        cleanups.push(rev1.artifact!.cleanup);
        expect(rev1.artifact!.canary?.ok).toBe(true);
        expect(rev1.artifact!.mobileCaptures.length).toBe(3);
        for (const cap of rev1.artifact!.mobileCaptures) {
          expect(cap.ok).toBe(true);
          expect(cap.viewportApplied).toBe(true);
          expect(cap.hasHorizontalOverflow).toBe(false);
          expect(cap.tapTargetsMeetMinimum).toBe(true);
          expect(cap.inspectMatchesDownload).toBe(true);
          expect(cap.parsedRowCardsCount).toBe(2);
        }
        expect(rev1.artifact!.csvVerification?.ok).toBe(true);
        expect(rev1.artifact!.csvVerification?.rowCount).toBe(2);

        const rev1Auth = await redeemToCookie(rev1.artifact!.redeemUrl);
        expect(rev1Auth.status).toBe(302);
        expect(rev1Auth.location).toBe('/');
        const rev1BeforeRoot = await fetch(`${gate.baseUrl}/`, { headers: { cookie: rev1Auth.cookie } });
        expect(rev1BeforeRoot.status).toBe(200);
        const rev1BeforeInspect = await fetch(`${gate.baseUrl}/__preview/inspect`, { headers: { cookie: rev1Auth.cookie } });
        expect(rev1BeforeInspect.status).toBe(200);
        const rev1BeforeCsv = await fetch(`${gate.baseUrl}/__preview/inspect.csv`, { headers: { cookie: rev1Auth.cookie } });
        expect(rev1BeforeCsv.status).toBe(200);
        expect(verifyCsvAgainstOracle(Buffer.from(await rev1BeforeCsv.arrayBuffer()), rev1Oracle).ok).toBe(true);

        const gateRedeem1 = mintRedeemToken({ stateDir, rev: 1 });
        const gateCap1 = await captureAuthenticatedMobileCsv({
          url: `${gate.baseUrl}${gateRedeem1.redeemPath}`,
          viewport: { label: 'gate-iphone-15', width: 393, height: 659, deviceName: 'iPhone 15' },
          manifest: loadFixtureManifest(CONTACTS_FIXTURE_DIR),
          outDir: makeTempDir('vp-gate-cap1-'),
        });
        expect(gateCap1.ok).toBe(true);
        expect(gateCap1.finalUrl).toBe(`${gate.baseUrl}/`);
        expect(verifyCsvAgainstOracle(gateCap1.downloadedBytes, rev1Oracle).ok).toBe(true);

        // Pre-cutover invalid redeemTtlMs fails closed WITHOUT revoking live rev 1
        const badTtl = await followupVoicePreview({
          envelope: makeSignedVoiceEnvelope({ update_id: 302, message_id: 2, chat_id: 'chat-contacts', session_id: rev1.session!.session_id }, bufHmacKey),
          hmacKey: bufHmacKey,
          fixtureSourceDir: CONTACTS_FIXTURE_DIR,
          stateDir,
          audioBytes: FAKE_OGG_BYTES,
          recordedFixture: { transcript: 'remove email' },
          redeemTtlMs: -1,
          publisher,
          gateServer: gate,
          keepAlive: true,
        });
        expect(badTtl.ok).toBe(false);
        expect((await fetch(`${gate.baseUrl}/`, { headers: { cookie: rev1Auth.cookie } })).status).toBe(200);

        const rev2Oracle = buildContactsOracle(['email']);
        const rev2 = await followupVoicePreview({
          envelope: makeSignedVoiceEnvelope({ update_id: 303, message_id: 3, chat_id: 'chat-contacts', session_id: rev1.session!.session_id }, bufHmacKey),
          hmacKey: bufHmacKey,
          fixtureSourceDir: CONTACTS_FIXTURE_DIR,
          stateDir,
          audioBytes: FAKE_OGG_BYTES,
          recordedFixture: { transcript: 'remove email' },
          accessMode: 'people',
          publisher,
          gateServer: gate,
          keepAlive: true,
          oracle: rev2Oracle,
          forbiddenCheckoutRoot: REPO_ROOT,
        });
        if (!rev2.ok) throw new Error(`rev2 failed: ${rev2.code} — ${rev2.reason}`);
        expect(rev2.intent?.rowScope).toBe('filtered_only');
        expect(rev2.intent?.excludedColumns).toContain('email');
        expect(rev2.artifact?.revision).toBe(2);
        expect(rev2.artifact?.previousRevision).toBe(1);
        cleanups.push(rev2.artifact!.cleanup);
        expect(rev2.artifact!.csvVerification?.ok).toBe(true);
        expect(rev2.artifact!.csvVerification?.headers).not.toContain('email');
        expect(rev2.artifact!.csvVerification?.rowCount).toBe(2);
        expect(rev2.artifact!.mobileCaptures[0]!.downloadedBytes.toString('utf8')).not.toMatch(/@/);

        for (const p of ['/', '/__preview/inspect', '/__preview/inspect.csv']) {
          const denied = await fetch(`${gate.baseUrl}${p}`, { headers: { cookie: rev1Auth.cookie } });
          expect(denied.status).toBe(410);
          expect(await denied.text()).toContain('cannot recall');
        }

        gate.stop();
        gate = startPreviewGateServer({ stateDir });
        for (const p of ['/', '/__preview/inspect', '/__preview/inspect.csv']) {
          const postWake = await fetch(`${gate.baseUrl}${p}`, { headers: { cookie: rev1Auth.cookie } });
          expect(postWake.status).toBe(410);
        }

        const gateRedeem2 = mintRedeemToken({ stateDir, rev: 2 });
        const gateCap2 = await captureAuthenticatedMobileCsv({
          url: `${gate.baseUrl}${gateRedeem2.redeemPath}`,
          viewport: { label: 'gate-rev2-iphone-15', width: 393, height: 659, deviceName: 'iPhone 15' },
          manifest: loadFixtureManifest(CONTACTS_FIXTURE_DIR),
          outDir: makeTempDir('vp-gate-cap2-'),
        });
        expect(gateCap2.ok).toBe(true);
        expect(verifyCsvAgainstOracle(gateCap2.downloadedBytes, rev2Oracle).ok).toBe(true);
        expect(gateCap2.downloadedBytes.toString('utf8')).not.toMatch(/@/);

        for (const art of [rev1.artifact!, rev2.artifact!]) {
          if (process.platform !== 'win32') expect(fs.statSync(art.debugBundlePath).mode & 0o777).toBe(0o600);
          const rawBundle = fs.readFileSync(art.debugBundlePath, 'utf8');
          expect(rawBundle).not.toContain(bufHmacKey.toString('utf8'));
          expect(rawBundle).not.toContain(bufHmacKey.toString('hex'));
          expect(rawBundle).not.toContain(bufHmacKey.toString('base64'));
          const sp = new URL(art.redeemUrl).searchParams;
          const tokenParam = sp.get('token') ?? sp.get('code') ?? '';
          expect(tokenParam.length).toBeGreaterThan(10);
          expect(rawBundle).not.toContain(tokenParam);
          const parsedBundle = JSON.parse(rawBundle);
          expect(parsedBundle.evidence_tier).toBe('tier1_offline_emulation');
          expect(parsedBundle.tier2_real_phone_required).toBe(true);
          expect(parsedBundle.revocation_notice).toBe(REVOCATION_POLICY_NOTICE);
          expect(parsedBundle.mobile_captures[0].downloadedSha256).toMatch(/^[0-9a-f]{64}$/);
          expect(parsedBundle.csv_verification.sha256).toMatch(/^[0-9a-f]{64}$/);
        }
      } finally {
        await teardownGate({ stateDir, publisher });
        gate.stop();
        for (const fn of cleanups) await fn();
      }
    },
    120_000,
  );
});
