import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseCsvBytes, verifyCsvAgainstOracle, type CsvOracleSpec } from '../lib/csv-verify';
import { computeAudioSha256, signVoiceEnvelope, type UnsignedVoiceEnvelope } from '../lib/voice-preview/intake';
import { hasPlaywrightChromiumCache, resolveBrowseBinary, resolveSystemChromiumPath } from '../lib/voice-preview/isolated-runner';
import { captureAuthenticatedMobileCsv, loadFixtureManifest } from '../lib/voice-preview/mobile-capture';
import { followupVoicePreview, runVoicePreview } from '../lib/voice-preview/orchestrator';
import {
  REVOCATION_POLICY_NOTICE,
  createLocalPortPublisher,
  mintRedeemToken,
  startPreviewGateServer,
  teardownGate,
} from '../lib/voice-preview/preview-gate';
import { ALL_INVOICE_COLUMNS, SYNTHETIC_INVOICES, type InvoiceRow } from './fixtures/voice-preview/invoices-app/data';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const INVOICES_FIXTURE_DIR = path.join(REPO_ROOT, 'test/fixtures/voice-preview/invoices-app');
const HMAC_KEY = 'test-heldout-invoices-voice-preview-hmac-key-fedcba9876543210';
const FAKE_OGG_BYTES = Buffer.from('OggS\x00\x02synthetic-voice-note-heldout-invoices', 'binary');
const FAKE_OGG_SHA = computeAudioSha256(FAKE_OGG_BYTES);
const HAS_MOBILE_BROWSER = Boolean(process.platform !== 'win32' && resolveBrowseBinary() && (hasPlaywrightChromiumCache() || resolveSystemChromiumPath() || process.env.GSTACK_CHROMIUM_PATH));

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
) {
  const base: UnsignedVoiceEnvelope = {
    schema_version: 1,
    update_id: overrides.update_id,
    chat_id: overrides.chat_id ?? 'chat-heldout-invoices',
    message_id: overrides.message_id,
    sent_at_ms: overrides.sent_at_ms ?? Date.now(),
    media_kind: overrides.media_kind ?? 'voice_note',
    sender_id: overrides.sender_id ?? 'owner-heldout',
    sender_verified_owner: overrides.sender_verified_owner ?? true,
    is_forwarded: overrides.is_forwarded ?? false,
    is_quoted: overrides.is_quoted ?? false,
    voice_provenance:
      overrides.voice_provenance ?? {
        source: 'recorded_fixture',
        mime_type: 'audio/ogg',
        duration_seconds: 5,
        filename: 'invoices-note.ogg',
      },
    audio_sha256: overrides.audio_sha256 ?? FAKE_OGG_SHA,
    text: overrides.text,
    session_id: overrides.session_id,
    reply_to_question_id: overrides.reply_to_question_id,
  };
  return signVoiceEnvelope(base, HMAC_KEY);
}

function buildInvoicesOracle(status: InvoiceRow['status'], omitColumns: string[]): CsvOracleSpec {
  const omitted = new Set(omitColumns.map((c) => c.toLowerCase()));
  const expectedColumns = ALL_INVOICE_COLUMNS.filter((c) => !omitted.has(c));
  const matchingRows = SYNTHETIC_INVOICES.filter((r) => r.status === status);
  const hiddenRows = SYNTHETIC_INVOICES.filter((r) => r.status !== status);
  const expectedRows = matchingRows.map((row) => {
    const rec: Record<string, string> = {};
    for (const col of expectedColumns) rec[col] = String(row[col]);
    return rec;
  });
  const excludedValues: string[] = [
    ...hiddenRows.map((r) => r.invoice_id),
    ...hiddenRows.map((r) => r.client),
    ...(omitted.has('billing_email') ? matchingRows.map((r) => r.billing_email) : []),
  ];
  return {
    expectedColumns,
    expectedRows,
    forbiddenColumns: omitColumns,
    excludedValues,
    requireFormulaSafe: true,
    forbidEmailPattern: omitted.has('billing_email'),
    acceptNeutralizedExpected: true,
  };
}

