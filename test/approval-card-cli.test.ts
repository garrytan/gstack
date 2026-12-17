/**
 * CLI and isolated end-to-end integration tests for gstack-owner-brief card,
 * --validate, --wire, overflow file security (0o600/0o700, symlink refusal),
 * render --captain --json single-tap p1 cards, gstack-autoplan answer whole-gate
 * roundtrips, and idempotent gstack-approvals recording (zero real Drive writes).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { decisionRows, recHash, type GateList } from '../lib/gate-list';
import { buildEli5 } from '../lib/captain-brief';
import { validateWireCard, type ApprovalCardInput } from '../lib/approval-card';

const ROOT = path.resolve(import.meta.dir, '..');
const OWNER_BRIEF = path.join(ROOT, 'bin', 'gstack-owner-brief');
const AUTOPLAN = path.join(ROOT, 'bin', 'gstack-autoplan');
const APPROVALS = path.join(ROOT, 'bin', 'gstack-approvals');
const SKILL_START = path.join(ROOT, 'bin', 'gstack-skill-start');

const temps: string[] = [];
afterAll(() => {
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true });
});

function mkTmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
}

function isoEnv(base: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const state = path.join(base, 'state');
  const approvals = path.join(base, 'approvals');
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(approvals, { recursive: true });
  return {
    ...process.env,
    HOME: base,
    GSTACK_HOME: state,
    GSTACK_STATE_ROOT: state,
    GSTACK_APPROVALS_DIR: approvals,
    GSTACK_APPROVALS_MIRROR: '0',
    GSTACK_PROJECT_SLUG: 'approval-card-fixture',
    GSTACK_CAPY: '',
    ...extra,
  };
}

function runBun(binPath: string, args: string[], opts: { cwd?: string; env: NodeJS.ProcessEnv; input?: string }) {
  const r = spawnSync('bun', [...bunIsolationArgs(), binPath, ...args], {
    cwd: opts.cwd ?? ROOT,
    env: opts.env,
    input: opts.input,
    encoding: 'utf8',
    timeout: 30_000,
  });
  return {
    status: r.status,
    stdout: (r.stdout ?? '').replace(/\r\n/g, '\n'),
    stderr: (r.stderr ?? '').replace(/\r\n/g, '\n'),
  };
}

function sampleCard(overrides: Partial<ApprovalCardInput> = {}): ApprovalCardInput {
  return {
    schema_version: 1,
    surface: 'captain',
    key: 'cli-pick',
    title: 'Pick rollout scope for Capy approval cards',
    eli10: 'Mobile approval cards currently drop tradeoffs and fail over 4,000 characters. Pick whether to ship the lean fix now or wait.',
    if_we_wait: 'Approvals keep landing as cramped text walls.',
    recommendation: { label: 'Ship lean fix', why: 'Solves all six mobile defects now with zero template conflicts.' },
    risk_reversibility: 'Low branch-local risk; reversible by reverting one PR.',
    net: 'Fast clean rollout now vs delaying for bundled templates.',
    recommended: 0,
    options: [
      {
        label: 'Ship lean fix',
        completeness: 8,
        scope_tag: 'balanced',
        accomplishes: 'Ships shared Capy card standard, validator, overflow guard, and one-tap plan cards.',
        leaves_undone: 'Defers firewalled templates to PR 2.',
        pro: 'Unblocks mobile approvals immediately with minimal blast radius.',
        con: 'Requires one small follow-up PR later.',
        effort: '2 hours AI',
        cost: '$120 internal tokens',
        risk: 'Low — isolated Capy surface',
        reversible: 'Yes — single PR revert',
      },
      {
        label: 'Rewrite everything',
        completeness: 10,
        scope_tag: 'boil the ocean',
        accomplishes: 'Rewrites all Capy docs, CLI, and templates in one shot.',
        leaves_undone: 'Nothing deferred, but collides with active template work.',
        pro: 'One PR for every file.',
        con: 'High merge-conflict and review cost.',
        effort: '2 days AI',
        cost: '$900 internal tokens',
        risk: 'High — collides with active template PR',
        reversible: 'Harder — touches 15+ files',
      },
    ],
    ...overrides,
  };
}

const FULL_PLAN = [
  '# Widget export reliability fix',
  '',
  '## ELI5',
  '',
  'Exports currently time out when a customer has more than ten thousand rows. We add streaming chunks so large exports finish smoothly without memory spikes.',
  '',
  '## Before → after',
  '',
  'Before: large exports hit memory limits and fail. After: exports stream row chunks steadily and finish under 256 MB.',
  '',
  '## Why it matters',
  '',
  'Every large account export currently fails and forces manual CSV pulls.',
  '',
  '## What caused this work',
  '',
  'Customer export timeout alerts on the nightly billing export.',
  '',
  '## Big decisions',
  '',
  '1. Stream chunks at 256 MB cap (recommended) vs raising container RAM.',
  '',
].join('\n');

function initGitFixture(dir: string, env: NodeJS.ProcessEnv): void {
  const git = (args: string[]) => spawnSync('git', args, { cwd: dir, env, encoding: 'utf8', timeout: 15_000 });
  expect(git(['init', '-b', 'fix/card-cli-fixture']).status).toBe(0);
  expect(git(['config', 'user.name', 'Test User']).status).toBe(0);
  expect(git(['config', 'user.email', 'test@example.com']).status).toBe(0);
  fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n');
  expect(git(['add', 'README.md']).status).toBe(0);
  expect(git(['commit', '-m', 'seed']).status).toBe(0);
}

function makeAutoplanGateDir(base: string, opts: { extraApprovals?: number; includeAutoItem?: boolean; planText?: string; willReopen?: boolean; answered?: boolean } = {}): string {
  const dir = path.join(base, 'run');
  fs.mkdirSync(dir, { recursive: true });
  const planFile = path.join(dir, 'plan-active.md');
  const planText = opts.planText ?? FULL_PLAN;
  fs.writeFileSync(planFile, planText);
  const eli5 = buildEli5(planText, planFile);
  const extraCount = opts.extraApprovals ?? 4;
  const items: GateList['items'] = [
    ...(opts.includeAutoItem ? [{
      id: 'd1',
      title: 'Fix Critical query limit bug [f1]',
      kind: 'auto' as const,
      recommended: 'a',
      phase: 'eng',
      options: [
        { key: 'a', text: 'apply the Critical fix', changes_plan: true },
        { key: 'b', text: 'defer Critical fix', changes_plan: false },
      ],
    }] : []),
    ...Array.from({ length: extraCount }, (_, i) => ({
      id: `uc${i + 1}`,
      title: `Approval choice ${i + 1} for export chunking [c${i + 1}]`,
      kind: 'approval' as const,
      recommended: 'b',
      phase: 'eng',
      options: [
        { key: 'a', text: 'keep your direction', changes_plan: false },
        { key: 'b', text: 'accept the change', changes_plan: true },
      ],
    })),
    {
      id: 'p1',
      title: 'Approve the plan "Widget export reliability fix"',
      kind: 'approval',
      recommended: 'b',
      recommended_basis: 'both reviewers agreed on streaming chunks',
      options: [
        { key: 'a', text: 'approve as-is', changes_plan: false },
        { key: 'b', text: 'approve with the recommended changes', changes_plan: true },
        { key: 'c', text: 'ask questions' },
        { key: 'd', text: 'send back for another review round' },
        { key: 'e', text: 'reject' },
      ],
    },
  ];
  const gate: GateList = { schema_version: 1, run: 'autoplan-cli-fixture-20261215191000', gate_rev: 1, rec_hash_v: 2, eli5, items };
  fs.writeFileSync(path.join(dir, 'gate.json'), JSON.stringify(gate, null, 2));
  const rows = decisionRows(gate).map(r => opts.answered ? { ...r, status: 'decided', chosen: r.recommended, answered_at: '2026-12-15T19:15:00Z', owner_reply: 'do it' } : r);
  fs.writeFileSync(path.join(dir, 'decisions.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'findings.jsonl'), '');
  fs.writeFileSync(path.join(dir, 'ceo-consensus.json'), JSON.stringify({ phase: 'ceo', rows: [], disagreements: [], agreements: [] }));
  fs.writeFileSync(path.join(dir, 'eng-consensus.json'), JSON.stringify({ phase: 'eng', rows: [], disagreements: [], agreements: [] }));
  const ts = '2026-12-15T19:10:00Z';
  const version = fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim();
  fs.writeFileSync(path.join(dir, 'restore.md'), planText);
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({
    schema_version: 1,
    run: gate.run,
    revision: 1,
    out: dir,
    status: opts.answered ? 'approved' : 'gate_pending',
    gate_rev: 1,
    gstack_version: version,
    plan_source: planFile,
    active_plan: planFile,
    plan_file: planFile,
    restore: path.join(dir, 'restore.md'),
    scope: { ui: false, dx: false, docs_only: false },
    phase_order: ['ceo', 'eng'],
    phases: {
      ceo: { closed_at: ts, native: { status: 'completed' }, outside: { status: 'completed' } },
      eng: { closed_at: ts, native: { status: 'completed' }, outside: { status: 'completed' } },
    },
    outside_enabled: true,
    attempt_counter: 4,
    spend_cap_usd: null,
    max_rounds: opts.willReopen ? 2 : 1,
    artifacts: {},
    created_at: ts,
    updated_at: ts,
    history: [{ phase: 'ceo', round: 1, status: 'closed' }, { phase: 'eng', round: 1, status: 'closed' }],
  }));
  return dir;
}

describe('gstack-owner-brief card CLI', () => {
  test('formats valid captain and crew cards via file and stdin (-), and audits wire payloads read-only', () => {
    const base = mkTmp('gstack-card-cli-');
    const env = isoEnv(base);
    const inFile = path.join(base, 'card.json');
    fs.writeFileSync(inFile, JSON.stringify(sampleCard()));

    const r1 = runBun(OWNER_BRIEF, ['card', '--in', inFile, '--surface', 'captain', '--json'], { env });
    expect(r1.status, r1.stderr).toBe(0);
    const out1 = JSON.parse(r1.stdout);
    expect(out1.ok).toBe(true);
    expect(out1.card_id).toMatch(/^card:[a-z-]+-h[a-z]{8}$/);
    expect(out1.options).toHaveLength(2);

    // Pipe rendered wire payload directly into --validate --wire via stdin '-'
    const wirePayload = { title: out1.title, context: out1.context, options: out1.options, recommended: out1.recommended, key: out1.key };
    const rWire = runBun(OWNER_BRIEF, ['card', '--in', '-', '--surface', 'captain', '--validate', '--wire', '--json'], {
      env,
      input: JSON.stringify(wirePayload),
    });
    expect(rWire.status, rWire.stderr).toBe(0);
    expect(JSON.parse(rWire.stdout).ok).toBe(true);

    // Reject a cramped legacy 1-line wire payload
    const badWire = runBun(OWNER_BRIEF, ['card', '--in', '-', '--surface', 'captain', '--validate', '--wire', '--json'], {
      env,
      input: JSON.stringify({
        title: 'Quick pick',
        key: 'pick',
        context: 'A: hit problem at gate_rev 2. Option 1 or 2?',
        options: [{ label: 'One', does: 'Run **bold** now.' }, { label: 'Two', does: 'Skip.' }],
        recommended: 0,
      }),
    });
    expect(badWire.status).toBe(1);
    expect(badWire.stderr).toContain('APPROVAL_CARD_INVALID');

    // Crew surface accepts key-less input and refuses key
    const crewCard = sampleCard({ surface: 'crew', key: undefined });
    const rCrew = runBun(OWNER_BRIEF, ['card', '--in', '-', '--surface', 'crew', '--json'], { env, input: JSON.stringify(crewCard) });
    expect(rCrew.status, rCrew.stderr).toBe(0);
    const badCrew = runBun(OWNER_BRIEF, ['card', '--in', '-', '--surface', 'crew', '--json'], { env, input: JSON.stringify(sampleCard({ surface: 'crew', key: 'bad' })) });
    expect(badCrew.status).toBe(1);
    expect(badCrew.stderr).toContain('APPROVAL_CARD_INVALID');
  });

  test('sequential flag parser rejects unknown flags, option-like values, and >1 MiB stdin', () => {
    const base = mkTmp('gstack-card-flags-');
    const env = isoEnv(base);
    expect(runBun(OWNER_BRIEF, ['card', '--in', '-', '--surface', 'captain', '--bogus'], { env, input: '{}' }).status).toBe(2);
    expect(runBun(OWNER_BRIEF, ['card', '--in', '--json', '--surface', 'captain'], { env }).status).toBe(2);
    expect(runBun(OWNER_BRIEF, ['card', '--in', '-'], { env, input: '{}' }).status).toBe(2);
    const huge = JSON.stringify({ pad: 'x'.repeat(1024 * 1024 + 64) });
    const oversize = runBun(OWNER_BRIEF, ['card', '--in', '-', '--surface', 'captain'], { env, input: huge });
    expect(oversize.status).toBe(2);
    expect(oversize.stderr).toContain('exceeds');
  });

  test('overflow writes 0o600 detail inside 0o700 dir, refuses missing --overflow-dir, refuses secrets & symlinks, and stays read-only under --validate', () => {
    const base = mkTmp('gstack-card-ovf-cli-');
    const env = isoEnv(base);
    const longDetail = Array.from({ length: 120 }, (_, i) => `Supporting detail row ${i + 1}: extra context for attachment.`).join('\n');
    const ovfCard = sampleCard({ supporting_detail: longDetail });

    // Without --overflow-dir, formatting refuses instead of writing /tmp or cwd
    const noDir = runBun(OWNER_BRIEF, ['card', '--in', '-', '--surface', 'captain', '--json'], { env, input: JSON.stringify(ovfCard) });
    expect(noDir.status).toBe(1);
    expect(noDir.stderr).toContain('APPROVAL_CARD_INVALID');

    // --validate never writes to disk even when --overflow-dir is provided, and names the valid card CLI remediation flag
    const ovfDir = path.join(base, 'overflow');
    const val = runBun(OWNER_BRIEF, ['card', '--in', '-', '--surface', 'captain', '--overflow-dir', ovfDir, '--validate', '--json'], {
      env,
      input: JSON.stringify(ovfCard),
    });
    expect(val.status, val.stderr).toBe(0);
    const valJson = JSON.parse(val.stdout);
    expect(valJson.overflowed).toBe(true);
    expect(valJson.needs_write).toBe(true);
    expect(valJson.files).toEqual([]);
    expect(valJson.warnings.some((w: string) => w.includes('--overflow-dir <dir>'))).toBe(true);
    expect(valJson.warnings.some((w: string) => w.includes('--write --overflow-dir'))).toBe(false);
    expect(fs.existsSync(ovfDir)).toBe(false);

    // Formatting with explicit --overflow-dir writes the 0o600 file in 0o700 dir and keeps all option tradeoffs inline
    const wr = runBun(OWNER_BRIEF, ['card', '--in', '-', '--surface', 'captain', '--overflow-dir', ovfDir, '--json'], {
      env,
      input: JSON.stringify(ovfCard),
    });
    expect(wr.status, wr.stderr).toBe(0);
    const wrJson = JSON.parse(wr.stdout);
    expect(wrJson.overflowed).toBe(true);
    expect(wrJson.files).toHaveLength(1);
    expect(fs.existsSync(wrJson.files[0])).toBe(true);
    if (process.platform !== 'win32') {
      expect(fs.statSync(ovfDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(wrJson.files[0]).mode & 0o777).toBe(0o600);
      // Symlinked --overflow-dir AND <symlink>/existing-subdir must both be refused
      const subTarget = path.join(ovfDir, 'existing-sub');
      fs.mkdirSync(subTarget, { recursive: true });
      const linkDir = path.join(base, 'sym-overflow');
      fs.symlinkSync(ovfDir, linkDir);
      for (const candidate of [linkDir, path.join(linkDir, 'existing-sub')]) {
        const symRes = runBun(OWNER_BRIEF, ['card', '--in', '-', '--surface', 'captain', '--overflow-dir', candidate, '--json'], {
          env,
          input: JSON.stringify(ovfCard),
        });
        expect(symRes.status, candidate).toBe(1);
        expect(symRes.stderr, candidate).toContain('APPROVAL_CARD_INVALID');
      }
    }

    // Secret in supporting_detail refuses with APPROVAL_CARD_SECRET and writes zero files
    const secDir = path.join(base, 'secret-overflow');
    const syntheticStripe = ['sk', 'live', '51AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'].join('_');
    const secCard = sampleCard({ supporting_detail: `${longDetail}\n${syntheticStripe}` });
    const secRes = runBun(OWNER_BRIEF, ['card', '--in', '-', '--surface', 'captain', '--overflow-dir', secDir, '--json'], {
      env,
      input: JSON.stringify(secCard),
    });
    expect(secRes.status).toBe(1);
    expect(secRes.stderr).toContain('APPROVAL_CARD_SECRET');
    expect(fs.existsSync(secDir)).toBe(false);
  });
});

describe('isolated /autoplan render --captain --json and full answer/approval roundtrip (zero real votes)', () => {
  test('read-only --json emits single-tap p1 card; --write materializes overflow; every button resolves gate via gstack-autoplan answer and imports cleanly', () => {
    const base = mkTmp('gstack-card-e2e-');
    const env = isoEnv(base);
    initGitFixture(base, env);
    const longPlan = FULL_PLAN.replace(
      '1. Stream chunks at 256 MB cap (recommended) vs raising container RAM.',
      Array.from({ length: 20 }, (_, i) => `${i + 1}. Decision note ${i + 1}: additional detailed reasoning explaining streaming chunk tradeoffs for large exports.`).join('\n'),
    );
    const out = makeAutoplanGateDir(base, { extraApprovals: 35, planText: longPlan });

    // 1. Read-only --json emits 1 card, leaves files: [] + needs_write: true on overflow, writes ZERO files to out!
    const beforeFiles = fs.readdirSync(out).sort();
    const ro = runBun(OWNER_BRIEF, ['render', '--captain', '--out', out, '--json'], { cwd: base, env });
    expect(ro.status, ro.stderr).toBe(0);
    expect(fs.readdirSync(out).sort()).toEqual(beforeFiles);
    const roJson = JSON.parse(ro.stdout);
    expect(roJson.cards).toHaveLength(1);
    const card = roJson.cards[0];
    // Read-only overflow is explicitly unmaterialized (fails wire audit until --write runs, and recommends valid --write flag)
    expect(validateWireCard(card, { surface: 'captain' }).ok).toBe(false);
    expect(card.overflowed).toBe(true);
    expect(card.files).toEqual([]);
    expect(card.needs_write).toBe(true);
    expect(card.warnings.some((w: string) => w.includes('rerun with --write to materialize'))).toBe(true);
    expect(card.overflow_content).toContain('Decision note 20');
    expect(card.overflow_content).toContain('Approval choice 35');

    // 2. With --write, overflow file and captain-brief.md are written inside out, and materialized card passes wire audit cleanly
    const wr = runBun(OWNER_BRIEF, ['render', '--captain', '--out', out, '--json', '--write'], { cwd: base, env });
    expect(wr.status, wr.stderr).toBe(0);
    const wrJson = JSON.parse(wr.stdout);
    expect(wrJson.overflow_files).toHaveLength(1);
    expect(wrJson.cards[0].needs_write).toBe(false);
    expect(wrJson.cards[0].warnings.some((w: string) => w.includes('possible raw commit/hash token'))).toBe(false);
    expect(validateWireCard(wrJson.cards[0], { surface: 'captain' }).ok).toBe(true);
    expect(fs.existsSync(wrJson.overflow_files[0])).toBe(true);

    // 3. Every single-tap button token resolves cleanly via gstack-autoplan answer (never GATE_PENDING!)
    const expectedOutcomes: Record<string, RegExp> = {
      'rec': /^AMEND_PENDING: 35 accepted change\(s\)/m,
      'as-is': /^APPROVED: gate_rev=1/m,
      'p1d': /^REOPENED:/m,
      'p1e': /^REJECTED:/m,
    };
    for (const opt of card.options) {
      const copy = path.join(base, `run-${opt.token.replace(/\s+/g, '_')}`);
      fs.cpSync(out, copy, { recursive: true });
      const ans = runBun(AUTOPLAN, [
        'answer', '--out', copy, '--gate-rev', '1', '--reply', opt.token,
        '--rec-hash', roJson.rec_hash, '--by', 'agent:fixture', '--owner-reply', `Owner clicked ${opt.label}`,
      ], { cwd: base, env });
      expect(ans.stdout, `token ${opt.token} stderr=${ans.stderr}`).not.toContain('GATE_PENDING:');
      expect(ans.stdout, `token ${opt.token} stderr=${ans.stderr}`).toMatch(expectedOutcomes[opt.token]!);
    }

    // 4. Import approved run into isolated gstack-approvals + verify idempotent card_id manual row across UTC date
    const asIsCopy = path.join(base, 'run-as-is');
    const imp = runBun(APPROVALS, ['import', '--autoplan', asIsCopy, '--by', 'Owner'], { cwd: base, env });
    expect(imp.status, imp.stderr).toBe(0);
    expect(imp.stdout).toContain('APPROVAL_IMPORTED:');

    const add1 = runBun(APPROVALS, [
      'add', '--date', '2026-12-15', '--source', card.card_id,
      '--ask', `Approve ${card.title}`, '--words', 'Approve + fixes',
      '--by', 'Owner', '--scope', 'fixture card standard proof',
    ], { cwd: base, env });
    expect(add1.status, add1.stderr).toBe(0);
    const add2 = runBun(APPROVALS, [
      'add', '--date', '2026-12-15', '--source', card.card_id,
      '--ask', `Approve ${card.title}`, '--words', 'Approve + fixes',
      '--by', 'Owner', '--scope', 'fixture card standard proof',
    ], { cwd: base, env });
    expect(add2.status, add2.stderr).toBe(0);
    expect(add2.stdout).toContain('(already present)');

    // 5. Cancellation (never answering) leaves zero approval rows on a fresh branch
    const freshRepo = mkTmp('gstack-card-cancel-');
    const freshEnv = isoEnv(freshRepo);
    initGitFixture(freshRepo, freshEnv);
    const rendered = runBun(APPROVALS, ['render'], { cwd: freshRepo, env: freshEnv });
    expect(rendered.stdout).toContain('No approvals recorded');
  });

  test('refusal gates on render --captain --json emit cards: [] with exact exit codes', () => {
    const base = mkTmp('gstack-card-refusals-');
    const env = isoEnv(base);

    // Held (CAPTAIN_BRIEF_WILL_REOPEN) -> exit 1, cards: [], brief: null
    const heldDir = makeAutoplanGateDir(path.join(base, 'held'), { willReopen: true });
    const held = runBun(OWNER_BRIEF, ['render', '--captain', '--out', heldDir, '--json'], { env });
    expect(held.status).toBe(1);
    expect(held.stderr).toContain('CAPTAIN_BRIEF_WILL_REOPEN');
    const heldJson = JSON.parse(held.stdout);
    expect(heldJson.cards).toEqual([]);
    expect(heldJson.brief).toBeNull();

    // Incomplete without --allow-incomplete -> exit 1, cards: []
    const incDir = makeAutoplanGateDir(path.join(base, 'inc'), { planText: '# Minimal\n\n## ELI5\n\nShort summary.\n' });
    const incFail = runBun(OWNER_BRIEF, ['render', '--captain', '--out', incDir, '--json'], { env });
    expect(incFail.status).toBe(1);
    expect(incFail.stderr).toContain('CAPTAIN_BRIEF_INCOMPLETE');
    expect(JSON.parse(incFail.stdout).cards).toEqual([]);

    // Incomplete WITH --allow-incomplete -> exit 0, cards: []
    const incOk = runBun(OWNER_BRIEF, ['render', '--captain', '--out', incDir, '--allow-incomplete', '--json'], { env });
    expect(incOk.status).toBe(0);
    expect(JSON.parse(incOk.stdout).cards).toEqual([]);

    // Already answered -> exit 0, cards: []
    const ansDir = makeAutoplanGateDir(path.join(base, 'ans'), { answered: true });
    const ans = runBun(OWNER_BRIEF, ['render', '--captain', '--out', ansDir, '--json'], { env });
    expect(ans.status, ans.stderr).toBe(0);
    expect(JSON.parse(ans.stdout).cards).toEqual([]);
  });

  test('render --captain --json --write leaks nothing on APPROVAL_CARD_SECRET and surfaces urgent findings + crew surface', () => {
    const base = mkTmp('gstack-card-sec-urgent-');
    const env = isoEnv(base);
    const syntheticKey = ['sk', 'live', '99ZyXwVuTsRqPoNmLkJiHgFeDcBa0987654321'].join('_');
    const secPlan = FULL_PLAN.replace('Every large account export currently fails and forces manual CSV pulls.', `Every large account export fails; token ${syntheticKey}.`);
    const secDir = makeAutoplanGateDir(path.join(base, 'sec'), { planText: secPlan });
    const secRes = runBun(OWNER_BRIEF, ['render', '--captain', '--out', secDir, '--json', '--write'], { env });
    expect(secRes.status).toBe(1);
    expect(secRes.stderr).toContain('APPROVAL_CARD_SECRET');
    const secJson = JSON.parse(secRes.stdout);
    expect(secJson.refused).toBe('APPROVAL_CARD_SECRET');
    expect(secJson.brief).toBeNull();
    expect(secJson.cards).toEqual([]);
    expect(secRes.stdout).not.toContain(syntheticKey);
    expect(fs.existsSync(path.join(secDir, 'captain-brief.md'))).toBe(false);

    // Plain-text render --captain --write (no --json) ALSO blocks secrets on stdout and disk
    const secText = runBun(OWNER_BRIEF, ['render', '--captain', '--out', secDir, '--write'], { env });
    expect(secText.status).toBe(1);
    expect(secText.stderr).toContain('APPROVAL_CARD_SECRET');
    expect(secText.stdout).not.toContain(syntheticKey);
    expect(fs.existsSync(path.join(secDir, 'captain-brief.md'))).toBe(false);

    // Urgent finding with realistic <run>-ceo-native-1 id surfaces inline on cards[0] without leaking run id; --surface crew omits key; invalid --surface exits 2
    const urgDir = makeAutoplanGateDir(path.join(base, 'urg'));
    const urgGate = JSON.parse(fs.readFileSync(path.join(urgDir, 'gate.json'), 'utf8')) as GateList;
    fs.writeFileSync(path.join(urgDir, 'findings.jsonl'), JSON.stringify({
      schema_version: 1, id: `${urgGate.run}-ceo-native-1`, phase: 'ceo', voice: 'native', round: 1, severity: 'Critical',
      title: 'Unauthenticated admin reset endpoint exposed', urgent: true, outside_plan: true,
    }) + '\n');
    const crewRes = runBun(OWNER_BRIEF, ['render', '--captain', '--out', urgDir, '--surface', 'crew', '--json'], { env });
    expect(crewRes.status, crewRes.stderr).toBe(0);
    const crewJson = JSON.parse(crewRes.stdout);
    expect(crewJson.cards).toHaveLength(1);
    expect(crewJson.cards[0].key).toBeUndefined();
    expect(crewJson.cards[0].context).toContain('URGENT (outside this plan):');
    expect(crewJson.cards[0].context).toContain('Unauthenticated admin reset endpoint exposed');
    expect(crewJson.cards[0].context).not.toContain(urgGate.run);

    const badSurf = runBun(OWNER_BRIEF, ['render', '--captain', '--out', urgDir, '--surface', 'bogus', '--json'], { env });
    expect(badSurf.status).toBe(2);
  });

  test('standalone p1d/p1e tokens do not poison decisions.jsonl (auto or approval) or trigger amend_pending on prior changes', () => {
    const base = mkTmp('gstack-card-p1de-');
    const env = isoEnv(base);
    initGitFixture(base, env);
    const out = makeAutoplanGateDir(base, { extraApprovals: 2, includeAutoItem: true });

    // Record a prior plan-changing override on uc1 before tapping Rerun review (p1d)
    const p1dCopy = path.join(base, 'p1d-run');
    fs.cpSync(out, p1dCopy, { recursive: true });
    const partial = runBun(AUTOPLAN, [
      'answer', '--out', p1dCopy, '--gate-rev', '1', '--reply', 'uc1b',
      '--by', 'agent:fixture', '--owner-reply', 'uc1b',
    ], { cwd: base, env });
    expect(partial.status, partial.stderr).toBe(0);
    expect(partial.stdout).toContain('GATE_PENDING:');

    const rerun = runBun(AUTOPLAN, [
      'answer', '--out', p1dCopy, '--gate-rev', '1', '--reply', 'p1d',
      '--by', 'agent:fixture', '--owner-reply', 'Rerun review',
    ], { cwd: base, env });
    expect(rerun.status, rerun.stderr).toBe(0);
    expect(rerun.stdout).toMatch(/^REOPENED:/m);
    expect(rerun.stdout).not.toContain('AMEND_PENDING');
    const runState = JSON.parse(fs.readFileSync(path.join(p1dCopy, 'run.json'), 'utf8'));
    expect(runState.status).not.toBe('amend_pending');
    const decRows = fs.readFileSync(path.join(p1dCopy, 'decisions.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    // Both kind=auto (D1) and unanswered approval (UC2) must stay pending with chosen unset (never falsely settled for gate_rev 2 carry-forward)
    expect(decRows.find((r: any) => r.label === 'D1')?.status).toBe('pending');
    expect(decRows.find((r: any) => r.label === 'D1')?.chosen ?? null).toBeNull();
    expect(decRows.find((r: any) => r.label === 'UC2')?.status).toBe('pending');
    expect(decRows.find((r: any) => r.label === 'UC2')?.chosen ?? null).toBeNull();
    expect(decRows.find((r: any) => r.label === 'P1')?.chosen).toBe('d');

    // Reject plan (p1e) records ONLY p1 and leaves uc1/uc2 pending
    const p1eCopy = path.join(base, 'p1e-run');
    fs.cpSync(out, p1eCopy, { recursive: true });
    const rej = runBun(AUTOPLAN, [
      'answer', '--out', p1eCopy, '--gate-rev', '1', '--reply', 'p1e',
      '--by', 'agent:fixture', '--owner-reply', 'Reject plan',
    ], { cwd: base, env });
    expect(rej.status, rej.stderr).toBe(0);
    expect(rej.stdout).toMatch(/^REJECTED:/m);
    const rejRows = fs.readFileSync(path.join(p1eCopy, 'decisions.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(rejRows.find((r: any) => r.label === 'D1')?.status).toBe('pending');
    expect(rejRows.find((r: any) => r.label === 'D1')?.chosen ?? null).toBeNull();
    expect(rejRows.find((r: any) => r.label === 'UC1')?.status).toBe('pending');
    expect(rejRows.find((r: any) => r.label === 'UC2')?.status).toBe('pending');
    expect(rejRows.find((r: any) => r.label === 'P1')?.chosen).toBe('e');

    // Approve as-is persists P1 chosen='a' (state-matrix p1 × as-is)
    const asIsCopy = path.join(base, 'asis-run');
    fs.cpSync(out, asIsCopy, { recursive: true });
    const asIsAns = runBun(AUTOPLAN, [
      'answer', '--out', asIsCopy, '--gate-rev', '1', '--reply', 'as-is',
      '--by', 'agent:fixture', '--owner-reply', 'Approve as-is',
    ], { cwd: base, env });
    expect(asIsAns.status, asIsAns.stderr).toBe(0);
    const asIsRows = fs.readFileSync(path.join(asIsCopy, 'decisions.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(asIsRows.find((r: any) => r.label === 'P1')?.chosen).toBe('a');
    expect(asIsRows.find((r: any) => r.label === 'P1')?.status).toBe('overridden');

    // Standalone p1c (interrogate) leaves D1 (auto) and UC1/UC2 (approval) pending, re-render keeps pending:true + card, and subsequent rec applies fixes
    const p1cCopy = path.join(base, 'p1c-run');
    fs.cpSync(out, p1cCopy, { recursive: true });
    const askQ = runBun(AUTOPLAN, [
      'answer', '--out', p1cCopy, '--gate-rev', '1', '--reply', 'p1c',
      '--by', 'agent:fixture', '--owner-reply', 'Can you clarify the batch size?',
    ], { cwd: base, env });
    expect(askQ.status, askQ.stderr).toBe(0);
    const p1cRows = fs.readFileSync(path.join(p1cCopy, 'decisions.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(p1cRows.find((r: any) => r.label === 'D1')?.status).toBe('pending');
    expect(p1cRows.find((r: any) => r.label === 'D1')?.chosen ?? null).toBeNull();
    expect(p1cRows.find((r: any) => r.label === 'UC1')?.status).toBe('pending');
    expect(p1cRows.find((r: any) => r.label === 'P1')?.chosen).toBe('c');

    const rerender = runBun(OWNER_BRIEF, ['render', '--captain', '--out', p1cCopy, '--json'], { env });
    expect(rerender.status, rerender.stderr).toBe(0);
    const rerenderJson = JSON.parse(rerender.stdout);
    expect(rerenderJson.pending).toBe(true);
    expect(rerenderJson.cards).toHaveLength(1);
    expect(rerenderJson.cards[0].options.some((o: any) => o.token === 'as-is')).toBe(true);

    const thenRec = runBun(AUTOPLAN, [
      'answer', '--out', p1cCopy, '--gate-rev', '1', '--reply', 'rec',
      '--by', 'agent:fixture', '--owner-reply', 'Approve + fixes', '--rec-hash', rerenderJson.rec_hash,
    ], { cwd: base, env });
    expect(thenRec.status, thenRec.stderr).toBe(0);
    const afterRecRows = fs.readFileSync(path.join(p1cCopy, 'decisions.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(afterRecRows.find((r: any) => r.label === 'D1')?.chosen).toBe('a');
    expect(afterRecRows.find((r: any) => r.label === 'P1')?.chosen).toBe('b');

    // Plain & --json render --captain succeed on Luhn-valid timestamped --out directories AND plans mentioning localhost, staging hostnames, legal terms, email, and public IPs
    const luhnSlug = ['run', '6959', '20261216', '143000'].join('-');
    const sampleEmail = ['ops', 'acme-widgets.io'].join('@');
    const sampleIp = ['1', '1', '1', '1'].join('.');
    const localUrl = ['http://local', 'host:3000/exports/large'].join('');
    const stageHost = ['api', 'staging'].join('.');
    const ndaWord = ['CONFID', 'ENTIAL'].join('');
    const termWord = ['termin', 'ated'].join('');
    const firedWord = ['fir', 'ed'].join('');
    const piiDir = makeAutoplanGateDir(path.join(base, luhnSlug, 'autoplan'), {
      planText: FULL_PLAN.replace(
        'Every large account export currently fails and forces manual CSV pulls.',
        `Customer report from ${sampleEmail} shows exports fail at ${sampleIp} and ${localUrl} on ${stageHost} when Worker Pool ${termWord} and Webhook Event ${firedWord} for Acme Corp (${ndaWord} test note).`,
      ),
    });
    const piiPlain = runBun(OWNER_BRIEF, ['render', '--captain', '--out', piiDir], { env });
    expect(piiPlain.status, piiPlain.stderr).toBe(0);
    expect(piiPlain.stdout).toContain(sampleEmail);
    const piiJson = runBun(OWNER_BRIEF, ['render', '--captain', '--out', piiDir, '--json', '--write'], { env });
    expect(piiJson.status, piiJson.stderr).toBe(0);
    const piiCards = JSON.parse(piiJson.stdout).cards;
    expect(piiCards).toHaveLength(1);
    expect(validateWireCard(piiCards[0], { surface: 'captain', processEnv: {} }).ok).toBe(true);

    // Choice-id letter replies B4 (Rerun) and B5 (Reject) match bare p1d/p1e with zero GATE_OWNER_REPLY_MISMATCH or amend_pending
    const cidGateDir = makeAutoplanGateDir(path.join(base, 'cid-p1e'), { extraApprovals: 1 });
    const cidRender = JSON.parse(runBun(OWNER_BRIEF, ['render', '--captain', '--out', cidGateDir, '--json'], { env }).stdout);
    expect(cidRender.brief).toContain('B5=p1e');
    const cidReject = runBun(AUTOPLAN, [
      'answer', '--out', cidGateDir, '--gate-rev', '1', '--reply', 'p1e',
      '--by', 'agent:fixture', '--owner-reply', `${cidRender.choice_id}: B5`,
    ], { env });
    expect(cidReject.status, cidReject.stderr).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(cidGateDir, 'run.json'), 'utf8')).status).toBe('incomplete');

    const cidRerunDir = makeAutoplanGateDir(path.join(base, 'cid-p1d'), { extraApprovals: 1 });
    const cidRerunRender = JSON.parse(runBun(OWNER_BRIEF, ['render', '--captain', '--out', cidRerunDir, '--json'], { env }).stdout);
    expect(cidRerunRender.brief).toContain('B4=p1d');
    const cidRerun = runBun(AUTOPLAN, [
      'answer', '--out', cidRerunDir, '--gate-rev', '1', '--reply', `${cidRerunRender.choice_id}: B4`,
      '--by', 'human',
    ], { env });
    expect(cidRerun.status, cidRerun.stderr).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(cidRerunDir, 'run.json'), 'utf8')).status).toBe('running');

    // After p1c: closeDraftDirections leaves draft-direction line unresolved, and follow-up rec refreshes P1 chosen_text
    const p1cCloseDir = makeAutoplanGateDir(path.join(base, 'p1c-close'), {
      extraApprovals: 1,
      planText: `${FULL_PLAN}\n- Export format: draft direction stands until the owner decides.\n`,
    });
    expect(runBun(AUTOPLAN, ['answer', '--out', p1cCloseDir, '--gate-rev', '1', '--reply', 'p1c', '--by', 'human'], { env }).status).toBe(0);
    const closeWhileP1c = runBun(OWNER_BRIEF, ['close', '--out', p1cCloseDir, '--plan', path.join(p1cCloseDir, 'plan-active.md')], { env });
    expect(closeWhileP1c.status).not.toBe(0);
    expect(closeWhileP1c.stderr).toContain('DRAFT_DIRECTION_UNRESOLVED');
    expect(fs.readFileSync(path.join(p1cCloseDir, 'plan-active.md'), 'utf8')).toContain('draft direction stands until the owner decides');
    const renderWhileP1c = runBun(OWNER_BRIEF, ['render', '--out', p1cCloseDir], { env });
    expect(renderWhileP1c.stdout).toContain('2 still pending');
    const p1cCapRender = JSON.parse(runBun(OWNER_BRIEF, ['render', '--captain', '--out', p1cCloseDir, '--json'], { env }).stdout);
    const p1cRecAns = runBun(AUTOPLAN, ['answer', '--out', p1cCloseDir, '--gate-rev', '1', '--reply', 'rec', '--rec-hash', p1cCapRender.rec_hash, '--by', 'human'], { env });
    expect(p1cRecAns.status, p1cRecAns.stderr).toBe(0);
    const p1FinalRow = fs.readFileSync(path.join(p1cCloseDir, 'decisions.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).find((r: any) => r.label === 'P1');
    expect(p1FinalRow.chosen).toBe('b');
    expect(p1FinalRow.chosen_text).not.toContain('interrogate');

    // Pre-write symlink/non-regular target checks run BEFORE overflow writes, leaving zero orphan files and clean JSON
    const longPlan = `${FULL_PLAN}\n${'Detail paragraph for overflow testing. '.repeat(140)}\n`;
    const symBriefDir = makeAutoplanGateDir(path.join(base, 'sym-brief-overflow'), { planText: longPlan });
    const decoyTarget = path.join(base, 'decoy.md');
    fs.writeFileSync(decoyTarget, 'untouched');
    fs.symlinkSync(decoyTarget, path.join(symBriefDir, 'captain-brief.md'));
    const symBriefRes = runBun(OWNER_BRIEF, ['render', '--captain', '--out', symBriefDir, '--json', '--write'], { env });
    expect(symBriefRes.status).toBe(1);
    const symBriefJson = JSON.parse(symBriefRes.stdout);
    expect(symBriefJson.refused).toBe('APPROVAL_CARD_INVALID');
    expect(symBriefJson.brief).toBeNull();
    expect(symBriefJson.cards).toEqual([]);
    expect(symBriefJson.overflow_files).toEqual([]);
    expect(fs.readdirSync(symBriefDir).filter(f => f.endsWith('-details.md'))).toEqual([]);
    expect(fs.readFileSync(decoyTarget, 'utf8')).toBe('untouched');

    const dirBriefDir = makeAutoplanGateDir(path.join(base, 'dir-brief-target'));
    fs.mkdirSync(path.join(dirBriefDir, 'captain-brief.md'));
    const dirBriefRes = runBun(OWNER_BRIEF, ['render', '--captain', '--out', dirBriefDir, '--json', '--write'], { env });
    expect(dirBriefRes.status).toBe(1);
    expect(JSON.parse(dirBriefRes.stdout).refused).toBe('APPROVAL_CARD_INVALID');

    const realParent = path.join(base, 'real-anc');
    fs.mkdirSync(realParent, { recursive: true });
    const ancGate = makeAutoplanGateDir(realParent);
    const symParent = path.join(base, 'sym-anc');
    fs.symlinkSync(realParent, symParent);
    const ancRes = runBun(OWNER_BRIEF, ['render', '--captain', '--out', path.join(symParent, 'run'), '--json', '--write'], { env });
    expect(ancRes.status).toBe(1);
    expect(JSON.parse(ancRes.stdout).refused).toBe('APPROVAL_CARD_INVALID');
    expect(fs.existsSync(path.join(ancGate, 'captain-brief.md'))).toBe(false);

    // Malformed JSON and secret-in-surface never echo secrets in card CLI output
    const leakTok = ['sk', 'live', '88ZzYyXxWwVvUuTtSsRrQqPpOoNnMmLlKkJjIiHh'].join('_');
    const badJsonRes = runBun(OWNER_BRIEF, ['card', '--in', '-', '--surface', 'captain'], { env, input: `{"title": ${leakTok}}` });
    expect(badJsonRes.status).toBe(2);
    expect(badJsonRes.stdout + badJsonRes.stderr).not.toContain(leakTok);
    const badSurfRes = runBun(OWNER_BRIEF, ['card', '--in', '-', '--surface', 'captain', '--json'], { env, input: JSON.stringify({ surface: leakTok }) });
    expect(badSurfRes.status).toBe(1);
    expect(badSurfRes.stdout + badSurfRes.stderr).not.toContain(leakTok);
    expect(JSON.parse(badSurfRes.stdout).code).toBe('APPROVAL_CARD_SECRET');

    // MEDIUM credentials (auth.bearer) and sensitive PII (pii.cc) are still blocked on plain render, --json --write, and card --wire
    const bearerTok = ['Bearer', ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'].join('.')].join(' ');
    const bearerHeader = ['Authorization', bearerTok].join(': ');
    const bearerDir = makeAutoplanGateDir(path.join(base, 'bearer-med'), {
      planText: FULL_PLAN.replace('Every large account export currently fails and forces manual CSV pulls.', `Exports call upstream with ${bearerHeader} directly.`),
    });
    const bearerPlain = runBun(OWNER_BRIEF, ['render', '--captain', '--out', bearerDir, '--write'], { env });
    expect(bearerPlain.status).toBe(1);
    expect(bearerPlain.stderr).toContain('APPROVAL_CARD_SECRET');
    expect(bearerPlain.stdout + bearerPlain.stderr).not.toContain(bearerTok);
    expect(fs.existsSync(path.join(bearerDir, 'captain-brief.md'))).toBe(false);
    const bearerJson = runBun(OWNER_BRIEF, ['render', '--captain', '--out', bearerDir, '--json', '--write'], { env });
    expect(bearerJson.status).toBe(1);
    expect(JSON.parse(bearerJson.stdout).refused).toBe('APPROVAL_CARD_SECRET');
    expect(bearerJson.stdout + bearerJson.stderr).not.toContain(bearerTok);

    const testCardNum = ['4532', '0151', '1283', '0366'].join('-');
    const ccDir = makeAutoplanGateDir(path.join(base, 'cc-med'), {
      planText: FULL_PLAN.replace('Every large account export currently fails and forces manual CSV pulls.', `Billing test account uses card ${testCardNum} in export notes.`),
    });
    const ccJson = runBun(OWNER_BRIEF, ['render', '--captain', '--out', ccDir, '--json'], { env });
    expect(ccJson.status).toBe(1);
    expect(JSON.parse(ccJson.stdout).refused).toBe('APPROVAL_CARD_SECRET');
    expect(ccJson.stdout + ccJson.stderr).not.toContain(testCardNum);
    const ccWire = validateWireCard({ ...piiCards[0], context: `${piiCards[0].context} Card ${testCardNum}.` }, { surface: 'captain', processEnv: {} });
    expect(ccWire.ok).toBe(false);
    if (!ccWire.ok) expect(ccWire.code).toBe('APPROVAL_CARD_SECRET');

    // Secret inside brief.missing (unlettered dropped owner request) never leaks in JSON stdout or stderr on APPROVAL_CARD_SECRET
    const leakKey = ['sk', 'live', '77AaBbCcDdEeFfGgHhIiJjKkLlMmNnOoPpQqRrSs'].join('_');
    const missingSecPlan = `${FULL_PLAN}\n### Owner's words\n> Keep ${leakKey} support\n\n### Cut from scope\n- Dropped ${leakKey} support\n`;
    const missingSecDir = makeAutoplanGateDir(path.join(base, 'missing-sec'), { planText: missingSecPlan });
    const missingSecRes = runBun(OWNER_BRIEF, ['render', '--captain', '--out', missingSecDir, '--json'], { env });
    expect(missingSecRes.status).toBe(1);
    expect(missingSecRes.stdout).not.toContain(leakKey);
    expect(missingSecRes.stderr).not.toContain(leakKey);
    expect(JSON.parse(missingSecRes.stdout).missing).toEqual([]);
  });

  test('card CLI --wire rejects surface mismatch, prints text modes, and bounds >1 MiB FIFO input', () => {
    const base = mkTmp('gstack-card-cli-modes-');
    const env = isoEnv(base);
    const cardPath = path.join(base, 'card.json');
    fs.writeFileSync(cardPath, JSON.stringify(sampleCard()));

    // Non-JSON text format & --validate outputs
    const textFmt = runBun(OWNER_BRIEF, ['card', '--in', cardPath, '--surface', 'captain'], { env });
    expect(textFmt.status, textFmt.stderr).toBe(0);
    expect(textFmt.stdout).toContain('CARD_ID:');
    expect(textFmt.stdout).toContain('OPTIONS:');

    const textVal = runBun(OWNER_BRIEF, ['card', '--in', cardPath, '--surface', 'captain', '--validate'], { env });
    expect(textVal.status, textVal.stderr).toBe(0);
    expect(textVal.stdout).toContain('CARD_VALID: card_id=');

    // Format to wire JSON, verify text --wire ok, and reject mismatched payload.surface vs --surface
    const fmt = runBun(OWNER_BRIEF, ['card', '--in', cardPath, '--surface', 'captain', '--json'], { env });
    expect(fmt.status, fmt.stderr).toBe(0);
    const wireText = runBun(OWNER_BRIEF, ['card', '--in', '-', '--surface', 'captain', '--wire'], { env, input: fmt.stdout });
    expect(wireText.status, wireText.stderr).toBe(0);
    expect(wireText.stdout).toContain('CARD_VALID: mode=wire surface=captain');

    const wireMismatch = runBun(OWNER_BRIEF, ['card', '--in', '-', '--surface', 'crew', '--wire', '--json'], { env, input: fmt.stdout });
    expect(wireMismatch.status).toBe(1);
    expect(wireMismatch.stderr).toContain('does not match --surface "crew"');

    // Non-regular FIFO input >1 MiB is rejected cleanly by readFdBounded without OOM
    if (process.platform !== 'win32') {
      const fifo = path.join(base, 'big.fifo');
      const mk = spawnSync('mkfifo', [fifo], { encoding: 'utf8', timeout: 5_000 });
      expect(mk.status).toBe(0);
      const writer = Bun.spawn(['bash', '-c', `head -c 1150000 /dev/zero | tr '\\0' 'a' > "$1"`, '--', fifo], { stdout: 'ignore', stderr: 'ignore' });
      const fifoRes = runBun(OWNER_BRIEF, ['card', '--in', fifo, '--surface', 'captain', '--json'], { env });
      try { writer.kill(); } catch { /* ignore */ }
      expect(fifoRes.status).toBe(2);
      expect(fifoRes.stderr).toContain('exceeds 1048576 bytes limit');
    }
  });

  test('runtime bin/gstack-skill-start capy-asks emits ELI10 card guidance under GSTACK_CAPY=1', () => {
    const base = mkTmp('gstack-card-start-');
    const env = isoEnv(base, { GSTACK_CAPY: '1', GSTACK_CAPY_ASKS: '1' });
    fs.writeFileSync(path.join(base, 'state', 'config.yaml'), 'update_check: false\n');
    const r = spawnSync('bash', [SKILL_START, '--skill', 'ship'], { cwd: base, env, encoding: 'utf8', timeout: 30_000 });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('native ELI10 Capy decision card');
    expect(r.stdout).toContain('gstack-owner-brief card');
    expect(r.stdout).toContain('never double-prompt the person');
  });
});
