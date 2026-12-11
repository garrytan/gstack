/**
 * Pre-handoff visual & taste gate tests for gstack-first-use
 * (lib/first-use-image.ts, lib/first-use-visual-gate.ts, lib/first-use-visual-gate-cli.ts,
 * lib/first-use.ts, lib/first-use-message.ts, bin/gstack-first-use; docs/first-use-check.md).
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as zlib from 'node:zlib';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  checkLinks,
  decide,
  detectImageFormat,
  inspectImage,
  knownVisualJudgeFamily,
  predict,
  recordResult,
  recordVisualGate,
  startRun,
  type BuildId,
  type Fetcher,
} from '../lib/first-use';
import { checkPlaySpec, renderPlayMessage } from '../lib/first-use-message';

const ROOT = path.resolve(import.meta.dir, '..');
const FIX = path.join(ROOT, 'test', 'fixtures', 'first-use');
const BIN = path.join(ROOT, 'bin', 'gstack-first-use');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'first-use-vg-'));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

const AUTOPLAN = fs.readFileSync(path.join(FIX, 'autoplan-plan.md'), 'utf8');
const PLAY = JSON.parse(fs.readFileSync(path.join(FIX, 'play.json'), 'utf8'));
const COMMIT = 'd00d00'.padEnd(40, '1');
const PHONE_BUILD = '01KPHQ7Z3M8V2X5C9B4N6R1T0W';
const HOLDING = { build: 'none', defects: 'none' };
const T0 = new Date('2026-12-08T10:00:00Z');
const STEPS = 8;
const CHECKER = 'openai/gpt-6.2-astra';
const okFetch: Fetcher = async url => ({ status: url.endsWith('/account') ? 401 : 200 });

const sha256 = (data: Buffer) => crypto.createHash('sha256').update(data).digest('hex');

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePng(width = 393, height = 852, tag = 'p'): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;
  const raw = Buffer.alloc(height * (1 + width));
  for (let i = 0; i < tag.length && i < width; i++) raw[1 + i] = tag.charCodeAt(i) & 0xff;
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

function makeJpeg(width = 393, height = 852, tag = 'j'): Buffer {
  const sof = Buffer.alloc(11);
  sof[0] = 0xff; sof[1] = 0xc0;
  sof.writeUInt16BE(9, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 3;
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x04, 0x01, 0x00]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), sof, sos, Buffer.from(tag), Buffer.from([0xff, 0xd9])]);
}

function makeGif(width = 393, height = 852, tag = 'g'): Buffer {
  const hdr = Buffer.alloc(13);
  hdr.write('GIF89a', 0, 'ascii');
  hdr.writeUInt16LE(width, 6);
  hdr.writeUInt16LE(height, 8);
  return Buffer.concat([hdr, Buffer.from(tag), Buffer.from([0x3b])]);
}

function makeWebp(width = 393, height = 852, tag = 'w', withFrame = true): Buffer {
  const vp8x = Buffer.alloc(10);
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  vp8x[4] = wMinus1 & 0xff; vp8x[5] = (wMinus1 >> 8) & 0xff; vp8x[6] = (wMinus1 >> 16) & 0xff;
  vp8x[7] = hMinus1 & 0xff; vp8x[8] = (hMinus1 >> 8) & 0xff; vp8x[9] = (hMinus1 >> 16) & 0xff;
  const tagBuf = Buffer.from(tag);
  const vp8lData = Buffer.concat([
    Buffer.from([
      0x2f,
      wMinus1 & 0xff,
      ((wMinus1 >> 8) & 0x3f) | ((hMinus1 & 0x03) << 6),
      (hMinus1 >> 2) & 0xff,
      (hMinus1 >> 10) & 0x0f,
    ]),
    tagBuf,
  ]);
  const frameTag = withFrame ? 'VP8L' : 'DATA';
  const frameSize = Buffer.alloc(4);
  frameSize.writeUInt32LE(vp8lData.length, 0);
  const pad = vp8lData.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0);
  const payload = Buffer.concat([
    Buffer.from('WEBP', 'ascii'),
    Buffer.from('VP8X', 'ascii'),
    Buffer.from([10, 0, 0, 0]),
    vp8x,
    Buffer.from(frameTag, 'ascii'),
    frameSize,
    vp8lData,
    pad,
  ]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(payload.length, 4);
  return Buffer.concat([riff, payload]);
}

function makeHeic(width = 393, height = 852, tag = 'h'): Buffer {
  const box = (type: string, body: Buffer) => {
    const hdr = Buffer.alloc(8);
    hdr.writeUInt32BE(8 + body.length, 0);
    hdr.write(type, 4, 'ascii');
    return Buffer.concat([hdr, body]);
  };
  const ftyp = box('ftyp', Buffer.from('heic\x00\x00\x00\x00mif1heic', 'binary'));
  const ispeBody = Buffer.alloc(12);
  ispeBody.writeUInt32BE(width, 4);
  ispeBody.writeUInt32BE(height, 8);
  const ispe = box('ispe', ispeBody);
  const ipco = box('ipco', ispe);
  const iprp = box('iprp', ipco);
  const meta = box('meta', Buffer.concat([Buffer.alloc(4), iprp]));
  const mdat = box('mdat', Buffer.from(tag));
  return Buffer.concat([ftyp, meta, mdat]);
}

let seq = 0;
const fresh = (name: string) => {
  const dir = path.join(TMP, `${name}-${++seq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

const writeImg = (dir: string, name: string, bytes?: Buffer) => {
  const file = path.join(dir, name);
  const data = bytes ?? makePng(393, 852, `img-${++seq}`);
  fs.writeFileSync(file, data);
  return { file, digest: sha256(data) };
};

async function createCompletedRun(opts: {
  platform: BuildId['platform'];
  builder?: string;
  uiBuilder?: string;
  checker?: string;
  playExtra?: Record<string, unknown>;
}) {
  const root = fresh('root');
  const work = fresh('work');
  const planPath = path.join(work, 'plan.md');
  fs.writeFileSync(planPath, AUTOPLAN);
  const build: BuildId = opts.platform === 'ios'
    ? { platform: 'ios', commit: COMMIT, testflight: '17' }
    : { platform: opts.platform, commit: COMMIT, deploy: `${opts.platform}-1.0.0` };
  const phoneBuild = opts.platform === 'ios' || opts.platform === 'android' ? PHONE_BUILD : undefined;
  const play = {
    ...PLAY,
    ...(opts.platform === 'web' ? { full_house: 'none: single dashboard view' } : {}),
    ...(opts.playExtra ?? {}),
  };
  const checker = opts.checker ?? CHECKER;
  const r = startRun({
    root,
    app: 'plantpal',
    planPath,
    build,
    phoneBuild,
    play,
    playDir: work,
    holding: HOLDING,
    builder: opts.builder ?? 'anthropic/claude-fable-5-2',
    uiBuilder: opts.uiBuilder,
    checker,
    now: T0,
  });
  if ('error' in r) throw new Error(r.error.detail);
  for (let s = 1; s <= STEPS; s++) {
    const rec = recordResult({
      dir: r.dir,
      step: s,
      verdict: 'useful',
      line: `step ${s} works`,
      evidence: writeImg(work, `step-${s}.png`).file,
      device: `${opts.platform} target`,
      account: PLAY.account,
      target: PLAY.target.name,
      by: checker,
      now: T0,
    });
    if ('error' in rec) throw new Error(rec.error.detail);
  }
  const p = predict({ dir: r.dir, score: '8', why: 'smooth flow', by: checker, now: T0 });
  if ('error' in p) throw new Error(p.error.detail);
  const links = await checkLinks(r.dir, { account: PLAY.account, device_class: opts.platform }, okFetch, () => T0);
  if ('error' in links) throw new Error(links.error.detail);
  return { ...r, build, work, root };
}

function validVisualInput(work: string, buildFingerprint: string, overrides: Record<string, unknown> = {}) {
  const img = writeImg(work, `target-${++seq}.png`);
  const base = {
    build_fingerprint: buildFingerprint,
    screenshots: [{ path: path.basename(img.file), form_factor: 'iPhone 17 Pro (393x852)', screen: 'Today list' }],
    benchmarks: [
      {
        source: 'appllama',
        app: 'Things 3',
        reference: 'https://appllama.io/apps/things-3/today-list',
        notes: 'Matched typographic hierarchy, card spacing, and 44pt tap targets',
      },
    ],
    judges: [
      { model: 'google/gemini-4-carbon', verdict: 'pass', summary: 'Strong hierarchy and native spacing; zero clipping', screenshot_sha256s: [img.digest] },
      { model: 'openai/gpt-6.2-astra', verdict: 'pass', summary: 'Matches top-grossing reference craft with zero layout defects', screenshot_sha256s: [img.digest] },
    ],
    findings: [],
  };
  return { ...base, ...overrides };
}

describe('image structure and dimension validation', () => {
  test('decodes valid PNG, JPEG, GIF, WebP, and HEIC images with dimensions and rejects truncated/spoofed/tiny stubs', () => {
    expect(inspectImage(makePng(393, 852), '.png')).toEqual({ format: 'png', width: 393, height: 852 });
    expect(inspectImage(makeJpeg(1440, 900), '.jpg')).toEqual({ format: 'jpeg', width: 1440, height: 900 });
    expect(inspectImage(makeJpeg(1440, 900), '.jpeg')).toEqual({ format: 'jpeg', width: 1440, height: 900 });
    expect(inspectImage(makeGif(800, 600), '.gif')).toEqual({ format: 'gif', width: 800, height: 600 });
    expect(inspectImage(makeWebp(1280, 720), '.webp')).toEqual({ format: 'webp', width: 1280, height: 720 });
    expect(inspectImage(makeHeic(393, 852), '.heic')).toEqual({ format: 'heic', width: 393, height: 852 });
    expect(detectImageFormat(makePng(393, 852), '.png')).toBe('png');

    // Truncated magic-byte headers with no valid structure fail.
    expect(inspectImage(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]), '.png')).toBeUndefined();
    expect(inspectImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]), '.jpg')).toBeUndefined();
    expect(inspectImage(Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00', 'binary'), '.gif')).toBeUndefined();
    expect(inspectImage(Buffer.from('RIFF\x14\x00\x00\x00WEBPVP8 \x08\x00\x00\x00', 'binary'), '.webp')).toBeUndefined();
    expect(inspectImage(Buffer.from('\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heic', 'binary'), '.heic')).toBeUndefined();
    expect(inspectImage(Buffer.from('not an image'), '.png')).toBeUndefined();
    expect(inspectImage(makePng(393, 852), '.jpg')).toBeUndefined();
    expect(inspectImage(makePng(393, 852), '.txt')).toBeUndefined();

    // Corrupt PNG CRC and non-zlib IDAT fail; VP8X WebP without an actual frame chunk fails.
    const badCrcPng = Buffer.from(makePng(128, 128));
    badCrcPng[badCrcPng.length - 1]! ^= 0xff;
    expect(inspectImage(badCrcPng, '.png')).toBeUndefined();
    const fakeIdatPng = (() => {
      const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const mk = (t: string, d: Buffer) => {
        const l = Buffer.alloc(4); l.writeUInt32BE(d.length, 0);
        const body = Buffer.concat([Buffer.from(t, 'ascii'), d]);
        const c = Buffer.alloc(4); c.writeUInt32BE(crc32(body), 0);
        return Buffer.concat([l, body, c]);
      };
      const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(128, 0); ihdr.writeUInt32BE(128, 4); ihdr[8] = 8; ihdr[9] = 0;
      return Buffer.concat([sig, mk('IHDR', ihdr), mk('IDAT', Buffer.from('not-zlib-data')), mk('IEND', Buffer.alloc(0))]);
    })();
    expect(inspectImage(fakeIdatPng, '.png')).toBeUndefined();
    expect(inspectImage(makeWebp(1280, 720, 'noframe', false), '.webp')).toBeUndefined();
  });

  test('knownVisualJudgeFamily accepts recognized direct and routed IDs and rejects arbitrary slash prefixes', () => {
    expect(knownVisualJudgeFamily('google/gemini-4-carbon')).toBe('google');
    expect(knownVisualJudgeFamily('openai/gpt-6.2-astra')).toBe('openai');
    expect(knownVisualJudgeFamily('anthropic/claude-opus-5-5')).toBe('anthropic');
    expect(knownVisualJudgeFamily('openrouter/google/gemini-4-carbon')).toBe('google');
    expect(knownVisualJudgeFamily('openrouter/openai/gpt-6.2-astra')).toBe('openai');
    expect(knownVisualJudgeFamily('bedrock/anthropic.claude-sonnet-5-5')).toBe('anthropic');
    expect(knownVisualJudgeFamily('openrouter/foo/bar')).toBeUndefined();
    expect(knownVisualJudgeFamily('openrouter/')).toBeUndefined();
    expect(knownVisualJudgeFamily('foo/bar')).toBeUndefined();
    expect(knownVisualJudgeFamily('bar/baz')).toBeUndefined();
    expect(knownVisualJudgeFamily('google/')).toBeUndefined();
    expect(knownVisualJudgeFamily('/gpt-6.2-astra')).toBeUndefined();
    expect(knownVisualJudgeFamily('mystery-model')).toBeUndefined();
  });
});

describe('pre-handoff visual & taste gate: platform enforcement and server exemption', () => {
  test('all UI platforms (ios, android, web, macos) fail closed without visual-gate and pass once recorded', async () => {
    for (const platform of ['ios', 'android', 'web', 'macos'] as const) {
      const r = await createCompletedRun({ platform });
      const before = decide(r.dir, r.build, T0);
      expect(before.ok).toBe(false);
      expect(before.reasons.some(x => x.startsWith('visual_gate_unchecked:'))).toBe(true);

      const webp = writeImg(r.work, `${platform}.webp`, makeWebp(1440, 900, platform));
      const vg = recordVisualGate({
        dir: r.dir,
        baseDir: r.work,
        now: T0,
        input: {
          ...validVisualInput(r.work, r.manifest.build.fingerprint),
          screenshots: [{ path: path.basename(webp.file), form_factor: `${platform} target viewport`, screen: 'Home' }],
          judges: [
            { model: 'google/gemini-4-carbon', verdict: 'pass', summary: 'Strong hierarchy and native spacing', screenshot_sha256s: [webp.digest] },
            { model: 'openai/gpt-6.2-astra', verdict: 'pass', summary: 'Matches reference craft with zero layout defects', screenshot_sha256s: [webp.digest] },
          ],
        },
      });
      if ('error' in vg) throw new Error(vg.error.detail);
      expect(vg.receipt.verdict).toBe('pass');
      expect(vg.receipt.build_fingerprint).toBe(r.manifest.build.fingerprint);
      expect(vg.receipt.screenshots[0]).toMatchObject({ format: 'webp', width: 1440, height: 900, sha256: webp.digest });

      const after = decide(r.dir, r.build, T0);
      expect(after.ok).toBe(true);
      expect(after.reasons).toEqual([]);
      expect(after.visual_gate?.verdict).toBe('pass');

      const msg = renderPlayMessage(after, T0);
      expect(msg).toContain('**Visual & taste gate:** 1 target-form-factor screenshot');
      expect(msg).toContain('Things 3 (appllama)');
      expect(msg).toContain('google/gemini-4-carbon + openai/gpt-6.2-astra');
    }
  });

  test('server builds are exempt by default, honor explicit opt-in, fail closed on storage errors, and UI platforms cannot opt out', async () => {
    const srv = await createCompletedRun({ platform: 'server', builder: 'google/gemini-4-neon', checker: 'anthropic/claude-opus-5-5' });
    expect(decide(srv.dir, srv.build, T0)).toMatchObject({ ok: true, reasons: [] });

    // Non-ENOENT storage error on visual-gate path fails closed even on server runs.
    const srvBrokenDir = await createCompletedRun({ platform: 'server', builder: 'google/gemini-4-neon', checker: 'anthropic/claude-opus-5-5' });
    fs.writeFileSync(path.join(srvBrokenDir.dir, 'visual-gate'), 'not a directory');
    const brokenDecision = decide(srvBrokenDir.dir, srvBrokenDir.build, T0);
    expect(brokenDecision.ok).toBe(false);
    expect(brokenDecision.reasons.some(x => x.startsWith('record_unreadable: visual-gate/'))).toBe(true);

    const optIn = await createCompletedRun({
      platform: 'server',
      builder: 'google/gemini-4-neon',
      checker: 'anthropic/claude-opus-5-5',
      playExtra: { visual_gate: true },
    });
    expect(decide(optIn.dir, optIn.build, T0).reasons[0]).toStartWith('visual_gate_unchecked:');

    const img = writeImg(srv.work, 'srv-admin.png');
    const vgOpen = recordVisualGate({
      dir: srv.dir,
      baseDir: srv.work,
      now: T0,
      input: validVisualInput(srv.work, srv.manifest.build.fingerprint, {
        screenshots: [{ path: path.basename(img.file), form_factor: 'web desktop 1440x900', screen: 'Admin' }],
        judges: [
          { model: 'anthropic/claude-opus-5-5', verdict: 'pass', summary: 'Clean dashboard spacing', screenshot_sha256s: [img.digest] },
          { model: 'openai/gpt-6.2-astra', verdict: 'pass', summary: 'Good contrast', screenshot_sha256s: [img.digest] },
        ],
        findings: [{ id: 'VG-1', severity: 'P0', category: 'layout', status: 'open', summary: 'Admin table overflows horizontally' }],
      }),
    });
    if ('error' in vgOpen) throw new Error(vgOpen.error.detail);
    expect(vgOpen.receipt.verdict).toBe('open');
    expect(decide(srv.dir, srv.build, T0).reasons[0]).toStartWith('visual_gate_open_defects:');

    for (const platform of ['ios', 'android', 'web', 'macos'] as const) {
      const optOut = checkPlaySpec({ ...PLAY, ...(platform === 'web' ? { full_house: 'none: static' } : {}), visual_gate: false }, platform);
      expect(optOut).toMatchObject({
        error: {
          code: 'FIRST_USE_PLAY_SPEC_INCOMPLETE',
          detail: expect.stringContaining(`visual_gate cannot be disabled on UI platform ${platform}`),
        },
      });
    }
  });

  test('dedicated --ui-builder freezes the UI author family separately from backend --builder', async () => {
    const r = await createCompletedRun({
      platform: 'ios',
      builder: 'google/gemini-4-neon',
      uiBuilder: 'anthropic/claude-fable-5-2',
      checker: 'openai/gpt-6.2-astra',
    });
    expect(r.manifest.ui_builder).toEqual({ model: 'anthropic/claude-fable-5-2', family: 'anthropic' });

    const img = writeImg(r.work, 'ui-shot.png');
    const sameAsUi = recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      now: T0,
      input: validVisualInput(r.work, r.manifest.build.fingerprint, {
        screenshots: [{ path: path.basename(img.file), form_factor: 'iPhone 17 Pro (393x852)' }],
        judges: [
          { model: 'anthropic/claude-opus-5-5', verdict: 'pass', summary: 'Looks fine', screenshot_sha256s: [img.digest] },
          { model: 'openai/gpt-6.2-astra', verdict: 'pass', summary: 'Clean', screenshot_sha256s: [img.digest] },
        ],
      }),
    });
    expect(sameAsUi).toMatchObject({ error: { code: 'FIRST_USE_SAME_FAMILY', detail: expect.stringContaining('anthropic') } });

    const ok = recordVisualGate({ dir: r.dir, baseDir: r.work, now: T0, input: validVisualInput(r.work, r.manifest.build.fingerprint) });
    if ('error' in ok) throw new Error(ok.error.detail);
    expect(decide(r.dir, r.build, T0)).toMatchObject({ ok: true, reasons: [] });

    const work = fresh('ui-checker');
    const planPath = path.join(work, 'plan.md');
    fs.writeFileSync(planPath, AUTOPLAN);
    const conflict = startRun({
      root: fresh('root'),
      app: 'plantpal',
      planPath,
      build: { platform: 'macos', commit: COMMIT, deploy: '1.0.0' },
      play: PLAY,
      holding: HOLDING,
      builder: 'google/gemini-4-neon',
      uiBuilder: 'anthropic/claude-fable-5-2',
      checker: 'anthropic/claude-opus-5-5',
      now: T0,
    });
    expect(conflict).toMatchObject({ error: { code: 'FIRST_USE_SAME_FAMILY', detail: 'ui-builder and checker are both anthropic' } });
  });
});

describe('pre-handoff visual & taste gate: fail-closed enforcement and hardening', () => {
  test('refuses missing/small/truncated/symlink screenshots, symlinked evidence dirs, cleans up orphans on error, and rejects tampering', async () => {
    const r = await createCompletedRun({ platform: 'ios' });
    const fp = r.manifest.build.fingerprint;

    expect(recordVisualGate({ dir: r.dir, baseDir: r.work, input: validVisualInput(r.work, fp, { screenshots: [] }) }))
      .toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('at least one real target-form-factor screenshot') } });

    const txt = path.join(r.work, 'notes.txt');
    fs.writeFileSync(txt, 'not a screenshot');
    expect(recordVisualGate({ dir: r.dir, baseDir: r.work, input: validVisualInput(r.work, fp, { screenshots: [{ path: txt, form_factor: 'iPhone 17 Pro' }] }) }))
      .toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('must be an image file') } });

    const fakePng = path.join(r.work, 'fake.png');
    fs.writeFileSync(fakePng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]));
    expect(recordVisualGate({ dir: r.dir, baseDir: r.work, input: validVisualInput(r.work, fp, { screenshots: [{ path: fakePng, form_factor: 'iPhone 17 Pro' }] }) }))
      .toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('not a valid decodable PNG') } });

    // Rejects 1x1 stub PNG below 64x64 minimum dimensions.
    const tinyPng = writeImg(r.work, 'tiny.png', makePng(1, 1, 'tiny'));
    expect(recordVisualGate({ dir: r.dir, baseDir: r.work, input: validVisualInput(r.work, fp, { screenshots: [{ path: tinyPng.file, form_factor: 'iPhone 17 Pro' }] }) }))
      .toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('1x1 are below 64x64') } });

    // Rejects symlinked screenshot file.
    const real = writeImg(r.work, 'real.png');
    const link = path.join(r.work, 'link.png');
    fs.symlinkSync(real.file, link);
    expect(recordVisualGate({ dir: r.dir, baseDir: r.work, input: validVisualInput(r.work, fp, { screenshots: [{ path: link, form_factor: 'iPhone 17 Pro' }] }) }))
      .toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('regular file, not a link') } });

    // Failed judge validation cleans up newly copied screenshots (zero orphans left in visual-evidence/).
    const orphanShot = writeImg(r.work, 'orphan-check.png');
    const failedWithCleanup = recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      input: validVisualInput(r.work, fp, {
        screenshots: [{ path: orphanShot.file, form_factor: 'iPhone 17 Pro' }],
        judges: [{ model: 'google/gemini-4-carbon', verdict: 'pass', summary: 'Only one', screenshot_sha256s: [orphanShot.digest] }],
      }),
    });
    expect('error' in failedWithCleanup).toBe(true);
    const evFiles = fs.existsSync(path.join(r.dir, 'visual-evidence')) ? fs.readdirSync(path.join(r.dir, 'visual-evidence')) : [];
    expect(evFiles).toEqual([]);

    // Refuses symlinked visual-evidence directory.
    const symRun = await createCompletedRun({ platform: 'ios' });
    const outsideDir = fresh('outside');
    fs.symlinkSync(outsideDir, path.join(symRun.dir, 'visual-evidence'));
    expect(recordVisualGate({ dir: symRun.dir, baseDir: symRun.work, input: validVisualInput(symRun.work, symRun.manifest.build.fingerprint) }))
      .toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('must be a real directory, not a symlink') } });

    // Record valid receipt, then tamper with copied evidence and test path traversal.
    const ok = recordVisualGate({ dir: r.dir, baseDir: r.work, now: T0, input: validVisualInput(r.work, fp) });
    if ('error' in ok) throw new Error(ok.error.detail);
    expect(decide(r.dir, r.build, T0).ok).toBe(true);

    const copiedPath = path.join(r.dir, ok.receipt.screenshots[0]!.file);
    fs.writeFileSync(copiedPath, 'corrupted');
    expect(decide(r.dir, r.build, T0).reasons[0]).toStartWith('visual_gate_evidence_stale:');

    const tampered = { ...ok.receipt, screenshots: [{ ...ok.receipt.screenshots[0]!, file: '../manifest.json' }] };
    fs.writeFileSync(ok.file, JSON.stringify(tampered));
    expect(decide(r.dir, r.build, T0).reasons[0]).toContain('outside visual-evidence/');
  });

  test('preserves benchmark reference URLs (bare and Markdown links) and rejects placeholder benchmarks', async () => {
    const r = await createCompletedRun({ platform: 'web' });
    const fp = r.manifest.build.fingerprint;

    expect(recordVisualGate({ dir: r.dir, baseDir: r.work, input: validVisualInput(r.work, fp, { benchmarks: [] }) }))
      .toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('at least one real reference app benchmark') } });

    expect(recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      input: validVisualInput(r.work, fp, {
        benchmarks: [{ source: 'memory', app: 'Linear', reference: 'vibes', notes: 'looks close' }],
      }),
    })).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('appllama or live-reference') } });

    const ok = recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      now: T0,
      input: validVisualInput(r.work, fp, {
        benchmarks: [
          { source: 'live-reference', app: 'Linear', reference: 'https://linear.app/features?view=board', notes: 'Matched sidebar density and typography scale' },
          { source: 'appllama', app: 'Things 3', reference: '[Things 3 Today](https://appllama.io/apps/things-3/today)', notes: 'Matched card spacing' },
        ],
      }),
    });
    if ('error' in ok) throw new Error(ok.error.detail);
    expect(ok.receipt.benchmarks[0]!.reference).toBe('https://linear.app/features?view=board');
    expect(ok.receipt.benchmarks[1]!.reference).toBe('https://appllama.io/apps/things-3/today');
    expect(decide(r.dir, r.build, T0).ok).toBe(true);
  });

  test('binds judges to build_fingerprint and screenshot_sha256s, rejects same-family and unknown provider prefixes', async () => {
    const r = await createCompletedRun({ platform: 'ios', builder: 'anthropic/claude-fable-5-2' });
    const fp = r.manifest.build.fingerprint;
    const img = writeImg(r.work, 'bind-shot.png');

    // Missing or mismatched build_fingerprint rejected.
    expect(recordVisualGate({ dir: r.dir, baseDir: r.work, input: validVisualInput(r.work, '') }))
      .toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('requires build_fingerprint') } });
    expect(recordVisualGate({ dir: r.dir, baseDir: r.work, input: validVisualInput(r.work, 'wrong-fingerprint') }))
      .toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('does not match this run') } });

    // Missing or mismatched screenshot_sha256s rejected.
    expect(recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      input: validVisualInput(r.work, fp, {
        screenshots: [{ path: path.basename(img.file), form_factor: 'iPhone 17 Pro' }],
        judges: [
          { model: 'google/gemini-4-carbon', verdict: 'pass', summary: 'Clean', screenshot_sha256s: [] },
          { model: 'openai/gpt-6.2-astra', verdict: 'pass', summary: 'Clean', screenshot_sha256s: [img.digest] },
        ],
      }),
    })).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('screenshot_sha256s') } });

    expect(recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      input: validVisualInput(r.work, fp, {
        screenshots: [{ path: path.basename(img.file), form_factor: 'iPhone 17 Pro' }],
        judges: [
          { model: 'google/gemini-4-carbon', verdict: 'pass', summary: 'Clean', screenshot_sha256s: ['0'.repeat(64)] },
          { model: 'openai/gpt-6.2-astra', verdict: 'pass', summary: 'Clean', screenshot_sha256s: [img.digest] },
        ],
      }),
    })).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('does not match this build') } });

    // Arbitrary unknown provider prefixes foo/bar and bar/baz are refused.
    expect(recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      input: validVisualInput(r.work, fp, {
        screenshots: [{ path: path.basename(img.file), form_factor: 'iPhone 17 Pro' }],
        judges: [
          { model: 'foo/bar', verdict: 'pass', summary: 'Spoof 1', screenshot_sha256s: [img.digest] },
          { model: 'bar/baz', verdict: 'pass', summary: 'Spoof 2', screenshot_sha256s: [img.digest] },
        ],
      }),
    })).toMatchObject({ error: { code: 'FIRST_USE_SAME_FAMILY', detail: expect.stringContaining('unrecognized model family') } });

    // Same-family judge alongside 2 valid families still fails closed.
    expect(recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      input: validVisualInput(r.work, fp, {
        screenshots: [{ path: path.basename(img.file), form_factor: 'iPhone 17 Pro' }],
        judges: [
          { model: 'google/gemini-4-carbon', verdict: 'pass', summary: 'Clean', screenshot_sha256s: [img.digest] },
          { model: 'openai/gpt-6.2-astra', verdict: 'pass', summary: 'Clean', screenshot_sha256s: [img.digest] },
          { model: 'anthropic/claude-fable-5-2', verdict: 'pass', summary: 'Self grade', screenshot_sha256s: [img.digest] },
        ],
      }),
    })).toMatchObject({ error: { code: 'FIRST_USE_SAME_FAMILY', detail: expect.stringContaining('never let anthropic grade') } });

    // Two judges from the same non-builder family are refused.
    expect(recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      input: validVisualInput(r.work, fp, {
        screenshots: [{ path: path.basename(img.file), form_factor: 'iPhone 17 Pro' }],
        judges: [
          { model: 'openai/gpt-6.2-astra', verdict: 'pass', summary: 'Clean', screenshot_sha256s: [img.digest] },
          { model: 'openai/gpt-6.2-sol', verdict: 'pass', summary: 'Clean', screenshot_sha256s: [img.digest] },
        ],
      }),
    })).toMatchObject({ error: { code: 'FIRST_USE_SAME_FAMILY', detail: expect.stringContaining('at least two distinct recognized non-anthropic') } });

    // Failing verdict writes verdict="open" and blocks handoff; tampering screenshot_sha256s on disk fails closed.
    const failedJudge = recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      now: T0,
      input: validVisualInput(r.work, fp, {
        screenshots: [{ path: path.basename(img.file), form_factor: 'iPhone 17 Pro' }],
        judges: [
          { model: 'google/gemini-4-carbon', verdict: 'fail', summary: 'Hero card feels generic', screenshot_sha256s: [img.digest] },
          { model: 'openai/gpt-6.2-astra', verdict: 'pass', summary: 'Hierarchy is solid', screenshot_sha256s: [img.digest] },
        ],
      }),
    });
    if ('error' in failedJudge) throw new Error(failedJudge.error.detail);
    expect(failedJudge.receipt.verdict).toBe('open');
    expect(decide(r.dir, r.build, T0).reasons[0]).toStartWith('visual_gate_judge_failed:');

    fs.writeFileSync(failedJudge.file, JSON.stringify({
      ...failedJudge.receipt,
      verdict: 'pass',
      judges: failedJudge.receipt.judges.map(j => ({ ...j, verdict: 'pass', screenshot_sha256s: ['f'.repeat(64)] })),
    }));
    expect(decide(r.dir, r.build, T0).reasons.some(x => x.startsWith('visual_gate_invalid:'))).toBe(true);
  });

  test('carries open P0/P1 defects across receipts of the same build until explicitly resolved', async () => {
    const r = await createCompletedRun({ platform: 'ios' });
    const fp = r.manifest.build.fingerprint;

    // Record open P0 + P1 in receipt 1.
    const openRec = recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      now: T0,
      input: validVisualInput(r.work, fp, {
        findings: [
          { id: 'VG-P0', severity: 'P0', category: 'truncation', status: 'open', screen: 'Today list', summary: 'Primary CTA text clipped on 393px' },
          { id: 'VG-P1', severity: 'P1', category: 'taste', status: 'open', screen: 'Care card', summary: 'Generic placeholder gradient' },
        ],
      }),
    });
    if ('error' in openRec) throw new Error(openRec.error.detail);
    expect(openRec.receipt).toMatchObject({ verdict: 'open', open_p0: 1, open_p1: 1 });
    expect(decide(r.dir, r.build, T0).reasons[0]).toStartWith('visual_gate_open_defects:');

    // Receipt 2 omitting VG-P0 and VG-P1 without resolution STILL stays open and blocks decide()!
    const omittedRec = recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      now: new Date(T0.getTime() + 30_000),
      input: validVisualInput(r.work, fp, { findings: [] }),
    });
    if ('error' in omittedRec) throw new Error(omittedRec.error.detail);
    expect(omittedRec.receipt.verdict).toBe('open');
    const afterOmit = decide(r.dir, r.build, new Date(T0.getTime() + 30_000));
    expect(afterOmit.ok).toBe(false);
    expect(afterOmit.reasons.some(x => x.includes('earlier P0/P1 defect(s) omitted without explicit resolution'))).toBe(true);

    // Receipt 3 explicitly resolving VG-P0 and VG-P1 (leaving only a P2 open) clears the gate.
    const resolvedRec = recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      now: new Date(T0.getTime() + 60_000),
      input: validVisualInput(r.work, fp, {
        findings: [
          { id: 'VG-P0', severity: 'P0', category: 'truncation', status: 'resolved', screen: 'Today list', summary: 'Primary CTA text clipped on 393px', resolution: 'Widened button padding' },
          { id: 'VG-P1', severity: 'P1', category: 'taste', status: 'resolved', screen: 'Care card', summary: 'Generic placeholder gradient', resolution: 'Matched flat surface token' },
          { id: 'VG-P2', severity: 'P2', category: 'visual', status: 'open', screen: 'Settings', summary: 'Divider opacity could be 2% softer' },
        ],
      }),
    });
    if ('error' in resolvedRec) throw new Error(resolvedRec.error.detail);
    expect(resolvedRec.receipt).toMatchObject({ verdict: 'pass', open_p0: 0, open_p1: 0 });
    expect(decide(r.dir, r.build, new Date(T0.getTime() + 60_000))).toMatchObject({ ok: true, reasons: [] });
  });

  test('hardens historical reconciliation, unreadable history, FIFO open, nested evidence path, routed IDs, rollback safety, and long URLs', async () => {
    const r = await createCompletedRun({ platform: 'ios', builder: 'anthropic/claude-fable-5-2' });
    const fp = r.manifest.build.fingerprint;
    const img = writeImg(r.work, 'hardening.png');

    // #12: long reference URL (>240 chars) is preserved intact; >2048 chars is explicitly rejected.
    const longUrl = `https://appllama.io/apps/things-3/today?${'param=value&'.repeat(30)}end=1`;
    expect(longUrl.length).toBeGreaterThan(300);
    const overMaxUrl = `https://appllama.io/${'a'.repeat(2100)}`;
    expect(recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      input: validVisualInput(r.work, fp, {
        screenshots: [{ path: path.basename(img.file), form_factor: 'iPhone 17 Pro' }],
        benchmarks: [{ source: 'appllama', app: 'Things 3', reference: overMaxUrl, notes: 'Matched spacing' }],
        judges: [
          { model: 'openrouter/google/gemini-4-carbon', verdict: 'pass', summary: 'Clean', screenshot_sha256s: [img.digest] },
          { model: 'openrouter/openai/gpt-6.2-astra', verdict: 'pass', summary: 'Clean', screenshot_sha256s: [img.digest] },
        ],
      }),
    })).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('max 2048') } });

    // #11: routed judge IDs (openrouter/google/... + openrouter/openai/...) pass, and #12 preserves full longUrl.
    const okRouted = recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      now: T0,
      input: validVisualInput(r.work, fp, {
        screenshots: [{ path: path.basename(img.file), form_factor: 'iPhone 17 Pro' }],
        benchmarks: [{ source: 'appllama', app: 'Things 3', reference: longUrl, notes: 'Matched spacing' }],
        judges: [
          { model: 'openrouter/google/gemini-4-carbon', verdict: 'pass', summary: 'Clean', screenshot_sha256s: [img.digest] },
          { model: 'openrouter/openai/gpt-6.2-astra', verdict: 'pass', summary: 'Clean', screenshot_sha256s: [img.digest] },
        ],
      }),
    });
    if ('error' in okRouted) throw new Error(okRouted.error.detail);
    expect(okRouted.receipt.benchmarks[0]!.reference).toBe(longUrl);
    expect(decide(r.dir, r.build, T0).ok).toBe(true);

    // #8: failed recordVisualGate referencing an already-committed screenshot never deletes that committed file.
    const committedFile = path.join(r.dir, okRouted.receipt.screenshots[0]!.file);
    const failedLater = recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      input: validVisualInput(r.work, fp, {
        screenshots: [{ path: path.basename(img.file), form_factor: 'iPhone 17 Pro' }],
        judges: [{ model: 'openrouter/google/gemini-4-carbon', verdict: 'pass', summary: 'Only one', screenshot_sha256s: [img.digest] }],
      }),
    });
    expect('error' in failedLater).toBe(true);
    expect(fs.existsSync(committedFile)).toBe(true);
    expect(decide(r.dir, r.build, T0).ok).toBe(true);

    // #10: nested subdir inside visual-evidence/ (even via symlinked intermediate dir) is rejected.
    const nestedRun = await createCompletedRun({ platform: 'ios' });
    const nestedOk = recordVisualGate({ dir: nestedRun.dir, baseDir: nestedRun.work, now: T0, input: validVisualInput(nestedRun.work, nestedRun.manifest.build.fingerprint) });
    if ('error' in nestedOk) throw new Error(nestedOk.error.detail);
    const outsideDir = fresh('nested-outside');
    const outsideShot = writeImg(outsideDir, 'ext.png');
    fs.symlinkSync(outsideDir, path.join(nestedRun.dir, 'visual-evidence', 'sub'));
    fs.writeFileSync(nestedOk.file, JSON.stringify({
      ...nestedOk.receipt,
      screenshots: [{ ...nestedOk.receipt.screenshots[0]!, file: 'visual-evidence/sub/ext.png', sha256: outsideShot.digest }],
    }));
    expect(decide(nestedRun.dir, nestedRun.build, T0).reasons.some(x => x.includes('outside visual-evidence/'))).toBe(true);

    // #9: POSIX FIFO path returns immediately with error instead of hanging.
    if (process.platform !== 'win32') {
      const fifoPath = path.join(r.work, 'pipe.png');
      const mk = spawnSync('mkfifo', [fifoPath], { timeout: 5_000 });
      if (mk.status === 0) {
        const fifoRes = recordVisualGate({
          dir: r.dir,
          baseDir: r.work,
          input: validVisualInput(r.work, fp, {
            screenshots: [{ path: fifoPath, form_factor: 'iPhone 17 Pro' }],
          }),
        });
        expect(fifoRes).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('regular file') } });
      }
    }

    // #6: damaged historical receipt with missing findings + open_p1=1 OR numeric timestamp fails closed without crashing.
    const histRun = await createCompletedRun({ platform: 'ios' });
    const histFp = histRun.manifest.build.fingerprint;
    const histOk = recordVisualGate({ dir: histRun.dir, baseDir: histRun.work, now: T0, input: validVisualInput(histRun.work, histFp) });
    if ('error' in histOk) throw new Error(histOk.error.detail);
    const dmgHist = path.join(histRun.dir, 'visual-gate', '20261208T090000.000Z-dmg.json');
    fs.writeFileSync(dmgHist, JSON.stringify({
      schema_version: 1, kind: 'first-use-visual-gate', at: '2026-12-08T09:00:00.000Z',
      build_fingerprint: histFp, open_p0: 0, open_p1: 1,
    }));
    expect(recordVisualGate({ dir: histRun.dir, baseDir: histRun.work, now: new Date(T0.getTime() + 1000), input: validVisualInput(histRun.work, histFp) }))
      .toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('missing findings array') } });
    expect(decide(histRun.dir, histRun.build, T0).reasons.some(x => x.includes('missing findings array'))).toBe(true);

    // Numeric timestamp on historical row does not throw in recordVisualGate or decide().
    fs.writeFileSync(dmgHist, JSON.stringify({
      schema_version: 1, kind: 'first-use-visual-gate', at: 123456789,
      build_fingerprint: histFp, findings: [], open_p0: 0, open_p1: 0,
    }));
    expect(recordVisualGate({ dir: histRun.dir, baseDir: histRun.work, now: new Date(T0.getTime() + 1000), input: validVisualInput(histRun.work, histFp) }))
      .toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('invalid timestamp') } });
    expect(decide(histRun.dir, histRun.build, T0).ok).toBe(false);

    // #7: truncated/unreadable JSON receipt causes recordVisualGate to fail closed instead of issuing pass.
    fs.writeFileSync(dmgHist, '{not valid json');
    expect(recordVisualGate({ dir: histRun.dir, baseDir: histRun.work, now: new Date(T0.getTime() + 1000), input: validVisualInput(histRun.work, histFp) }))
      .toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('unreadable visual-gate/') } });
  });

  test('falls back to exclusive write when hard links are unsupported (FUSE) while preserving collision, symlink, and cleanup invariants', async () => {
    const mockLinkError = (code: string, message: string) =>
      spyOn(fs, 'linkSync').mockImplementation((() => {
        throw Object.assign(new Error(message), { code });
      }) as typeof fs.linkSync);
    const listTmpFiles = (dir: string) => {
      const evDir = path.join(dir, 'visual-evidence');
      return fs.existsSync(evDir) ? fs.readdirSync(evDir).filter(f => f.endsWith('.tmp')) : [];
    };
    const shotInput = (fp: string, img: { file: string; digest: string }) => ({
      screenshots: [{ path: path.basename(img.file), form_factor: 'iPhone 17 Pro (393x852)', screen: 'Home' }],
      judges: [
        { model: 'google/gemini-4-carbon', verdict: 'pass', summary: 'Clean', screenshot_sha256s: [img.digest] },
        { model: 'openai/gpt-6.2-astra', verdict: 'pass', summary: 'Clean', screenshot_sha256s: [img.digest] },
      ],
      build_fingerprint: fp,
    });

    // 1. All hardlink-unsupported error codes fall back cleanly, pass decide(), and leave zero .tmp files.
    for (const code of ['ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS', 'EPERM'] as const) {
      const r = await createCompletedRun({ platform: 'ios' });
      const fp = r.manifest.build.fingerprint;
      const img = writeImg(r.work, `fuse-${code.toLowerCase()}.png`, makePng(393, 852, code));
      const linkSpy = mockLinkError(code, `${code}: operation not supported on link`);
      try {
        const res = recordVisualGate({
          dir: r.dir,
          baseDir: r.work,
          now: T0,
          input: validVisualInput(r.work, fp, shotInput(fp, img)),
        });
        if ('error' in res) throw new Error(`${code}: ${res.error.detail}`);
        expect(res.receipt.verdict).toBe('pass');
        const dest = path.join(r.dir, res.receipt.screenshots[0]!.file);
        expect(sha256(fs.readFileSync(dest))).toBe(img.digest);
        expect(listTmpFiles(r.dir)).toEqual([]);
        expect(decide(r.dir, r.build, T0)).toMatchObject({ ok: true, reasons: [] });
      } finally {
        linkSpy.mockRestore();
      }
    }

    // 2. Idempotent identical-bytes EEXIST on fallback succeeds and keeps the existing file intact.
    {
      const r = await createCompletedRun({ platform: 'ios' });
      const fp = r.manifest.build.fingerprint;
      const img = writeImg(r.work, 'idempotent.png', makePng(393, 852, 'same'));
      const linkSpy = mockLinkError('ENOTSUP', 'ENOTSUP: operation not supported on socket');
      try {
        const first = recordVisualGate({ dir: r.dir, baseDir: r.work, now: T0, input: validVisualInput(r.work, fp, shotInput(fp, img)) });
        if ('error' in first) throw new Error(first.error.detail);
        const second = recordVisualGate({ dir: r.dir, baseDir: r.work, now: new Date(T0.getTime() + 1000), input: validVisualInput(r.work, fp, shotInput(fp, img)) });
        if ('error' in second) throw new Error(second.error.detail);
        expect(second.receipt.verdict).toBe('pass');
        const dest = path.join(r.dir, second.receipt.screenshots[0]!.file);
        expect(sha256(fs.readFileSync(dest))).toBe(img.digest);
        expect(listTmpFiles(r.dir)).toEqual([]);
        expect(decide(r.dir, r.build, new Date(T0.getTime() + 1000))).toMatchObject({ ok: true, reasons: [] });
      } finally {
        linkSpy.mockRestore();
      }
    }

    // 3. Mismatched-bytes EEXIST collision on fallback refuses without overwriting or deleting existing target.
    {
      const r = await createCompletedRun({ platform: 'ios' });
      const fp = r.manifest.build.fingerprint;
      const img = writeImg(r.work, 'collision.png', makePng(393, 852, 'real-shot'));
      const evDir = path.join(r.dir, 'visual-evidence');
      fs.mkdirSync(evDir, { recursive: true });
      const dest = path.join(evDir, `1-${img.digest.slice(0, 16)}.png`);
      const foreignBytes = makePng(393, 852, 'tampered-other');
      fs.writeFileSync(dest, foreignBytes);
      const linkSpy = mockLinkError('ENOTSUP', 'ENOTSUP: operation not supported on socket');
      try {
        const res = recordVisualGate({ dir: r.dir, baseDir: r.work, now: T0, input: validVisualInput(r.work, fp, shotInput(fp, img)) });
        expect(res).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('visual evidence collision or invalid target') } });
        expect(fs.readFileSync(dest).equals(foreignBytes)).toBe(true);
        expect(listTmpFiles(r.dir)).toEqual([]);
      } finally {
        linkSpy.mockRestore();
      }
    }

    // 4. Symlink target (live same-bytes AND dangling) at dest is refused on fallback without following or unlinking.
    {
      const r = await createCompletedRun({ platform: 'ios' });
      const fp = r.manifest.build.fingerprint;
      const img = writeImg(r.work, 'symlink-src.png', makePng(393, 852, 'sym-bytes'));
      const evDir = path.join(r.dir, 'visual-evidence');
      fs.mkdirSync(evDir, { recursive: true });
      const dest = path.join(evDir, `1-${img.digest.slice(0, 16)}.png`);
      fs.symlinkSync(img.file, dest);
      const linkSpy = mockLinkError('ENOTSUP', 'ENOTSUP: operation not supported on socket');
      try {
        const liveSym = recordVisualGate({ dir: r.dir, baseDir: r.work, now: T0, input: validVisualInput(r.work, fp, shotInput(fp, img)) });
        expect(liveSym).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('visual evidence collision or invalid target') } });
        expect(fs.lstatSync(dest).isSymbolicLink()).toBe(true);
        expect(listTmpFiles(r.dir)).toEqual([]);

        fs.unlinkSync(dest);
        const outsideTarget = path.join(r.work, 'dangling-target.png');
        fs.symlinkSync(outsideTarget, dest);
        const danglingSym = recordVisualGate({ dir: r.dir, baseDir: r.work, now: T0, input: validVisualInput(r.work, fp, shotInput(fp, img)) });
        expect(danglingSym).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('visual evidence collision or invalid target') } });
        expect(fs.existsSync(outsideTarget)).toBe(false);
        expect(fs.lstatSync(dest).isSymbolicLink()).toBe(true);
        expect(listTmpFiles(r.dir)).toEqual([]);
      } finally {
        linkSpy.mockRestore();
      }
    }

    // 5. Mid-write failure on fallback cleans up newly created partial dest and .tmp.
    {
      const r = await createCompletedRun({ platform: 'ios' });
      const fp = r.manifest.build.fingerprint;
      const img = writeImg(r.work, 'midwrite.png', makePng(393, 852, 'partial'));
      const dest = path.join(r.dir, 'visual-evidence', `1-${img.digest.slice(0, 16)}.png`);
      const linkSpy = mockLinkError('ENOTSUP', 'ENOTSUP: operation not supported on socket');
      const writeSpy = spyOn(fs, 'writeSync').mockImplementation((() => {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }) as typeof fs.writeSync);
      try {
        const res = recordVisualGate({ dir: r.dir, baseDir: r.work, now: T0, input: validVisualInput(r.work, fp, shotInput(fp, img)) });
        expect(res).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('ENOSPC') } });
        expect(fs.existsSync(dest)).toBe(false);
        expect(listTmpFiles(r.dir)).toEqual([]);
      } finally {
        writeSpy.mockRestore();
        linkSpy.mockRestore();
      }
    }

    // 6. Close-flush error on fallback cleans up newly created dest and .tmp.
    {
      const r = await createCompletedRun({ platform: 'ios' });
      const fp = r.manifest.build.fingerprint;
      const img = writeImg(r.work, 'close-err.png', makePng(393, 852, 'close-flush'));
      const dest = path.join(r.dir, 'visual-evidence', `1-${img.digest.slice(0, 16)}.png`);
      const origClose = fs.closeSync;
      const origOpen = fs.openSync;
      let destFd: number | undefined;
      const openSpy = spyOn(fs, 'openSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
        const fd = (origOpen as (...args: unknown[]) => number)(p, ...rest);
        if (String(p) === dest) destFd = fd;
        return fd;
      }) as typeof fs.openSync);
      const closeSpy = spyOn(fs, 'closeSync').mockImplementation(((fd: number) => {
        origClose(fd);
        if (fd === destFd) throw Object.assign(new Error('EIO: delayed flush error'), { code: 'EIO' });
      }) as typeof fs.closeSync);
      const linkSpy = mockLinkError('ENOTSUP', 'ENOTSUP: operation not supported on socket');
      try {
        const res = recordVisualGate({ dir: r.dir, baseDir: r.work, now: T0, input: validVisualInput(r.work, fp, shotInput(fp, img)) });
        expect(res).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('EIO') } });
        expect(fs.existsSync(dest)).toBe(false);
        expect(listTmpFiles(r.dir)).toEqual([]);
      } finally {
        linkSpy.mockRestore();
        closeSpy.mockRestore();
        openSpy.mockRestore();
      }
    }

    // 6b. Multi-chunk partial writeSync on fallback loops until all bytes are written intact.
    {
      const r = await createCompletedRun({ platform: 'ios' });
      const fp = r.manifest.build.fingerprint;
      const img = writeImg(r.work, 'chunked.png', makePng(393, 852, 'chunked'));
      const dest = path.join(r.dir, 'visual-evidence', `1-${img.digest.slice(0, 16)}.png`);
      const origWrite = fs.writeSync;
      const origOpen = fs.openSync;
      let destFd: number | undefined;
      let chunks = 0;
      const openSpy = spyOn(fs, 'openSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
        const fd = (origOpen as (...args: unknown[]) => number)(p, ...rest);
        if (String(p) === dest) destFd = fd;
        return fd;
      }) as typeof fs.openSync);
      const writeSpy = spyOn(fs, 'writeSync').mockImplementation(((fd: number, buf: NodeJS.ArrayBufferView, offset?: number | null, length?: number | null, position?: number | null) => {
        if (fd === destFd && typeof offset === 'number' && typeof length === 'number') {
          chunks++;
          return origWrite(fd, buf, offset, Math.min(length, 64), position ?? null);
        }
        return (origWrite as (...args: unknown[]) => number)(fd, buf, offset, length, position);
      }) as unknown as typeof fs.writeSync);
      const linkSpy = mockLinkError('ENOTSUP', 'ENOTSUP: operation not supported on socket');
      try {
        const res = recordVisualGate({ dir: r.dir, baseDir: r.work, now: T0, input: validVisualInput(r.work, fp, shotInput(fp, img)) });
        if ('error' in res) throw new Error(res.error.detail);
        expect(chunks).toBeGreaterThan(1);
        expect(sha256(fs.readFileSync(dest))).toBe(img.digest);
        expect(listTmpFiles(r.dir)).toEqual([]);
      } finally {
        linkSpy.mockRestore();
        writeSpy.mockRestore();
        openSpy.mockRestore();
      }
    }

    // 7. Non-fallback linkSync error (e.g. EIO) does NOT fall back and still cleans up .tmp.
    {
      const r = await createCompletedRun({ platform: 'ios' });
      const fp = r.manifest.build.fingerprint;
      const img = writeImg(r.work, 'hard-io.png', makePng(393, 852, 'eio'));
      const dest = path.join(r.dir, 'visual-evidence', `1-${img.digest.slice(0, 16)}.png`);
      const linkSpy = mockLinkError('EIO', 'EIO: input/output error');
      try {
        const res = recordVisualGate({ dir: r.dir, baseDir: r.work, now: T0, input: validVisualInput(r.work, fp, shotInput(fp, img)) });
        expect(res).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('EIO') } });
        expect(fs.existsSync(dest)).toBe(false);
        expect(listTmpFiles(r.dir)).toEqual([]);
      } finally {
        linkSpy.mockRestore();
      }
    }
  });
});

describe('gstack-first-use visual-gate CLI', () => {
  const runCli = async (env: Record<string, string>, ...args: string[]) => {
    const p = Bun.spawn([process.execPath, BIN, ...args], { env, stdout: 'pipe', stderr: 'pipe', timeout: 30_000 });
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { stdout, stderr, code };
  };

  test('supports --spec JSON and inline flags, validates CLI arity, survives damaged receipts in show, and passes when clean', async () => {
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('ok', { status: 200 }) });
    try {
      const root = fresh('cli-root');
      const work = fresh('cli-work');
      const env: Record<string, string> = {
        ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GSTACK_')).map(([k, v]) => [k, v ?? ''])),
        GSTACK_FIRST_USE_DIR: root,
        GSTACK_CAPY: '0',
      };
      const proxyEnv: Record<string, string> = {
        ...env,
        HTTP_PROXY: `http://127.0.0.1:${server.port}`,
        http_proxy: `http://127.0.0.1:${server.port}`,
        NO_PROXY: '',
        no_proxy: '',
      };
      const plan = path.join(work, 'plan.md');
      const play = path.join(work, 'play.json');
      fs.writeFileSync(plan, AUTOPLAN);
      fs.writeFileSync(play, JSON.stringify({
        ...PLAY,
        links: PLAY.links.map((l: { url: string }) => ({ ...l, url: l.url.replace(/^https:/, 'http:') })),
      }));

      const buildFlags = ['--platform', 'ios', '--commit', COMMIT, '--testflight', '17'];
      const started = await runCli(
        env,
        'start', '--app', 'plantpal', '--plan', plan, '--play', play,
        ...buildFlags, '--phone-build', PHONE_BUILD,
        '--holding', 'none', '--holding-defects', 'none',
        '--builder', 'google/gemini-4-neon', '--ui-builder', 'anthropic/claude-fable-5-2', '--checker', CHECKER,
      );
      expect(started.code, started.stderr).toBe(0);
      expect(started.stdout).toContain('NEXT: gstack-first-use visual-gate --run');
      expect(started.stdout).toContain('build_fingerprint=');
      const dir = /^FIRST_USE_RUN: (.+)$/m.exec(started.stdout)![1]!;
      const fp = /build_fingerprint=([^;]+)/.exec(started.stdout)![1]!;

      for (let s = 1; s <= STEPS; s++) {
        const rec = await runCli(
          env,
          'record', '--run', dir, '--step', String(s), '--verdict', 'useful', '--line', 'works',
          '--evidence', writeImg(work, `step-${s}.png`).file, '--device', 'iPhone 17 Pro', '--account', PLAY.account, '--target', PLAY.target.name, '--by', CHECKER,
        );
        expect(rec.code, rec.stderr).toBe(0);
      }
      expect((await runCli(env, 'predict', '--run', dir, '--score', '8', '--why', 'clean', '--by', CHECKER)).code).toBe(0);
      expect((await runCli(proxyEnv, 'links', '--run', dir, '--account', PLAY.account, '--device-class', 'ios')).code).toBe(0);

      // Strict CLI arity & unknown flags exit 2.
      expect((await runCli(env, 'visual-gate', '--run', dir, '--spec')).code).toBe(2);
      expect((await runCli(env, 'visual-gate', '--run', dir, '--judge', '--json')).code).toBe(2);
      expect((await runCli(env, 'visual-gate', '--run', dir, '--bogus', 'value')).code).toBe(2);

      // Missing visual gate blocks check and message.
      const beforeCheck = await runCli(env, 'check', '--run', dir, ...buildFlags);
      expect(beforeCheck.code).toBe(3);
      expect(beforeCheck.stderr).toContain('visual_gate_unchecked');

      // Mixing --spec and inline flags returns usage exit 2.
      const shot = writeImg(work, 'today-iphone.png');
      const specPath = path.join(work, 'visual-gate.json');
      fs.writeFileSync(specPath, JSON.stringify({
        build_fingerprint: fp,
        screenshots: [{ path: 'today-iphone.png', form_factor: 'iPhone 17 Pro (393x852)', screen: 'Today list' }],
        benchmarks: [{ source: 'appllama', app: 'Things 3', reference: 'https://appllama.io/apps/things-3/today', notes: 'Matched typography and touch targets' }],
        judges: [
          { model: 'google/gemini-4-carbon', verdict: 'pass', summary: 'Strong hierarchy and crisp alignment', screenshot_sha256s: [shot.digest] },
          { model: 'openai/gpt-6.2-astra', verdict: 'pass', summary: 'Zero truncation or visual defects', screenshot_sha256s: [shot.digest] },
        ],
        findings: [
          { id: 'VG-1', severity: 'P1', category: 'truncation', status: 'open', summary: 'Badge clips on 393px' },
        ],
      }));
      const mixed = await runCli(env, 'visual-gate', '--run', dir, '--spec', specPath, '--screenshot', shot.file);
      expect(mixed.code).toBe(2);
      expect(mixed.stderr).toContain('not both');

      // --spec with open P1 exits 1, writes receipt, and blocks message/check.
      const openVg = await runCli(env, 'visual-gate', '--run', dir, '--spec', specPath);
      expect(openVg.code).toBe(1);
      expect(openVg.stdout).toContain('FIRST_USE_VISUAL_GATE: open screenshots=1 benchmarks=1');
      const blockedMsg = await runCli(env, 'message', '--run', dir, ...buildFlags);
      expect(blockedMsg.code).toBe(3);
      expect(blockedMsg.stdout).toBe('');
      expect(blockedMsg.stderr).toContain('visual_gate_open_defects');

      // Inline flags with same-family Anthropic judge refuse with exit 3.
      const sameFam = await runCli(
        env,
        'visual-gate', '--run', dir,
        '--build-fingerprint', fp,
        '--form-factor', 'iPhone 17 Pro (393x852)',
        '--screenshot', shot.file,
        '--benchmark', 'appllama|Things 3|https://appllama.io/apps/things-3/today|Matched hierarchy',
        '--judge', `anthropic/claude-opus-5-5|pass|Looks good|${shot.digest}`,
        '--judge', `openai/gpt-6.2-astra|pass|Looks good|${shot.digest}`,
      );
      expect(sameFam.code).toBe(3);
      expect(sameFam.stderr).toContain('(FIRST_USE_SAME_FAMILY)');

      // Inline flags with resolved P1 and Carbon + Astra judges pass and unblock check + message + show.
      const cleanVg = await runCli(
        env,
        'visual-gate', '--run', dir,
        '--build-fingerprint', fp,
        '--screenshot', `${shot.file}|iPhone 17 Pro (393x852)|Today list`,
        '--benchmark-source', 'appllama',
        '--benchmark-app', 'Things 3',
        '--benchmark-ref', 'https://appllama.io/apps/things-3/today',
        '--benchmark-notes', 'Matched typography and 44pt targets',
        '--judge', `google/gemini-4-carbon|pass|Strong hierarchy and crisp alignment|${shot.digest}`,
        '--judge', `openai/gpt-6.2-astra|pass|Zero truncation or taste defects|${shot.digest}`,
        '--defect', 'VG-1|P1|truncation|resolved|Badge clips on 393px|Expanded badge width and removed ellipsis',
      );
      expect(cleanVg.code, cleanVg.stderr).toBe(0);
      expect(cleanVg.stdout).toContain('FIRST_USE_VISUAL_GATE: pass screenshots=1 benchmarks=1 judges=google/gemini-4-carbon,openai/gpt-6.2-astra open_p0=0 open_p1=0');

      const passedCheck = await runCli(env, 'check', '--run', dir, ...buildFlags);
      expect(passedCheck.code, passedCheck.stderr).toBe(0);
      expect(passedCheck.stdout).toContain('FIRST_USE: pass');
      expect(passedCheck.stdout).toContain('FIRST_USE_VISUAL_GATE: pass');

      const passedMsg = await runCli(env, 'message', '--run', dir, ...buildFlags);
      expect(passedMsg.code, passedMsg.stderr).toBe(0);
      expect(passedMsg.stdout).toContain('**Visual & taste gate:**');

      const shown = await runCli(env, 'show', '--run', dir, '--json');
      expect(shown.code).toBe(0);
      expect(JSON.parse(shown.stdout)).toMatchObject({
        passed: 8,
        visual_gate: { verdict: 'pass', screenshots: 1, benchmarks: 1, open_p0: 0, open_p1: 0 },
      });

      // Damaged receipt with missing arrays does not crash show.
      const damagedFile = path.join(dir, 'visual-gate', '99999999T999999.999Z-damaged.json');
      fs.writeFileSync(damagedFile, JSON.stringify({ kind: 'first-use-visual-gate', build_fingerprint: fp, at: '2099-01-01T00:00:00.000Z' }));
      const shownDamaged = await runCli(env, 'show', '--run', dir, '--json');
      expect(shownDamaged.code, shownDamaged.stderr).toBe(0);
      const damagedParsed = JSON.parse(shownDamaged.stdout);
      expect(damagedParsed.visual_gate).toMatchObject({ verdict: 'invalid', screenshots: 0, benchmarks: 0, judges: [] });
      expect(damagedParsed.reasons.length).toBeGreaterThan(0);
    } finally {
      server.stop(true);
    }
  });
});