async function redeemToCookie(redeemUrl: string): Promise<{
  cookie: string;
  setCookieRaw: string;
  status: number;
  location: string | null;
}> {
  const res = await fetch(redeemUrl, { redirect: 'manual' });
  const setCookieRaw = res.headers.get('set-cookie') ?? '';
  const cookie = setCookieRaw.split(';')[0] ?? '';
  return { cookie, setCookieRaw, status: res.status, location: res.headers.get('location') };
}

describe.skipIf(!HAS_MOBILE_BROWSER)('held-out unseen second app generalization gate (invoices-app, Tier 1 I1-I6)', () => {
  test(
    'full Tier 1 I1-I6 flow on client-Blob select-dropdown invoices-app (rev 1 -> 3 mobile viewports -> oracle -> rev 2 remove billing_email -> cutover 410 -> post-wake persistence)',
    async () => {
      const manifest = loadFixtureManifest(INVOICES_FIXTURE_DIR);
      expect(manifest.filterControl).toEqual({
        kind: 'select',
        selectorTemplate: '#status-filter',
        defaultValue: 'overdue',
      });
      expect(manifest.exportTriggerSelector).toBe('#download-invoices-btn');
      expect(manifest.saveCsvSelector).toBeUndefined();
      expect(manifest.inspectSheetSelector).toBeUndefined();

      const stateDir = makeTempDir('vp-heldout-invoices-');
      const publishedPorts = new Map<string, number>();
      const publisher = createLocalPortPublisher(publishedPorts);
      let gate = startPreviewGateServer({ stateDir });
      const cleanups: Array<() => Promise<void>> = [];

      try {
        const rev1Oracle = buildInvoicesOracle('overdue', []);
        const rev1 = await runVoicePreview({
          envelope: makeSignedVoiceEnvelope({ update_id: 701, message_id: 1 }),
          hmacKey: HMAC_KEY,
          fixtureSourceDir: INVOICES_FIXTURE_DIR,
          stateDir,
          audioBytes: FAKE_OGG_BYTES,
          recordedFixture: {
            transcript: 'Add CSV export for all invoices, wait actually only filtered overdue rows',
          },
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
        expect(rev1.buildsLaunched).toBe(1);
        expect(rev1.intent?.format).toBe('csv');
        expect(rev1.intent?.rowScope).toBe('filtered_only');
        expect(rev1.intent?.correctionsApplied.length).toBeGreaterThanOrEqual(1);
        expect(rev1.artifact).toBeTruthy();
        cleanups.push(rev1.artifact!.cleanup);

        expect(rev1.artifact!.canary?.ok).toBe(true);
        expect(rev1.artifact!.canary?.leakedEnvKeys).toEqual([]);
        expect(rev1.artifact!.canary?.egressBlocked).toBe(true);
        expect(rev1.artifact!.canary?.canaryServerHits).toBe(0);

        expect(rev1.artifact!.mobileCaptures.length).toBe(3);
        expect(rev1.artifact!.mobileCaptures.map((c) => `${c.viewport.width}x${c.viewport.height}`)).toEqual([
          '393x659',
          '390x844',
          '375x812',
        ]);
        const rev1PrimarySha = rev1.artifact!.mobileCaptures[0]!.downloadedSha256;
        for (const cap of rev1.artifact!.mobileCaptures) {
          expect(cap.ok).toBe(true);
          expect(cap.hasHorizontalOverflow).toBe(false);
          expect(cap.scrollWidth).toBeLessThanOrEqual(cap.innerWidth);
          expect(cap.tapTargetsMeetMinimum).toBe(true);
          expect(cap.minTapTargetWidth).toBeGreaterThanOrEqual(44);
          expect(cap.minTapTargetHeight).toBeGreaterThanOrEqual(44);
          expect(cap.inspectMatchesDownload).toBeUndefined();
          expect(cap.parsedRowCardsCount).toBe(0);
          expect(cap.downloadedSha256).toBe(rev1PrimarySha);
        }

        const rev1RawBytes = rev1.artifact!.mobileCaptures[0]!.downloadedBytes;
        const rev1Parsed = parseCsvBytes(rev1RawBytes);
        expect(rev1Parsed.errors).toEqual([]);
        expect(rev1Parsed.lineEnding).toBe('crlf');
        expect(rev1Parsed.rows.length).toBe(2);
        expect(rev1Parsed.rows[0]!.client).toBe('Müller & Söhne, GmbH');
        expect(rev1Parsed.rows[1]!.client).toBe('Café "L\'Étoile", Paris');
        expect(rev1Parsed.rows[0]!.memo).toBe('\'=HYPERLINK("http://evil.invalid","pay")');
        expect(rev1Parsed.rows[1]!.memo).toBe('\'+SUM(A1:A4) — "urgent", net-30');
        expect(rev1.artifact!.csvVerification?.ok).toBe(true);
        expect(rev1.artifact!.csvVerification?.rowCount).toBe(2);
        const rev1Independent = verifyCsvAgainstOracle(rev1RawBytes, rev1Oracle);
        expect(rev1Independent.ok).toBe(true);
        expect(rev1Independent.violations).toEqual([]);
        const rev1RawText = rev1RawBytes.toString('utf8');
        expect(rev1RawText).not.toContain('Kōbe Robotics K.K.');
        expect(rev1RawText).not.toContain('Nordic Fjord Timber AS');
        expect(rev1RawText).not.toContain('Solstice Freight, LLC');
        expect(rev1RawText).not.toContain('@SUM(A1)');

        const rev1Auth = await redeemToCookie(rev1.artifact!.redeemUrl);
        expect(rev1Auth.status).toBe(302);
        expect(rev1Auth.location).toBe('/');
        expect(rev1Auth.setCookieRaw).toContain('HttpOnly');
        expect(rev1Auth.cookie).toContain('__gstack_preview=');

        const rev1Root = await fetch(`${gate.baseUrl}/`, { headers: { cookie: rev1Auth.cookie } });
        expect(rev1Root.status).toBe(200);
        const rev1RootHtml = await rev1Root.text();
        expect(rev1RootHtml).toContain('id="status-filter"');
        expect(rev1RootHtml).toContain('id="download-invoices-btn"');
        expect(rev1RootHtml).toContain('gstack-preview-shell-bar');

        const rev1NoServerExport = await fetch(`${gate.baseUrl}/export.csv`, {
          headers: { cookie: rev1Auth.cookie },
        });
        expect(rev1NoServerExport.status).toBe(404);

        const rev1Inspect = await fetch(`${gate.baseUrl}/__preview/inspect`, {
          headers: { cookie: rev1Auth.cookie },
        });
        expect(rev1Inspect.status).toBe(200);
        const rev1InspectCsv = await fetch(`${gate.baseUrl}/__preview/inspect.csv`, {
          headers: { cookie: rev1Auth.cookie },
        });
        expect(rev1InspectCsv.status).toBe(200);

        const gateRedeem1 = mintRedeemToken({ stateDir, rev: 1 });
        const gateCap1 = await captureAuthenticatedMobileCsv({
          url: `${gate.baseUrl}${gateRedeem1.redeemPath}`,
          viewport: { label: 'heldout-gate-rev1-iphone-15', width: 393, height: 659, deviceName: 'iPhone 15' },
          manifest,
          outDir: makeTempDir('vp-heldout-gate1-'),
        });
        expect(gateCap1.ok).toBe(true);
        expect(gateCap1.finalUrl).toBe(`${gate.baseUrl}/`);
        expect(verifyCsvAgainstOracle(gateCap1.downloadedBytes, rev1Oracle).ok).toBe(true);

        const rev2Oracle = buildInvoicesOracle('overdue', ['billing_email']);
        const rev2 = await followupVoicePreview({
          envelope: makeSignedVoiceEnvelope({
            update_id: 702,
            message_id: 2,
            session_id: rev1.session!.session_id,
          }),
          hmacKey: HMAC_KEY,
          fixtureSourceDir: INVOICES_FIXTURE_DIR,
          stateDir,
          audioBytes: FAKE_OGG_BYTES,
          recordedFixture: { transcript: 'remove billing_email' },
          accessMode: 'people',
          publisher,
          gateServer: gate,
          keepAlive: true,
          oracle: rev2Oracle,
          forbiddenCheckoutRoot: REPO_ROOT,
        });
        if (!rev2.ok) throw new Error(`rev2 failed: ${rev2.code} — ${rev2.reason}`);
        expect(rev2.ok).toBe(true);
        expect(rev2.status).toBe('built');
        expect(rev2.buildsLaunched).toBe(2);
        expect(rev2.intent?.rowScope).toBe('filtered_only');
        expect(rev2.intent?.excludedColumns).toContain('billing_email');
        expect(rev2.artifact?.revision).toBe(2);
        expect(rev2.artifact?.previousRevision).toBe(1);
        cleanups.push(rev2.artifact!.cleanup);

        expect(rev2.artifact!.canary?.ok).toBe(true);
        expect(rev2.artifact!.mobileCaptures.length).toBe(3);
        for (const cap of rev2.artifact!.mobileCaptures) {
          expect(cap.ok).toBe(true);
          expect(cap.hasHorizontalOverflow).toBe(false);
          expect(cap.tapTargetsMeetMinimum).toBe(true);
        }

        const rev2RawBytes = rev2.artifact!.mobileCaptures[0]!.downloadedBytes;
        const rev2RawText = rev2RawBytes.toString('utf8');
        expect(rev2.artifact!.csvVerification?.ok).toBe(true);
        expect(rev2.artifact!.csvVerification?.headers).not.toContain('billing_email');
        expect(rev2.artifact!.csvVerification?.rowCount).toBe(2);
        const rev2Independent = verifyCsvAgainstOracle(rev2RawBytes, rev2Oracle);
        expect(rev2Independent.ok).toBe(true);
        expect(rev2Independent.violations).toEqual([]);
        expect((rev2RawText.match(/@/g) ?? []).length).toBe(0);
        expect(rev2RawText).not.toContain('billing_email');
        expect(rev2RawText).not.toContain('Kōbe Robotics K.K.');
        expect(rev2RawText).not.toContain('Nordic Fjord Timber AS');
        expect(rev2RawText).not.toContain('Solstice Freight, LLC');

        for (const p of ['/', '/__preview/inspect', '/__preview/inspect.csv']) {
          const denied = await fetch(`${gate.baseUrl}${p}`, { headers: { cookie: rev1Auth.cookie } });
          expect(denied.status).toBe(410);
          const body = await denied.text();
          expect(body).toContain(REVOCATION_POLICY_NOTICE);
        }

        gate.stop();
        gate = startPreviewGateServer({ stateDir });

        for (const p of ['/', '/__preview/inspect', '/__preview/inspect.csv']) {
          const deniedPostWake = await fetch(`${gate.baseUrl}${p}`, { headers: { cookie: rev1Auth.cookie } });
          expect(deniedPostWake.status).toBe(410);
          const body = await deniedPostWake.text();
          expect(body).toContain(REVOCATION_POLICY_NOTICE);
        }

        const rev2Auth = await redeemToCookie(`${gate.baseUrl}${rev2.artifact!.redeemPath}`);
        expect(rev2Auth.status).toBe(302);
        const rev2Html = await (await fetch(`${gate.baseUrl}/`, { headers: { cookie: rev2Auth.cookie } })).text();
        expect(rev2Html).not.toContain('@example.test');
        expect(rev2Html).not.toContain('billing_email');

        const gateRedeem2 = mintRedeemToken({ stateDir, rev: 2 });
        const gateCap2 = await captureAuthenticatedMobileCsv({
          url: `${gate.baseUrl}${gateRedeem2.redeemPath}`,
          viewport: { label: 'heldout-gate-rev2-iphone-15', width: 393, height: 659, deviceName: 'iPhone 15' },
          manifest,
          outDir: makeTempDir('vp-heldout-gate2-'),
        });
        expect(gateCap2.ok).toBe(true);
        expect(gateCap2.finalUrl).toBe(`${gate.baseUrl}/`);
        expect(verifyCsvAgainstOracle(gateCap2.downloadedBytes, rev2Oracle).ok).toBe(true);
        expect((gateCap2.downloadedBytes.toString('utf8').match(/@/g) ?? []).length).toBe(0);

        for (const art of [rev1.artifact!, rev2.artifact!]) {
          if (process.platform !== 'win32') {
            expect(fs.statSync(art.debugBundlePath).mode & 0o777).toBe(0o600);
          }
          const rawBundle = fs.readFileSync(art.debugBundlePath, 'utf8');
          expect(rawBundle).not.toContain(HMAC_KEY);
          const tokenParam = new URL(art.redeemUrl).searchParams.get('token') ?? '';
          expect(tokenParam.length).toBeGreaterThan(10);
          expect(rawBundle).not.toContain(tokenParam);
          const parsedBundle = JSON.parse(rawBundle);
          expect(parsedBundle.evidence_tier).toBe('tier1_offline_emulation');
          expect(parsedBundle.tier2_real_phone_required).toBe(true);
          expect(parsedBundle.revocation_notice).toBe(REVOCATION_POLICY_NOTICE);
        }
      } finally {
        await teardownGate({ stateDir, publisher });
        gate.stop();
        for (const fn of cleanups) await fn();
      }
    },
    120_000,
  );

  test(
    'intent-derived filter value (where status is paid) overrides manifest default and neutralizes @SUM(A1) + multiline cells',
    async () => {
      const stateDir = makeTempDir('vp-heldout-paid-');
      const paidOracle = buildInvoicesOracle('paid', []);
      const res = await runVoicePreview({
        envelope: makeSignedVoiceEnvelope({ update_id: 751, message_id: 1, chat_id: 'chat-heldout-paid' }),
        hmacKey: HMAC_KEY,
        fixtureSourceDir: INVOICES_FIXTURE_DIR,
        stateDir,
        audioBytes: FAKE_OGG_BYTES,
        recordedFixture: {
          transcript: 'Add CSV export for all invoices, wait actually only filtered rows where status is paid',
        },
        accessMode: 'people',
        localOnly: true,
        keepAlive: true,
        runCanaries: false,
        viewports: [{ label: 'iphone-15-touch', width: 393, height: 659, deviceName: 'iPhone 15' }],
        oracle: paidOracle,
        forbiddenCheckoutRoot: REPO_ROOT,
      });
      if (!res.ok) throw new Error(`paid filter run failed: ${res.code} — ${res.reason}`);
      expect(res.ok).toBe(true);
      expect(res.intent?.rowScope).toBe('filtered_only');
      expect(res.intent?.filters.some((f) => f.field === 'status' && f.value === 'paid')).toBe(true);
      const parsed = parseCsvBytes(res.artifact!.mobileCaptures[0]!.downloadedBytes);
      expect(parsed.errors).toEqual([]);
      expect(parsed.rows.length).toBe(2);
      expect(parsed.rows[0]!.client).toBe('Kōbe Robotics K.K.');
      expect(parsed.rows[0]!.memo).toBe("'@SUM(A1)");
      expect(parsed.rows[1]!.memo).toBe('Wire settled\nRef 8841');
      expect(verifyCsvAgainstOracle(res.artifact!.mobileCaptures[0]!.downloadedBytes, paidOracle).ok).toBe(true);

      // Fresh authenticated viewer downloads ONLY the 2 paid invoices WITHOUT clicking/selecting any filter!
      try {
        const freshCap = await captureAuthenticatedMobileCsv({
          url: res.artifact!.localRedeemUrl,
          viewport: { label: 'fresh-paid-viewer', width: 393, height: 659, deviceName: 'iPhone 15' },
          manifest: loadFixtureManifest(INVOICES_FIXTURE_DIR),
          skipFilterAction: true,
          outDir: makeTempDir('vp-heldout-fresh-paid-'),
        });
        expect(freshCap.ok).toBe(true);
        expect(verifyCsvAgainstOracle(freshCap.downloadedBytes, paidOracle).ok).toBe(true);
      } finally {
        await teardownGate({ stateDir, localOnly: true });
        await res.artifact!.cleanup();
      }
    },
    60_000,
  );

  test(
    'M4 shell-owned /__preview/inspect and /__preview/inspect.csv preserve all exported rows on a client-Blob SPA with zero inline inspect UI',
    async () => {
      const stateDir = makeTempDir('vp-heldout-inspect-');
      const publishedPorts = new Map<string, number>();
      const publisher = createLocalPortPublisher(publishedPorts);
      const gate = startPreviewGateServer({ stateDir });
      const cleanups: Array<() => Promise<void>> = [];

      try {
        const rev1Oracle = buildInvoicesOracle('overdue', []);
        const rev1 = await runVoicePreview({
          envelope: makeSignedVoiceEnvelope({ update_id: 761, message_id: 1, chat_id: 'chat-heldout-inspect' }),
          hmacKey: HMAC_KEY,
          fixtureSourceDir: INVOICES_FIXTURE_DIR,
          stateDir,
          audioBytes: FAKE_OGG_BYTES,
          recordedFixture: {
            transcript: 'Add CSV export for all invoices, wait actually only filtered overdue rows',
          },
          accessMode: 'people',
          publisher,
          gateServer: gate,
          keepAlive: true,
          runCanaries: false,
          viewports: [{ label: 'iphone-15-touch', width: 393, height: 659, deviceName: 'iPhone 15' }],
          oracle: rev1Oracle,
          forbiddenCheckoutRoot: REPO_ROOT,
        });
        if (!rev1.ok) throw new Error(`rev1 failed: ${rev1.code} — ${rev1.reason}`);
        cleanups.push(rev1.artifact!.cleanup);

        const rev1Auth = await redeemToCookie(rev1.artifact!.redeemUrl);
        expect(rev1Auth.status).toBe(302);

        const inspectHtmlRes = await fetch(`${gate.baseUrl}/__preview/inspect`, {
          headers: { cookie: rev1Auth.cookie },
        });
        expect(inspectHtmlRes.status).toBe(200);
        const inspectHtml = await inspectHtmlRes.text();
        expect(inspectHtml).toContain('inv-201');
        expect(inspectHtml).toContain('inv-202');
        expect(inspectHtml).toContain('Müller &amp; Söhne, GmbH');
        expect(inspectHtml).not.toContain('inv-203');
        expect(inspectHtml).not.toContain('inv-204');
        expect(inspectHtml).not.toContain('inv-205');

        const inspectCsvRes = await fetch(`${gate.baseUrl}/__preview/inspect.csv`, {
          headers: { cookie: rev1Auth.cookie },
        });
        expect(inspectCsvRes.status).toBe(200);
        const inspectCsvBytes = Buffer.from(await inspectCsvRes.arrayBuffer());
        const inspectVerdict = verifyCsvAgainstOracle(inspectCsvBytes, rev1Oracle);
        expect(inspectVerdict.violations).toEqual([]);
        expect(inspectVerdict.ok).toBe(true);
        expect(inspectVerdict.rowCount).toBe(2);
      } finally {
        await teardownGate({ stateDir, publisher });
        gate.stop();
        for (const fn of cleanups) await fn();
      }
    },
    60_000,
  );
});
