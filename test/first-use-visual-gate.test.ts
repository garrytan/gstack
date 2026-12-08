/**
 * Pre-handoff visual & taste gate tests for gstack-first-use
 * (lib/first-use-visual-gate.ts, lib/first-use.ts, lib/first-use-message.ts,
 * bin/gstack-first-use; docs/first-use-check.md).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  checkLinks,
  decide,
  detectImageFormat,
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

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00', 'binary');
const WEBP_BYTES = Buffer.from('RIFF\x14\x00\x00\x00WEBPVP8 \x08\x00\x00\x00', 'binary');
const HEIC_BYTES = Buffer.from('\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heic', 'binary');

let seq = 0;
const fresh = (name: string) => {
  const dir = path.join(TMP, `${name}-${++seq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

const writeImg = (dir: string, name: string, bytes: Buffer = PNG_BYTES) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, Buffer.concat([bytes, Buffer.from(`-${++seq}`)]));
  return file;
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
      evidence: writeImg(work, `step-${s}.png`),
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

function validVisualInput(work: string, overrides: Record<string, unknown> = {}) {
  const img = path.basename(writeImg(work, `target-${++seq}.png`));
  return {
    screenshots: [{ path: img, form_factor: 'iPhone 17 Pro (393x852)', screen: 'Today list' }],
    benchmarks: [
      {
        source: 'appllama',
        app: 'Things 3',
        reference: 'appllama:things-3/today-list',
        notes: 'Matched typographic hierarchy, card spacing, and 44pt tap targets',
      },
    ],
    judges: [
      { model: 'google/gemini-4-carbon', verdict: 'pass', summary: 'Strong hierarchy and native spacing; zero clipping' },
      { model: 'openai/gpt-6.2-astra', verdict: 'pass', summary: 'Matches top-grossing reference craft with zero layout defects' },
    ],
    findings: [],
    ...overrides,
  };
}

describe('image magic-byte validation', () => {
  test('accepts real PNG, JPEG, GIF, WebP, and HEIC headers and rejects spoofed text files', () => {
    expect(detectImageFormat(PNG_BYTES, '.png')).toBe('png');
    expect(detectImageFormat(JPEG_BYTES, '.jpg')).toBe('jpeg');
    expect(detectImageFormat(JPEG_BYTES, '.jpeg')).toBe('jpeg');
    expect(detectImageFormat(GIF_BYTES, '.gif')).toBe('gif');
    expect(detectImageFormat(WEBP_BYTES, '.webp')).toBe('webp');
    expect(detectImageFormat(HEIC_BYTES, '.heic')).toBe('heic');
    expect(detectImageFormat(Buffer.from('not an image'), '.png')).toBeUndefined();
    expect(detectImageFormat(PNG_BYTES, '.jpg')).toBeUndefined();
    expect(detectImageFormat(PNG_BYTES, '.txt')).toBeUndefined();
  });
});

describe('pre-handoff visual & taste gate: platform enforcement and server exemption', () => {
  test('all UI platforms (ios, android, web, macos) fail closed without visual-gate and pass once recorded', async () => {
    for (const platform of ['ios', 'android', 'web', 'macos'] as const) {
      const r = await createCompletedRun({ platform });
      const before = decide(r.dir, r.build, T0);
      expect(before.ok).toBe(false);
      expect(before.reasons.some(x => x.startsWith('visual_gate_unchecked:'))).toBe(true);

      const vg = recordVisualGate({
        dir: r.dir,
        baseDir: r.work,
        now: T0,
        input: validVisualInput(r.work, {
          screenshots: [{ path: path.basename(writeImg(r.work, `${platform}.webp`, WEBP_BYTES)), form_factor: `${platform} target viewport`, screen: 'Home' }],
        }),
      });
      if ('error' in vg) throw new Error(vg.error.detail);
      expect(vg.receipt.verdict).toBe('pass');
      expect(vg.receipt.build_fingerprint).toBe(r.manifest.build.fingerprint);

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

  test('server builds are exempt by default, honor explicit opt-in, and UI platforms cannot opt out', async () => {
    const srv = await createCompletedRun({ platform: 'server', builder: 'google/gemini-4-neon', checker: 'anthropic/claude-opus-5-5' });
    expect(decide(srv.dir, srv.build, T0)).toMatchObject({ ok: true, reasons: [] });

    const optIn = await createCompletedRun({
      platform: 'server',
      builder: 'google/gemini-4-neon',
      checker: 'anthropic/claude-opus-5-5',
      playExtra: { visual_gate: true },
    });
    expect(decide(optIn.dir, optIn.build, T0).reasons[0]).toStartWith('visual_gate_unchecked:');

    // Recording a visual-gate receipt on an otherwise exempt server run binds it to fail-closed verification.
    const vgOpen = recordVisualGate({
      dir: srv.dir,
      baseDir: srv.work,
      now: T0,
      input: validVisualInput(srv.work, {
        judges: [
          { model: 'anthropic/claude-opus-5-5', verdict: 'pass', summary: 'Clean dashboard spacing' },
          { model: 'openai/gpt-6.2-astra', verdict: 'pass', summary: 'Good contrast' },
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
    // Backend built on Gemini 4 Neon, UI built on Claude Fable 5.2, first-use checked on GPT-6.2 Astra.
    const r = await createCompletedRun({
      platform: 'ios',
      builder: 'google/gemini-4-neon',
      uiBuilder: 'anthropic/claude-fable-5-2',
      checker: 'openai/gpt-6.2-astra',
    });
    expect(r.manifest.ui_builder).toEqual({ model: 'anthropic/claude-fable-5-2', family: 'anthropic' });

    // Anthropic judge is refused because ui_builder is Anthropic (Fable 5.2).
    const sameAsUi = recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      now: T0,
      input: validVisualInput(r.work, {
        judges: [
          { model: 'anthropic/claude-opus-5-5', verdict: 'pass', summary: 'Looks fine' },
          { model: 'openai/gpt-6.2-astra', verdict: 'pass', summary: 'Clean' },
        ],
      }),
    });
    expect(sameAsUi).toMatchObject({ error: { code: 'FIRST_USE_SAME_FAMILY', detail: expect.stringContaining('anthropic') } });

    // Carbon + Astra passes for Fable-authored UI even though backend builder was Neon.
    const ok = recordVisualGate({ dir: r.dir, baseDir: r.work, now: T0, input: validVisualInput(r.work) });
    if ('error' in ok) throw new Error(ok.error.detail);
    expect(decide(r.dir, r.build, T0)).toMatchObject({ ok: true, reasons: [] });

    // startRun also refuses a checker in the same family as --ui-builder.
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

describe('pre-handoff visual & taste gate: fail-closed enforcement on all four requirements', () => {
  test('refuses missing, non-image, spoofed-header, symlink, missing form_factor, and tampered screenshots', async () => {
    const r = await createCompletedRun({ platform: 'ios' });

    expect(recordVisualGate({ dir: r.dir, baseDir: r.work, input: validVisualInput(r.work, { screenshots: [] }) }))
      .toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('at least one real target-form-factor screenshot') } });

    const txt = path.join(r.work, 'notes.txt');
    fs.writeFileSync(txt, 'not a screenshot');
    expect(recordVisualGate({ dir: r.dir, baseDir: r.work, input: validVisualInput(r.work, { screenshots: [{ path: txt, form_factor: 'iPhone 17 Pro' }] }) }))
      .toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('must be an image file') } });

    const fakePng = path.join(r.work, 'fake.png');
    fs.writeFileSync(fakePng, 'plain text pretending to be png');
    expect(recordVisualGate({ dir: r.dir, baseDir: r.work, input: validVisualInput(r.work, { screenshots: [{ path: fakePng, form_factor: 'iPhone 17 Pro' }] }) }))
      .toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('not a valid PNG image file') } });

    const real = writeImg(r.work, 'real.png');
    const link = path.join(r.work, 'link.png');
    fs.symlinkSync(real, link);
    expect(recordVisualGate({ dir: r.dir, baseDir: r.work, input: validVisualInput(r.work, { screenshots: [{ path: link, form_factor: 'iPhone 17 Pro' }] }) }))
      .toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('regular file, not a link') } });

    expect(recordVisualGate({ dir: r.dir, baseDir: r.work, input: validVisualInput(r.work, { screenshots: [{ path: real, form_factor: 'none' }] }) }))
      .toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('form_factor') } });

    expect(recordVisualGate({ dir: r.dir, baseDir: r.work, input: validVisualInput(r.work, { screenshots: [{ path: 'missing.png', form_factor: 'iPhone 17 Pro' }] }) }))
      .toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('no screenshot file') } });

    // Record valid receipt, then tamper with copied evidence and test path traversal.
    const ok = recordVisualGate({ dir: r.dir, baseDir: r.work, now: T0, input: validVisualInput(r.work) });
    if ('error' in ok) throw new Error(ok.error.detail);
    expect(decide(r.dir, r.build, T0).ok).toBe(true);

    const copiedPath = path.join(r.dir, ok.receipt.screenshots[0]!.file);
    fs.writeFileSync(copiedPath, 'corrupted');
    expect(decide(r.dir, r.build, T0).reasons[0]).toStartWith('visual_gate_evidence_stale:');

    // Path traversal inside a hand-edited receipt also fails closed.
    const tampered = { ...ok.receipt, screenshots: [{ ...ok.receipt.screenshots[0]!, file: '../manifest.json' }] };
    fs.writeFileSync(ok.file, JSON.stringify(tampered));
    expect(decide(r.dir, r.build, T0).reasons[0]).toContain('outside visual-evidence/');
  });

  test('refuses missing, invalid-source, or placeholder reference benchmarks and accepts appllama + live-reference', async () => {
    const r = await createCompletedRun({ platform: 'web' });

    expect(recordVisualGate({ dir: r.dir, baseDir: r.work, input: validVisualInput(r.work, { benchmarks: [] }) }))
      .toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('at least one real reference app benchmark') } });

    expect(recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      input: validVisualInput(r.work, {
        benchmarks: [{ source: 'memory', app: 'Linear', reference: 'vibes', notes: 'looks close' }],
      }),
    })).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('appllama or live-reference') } });

    expect(recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      input: validVisualInput(r.work, {
        benchmarks: [{ source: 'appllama', app: 'TBD', reference: 'appllama:1', notes: 'checked' }],
      }),
    })).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('non-empty app, reference, and notes') } });

    const ok = recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      now: T0,
      input: validVisualInput(r.work, {
        benchmarks: [
          { source: 'live-reference', app: 'Linear', reference: 'https://linear.app/features (captured 1440x900)', notes: 'Matched sidebar density and typography scale' },
        ],
      }),
    });
    if ('error' in ok) throw new Error(ok.error.detail);
    expect(decide(r.dir, r.build, T0).ok).toBe(true);
  });

  test('refuses same-family judges (even alongside 2 valid families), single-family judges, unknown models, and failing judges', async () => {
    const r = await createCompletedRun({ platform: 'ios', builder: 'anthropic/claude-fable-5-2' });

    // Same-family: Anthropic Opus grading Anthropic Fable UI.
    expect(recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      input: validVisualInput(r.work, {
        judges: [
          { model: 'anthropic/claude-opus-5-5', verdict: 'pass', summary: 'Clean' },
          { model: 'openai/gpt-6.2-astra', verdict: 'pass', summary: 'Clean' },
        ],
      }),
    })).toMatchObject({ error: { code: 'FIRST_USE_SAME_FAMILY', detail: expect.stringContaining('anthropic') } });

    // Fail closed if ANY judge belongs to the UI builder family, even when 2 other non-builder families also graded.
    expect(recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      input: validVisualInput(r.work, {
        judges: [
          { model: 'google/gemini-4-carbon', verdict: 'pass', summary: 'Clean' },
          { model: 'openai/gpt-6.2-astra', verdict: 'pass', summary: 'Clean' },
          { model: 'anthropic/claude-fable-5-2', verdict: 'pass', summary: 'Self grade' },
        ],
      }),
    })).toMatchObject({ error: { code: 'FIRST_USE_SAME_FAMILY', detail: expect.stringContaining('never let anthropic grade') } });

    // Single judge only.
    expect(recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      input: validVisualInput(r.work, {
        judges: [{ model: 'google/gemini-4-carbon', verdict: 'pass', summary: 'Clean' }],
      }),
    })).toMatchObject({ error: { code: 'FIRST_USE_SAME_FAMILY', detail: expect.stringContaining('at least two distinct non-anthropic') } });

    // Two judges from the SAME non-builder provider family (two OpenAI models).
    expect(recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      input: validVisualInput(r.work, {
        judges: [
          { model: 'openai/gpt-6.2-astra', verdict: 'pass', summary: 'Clean' },
          { model: 'openai/gpt-6.2-sol', verdict: 'pass', summary: 'Clean' },
        ],
      }),
    })).toMatchObject({ error: { code: 'FIRST_USE_SAME_FAMILY', detail: expect.stringContaining('at least two distinct non-anthropic') } });

    // Unknown judge model family.
    expect(recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      input: validVisualInput(r.work, {
        judges: [
          { model: 'mystery-model', verdict: 'pass', summary: 'Clean' },
          { model: 'openai/gpt-6.2-astra', verdict: 'pass', summary: 'Clean' },
        ],
      }),
    })).toMatchObject({ error: { code: 'FIRST_USE_SAME_FAMILY', detail: expect.stringContaining('unknown model family') } });

    // Failing verdict from a valid cross-family judge records verdict="open" and refuses at handoff.
    const failedJudge = recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      now: T0,
      input: validVisualInput(r.work, {
        judges: [
          { model: 'google/gemini-4-carbon', verdict: 'fail', summary: 'Hero card feels generic and header buttons crowd at 393px' },
          { model: 'openai/gpt-6.2-astra', verdict: 'pass', summary: 'Hierarchy is solid' },
        ],
      }),
    });
    if ('error' in failedJudge) throw new Error(failedJudge.error.detail);
    expect(failedJudge.receipt.verdict).toBe('open');
    expect(decide(r.dir, r.build, T0).reasons[0]).toStartWith('visual_gate_judge_failed:');

    // Tampered judge.family on disk claiming openai for an anthropic model fails closed in decide().
    const spoofed = {
      ...failedJudge.receipt,
      verdict: 'pass',
      judges: [
        { model: 'anthropic/claude-opus-5-5', family: 'openai', verdict: 'pass', summary: 'Spoofed' },
        { model: 'google/gemini-4-carbon', family: 'google', verdict: 'pass', summary: 'Clean' },
      ],
    };
    fs.writeFileSync(failedJudge.file, JSON.stringify(spoofed));
    const afterSpoof = decide(r.dir, r.build, T0);
    expect(afterSpoof.ok).toBe(false);
    expect(afterSpoof.reasons.some(x => x.startsWith('visual_gate_invalid:'))).toBe(true);
    expect(afterSpoof.reasons.some(x => x.startsWith('visual_gate_insufficient_judges:'))).toBe(true);
  });

  test('refuses stale build_fingerprint receipts on disk and build mismatch at check time', async () => {
    const r = await createCompletedRun({ platform: 'macos' });
    const ok = recordVisualGate({ dir: r.dir, baseDir: r.work, now: T0, input: validVisualInput(r.work) });
    if ('error' in ok) throw new Error(ok.error.detail);

    // Tamper receipt build_fingerprint to simulate a stale receipt from an earlier build.
    fs.writeFileSync(ok.file, JSON.stringify({ ...ok.receipt, build_fingerprint: 'deadbeef00000000' }));
    const stale = decide(r.dir, r.build, T0);
    expect(stale.ok).toBe(false);
    expect(stale.reasons).toEqual([
      `visual_gate_stale_build: newest visual-gate receipt targets build deadbeef00000000, not ${r.manifest.build.fingerprint}; rerun gstack-first-use visual-gate --run <dir>`,
    ]);

    // Restore valid receipt and verify decide() rejects a newer deploy version with build_mismatch.
    fs.writeFileSync(ok.file, JSON.stringify(ok.receipt));
    expect(decide(r.dir, r.build, T0).ok).toBe(true);
    const wrongBuild = decide(r.dir, { ...r.build, deploy: 'macos-2.0.0' }, T0);
    expect(wrongBuild.ok).toBe(false);
    expect(wrongBuild.reasons[0]).toStartWith('build_mismatch:');
  });

  test('records P0/P1 defects, fails closed while open, rejects tampered counts, and passes once resolved (P2/P3 non-blocking)', async () => {
    const r = await createCompletedRun({ platform: 'ios' });

    // Resolved defect without resolution is rejected.
    expect(recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      input: validVisualInput(r.work, {
        findings: [{ id: 'VG-1', severity: 'P1', category: 'truncation', status: 'resolved', summary: 'Title clipped' }],
      }),
    })).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('needs a non-empty resolution') } });

    // Duplicate defect IDs are rejected.
    expect(recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      input: validVisualInput(r.work, {
        findings: [
          { id: 'VG-1', severity: 'P1', category: 'visual', status: 'open', summary: 'Contrast too low' },
          { id: 'VG-1', severity: 'P2', category: 'taste', status: 'open', summary: 'Icon weight' },
        ],
      }),
    })).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('duplicate finding id VG-1') } });

    // Open P0 and P1 defects write receipt with verdict="open" and block handoff.
    const openRec = recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      now: T0,
      input: validVisualInput(r.work, {
        findings: [
          { id: 'VG-P0', severity: 'P0', category: 'truncation', status: 'open', screen: 'Today list', summary: 'Primary CTA text clipped on iPhone SE width' },
          { id: 'VG-P1', severity: 'P1', category: 'taste', status: 'open', screen: 'Care card', summary: 'Generic placeholder gradient clashes with typography' },
        ],
      }),
    });
    if ('error' in openRec) throw new Error(openRec.error.detail);
    expect(openRec.receipt).toMatchObject({ verdict: 'open', open_p0: 1, open_p1: 1 });
    const blocked = decide(r.dir, r.build, T0);
    expect(blocked.ok).toBe(false);
    expect(blocked.reasons).toEqual([
      'visual_gate_open_defects: 1 P0 and 1 P1 unresolved visual/layout/truncation/taste defect(s); first: P0 [truncation] VG-P0: Primary CTA text clipped on iPhone SE width',
    ]);

    // Hand-editing open_p0/open_p1/verdict without resolving findings still fails closed.
    fs.writeFileSync(openRec.file, JSON.stringify({ ...openRec.receipt, open_p0: 0, open_p1: 0, verdict: 'pass' }));
    const tampered = decide(r.dir, r.build, T0);
    expect(tampered.ok).toBe(false);
    expect(tampered.reasons.some(x => x.startsWith('visual_gate_invalid:'))).toBe(true);
    expect(tampered.reasons.some(x => x.startsWith('visual_gate_open_defects:'))).toBe(true);

    // Resolving P0/P1 with resolutions and leaving only a P2 polish item passes in a newer receipt.
    const resolvedRec = recordVisualGate({
      dir: r.dir,
      baseDir: r.work,
      now: new Date(T0.getTime() + 60_000),
      input: validVisualInput(r.work, {
        findings: [
          { id: 'VG-P0', severity: 'P0', category: 'truncation', status: 'resolved', screen: 'Today list', summary: 'Primary CTA text clipped on iPhone SE width', resolution: 'Wrapped button label and widened container padding' },
          { id: 'VG-P1', severity: 'P1', category: 'taste', status: 'resolved', screen: 'Care card', summary: 'Generic placeholder gradient clashes with typography', resolution: 'Replaced with flat surface token matching Things 3 benchmark' },
          { id: 'VG-P2', severity: 'P2', category: 'visual', status: 'open', screen: 'Settings', summary: 'Divider opacity could be 2% softer' },
        ],
      }),
    });
    if ('error' in resolvedRec) throw new Error(resolvedRec.error.detail);
    expect(resolvedRec.receipt).toMatchObject({ verdict: 'pass', open_p0: 0, open_p1: 0 });
    expect(decide(r.dir, r.build, new Date(T0.getTime() + 60_000))).toMatchObject({ ok: true, reasons: [] });
  });
});

describe('gstack-first-use visual-gate CLI', () => {
  const runCli = async (env: Record<string, string>, ...args: string[]) => {
    const p = Bun.spawn([process.execPath, BIN, ...args], { env, stdout: 'pipe', stderr: 'pipe', timeout: 30_000 });
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { stdout, stderr, code };
  };

  test('supports --spec JSON and inline flags, rejects mixed usage, blocks open P1 at check/message, and passes when clean', async () => {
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
      expect(started.stdout).toContain('google/gemini-4-carbon + openai/gpt-6.2-astra');
      const dir = /^FIRST_USE_RUN: (.+)$/m.exec(started.stdout)![1]!;

      for (let s = 1; s <= STEPS; s++) {
        const rec = await runCli(
          env,
          'record', '--run', dir, '--step', String(s), '--verdict', 'useful', '--line', 'works',
          '--evidence', writeImg(work, `step-${s}.png`), '--device', 'iPhone 17 Pro', '--account', PLAY.account, '--target', PLAY.target.name, '--by', CHECKER,
        );
        expect(rec.code, rec.stderr).toBe(0);
      }
      expect((await runCli(env, 'predict', '--run', dir, '--score', '8', '--why', 'clean', '--by', CHECKER)).code).toBe(0);
      expect((await runCli(proxyEnv, 'links', '--run', dir, '--account', PLAY.account, '--device-class', 'ios')).code).toBe(0);

      // Missing visual gate blocks check and message.
      const beforeCheck = await runCli(env, 'check', '--run', dir, ...buildFlags);
      expect(beforeCheck.code).toBe(3);
      expect(beforeCheck.stderr).toContain('visual_gate_unchecked');

      // Mixing --spec and inline flags returns usage exit 2.
      const shotPath = writeImg(work, 'today-iphone.png');
      const specPath = path.join(work, 'visual-gate.json');
      fs.writeFileSync(specPath, JSON.stringify({
        screenshots: [{ path: 'today-iphone.png', form_factor: 'iPhone 17 Pro (393x852)', screen: 'Today list' }],
        benchmarks: [{ source: 'appllama', app: 'Things 3', reference: 'appllama:things-3/today', notes: 'Matched typography and touch targets' }],
        judges: [
          { model: 'google/gemini-4-carbon', verdict: 'pass', summary: 'Strong hierarchy and crisp alignment' },
          { model: 'openai/gpt-6.2-astra', verdict: 'pass', summary: 'Zero truncation or visual defects' },
        ],
        findings: [
          { id: 'VG-1', severity: 'P1', category: 'truncation', status: 'open', summary: 'Badge clips on 393px' },
        ],
      }));
      const mixed = await runCli(env, 'visual-gate', '--run', dir, '--spec', specPath, '--screenshot', shotPath);
      expect(mixed.code).toBe(2);
      expect(mixed.stderr).toContain('not both');

      // --spec with open P1 exits 1, writes receipt, and blocks message/check.
      const openVg = await runCli(env, 'visual-gate', '--run', dir, '--spec', specPath);
      expect(openVg.code).toBe(1);
      expect(openVg.stdout).toContain('FIRST_USE_VISUAL_GATE: open screenshots=1 benchmarks=1');
      expect(openVg.stdout).toContain('VISUAL_GATE_FINDING: P1 [truncation] open VG-1: Badge clips on 393px');
      const blockedMsg = await runCli(env, 'message', '--run', dir, ...buildFlags);
      expect(blockedMsg.code).toBe(3);
      expect(blockedMsg.stdout).toBe('');
      expect(blockedMsg.stderr).toContain('visual_gate_open_defects');

      // Inline flags with same-family Anthropic judge refuse with exit 3.
      const sameFam = await runCli(
        env,
        'visual-gate', '--run', dir,
        '--form-factor', 'iPhone 17 Pro (393x852)',
        '--screenshot', shotPath,
        '--benchmark', 'appllama|Things 3|appllama:things-3/today|Matched hierarchy',
        '--judge', 'anthropic/claude-opus-5-5|pass|Looks good',
        '--judge', 'openai/gpt-6.2-astra|pass|Looks good',
      );
      expect(sameFam.code).toBe(3);
      expect(sameFam.stderr).toContain('(FIRST_USE_SAME_FAMILY)');

      // Inline flags with resolved P1 and Carbon + Astra judges pass and unblock check + message + show.
      const cleanVg = await runCli(
        env,
        'visual-gate', '--run', dir,
        '--screenshot', `${shotPath}|iPhone 17 Pro (393x852)|Today list`,
        '--benchmark-source', 'appllama',
        '--benchmark-app', 'Things 3',
        '--benchmark-ref', 'appllama:things-3/today',
        '--benchmark-notes', 'Matched typography and 44pt targets',
        '--judge', 'google/gemini-4-carbon|pass|Strong hierarchy and crisp alignment',
        '--judge', 'openai/gpt-6.2-astra|pass|Zero truncation or taste defects',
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
    } finally {
      server.stop(true);
    }
  });
});
