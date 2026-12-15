/**
 * Pure cross-platform unit tests for the Capy ELI10 approval-card contract
 * (lib/approval-card.ts), shared rubric alignment with untouched
 * generate-ask-user-format.ts, non-phone-like card_id + approval-record safety,
 * overflow inline decision floor, and single-tap /autoplan p1 projection.
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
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

    // Non-Capy hosts remain byte-identical to pre-edit baseline.
    expect(createHash('sha256').update(claudeShip).digest('hex')).toBe('cd40e6474dafbfb8a2359da8db4b578f8b9dbab4860a57122c899dc8c8f290bd');
    expect(createHash('sha256').update(codexShip).digest('hex')).toBe('39fe3f8b6ffd1e623a65213fb1f3fd1542daf2129df5b640e9ecd10e38dfb4be');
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
    expect(Buffer.byteLength(factory)).toBeLessThanOrEqual(8125);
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
        recommended: 'b',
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
      ['Rerun review', 'as-is except p1d'],
      ['Reject plan', 'as-is except p1e'],
    ]);
    expect(res.card.context).toContain('Includes 20 gate items');
    expect(res.card.context).toContain('cards-7f2a: A2');
    expect(res.card.context).not.toContain('gate_rev');
    expect(res.card.context).not.toContain(gate.run);
    expect(validateWireCard(res.card, { surface: 'captain' }).ok).toBe(true);

    for (const opt of res.card.options) {
      const parsed = parseReply(opt.token!, gate);
      expect(parsed.valid, `token ${opt.token}`).toBe(true);
      expect(parsed.pending, `pending for ${opt.token}`).toEqual([]);
    }
    expect(parseReply('as-is except p1d', gate).choices.find(c => c.id === 'p1')?.chosen).toBe('d');
    expect(parseReply('as-is except p1e', gate).choices.find(c => c.id === 'p1')?.chosen).toBe('e');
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
      ['Rerun review', 'as-is except p1d'],
      ['Reject plan', 'as-is except p1e'],
    ]);
    expect(validateWireCard(res.card, { surface: 'crew' }).ok).toBe(true);
  });
});
}
