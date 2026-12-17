/**
 * Pure cross-platform unit tests for the Capy ELI10 approval-card contract
 * (lib/approval-card.ts), shared rubric alignment with untouched
 * generate-ask-user-format.ts, non-phone-like card_id + approval-record safety,
 * overflow inline decision floor, and single-tap /autoplan p1 projection.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  CAPY_CARD_ADAPTER,
  CAPY_RUBRIC_DELTAS,
  COMPLETENESS_ANCHORS,
  CON_MARKER,
  HARD_STOP_ESCAPE,
  PRO_MARKER,
  detectInternalShorthand,
  formatApprovalCard,
  hasMarkdownFormatting,
  makeCardId,
  projectGateToSingleCard,
  stripMarkdownPlain,
  validateWireCard,
  type ApprovalCardInput,
  type ApprovalCardOptionInput,
} from '../../lib/approval-card';
import { buildRow } from '../../lib/approval-record';
import { parseReply, type GateEli5, type GateList } from '../../lib/gate-list';
import { gateChoiceId, resolveGateReply } from '../../lib/owner-brief-choice';
import { generateAskUserFormat } from '../../scripts/resolvers/preamble/generate-ask-user-format';
import { HOST_PATHS, type TemplateContext } from '../../scripts/resolvers/types';


export function registerApprovalCardStandardTests(): void {
const ROOT = path.resolve(import.meta.dir, '../..');
const readRepo = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function sampleOption(overrides: Partial<ApprovalCardOptionInput> = {}): ApprovalCardOptionInput {
  return {
    label: 'Build lean fix',
    completeness: 8,
    scope_tag: 'balanced',
    accomplishes: 'Fixes the shared Capy card standard and overflow guard now.',
    leaves_undone: 'Defers firewalled captain templates to a small follow-up PR.',
    pro: 'Solves the mobile card problem today with minimal blast radius.',
    con: 'Requires a tiny follow-up PR once the template firewall clears.',
    effort: '2 hours AI',
    cost: 'Low internal review tokens, $0 external spend',
    risk: 'Low — isolated to Capy docs and brief CLI',
    reversible: 'Yes — single PR revert restores prior output',
    ...overrides,
  };
}

function sampleInput(overrides: Partial<ApprovalCardInput> = {}): ApprovalCardInput {
  return {
    schema_version: 1,
    surface: 'captain',
    key: 'plan-pick',
    title: 'Pick rollout scope for Capy approval cards',
    eli10: 'Approval cards on mobile currently hide tradeoffs and fail silently over 4,000 characters. Pick whether to ship the lean shared fix now or bundle the full template rewrite together.',
    if_we_wait: 'Every approval stays stuck in cramped text messages until this ships.',
    recommendation: { label: 'Build lean fix', why: 'Fixes the root cause immediately without colliding with active template work.' },
    risk_reversibility: 'Low risk on branch; reversible by reverting one PR.',
    net: 'Fast clean rollout today vs waiting to bundle extra template files.',
    recommended: 0,
    options: [
      sampleOption(),
      sampleOption({
        label: 'Rewrite everything',
        completeness: 10,
        scope_tag: 'boil the ocean',
        accomplishes: 'Rewrites every Capy card doc, CLI, and all captain templates at once.',
        leaves_undone: 'Nothing left for PR 2, but stalls behind active template work.',
        pro: 'Lands every template and CLI update in one shot.',
        con: 'Collides with in-flight template edits and costs 10x more coordination.',
        effort: '2 days plus rebase wait',
        cost: 'High review and rebase cost',
        risk: 'High — merge conflicts with active template lane',
        reversible: 'Harder — touches 15+ shared files at once',
      }),
    ],
    ...overrides,
  };
}

function fakeCtx(host: 'claude' | 'codex', skillName: string): TemplateContext {
  return {
    skillName,
    tmplPath: path.join(ROOT, skillName, 'SKILL.md.tmpl'),
    host,
    paths: HOST_PATHS[host]!,
    benefitsFrom: [],
  };
}

describe('shared rubric mapping and non-Capy isolation', () => {
  test('shared cross-host tokens match untouched generateAskUserFormat() verbatim while Capy deltas stay explicit', () => {
    const claudeShip = generateAskUserFormat(fakeCtx('claude', 'ship'));
    const codexShip = generateAskUserFormat(fakeCtx('codex', 'ship'));

    for (const token of [
      PRO_MARKER,
      CON_MARKER,
      HARD_STOP_ESCAPE,
      COMPLETENESS_ANCHORS.complete,
      COMPLETENESS_ANCHORS.happyPath,
      COMPLETENESS_ANCHORS.shortcut,
      COMPLETENESS_ANCHORS.differInKind,
    ]) {
      expect(claudeShip, `claude ship missing ${token}`).toContain(token);
      expect(codexShip, `codex ship missing ${token}`).toContain(token);
    }

    // Capy-only mobile deltas live in lib/approval-card.ts and capy/skill/gstack/captain.md, never mutating non-Capy preambles.
    expect(claudeShip).not.toContain(CAPY_RUBRIC_DELTAS.boilTheOceanNote);
    expect(codexShip).not.toContain(CAPY_RUBRIC_DELTAS.inlineFloor);

    // Non-Capy preamble source stays completely isolated from Capy-only approval-card helpers and CLI prose.
    const askUserSrc = readRepo('scripts/resolvers/preamble/generate-ask-user-format.ts');
    for (const capyOnly of ['approval-card', 'gstack-owner-brief card', 'APPROVAL_CARD_OVERFLOW_UNBOUNDED', CAPY_RUBRIC_DELTAS.boilTheOceanNote, CAPY_RUBRIC_DELTAS.inlineFloor]) {
      expect(askUserSrc).not.toContain(capyOnly);
      expect(claudeShip).not.toContain(capyOnly);
      expect(codexShip).not.toContain(capyOnly);
    }
  });

  test('Capy authoring docs stay aligned and within byte/line budgets', () => {
    const captain = readRepo('capy/skill/gstack/captain.md');
    const factory = readRepo('capy/skill/gstack/factory.md');
    const laneCard = readRepo('capy/skill/gstack/lane-card.md');
    const crewCaptain = readRepo('crew/docs/captain.md');
    const driver = readRepo('autoplan/DRIVER.md');

    expect(captain).toContain('### ELI10 decision cards');
    expect(captain).toContain(CAPY_RUBRIC_DELTAS.boilTheOceanNote);
    expect(captain).toContain('gstack-owner-brief card');
    expect(captain).toContain('APPROVAL_CARD_OVERFLOW_UNBOUNDED');
    expect(Buffer.byteLength(factory)).toBeLessThanOrEqual(6050);
    expect(factory).toContain('[capy/skill/gstack/captain.md: ELI10 decision cards]');
    expect(Buffer.byteLength(laneCard)).toBeLessThanOrEqual(7317);
    expect(laneCard).toContain('gstack-owner-brief card --surface crew');
    expect(crewCaptain).toContain('## The ask format');
    expect(crewCaptain).toContain('gstack-owner-brief card');
    expect(driver.split('\n').length).toBeLessThanOrEqual(162);
    expect(driver).toContain('render --captain');
  });
});

describe('non-phone-like card_id, Markdown stripping, and shorthand detection', () => {
  test('makeCardId never emits digits and passes buildRow() secret/PII scans cleanly', () => {
    const syntheticPhone = ['800', '555', '0199'].join('-');
    const syntheticCard = '4111'.repeat(4);
    const syntheticDigits = '12345' + '67890';
    for (const title of [
      `Approve ${syntheticPhone} billing retry ${syntheticCard}`,
      `2026-12-15 rollout ${syntheticDigits}`,
      `!!! ${['999', '888', '7777'].join('-')} !!!`,
    ]) {
      const id = makeCardId(title, `seed-${title}-${syntheticDigits}12345`);
      expect(id).toMatch(/^card:[a-z-]+-h[a-z]{8}$/);
      expect(id).not.toMatch(/\d/);
      const row = buildRow({
        ask: `Decision ${id}`,
        words: 'Build lean fix',
        by: 'Owner',
        scope: `scope ${id}`,
        source: id,
        date: '2026-12-15',
      }, 'fix/card-standard');
      expect('code' in row, 'code' in row ? row.message : '').toBe(false);
    }
  });

  test('stripMarkdownPlain and hasMarkdownFormatting preserve intraword snake_case_ids and arithmetic', () => {
    expect(hasMarkdownFormatting('Keeps snake_case_ids, HTTP_200, NODE_ENV, and 2 * 3 + 4 * 5 intact.')).toBe(false);
    expect(stripMarkdownPlain('Keeps snake_case_ids, HTTP_200, NODE_ENV, and 2 * 3 + 4 * 5 intact.')).toBe(
      'Keeps snake_case_ids, HTTP_200, NODE_ENV, and 2 * 3 + 4 * 5 intact.',
    );

    expect(hasMarkdownFormatting('Run **bold** and *italic* and _under_ with `code` and [link](https://example.com)')).toBe(true);
    expect(stripMarkdownPlain('Run **bold** and *italic* and _under_ with `code` and [link](https://example.com)')).toBe(
      'Run bold and italic and under with code and link',
    );
    expect(hasMarkdownFormatting('## Heading line')).toBe(true);
    expect(hasMarkdownFormatting('> quoted line')).toBe(true);
  });

  test('detectInternalShorthand hard-fails run tokens and gate_rev while respecting allowlist', () => {
    const clean = detectInternalShorthand(
      'On 2026-12-15 at 10:30, pick 7/10 ELI10 or ELI5 (N/A if incomparable) for $120 using SHA-256, UTF-8, ISO-8601, GPT-6, TLS-1, HTTP_200, NODE_ENV, CVE-2026-12345, H-1B, Step:1, defaced, effaced, acceded, and https://example.com/commit/a1b2c3d4.',
    );
    expect(clean.errors).toEqual([]);
    expect(clean.warnings).toEqual([]);

    const hard = detectInternalShorthand('Answer at gate_rev 2 with rec_hash abcd and run-42-xyz finding c1 token uc1a sha 9f8e7d6c5b', {
      runId: 'run-42-xyz',
      findingIds: ['c1'],
      itemTokens: ['uc1a'],
      shas: ['9f8e7d6c5b'],
    });
    expect(hard.errors.length).toBeGreaterThanOrEqual(5);

    const soft = detectInternalShorthand('See a1b2c3d4 in lib/approval-card.ts:42 tracked under GST-9999.');
    expect(soft.errors).toEqual([]);
    expect(soft.warnings.length).toBe(3);
  });
});

describe('formatApprovalCard and validateWireCard contracts', () => {
  test('formats valid ELI10 card with 10/10 boil-the-ocean warning and passes wire audit', () => {
    const res = formatApprovalCard(sampleInput());
    expect(res.ok, !res.ok ? res.message : '').toBe(true);
    if (!res.ok) return;
    expect(res.card.card_id).toMatch(/^card:[a-z-]+-h[a-z]{8}$/);
    expect(res.card.context).toContain(PRO_MARKER);
    expect(res.card.context).toContain(CON_MARKER);
    expect(res.card.context).toContain('8/10');
    expect(res.card.context).toContain('10/10');
    expect(res.card.context).toContain(CAPY_RUBRIC_DELTAS.boilTheOceanNote);
    expect(res.card.options.every(o => !hasMarkdownFormatting(o.does))).toBe(true);

    const wire = validateWireCard(res.card, { surface: 'captain' });
    expect(wire.ok, !wire.ok ? wire.message : '').toBe(true);
  });

  test('incomparable options emit N/A kind note and never fabricate an X/10 score', () => {
    const res = formatApprovalCard(sampleInput({
      options: [
        sampleOption({ label: 'Use Postgres', completeness: 'N/A', scope_tag: 'direct' }),
        sampleOption({ label: 'Use SQLite', completeness: 'N/A', scope_tag: 'direct' }),
      ],
    }));
    expect(res.ok, !res.ok ? res.message : '').toBe(true);
    if (!res.ok) return;
    expect(res.card.context).toContain(COMPLETENESS_ANCHORS.differInKind);
    expect(res.card.context).not.toMatch(/\b(?:10|[1-9])\/10\b/);
    expect(validateWireCard(res.card, { surface: 'captain' }).ok).toBe(true);
  });

  test('accepts hard-stop escape clause and enforces captain vs crew surface rules', () => {
    const crewInput = sampleInput({
      surface: 'crew',
      key: undefined,
      options: [
        sampleOption({ label: 'Proceed safely', completeness: 8, con: HARD_STOP_ESCAPE }),
        sampleOption({ label: 'Cancel action', completeness: 3, scope_tag: 'hold' }),
      ],
    });
    const okCrew = formatApprovalCard(crewInput);
    expect(okCrew.ok, !okCrew.ok ? okCrew.message : '').toBe(true);
    if (okCrew.ok) expect(validateWireCard(okCrew.card, { surface: 'crew' }).ok).toBe(true);

    const badCrew = formatApprovalCard(sampleInput({ surface: 'crew', key: 'forbidden-direct-key' }));
    expect(badCrew.ok).toBe(false);
    if (!badCrew.ok) {
      expect(badCrew.code).toBe('APPROVAL_CARD_INVALID');
      expect(badCrew.message).toContain('key is forbidden');
    }

    const badCaptain = formatApprovalCard(sampleInput({ surface: 'captain', key: undefined }));
    expect(badCaptain.ok).toBe(false);
    if (!badCaptain.ok) expect(badCaptain.code).toBe('APPROVAL_CARD_INVALID');
  });

  test('rejects invalid labels, colliding gate tokens, duplicate labels, and missing fields', () => {
    for (const bad of [
      sampleInput({ options: [sampleOption({ label: 'do it' }), sampleOption({ label: 'Skip now' })] }),
      sampleInput({ options: [sampleOption({ label: 'Same pick' }), sampleOption({ label: 'same pick' })] }),
      sampleInput({ options: [sampleOption({ label: 'Too many words here' }), sampleOption({ label: 'Skip now' })] }),
      sampleInput({ options: [sampleOption({ label: 'A'.repeat(33) }), sampleOption({ label: 'Skip now' })] }),
      sampleInput({ title: 'T'.repeat(81) }),
      sampleInput({ options: [sampleOption()] }),
      sampleInput({ if_we_wait: '' }),
      sampleInput({ eli10: 'Decide now for gate_rev 2 before merge.' }),
    ]) {
      const r = formatApprovalCard(bad);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe('APPROVAL_CARD_INVALID');
    }
  });

  test('refuses secrets in card fields, supporting_detail, env values, and wire payloads without echoing the secret', () => {
    const fakeSecret = ['sk', 'live', '51AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'].join('_');
    const r1 = formatApprovalCard(sampleInput({ supporting_detail: `Leak ${fakeSecret}` }));
    expect(r1.ok).toBe(false);
    if (!r1.ok) {
      expect(r1.code).toBe('APPROVAL_CARD_SECRET');
      expect(r1.message).toContain('supporting_detail');
      expect(r1.message).not.toContain(fakeSecret);
    }

    const envVal = ['demo', 'secret', 'env', 'value', '998877'].join('_');
    const r2 = formatApprovalCard(sampleInput({ eli10: `Token is ${envVal} right here.` }), {
      processEnv: { MY_API_TOKEN: envVal },
    });
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.code).toBe('APPROVAL_CARD_SECRET');
      expect(r2.message).not.toContain(envVal);
    }

    const r3 = validateWireCard({
      title: 'Pick rollout',
      key: 'k1',
      context: `Recommendation: Option 1 (8/10). ✅ Fast. ❌ Risky. Cost: $0. Reversible: yes. If we wait: paused. ${fakeSecret}`,
      options: [
        { label: 'Option one', does: 'Run the safe path.' },
        { label: 'Option two', does: 'Hold for now.' },
      ],
      recommended: 0,
    }, { surface: 'captain' });
    expect(r3.ok).toBe(false);
    if (!r3.ok) {
      expect(r3.code).toBe('APPROVAL_CARD_SECRET');
      expect(r3.message).not.toContain(fakeSecret);
    }
  });

  test('validateWireCard catches every audited fleet defect class', () => {
    const badWire = validateWireCard({
      title: 'Quick question',
      key: 'bad-1',
      context: 'A: hit problem at gate_rev 2. Should we do option 1 or option 2?',
      options: [
        { label: 'Option 1', does: 'Run **bold** script.' },
        { label: 'Option 2', does: 'Skip.' },
      ],
      recommended: 0,
    }, { surface: 'captain' });
    expect(badWire.ok).toBe(false);
    if (!badWire.ok) {
      expect(badWire.code).toBe('APPROVAL_CARD_INVALID');
      expect(badWire.issues.some(i => i.includes('Markdown'))).toBe(true);
      expect(badWire.issues.some(i => i.includes('gate_rev'))).toBe(true);
      expect(badWire.issues.some(i => i.includes('recommendation'))).toBe(true);
      expect(badWire.issues.some(i => i.includes('pros and cons'))).toBe(true);
      expect(badWire.issues.some(i => i.includes('completeness'))).toBe(true);
      expect(badWire.issues.some(i => i.includes('effort/cost'))).toBe(true);
      expect(badWire.issues.some(i => i.includes('risk/reversibility'))).toBe(true);
      expect(badWire.issues.some(i => i.includes('wait impact'))).toBe(true);
    }
  });

  test('longest supported 4-option set passes all checks with zero truncation and plain-text does', () => {
    const opts: ApprovalCardOptionInput[] = [
      sampleOption({
        label: 'Ship minimal patch',
        completeness: 5,
        scope_tag: 'quick fix',
        accomplishes: 'Fixes only the broken validation crash on incoming cards.',
        leaves_undone: 'Leaves overflow offloading and single-tap plan cards unbuilt.',
        pro: 'Lands in under thirty minutes with the smallest possible diff.',
        con: 'Leaves mobile truncation and long-card rejections unfixed.',
        effort: '30 min AI',
        cost: '$15 tokens',
        risk: 'Low — single file patch',
        reversible: 'Yes — trivial revert',
      }),
      sampleOption({
        label: 'Ship lean standard',
        completeness: 8,
        scope_tag: 'balanced',
        accomplishes: 'Ships the shared Capy card contract, validator, overflow guard, and one-tap plan cards.',
        leaves_undone: 'Keeps firewalled captain templates for a clean follow-up PR.',
        pro: 'Solves all six mobile card failures today with zero template conflicts.',
        con: 'Needs one small follow-up PR once the template firewall lifts.',
        effort: '2 hours AI',
        cost: '$120 tokens',
        risk: 'Low — isolated Capy surface',
        reversible: 'Yes — single PR revert',
      }),
      sampleOption({
        label: 'Rewrite every host',
        completeness: 10,
        scope_tag: 'boil the ocean',
        accomplishes: 'Rewrites Capy, Claude Code, Codex, and every captain template together.',
        leaves_undone: 'Nothing deferred, but delays delivery behind massive cross-host evals.',
        pro: 'Unifies every host and template file in one sweep.',
        con: 'Triggers 105-case cross-host evals and collides with active template work.',
        effort: '3 days AI + evals',
        cost: '$1,400 tokens',
        risk: 'High — cross-host regressions and rebase conflicts',
        reversible: 'Hard — touches dozens of shared files',
      }),
      sampleOption({
        label: 'Pause and observe',
        completeness: 1,
        scope_tag: 'hold',
        accomplishes: 'Keeps current cards unchanged while collecting another week of samples.',
        leaves_undone: 'Every mobile card continues failing the four-question check.',
        pro: 'Zero code churn this week.',
        con: 'Approvals keep stalling in chat prose on every active crew.',
        effort: '0 min',
        cost: '$0 tokens',
        risk: 'Medium — ongoing owner decision friction',
        reversible: 'Yes — resume anytime',
      }),
    ];
    const res = formatApprovalCard(sampleInput({ recommended: 1, options: opts }));
    expect(res.ok, !res.ok ? res.message : '').toBe(true);
    if (!res.ok) return;
    expect(res.card.options).toHaveLength(4);
    expect(res.card.context.length).toBeLessThanOrEqual(CAPY_CARD_ADAPTER.maxContextChars);
    expect(res.card.overflowed).toBe(false);
    for (const o of res.card.options) {
      expect(o.label.length).toBeLessThanOrEqual(32);
      expect(hasMarkdownFormatting(o.does)).toBe(false);
    }
    expect(validateWireCard(res.card, { surface: 'captain' }).ok).toBe(true);
  });

  test('overflow >4,000 chars offloads ONLY supporting_detail and keeps every option cost/risk/reversibility/consequence inline', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-card-ovf-'));
    try {
      const longDetail = Array.from({ length: 120 }, (_, i) => `Background evidence row ${i + 1}: repeated detail explaining prior run notes.`).join('\n');
      const input = sampleInput({ supporting_detail: longDetail });

      // Read-only mode returns overflow_content inline, files: [], needs_write: true, zero disk writes.
      const ro = formatApprovalCard(input, { write: false });
      expect(ro.ok, !ro.ok ? ro.message : '').toBe(true);
      if (!ro.ok) return;
      expect(ro.card.overflowed).toBe(true);
      expect(ro.card.files).toEqual([]);
      expect(ro.card.needs_write).toBe(true);
      expect(ro.card.overflow_content).toContain('Background evidence row 120');
      expect(ro.card.context.length).toBeLessThanOrEqual(CAPY_CARD_ADAPTER.maxContextChars);
      expect(fs.readdirSync(tmpDir)).toEqual([]);

      // Write mode without overflowDir refuses cleanly (never writes /tmp or cwd).
      const noDir = formatApprovalCard(input, { write: true });
      expect(noDir.ok).toBe(false);
      if (!noDir.ok) expect(noDir.code).toBe('APPROVAL_CARD_INVALID');

      // Write mode with explicit overflowDir writes content-addressed file and keeps every decision-critical fact inline above buttons!
      const wr = formatApprovalCard(input, { write: true, overflowDir: tmpDir });
      expect(wr.ok, !wr.ok ? wr.message : '').toBe(true);
      if (!wr.ok) return;
      expect(wr.card.overflowed).toBe(true);
      expect(wr.card.needs_write).toBe(false);
      expect(wr.card.files).toHaveLength(1);
      expect(path.basename(wr.card.files[0]!)).toMatch(/-details\.md$/);
      const written = fs.readFileSync(wr.card.files[0]!, 'utf8');
      expect(written).toContain('Background evidence row 120');
      expect(wr.card.context.length).toBeLessThanOrEqual(CAPY_CARD_ADAPTER.maxContextChars);

      // Regression guard: EVERY option's cost, risk, reversibility, and leaves-undone consequence MUST stay inline in context!
      for (const opt of input.options) {
        expect(wr.card.context).toContain(opt.cost);
        expect(wr.card.context).toContain(opt.risk);
        expect(wr.card.context).toContain(opt.reversible);
        expect(wr.card.context).toContain(opt.leaves_undone);
      }
      expect(wr.card.context).toContain(input.if_we_wait);
      expect(wr.card.context).toContain(input.recommendation.why);
      expect(validateWireCard(wr.card, { surface: 'captain' }).ok).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('refuses loudly with APPROVAL_CARD_OVERFLOW_UNBOUNDED when mandatory inline floor alone exceeds 4,000 chars', () => {
    const bloatedOption = (n: number) => sampleOption({
      label: `Option number ${n}`,
      accomplishes: 'A'.repeat(350),
      leaves_undone: 'B'.repeat(350),
      pro: 'C'.repeat(300),
      con: 'D'.repeat(300),
    });
    const res = formatApprovalCard(sampleInput({
      options: [bloatedOption(1), bloatedOption(2), bloatedOption(3), bloatedOption(4)],
    }));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('APPROVAL_CARD_OVERFLOW_UNBOUNDED');
      expect(res.message).toContain('inline decision floor');
    }
  });
});

describe('projectGateToSingleCard (/autoplan single-tap p1 projection)', () => {
  function wideApprovalGate(approvalCount: number, p1Rec: 'a' | 'b' = 'b'): GateList {
    const items = [
      ...Array.from({ length: approvalCount }, (_, i) => ({
        id: `uc${i + 1}`,
        title: `Approval item ${i + 1} with finding tag [c${i + 1}]`,
        kind: 'approval' as const,
        recommended: p1Rec === 'a' ? 'a' : 'b',
        options: [
          { key: 'a', text: 'keep your direction', changes_plan: false },
          { key: 'b', text: 'accept the change', changes_plan: true },
        ],
      })),
      {
        id: 'p1',
        title: 'Approve the reviewed plan',
        kind: 'approval' as const,
        recommended: p1Rec,
        recommended_basis: 'both review voices agreed on the lean scope',
        options: [
          { key: 'a', text: 'approve as-is', changes_plan: false },
          { key: 'b', text: 'approve with the recommended changes', changes_plan: true },
          { key: 'c', text: 'ask questions before approving' },
          { key: 'd', text: 'send back for another review round' },
          { key: 'e', text: 'reject the plan' },
        ],
      },
    ];
    return { schema_version: 1, run: 'autoplan-stress-20261215190000', gate_rev: 2, rec_hash_v: 2, items };
  }

  test('20-approval-item gate projects to ONE 4-button card whose every button token resolves 0 pending items', () => {
    const gate = wideApprovalGate(20, 'b');
    const eli5: GateEli5 = {
      summary: 'Fixes mobile approval cards in plain English with pros, cons, and safe overflow.',
      before_after: 'Before: cramped one-line asks. After: scannable mobile cards.',
      why: 'Approvals stall when options hide tradeoffs or drop past 4,000 characters.',
      cause: 'Shared rubric only fed terminal hosts.',
      decisions: '1. Single-tap plan card default.',
      plan_file_sha256: '0'.repeat(64),
    };
    const res = projectGateToSingleCard({
      gate,
      title: 'Restore plain English approval card standard across Capy workflows [c1]',
      costSentence: 'Spent so far: $4; worst case: $12.',
      eli5,
      choiceId: 'cards-7f2a',
      surface: 'captain',
      write: false,
    });
    expect(res.ok, !res.ok ? res.message : '').toBe(true);
    if (!res.ok) return;
    expect(res.card.options.map(o => [o.label, o.token])).toEqual([
      ['Approve + fixes', 'rec'],
      ['Approve as-is', 'as-is'],
      ['Rerun review', 'p1d'],
      ['Reject plan', 'p1e'],
    ]);
    expect(res.card.context).toContain('Includes 20 gate items');
    expect(res.card.context).toContain('cards-7f2a: A2');
    expect(res.card.context).not.toContain('gate_rev');
    expect(res.card.context).not.toContain(gate.run);
    // 20 gate items overflow in read-only mode (needs_write: true, unmaterialized preview)
    expect(res.card.overflowed).toBe(true);
    expect(res.card.needs_write).toBe(true);
    expect(res.card.context).not.toContain('Supporting detail attached (');
    expect(validateWireCard(res.card, { surface: 'captain' }).ok).toBe(false);

    for (const opt of res.card.options) {
      const parsed = parseReply(opt.token!, gate);
      expect(parsed.valid, `token ${opt.token}`).toBe(true);
      expect(parsed.pending, `pending for ${opt.token}`).toEqual([]);
    }
    // Standalone p1d/p1e resolve ONLY p1 without fabricating decisions for unanswered items
    const p1d = parseReply('p1d', gate);
    expect(p1d.choices).toEqual([{ id: 'p1', chosen: 'd', kind: 'approval', how: 'override' }]);
    const p1e = parseReply('p1e', gate);
    expect(p1e.choices).toEqual([{ id: 'p1', chosen: 'e', kind: 'approval', how: 'override' }]);
  });

  test('clips >80-char plan title at word boundary and emits 3 buttons when p1 recommends as-is', () => {
    const gate = wideApprovalGate(2, 'a');
    const longTitle = 'A very long descriptive plan title that intentionally exceeds eighty characters to prove word boundary clipping works cleanly without mid-word breaks';
    const res = projectGateToSingleCard({
      gate,
      title: longTitle,
      choiceId: 'long-1a2b',
      surface: 'crew',
      write: false,
    });
    expect(res.ok, !res.ok ? res.message : '').toBe(true);
    if (!res.ok) return;
    expect(res.card.key).toBeUndefined();
    expect(res.card.title.length).toBeLessThanOrEqual(80);
    expect(res.card.title.endsWith('…')).toBe(true);
    expect(res.card.options.map(o => [o.label, o.token])).toEqual([
      ['Approve plan', 'rec'],
      ['Rerun review', 'p1d'],
      ['Reject plan', 'p1e'],
    ]);
    expect(validateWireCard(res.card, { surface: 'crew' }).ok).toBe(true);
  });

  test('includes kind=auto Critical findings + carried choices with exact letteredItems alignment for resolveGateReply', () => {
    const gate: GateList = {
      schema_version: 1,
      run: 'my-feature-abcdef-20261215190000',
      gate_rev: 2,
      rec_hash_v: 2,
      items: [
        {
          id: 'd1',
          title: 'Fix SQL injection in export query [f1]',
          kind: 'auto',
          recommended: 'a',
          options: [
            { key: 'a', text: 'apply the Critical fix', changes_plan: true },
            { key: 'b', text: 'defer Critical fix to backlog', changes_plan: false },
          ],
        },
        {
          id: 'uc1',
          title: 'Keep retry cap at 3 attempts [c1]',
          kind: 'approval',
          recommended: 'a',
          carried: { chosen: 'b', from: 'my-feature-abcdef-20261215190000', gate_rev: 1 },
          options: [
            { key: 'a', text: 'keep retry cap at 3', changes_plan: false },
            { key: 'b', text: 'raise retry cap to 5', changes_plan: true },
          ],
        },
        {
          id: 'p1',
          title: 'Plan approval',
          kind: 'approval',
          recommended: 'b',
          options: [
            { key: 'a', text: 'approve as-is', changes_plan: false },
            { key: 'b', text: 'approve with the recommended changes', changes_plan: true },
            { key: 'c', text: 'ask questions' },
            { key: 'd', text: 'rerun review' },
            { key: 'e', text: 'reject plan' },
          ],
        },
      ],
    };
    const cid = gateChoiceId(gate);
    const res = projectGateToSingleCard({
      gate,
      title: 'Export query hardening',
      costSentence: 'Cost so far: spent 0.12, worst case 0.48 (cap 10.00, headroom 9.52, 2 host attempt(s) unknown and counted at reservation; 4 reviewer attempt(s)). Taking every recommendation reopens up to ceo, eng: at most +0.36 more.',
      urgent: `## URGENT (outside this plan)\n\n- ${gate.run}-ceo-native-1 Critical token leak in legacy webhook endpoint.`,
      choiceId: cid,
      surface: 'captain',
      write: false,
    });
    expect(res.ok, !res.ok ? res.message : '').toBe(true);
    if (!res.ok) return;
    expect(res.card.context).toContain('URGENT (outside this plan):');
    expect(res.card.context).toContain('Critical token leak in legacy webhook endpoint');
    expect(res.card.context).not.toContain(gate.run);
    expect(res.card.context).toContain('A) Fix SQL injection in export query');
    expect(res.card.context).toContain('B) Keep retry cap at 3 attempts');
    // Carried choice b is listed first as B1 (not raw recommended a)
    expect(res.card.context).toContain('1) raise retry cap to 5; 2) keep retry cap at 3 (B1 = carried forward');
    // Full gateCostSentence added-spend estimate is NOT truncated and as-is strips decimal tail cleanly
    expect(res.card.context).toContain('at most +0.36 more');
    expect(res.card.options[1]!.does).toContain('Approving as-is adds no extra review reopen spend.');
    expect(res.card.options[1]!.does).not.toContain('spend.36');
    // Typing "<choiceId>: A2" overrides d1 to d1b — matching A in the card
    const resolvedA = resolveGateReply(`${cid}: A2`, gate, {}, cid);
    expect(resolvedA.ok && resolvedA.reply).toBe('rec except d1b');
    const resolvedB = resolveGateReply(`${cid}: B2`, gate, {}, cid);
    expect(resolvedB.ok && resolvedB.reply).toBe('rec except uc1a');
    expect(validateWireCard(res.card, { surface: 'captain' }).ok).toBe(true);
  });

  test('handles short/custom runId embedded in choiceId and generic English runId without false positives', () => {
    for (const runId of ['ui-craft', 'plan']) {
      const gate: GateList = {
        schema_version: 1,
        run: runId,
        gate_rev: 1,
        rec_hash_v: 2,
        items: [
          {
            id: 'p1',
            title: 'Plan approval',
            kind: 'approval',
            recommended: 'a',
            options: [
              { key: 'a', text: 'approve as-is', changes_plan: false },
              { key: 'c', text: 'ask questions' },
              { key: 'd', text: 'rerun review' },
              { key: 'e', text: 'reject plan' },
            ],
          },
        ],
      };
      const cid = gateChoiceId(gate);
      const res = projectGateToSingleCard({ gate, title: 'Polish settings flow', choiceId: cid, surface: 'captain', write: false });
      expect(res.ok, `runId=${runId}: ${!res.ok ? res.message : ''}`).toBe(true);
    }
    // Still catches an explicit bare runId leak outside choiceId
    const leaked = detectInternalShorthand('Internal run ui-craft leaked outside choice id ui-craft-db10', { runId: 'ui-craft', choiceId: 'ui-craft-db10' });
    expect(leaked.errors.some(e => e.includes('ui-craft'))).toBe(true);
    const clean = detectInternalShorthand('Reply with ui-craft-db10: A2 to override.', { runId: 'ui-craft', choiceId: 'ui-craft-db10' });
    expect(clean.errors).toEqual([]);
  });

  test('security, non-string types, Markdown fixpoint, shorthand-before-overflow, and wire invariants hold', () => {
    const fakeKey = 'sk_' + 'live_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4';

    // Non-string fields return APPROVAL_CARD_INVALID instead of throwing TypeError
    const badWire = validateWireCard({ title: 123, key: 456, context: 789, options: [{ label: 1, does: 2 }], recommended: 0 } as unknown);
    expect(badWire.ok).toBe(false);
    if (!badWire.ok) expect(badWire.code).toBe('APPROVAL_CARD_INVALID');

    const badDetail = formatApprovalCard({ ...sampleInput(), supporting_detail: 123 as unknown as string });
    expect(badDetail.ok).toBe(false);
    if (!badDetail.ok) expect(badDetail.code).toBe('APPROVAL_CARD_INVALID');

    // Secret scanning covers options[].token (format & wire) and files[] (wire)
    const tokenSecret = formatApprovalCard(sampleInput({
      options: [sampleOption({ label: 'Ship lean', token: fakeKey }), sampleOption({ label: 'Hold work' })],
    }));
    expect(tokenSecret.ok).toBe(false);
    if (!tokenSecret.ok) expect(tokenSecret.code).toBe('APPROVAL_CARD_SECRET');

    const validCard = formatApprovalCard(sampleInput());
    expect(validCard.ok).toBe(true);
    if (!validCard.ok) return;
    const wireTokenSecret = validateWireCard({
      ...validCard.card,
      options: validCard.card.options.map((o, i) => (i === 0 ? { ...o, token: fakeKey } : o)),
    }, { surface: 'captain' });
    expect(wireTokenSecret.ok).toBe(false);
    if (!wireTokenSecret.ok) expect(wireTokenSecret.code).toBe('APPROVAL_CARD_SECRET');

    const wireFileSecret = validateWireCard({ ...validCard.card, files: [`/tmp/${fakeKey}.md`] }, { surface: 'captain' });
    expect(wireFileSecret.ok).toBe(false);
    if (!wireFileSecret.ok) expect(wireFileSecret.code).toBe('APPROVAL_CARD_SECRET');

    // Markdown gate-token bypass, post-strip duplicates, empty-after-strip labels, and fake ✅ con are rejected
    for (const badOpts of [
      [sampleOption({ label: '**do it**' }), sampleOption({ label: 'Hold work' })],
      [sampleOption({ label: '**Hold**' }), sampleOption({ label: 'Hold' })],
      [sampleOption({ label: '![](/x.png)' }), sampleOption({ label: 'Hold work' })],
      [sampleOption({ label: 'Ship lean', con: '✅ None' }), sampleOption({ label: 'Hold work' })],
    ]) {
      const r = formatApprovalCard(sampleInput({ options: badOpts }));
      expect(r.ok).toBe(false);
    }

    // Fixpoint stripMarkdownPlain handles nested emphasis, multi-line backticks, and fenced blocks so roundtrip passes validateWireCard
    for (const acc of ['Ship ``v1`` and **a *b* c** cleanly', 'Run `foo\nbar` now', 'Run ```\nfoo\n``` now']) {
      const nestedMd = formatApprovalCard(sampleInput({
        options: [
          sampleOption({ label: 'Ship lean', accomplishes: acc }),
          sampleOption({ label: 'Hold work' }),
        ],
      }));
      expect(nestedMd.ok, !nestedMd.ok ? nestedMd.message : '').toBe(true);
      if (nestedMd.ok) {
        expect(nestedMd.card.options[0]!.does).not.toContain('**');
        expect(nestedMd.card.options[0]!.does).not.toContain('`');
        expect(validateWireCard(nestedMd.card, { surface: 'captain' }).ok).toBe(true);
      }
    }

    // validateWireCard rejects gate-reply labels, Markdown labels, and dangling attachment pointer with files: []
    const wireGateLbl = validateWireCard({
      ...validCard.card,
      options: validCard.card.options.map((o, i) => (i === 0 ? { ...o, label: 'do it' } : o)),
    }, { surface: 'captain' });
    expect(wireGateLbl.ok).toBe(false);

    const wireDangling = validateWireCard({
      ...validCard.card,
      context: `${validCard.card.context}\n\n_Supporting detail attached (foo-abcdefgh-details.md); all option costs, risks, reversibility, and consequences stay inline above._`,
      files: [],
    }, { surface: 'captain' });
    expect(wireDangling.ok).toBe(false);

    // No orphan overflow file written when overflowed supporting_detail leaks gate_rev; clean overflow uses alphaHash8 (no hex warning)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-card-orphan-'));
    try {
      const bigLeak = 'Context paragraph explaining migration invariants. '.repeat(90) + ' leaked gate_rev here';
      const refused = formatApprovalCard(sampleInput({ supporting_detail: bigLeak }), { write: true, overflowDir: tmpDir });
      expect(refused.ok).toBe(false);
      expect(fs.readdirSync(tmpDir)).toEqual([]);

      const bigClean = 'Context paragraph explaining migration invariants. '.repeat(90);
      const written = formatApprovalCard(sampleInput({ supporting_detail: bigClean }), { write: true, overflowDir: tmpDir });
      expect(written.ok, !written.ok ? written.message : '').toBe(true);
      if (written.ok) {
        expect(written.card.files).toHaveLength(1);
        expect(written.card.warnings.some(w => w.includes('possible raw commit/hash token'))).toBe(false);
        expect(validateWireCard(written.card, { surface: 'captain' }).ok).toBe(true);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('post-review hardening: pre/post-transform secret scan, zero label echo, 4000-char gate budget, cap_blocker, escapeRe, wire objects, completeness_note, and p1c', () => {
    const akia = ['AKIA', '2A3B4C5D6E7F8G9H'].join('');
    // 1. Duplicate secret labels classify as APPROVAL_CARD_SECRET and never echo the secret
    const dupSec = formatApprovalCard(sampleInput({ options: [sampleOption({ label: akia }), sampleOption({ label: akia })] }), { processEnv: {} });
    expect(dupSec.ok).toBe(false);
    if (!dupSec.ok) {
      expect(dupSec.code).toBe('APPROVAL_CARD_SECRET');
      expect(dupSec.message).not.toContain(akia);
    }

    // 2. 5-option wire payload carrying a secret still fails APPROVAL_CARD_SECRET
    const fiveOptWire = validateWireCard({
      title: 'Pick path', key: 'k1', context: 'Recommendation: Option 1 (8/10). ✅ Fast. ❌ Risky. Cost: $0. Reversible: yes. Wait: paused.',
      recommended: 0,
      options: [1, 2, 3, 4, 5].map(n => ({ label: n === 5 ? akia : `Opt ${n}`, does: 'Plain action.' })),
    }, { surface: 'captain', processEnv: {} });
    expect(fiveOptWire.ok).toBe(false);
    if (!fiveOptWire.ok) expect(fiveOptWire.code).toBe('APPROVAL_CARD_SECRET');

    // 3. Markdown-wrapped secret cannot bypass scanCardSecrets via stripMarkdownPlain
    const wrappedTitle = ['Rotate **', 'AKIA', '**', '2A3B4C5D6E7F8G9H'].join('');
    const mdSec = formatApprovalCard(sampleInput({ title: wrappedTitle }), { processEnv: {} });
    expect(mdSec.ok).toBe(false);
    if (!mdSec.ok) expect(mdSec.code).toBe('APPROVAL_CARD_SECRET');

    // 4. Max-size /autoplan gate (urgent + >80-char title + 5 items + long ELI5 + full gateCostSentence) stays <= 4,000 chars
    const maxGate: GateList = {
      schema_version: 1, run: 'max-budget-abcdef-20261217010000', gate_rev: 1,
      items: [
        ...Array.from({ length: 5 }, (_, i) => ({
          id: `uc${i + 1}`, title: `Decision item ${i + 1} with a descriptive title covering rollout behavior`,
          kind: 'approval' as const, recommended: 'b',
          options: [{ key: 'a', text: 'Keep current behavior', changes_plan: false }, { key: 'b', text: 'Apply recommended change', changes_plan: true }],
        })),
        {
          id: 'p1', title: 'Approve plan', kind: 'approval', recommended: 'b',
          recommended_basis: 'Resolves all five reviewer findings cleanly before writing production code.',
          options: [
            { key: 'a', text: 'Approve as-is', changes_plan: false },
            { key: 'b', text: 'Approve with recommendations', changes_plan: true },
            { key: 'c', text: 'Ask questions' },
            { key: 'd', text: 'Rerun review' },
            { key: 'e', text: 'Reject plan' },
          ],
        },
      ],
    };
    const maxRes = projectGateToSingleCard({
      gate: maxGate,
      title: 'Overhaul multi-region payment webhook delivery pipeline with automatic idempotency keys and dead-letter replay',
      choiceId: 'webhook-pipeline-a1b2',
      urgent: '## URGENT (outside this plan)\n- Production webhook retries spiked 4x during maintenance windows and need an alert threshold check.',
      costSentence: 'Cost so far: spent $1.42, worst case $2.80 (cap $10.00, headroom $7.20, 2 host attempt(s) unknown and counted at reservation; 4 reviewer attempt(s)). Taking every recommendation reopens up to ceo, eng: at most +$1.20 more.',
      eli5: {
        summary: 'Right now webhooks can fail silently during deploys. This plan adds idempotency keys, exponential retry backoff, and a dead-letter replay command so billing events never get dropped. All five review items refine the retry bounds and telemetry.',
        before_after: 'Before: dropped webhooks. After: durable retries.',
        why: 'Protects billing reliability.',
        cause: 'Missing idempotency.',
        decisions: 'Five bounded choices.',
        plan_file_sha256: 'a'.repeat(64),
      },
      processEnv: {},
    });
    expect(maxRes.ok, maxRes.ok ? '' : maxRes.message).toBe(true);
    if (maxRes.ok) {
      expect(maxRes.card.context.length).toBeLessThanOrEqual(4000);
      expect(maxRes.card.options.length).toBe(4);
    }

    // 5. cap_blocker gate with p1.recommended='a' accurately describes reopen/budget raise and offers Approve as-is
    const capGate: GateList = {
      schema_version: 1, run: 'cap-blocker-abcdef-20261217010000', gate_rev: 1,
      items: [
        {
          id: 'c1', title: 'Eng round cap hit with open Critical SQL check', kind: 'approval', recommended: 'b',
          cap: { kind: 'blocker', phase: 'eng', phases: ['eng'] },
          options: [{ key: 'a', text: 'Accept risk as-is', changes_plan: false }, { key: 'b', text: 'Grant 1 extra round', changes_plan: false }],
        },
        {
          id: 'p1', title: 'Approve plan', kind: 'approval', recommended: 'a',
          options: [{ key: 'a', text: 'Approve as-is', changes_plan: false }, { key: 'c', text: 'Ask questions' }, { key: 'd', text: 'Rerun' }, { key: 'e', text: 'Reject' }],
        },
      ],
    };
    const capRes = projectGateToSingleCard({ gate: capGate, title: 'Add webhook', choiceId: 'add-webhook-c1d2', processEnv: {} });
    expect(capRes.ok).toBe(true);
    if (capRes.ok) {
      expect(capRes.card.options[0]!.label).toBe('Reopen + fix');
      expect(capRes.card.context).not.toContain('Plan is already clean');
      expect(capRes.card.options.some(o => o.token === 'as-is')).toBe(true);
    }

    // 6. escapeRe handles '{2,1}', completeness_note renders, #\nHeading roundtrips, wire attachment objects + timestamped paths validate
    expect(() => detectInternalShorthand('Safe text', { runId: 'run{2,1}-123456', findingIds: ['f{2,1}'] })).not.toThrow();
    const noteCard = formatApprovalCard(sampleInput({
      title: '#\nDeploy v2',
      options: [sampleOption({ label: 'Ship lean', completeness_note: 'covers core flow' }), sampleOption({ label: 'Hold work' })],
    }), { processEnv: {} });
    expect(noteCard.ok).toBe(true);
    if (noteCard.ok) {
      expect(noteCard.card.title).toBe('Deploy v2');
      expect(noteCard.card.context).toContain('covers core flow');
      const sampleFilePath = ['', 'home', 'user', '.capy', 'work', ['run', '6959', '20261216', '143022'].join('-'), 'details.md'].join('/');
      const wireObj = validateWireCard({
        ...noteCard.card,
        files: [{ path: sampleFilePath, title: 'Supporting detail' }],
      }, { surface: 'captain', processEnv: {} });
      expect(wireObj.ok, wireObj.ok ? '' : wireObj.message).toBe(true);
    }

    // 7. Standalone p1c short-circuit never settles auto items; non-standard fallback never emits 'as-is except p1...'
    const p1cGate: GateList = {
      schema_version: 1, run: 'p1c-test-abcdef-20261217010000', gate_rev: 1,
      items: [
        { id: 'd1', title: 'Critical finding', kind: 'auto', recommended: 'a', options: [{ key: 'a', text: 'Fix', changes_plan: true }, { key: 'b', text: 'Defer', changes_plan: false }] },
        { id: 'uc1', title: 'Scope pick', kind: 'approval', recommended: 'b', options: [{ key: 'a', text: 'Keep', changes_plan: false }, { key: 'b', text: 'Expand', changes_plan: true }] },
        { id: 'p1', title: 'Approve plan', kind: 'approval', recommended: 'b', options: [{ key: 'a', text: 'As-is', changes_plan: false }, { key: 'b', text: 'With fixes', changes_plan: true }, { key: 'c', text: 'Ask questions' }, { key: 'd', text: 'Rerun' }, { key: 'e', text: 'Reject' }] },
      ],
    };
    const p1cParsed = parseReply('p1c', p1cGate, 1, {});
    expect(p1cParsed.valid).toBe(true);
    expect(p1cParsed.choices).toEqual([{ id: 'p1', chosen: 'c', kind: 'approval', how: 'override' }]);

    const minGate: GateList = {
      schema_version: 1, run: 'min-gate-abcdef-20261217010000', gate_rev: 1,
      items: [{ id: 'p1', title: 'Approve', kind: 'approval', recommended: 'a', options: [{ key: 'a', text: 'Approve', changes_plan: false }, { key: 'c', text: 'Ask questions' }] }],
    };
    const minRes = projectGateToSingleCard({ gate: minGate, title: 'Minimal plan', choiceId: 'min-plan-a1b2', processEnv: {} });
    expect(minRes.ok).toBe(true);
    if (minRes.ok) {
      expect(minRes.card.options[1]!.token).toBe('p1c');
      expect(minRes.card.options[1]!.label).toBe('Ask questions');
      // p1-only clean gate never cites an undefined A2 option
      expect(minRes.card.context).not.toContain(': A2');
    }

    // 8. Markdown-split credentials (bold/italic/code/env) and cross-section proximity HIGH secrets are blocked
    const splitAws = ['**AK', 'IA**', '2A3B4C5D6E7F8G9H'].join('');
    const intrawordAws = ['*AK', 'IA*', '2A3B4C5D6E7F8G9H'].join('');
    const codeStripe = ['`sk_', 'live_`', '51AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'].join('');
    const envSecretVal = ['live', 'token', 'secret', '991122'].join('_');
    const splitEnv = ['**live_token**', '_secret_991122'].join('');
    for (const [label, inp] of [
      ['eli10 bold AWS', sampleInput({ eli10: `Rotate ${splitAws} right now.` })],
      ['title italic AWS', sampleInput({ title: `Rotate ${intrawordAws}` })],
      ['detail code Stripe', sampleInput({ supporting_detail: `Drop ${codeStripe} from logs.` })],
      ['eli10 bold env', sampleInput({ eli10: `Use ${splitEnv} in worker.` })],
    ] as const) {
      const r = formatApprovalCard(inp, { processEnv: { APP_SECRET: envSecretVal } });
      expect(r.ok, label).toBe(false);
      if (!r.ok) expect(r.code, label).toBe('APPROVAL_CARD_SECRET');
    }
    const wireSplit = validateWireCard({
      title: 'Rotate key', key: 'k-md-split',
      context: `Recommendation: Option 1 (8/10). ✅ Fast. ❌ Risky. Effort: 1 hour, costs $0. Reversible via revert. Delaying leaves ${splitAws} exposed.`,
      options: [{ label: 'Rotate now', does: 'Rotates credential.' }, { label: 'Hold now', does: 'Keeps current credential.' }],
      recommended: 0,
    }, { surface: 'captain', processEnv: {} });
    expect(wireSplit.ok).toBe(false);
    if (!wireSplit.ok) expect(wireSplit.code).toBe('APPROVAL_CARD_SECRET');

    // Cross-section proximity HIGH secret (aws_secret_access_key in net + 40-char value in non-overflowing supporting_detail)
    const proxSecret = ['qZ7mK9pL', '2vR4xN8b', 'T1wY6cF3', 'hJ5dS0gQ', '8uV2nM4k'].join('');
    const proxRes = formatApprovalCard(sampleInput({
      net: 'Rotate aws_secret_access_key before deploy.',
      supporting_detail: `Value: ${proxSecret}`,
    }), { processEnv: {} });
    expect(proxRes.ok).toBe(false);
    if (!proxRes.ok) expect(proxRes.code).toBe('APPROVAL_CARD_SECRET');

    // 9. Hand-authored wire cards using Reversible/Irreversible, hours/costs, and Delaying/consequences pass validateWireCard
    const handWire1 = validateWireCard({
      title: 'Enable streaming', key: 'k-hand-1',
      context: 'Recommendation: Option 1 (8/10). ✅ Fast exports. ❌ Extra RAM. Effort: 2 hours, costs $20. Reversible via flag. Delaying leaves exports broken.',
      options: [{ label: 'Enable now', does: 'Turns on streaming.' }, { label: 'Hold now', does: 'Keeps current path.' }],
      recommended: 0,
    }, { surface: 'captain', processEnv: {} });
    expect(handWire1.ok, handWire1.ok ? '' : handWire1.message).toBe(true);
    const handWire2 = validateWireCard({
      title: 'Drop legacy column', key: 'k-hand-2',
      context: 'Recommendation: Option 1 (9/10). ✅ Cleaner schema. ❌ Irreversible migration. Effort: 30 minutes, 0 tokens. Zero consequences if skipped today.',
      options: [{ label: 'Drop column', does: 'Runs migration.' }, { label: 'Hold off', does: 'Keeps column.' }],
      recommended: 0,
    }, { surface: 'captain', processEnv: {} });
    expect(handWire2.ok, handWire2.ok ? '' : handWire2.message).toBe(true);

    // 10. parseReply rec except p1c/p1d/p1e matches bare p1c/p1d/p1e identically
    for (const k of ['c', 'd', 'e'] as const) {
      const bare = parseReply(`p1${k}`, p1cGate, 1, {});
      const viaRec = parseReply(`rec except p1${k}`, p1cGate, 1, {});
      expect(viaRec.valid).toBe(true);
      expect(viaRec.choices).toEqual(bare.choices);
      expect(viaRec.mode).toBe('tokens');
    }

    // 11. Carried/prior single-tap buttons accurately reflect parseReply('rec') vs parseReply('as-is')
    const carriedCapGate: GateList = {
      schema_version: 1, run: 'carried-cap-abcdef-20261217010000', gate_rev: 2,
      items: [
        { id: 'c1', title: 'Carried round cap', kind: 'approval', cap: { kind: 'blocker', phase: 'eng' }, recommended: 'b', carried: { chosen: 'b', from: 'prior-run', gate_rev: 1 }, options: [{ key: 'a', text: 'Accept risk', changes_plan: false }, { key: 'b', text: 'Reopen review', changes_plan: true }] },
        { id: 'p1', title: 'Approve plan', kind: 'approval', recommended: 'a', options: [{ key: 'a', text: 'Approve as-is', changes_plan: false }, { key: 'c', text: 'Ask' }, { key: 'd', text: 'Rerun' }, { key: 'e', text: 'Reject' }] },
      ],
    };
    const carriedCapCard = projectGateToSingleCard({ gate: carriedCapGate, title: 'Carried cap plan', choiceId: 'carried-cap-a1b2', processEnv: {} });
    expect(carriedCapCard.ok, carriedCapCard.ok ? '' : carriedCapCard.message).toBe(true);
    if (carriedCapCard.ok) {
      expect(carriedCapCard.card.options[0]!.label).toBe('Approve plan');
      expect(carriedCapCard.card.options.some(o => o.token === 'as-is')).toBe(false);
    }

    const priorChangeGate: GateList = {
      schema_version: 1, run: 'prior-chg-abcdef-20261217010000', gate_rev: 1,
      items: [
        { id: 'uc1', title: 'User change', kind: 'approval', recommended: 'a', options: [{ key: 'a', text: 'Keep', changes_plan: false }, { key: 'b', text: 'Change plan', changes_plan: true }] },
        { id: 'p1', title: 'Approve plan', kind: 'approval', recommended: 'a', options: [{ key: 'a', text: 'Approve', changes_plan: false }, { key: 'd', text: 'Rerun' }, { key: 'e', text: 'Reject' }] },
      ],
    };
    const priorChgCard = projectGateToSingleCard({ gate: priorChangeGate, title: 'Prior fix plan', choiceId: 'prior-chg-a1b2', prior: { uc1: 'b' }, processEnv: {} });
    expect(priorChgCard.ok, priorChgCard.ok ? '' : priorChgCard.message).toBe(true);
    if (priorChgCard.ok) {
      expect(priorChgCard.card.options[0]!.label).toBe('Approve + fixes');
      expect(priorChgCard.card.options.some(o => o.token === 'as-is')).toBe(false);
    }

    const priorKeepCard = projectGateToSingleCard({ gate: p1cGate, title: 'Prior keep plan', choiceId: 'prior-keep-a1b2', prior: { uc1: 'a', d1: 'b' }, processEnv: {} });
    expect(priorKeepCard.ok, priorKeepCard.ok ? '' : priorKeepCard.message).toBe(true);
    if (priorKeepCard.ok) {
      expect(priorKeepCard.card.options[0]!.does).not.toContain('apply all 1 recommended');
    }

    // 12. Plan URLs containing gate.run do not self-refuse in detectInternalShorthand
    const urlRunGate: GateList = {
      schema_version: 1, run: 'fix-auth-abcdef-20261217010000', gate_rev: 1,
      items: [{ id: 'p1', title: 'Approve', kind: 'approval', recommended: 'a', options: [{ key: 'a', text: 'Approve', changes_plan: false }, { key: 'e', text: 'Reject' }] }],
    };
    const urlRunCard = projectGateToSingleCard({
      gate: urlRunGate, title: 'Fix auth', choiceId: 'fix-auth-a1b2', processEnv: {},
      eli5: { summary: 'See https://github.com/org/repo/tree/fix-auth-abcdef-20261217010000 for branch context.', before_after: '', why: '', cause: '', decisions: '', plan_file_sha256: 'a'.repeat(64) },
    });
    expect(urlRunCard.ok, urlRunCard.ok ? '' : urlRunCard.message).toBe(true);
  });
});
}
