/**
 * Adaptive Crossfire end-to-end, unit, security, and durability test suite ($0).
 *
 * Covers:
 *  1. Same diff under narrow vs ambitious goals (independent ambition questioning).
 *  2. Small high-risk irreversible edits (data loss, auth/security, privacy/PII,
 *     billing/money, external side effects) getting 3 parallel families upfront.
 *  3. Large narrow migrations getting 2 parallel families + anti-scope-creep lock
 *     (and escalating to 3 seats on destructive schema edits).
 *  4. Missing/unavailable/offline/disabled/same-family reviewers: zero silent fake
 *     panel, explicit coverage warnings, zero confirmed rows with <2 families.
 *  5. Zero duplicate calls, parallel 3-family execution, Gemini x-goog-api-key
 *     security/thinking-token/redaction/offline guards, shared Outside Voice intact.
 *  6. Verified-evidence conflict resolution (beats unverified majority), strongest
 *     dissent, "What Actually Changed" summary, advisory replay telemetry, and
 *     full state-machine durability (CLI validation, 3-way concurrent submit,
 *     crash/resume, close --deferred, revise escalation, checkpoint reroot, public export).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildWhatChanged,
  classifyAmbition,
  classifySizeRisk,
  crossfirePromptBlock,
  extractOriginalGoal,
  isOffline,
  evaluateCrossfireCoverage,
  planCrossfire,
  reconcileCrossfire,
  renderWhatChanged,
  verifyFindingEvidence,
  type FindingEvidence,
} from '../lib/autoplan-crossfire';
import { exportPublic, validatePublic } from '../lib/autoplan-public';
import { shadowSwitch } from '../lib/autoplan-shadow';
import type { FindingRow } from '../lib/headless-artifacts';
import { callModel } from '../lib/outside-voice-api';
import { createRunner, modelFamily, selectRunner } from '../lib/outside-voice-runner';
import { AUTOPLAN, ROOT, SMALL_PLAN, autoplan as rawAutoplan, env, readRun, recCarrying, resultOf, runPhase } from './helpers/autoplan-run-fixture';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-crossfire-'));
const ISO_GSTACK_HOME = path.join(TMP, 'gstack-home');
fs.mkdirSync(ISO_GSTACK_HOME, { recursive: true });
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));
const mk = (name: string) => {
  const d = path.join(TMP, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
};
const isoEnv = (extra: Record<string, string> = {}) => {
  const e = env({ GSTACK_HOME: ISO_GSTACK_HOME, GSTACK_STATE_ROOT: ISO_GSTACK_HOME, ...extra });
  for (const k of Object.keys(e)) if (/^(OPENAI|ANTHROPIC|GEMINI|GOOGLE)_/.test(k) && !(k in extra)) delete e[k];
  if (!('GSTACK_OFFLINE' in extra)) delete e.GSTACK_OFFLINE;
  return e;
};
const autoplan = (args: string[], opts: Parameters<typeof rawAutoplan>[1] = {}) =>
  rawAutoplan(args, { ...opts, env: opts.env ?? isoEnv() });
const ARTIFACT = path.join(ROOT, 'bin', 'gstack-artifact');
const OWNER_BRIEF = path.join(ROOT, 'bin', 'gstack-owner-brief');
const OUTSIDE_VOICE = path.join(ROOT, 'bin', 'gstack-outside-voice');

function validate(out: string, extra: string[] = []) {
  return spawnSync('bun', [ARTIFACT, 'validate', ...extra, path.join(out, 'run.json')], {
    cwd: ROOT, env: isoEnv(), encoding: 'utf8', timeout: 60_000,
  });
}

function initGitFixture(name: string, baseFiles: Record<string, string>, changedFiles: Record<string, string>) {
  const repo = mk(name);
  const git = (args: string[]) => {
    const r = spawnSync('git', args, {
      cwd: repo,
      env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com' },
      encoding: 'utf8',
      timeout: 30_000,
    });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  git(['init', '-b', 'main']);
  for (const [f, body] of Object.entries(baseFiles)) {
    const abs = path.join(repo, f);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  git(['add', '.']);
  git(['commit', '-m', 'base']);
  for (const [f, body] of Object.entries(changedFiles)) {
    const abs = path.join(repo, f);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  return repo;
}

function makeReviewMd(inputLine: string, findings: Array<Record<string, unknown>>, draftSha?: string): string {
  const header = [inputLine, ...(draftSha ? [`DRAFT: ${draftSha}`] : []), 'SCOPE_CHECK: clean'];
  const rows = findings.map(f => JSON.stringify(f)).join('\n');
  return `${header.join('\n')}\n\nReview prose.\n\n\`\`\`gstack-findings\n${rows}\n\`\`\`\n`;
}

function promptInputSha(promptPath: string): string {
  const txt = fs.readFileSync(promptPath, 'utf8');
  const m = /(INPUT:\s*[a-z]+\s+[0-9a-f]{64})/i.exec(txt);
  if (!m) throw new Error(`no INPUT line in ${promptPath}`);
  return m[1]!;
}

function promptDraftSha(promptPath: string): string | undefined {
  const txt = fs.readFileSync(promptPath, 'utf8');
  return /the line after INPUT is exactly: DRAFT:\s*([0-9a-f]{64}|none)/i.exec(txt)?.[1];
}

// ---------------------------------------------------------------------------
// 1. Same diff, different user goals (narrow vs ambitious)
// ---------------------------------------------------------------------------
describe('Scenario 1: same diff under narrow vs ambitious goals', () => {
  const TINY_DIFF = [
    'diff --git a/src/format.ts b/src/format.ts',
    '--- a/src/format.ts',
    '+++ b/src/format.ts',
    '@@ -1,3 +1,6 @@',
    '+export function formatLabel(name: string): string {',
    '+  return name.trim().toUpperCase();',
    '+}',
    'diff --git a/src/label.ts b/src/label.ts',
    '--- a/src/label.ts',
    '+++ b/src/label.ts',
    '@@ -1,2 +1,4 @@',
    '+export const DEFAULT_LABEL = "READY";',
  ].join('\n');

  const TINY_PLAN = `# Format status labels

## Implementation plan

Normalize status labels in src/format.ts and src/label.ts so badges render consistently.

## Review record
`;

  test('identical 2-file reversible diff gets 1 cheap seat for both goals, with orthogonal questioning prompts', () => {
    const narrow = planCrossfire({
      planText: TINY_PLAN,
      diffText: TINY_DIFF,
      changedFiles: ['src/format.ts', 'src/label.ts'],
      mode: 'auto',
      ambitionFlag: 'narrow',
    });
    const ambitious = planCrossfire({
      planText: TINY_PLAN,
      diffText: TINY_DIFF,
      changedFiles: ['src/format.ts', 'src/label.ts'],
      mode: 'auto',
      ambitionFlag: 'ambitious',
    });

    expect(narrow.size_risk).toBe('small_reversible');
    expect(ambitious.size_risk).toBe('small_reversible');
    expect(narrow.planned_seats).toBe(1);
    expect(ambitious.planned_seats).toBe(1);
    expect(narrow.ambition).toBe('narrow');
    expect(ambitious.ambition).toBe('ambitious');

    const narrowPrompt = crossfirePromptBlock(narrow, 'native', 1);
    const ambitiousPrompt = crossfirePromptBlock(ambitious, 'native', 1);

    expect(narrowPrompt).toContain('AMBITION (narrow)');
    expect(narrowPrompt).toContain('Do NOT invent new features');
    expect(narrowPrompt).toContain('ORIGINAL USER GOAL');

    expect(ambitiousPrompt).toContain('AMBITION (ambitious)');
    expect(ambitiousPrompt).toContain('10x better outcome');
    expect(ambitiousPrompt).toContain('simpler path');
    expect(ambitiousPrompt).toContain('ORIGINAL USER GOAL');
  });

  test('negation-aware ambition inference and flag > marker > inferred precedence', () => {
    expect(classifyAmbition({ planText: 'Do not redesign; keep it minimal and surgical.' })).toMatchObject({ ambition: 'narrow', source: 'inferred' });
    expect(classifyAmbition({ planText: 'This is not ambitious; just adjust one constant.' }).ambition).not.toBe('ambitious');
    expect(classifyAmbition({ planText: 'Rethink from first principles for a 10x better outcome.' })).toMatchObject({ ambition: 'ambitious', source: 'inferred' });
    expect(classifyAmbition({ planText: 'keep it minimal', flag: 'ambitious', marker: 'narrow' })).toMatchObject({ ambition: 'ambitious', source: 'flag' });
    expect(classifyAmbition({ planText: 'keep it minimal', marker: 'ambitious' })).toMatchObject({ ambition: 'ambitious', source: 'marker' });
  });

  test('end-to-end CLI prompts reflect ambition orthogonally on identical git repo diff', () => {
    const repo = initGitFixture('s1-repo', { 'src/format.ts': 'export const x = 1;\n' }, { 'src/format.ts': 'export const x = 2;\n' });
    const planFile = path.join(repo, 'plan.md');
    fs.writeFileSync(planFile, TINY_PLAN);

    const outNarrow = path.join(mk('s1-narrow'), 'run');
    const outAmb = path.join(mk('s1-amb'), 'run');
    const rN = autoplan(['next', '--out', outNarrow, '--plan', planFile, '--no-ui', '--kind', 'feature', '--base', 'main', '--ambition', 'narrow'], { cwd: repo });
    const rA = autoplan(['next', '--out', outAmb, '--plan', planFile, '--no-ui', '--kind', 'feature', '--base', 'main', '--ambition=ambitious'], { cwd: repo });
    expect(rN.status, rN.stderr).toBe(0);
    expect(rA.status, rA.stderr).toBe(0);

    expect(readRun(outNarrow).crossfire.planned_seats).toBe(1);
    expect(readRun(outAmb).crossfire.planned_seats).toBe(1);
    expect(readRun(outNarrow).phases.eng.outside.status).toBe('disabled');
    expect(readRun(outAmb).phases.eng.outside.status).toBe('disabled');

    const pN = fs.readFileSync(path.join(outNarrow, 'eng-native-prompt.md'), 'utf8');
    const pA = fs.readFileSync(path.join(outAmb, 'eng-native-prompt.md'), 'utf8');
    expect(pN).toContain('AMBITION (narrow)');
    expect(pA).toContain('AMBITION (ambitious)');
    expect(pA).toContain('10x better outcome');
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 2. Small high-risk irreversible edit (deep scrutiny upfront regardless of tiny diff)
// ---------------------------------------------------------------------------
describe('Scenario 2: small high-risk irreversible edit gets 3 parallel families upfront', () => {
  const CASES: Array<{ name: string; file: string; diff: string; expectedSignal: string }> = [
    { name: 'data loss', file: 'db/migrate.sql', diff: '+DROP TABLE old_sessions;\n', expectedSignal: 'data_loss' },
    { name: 'auth/security', file: 'auth/session.ts', diff: '+if (jwt.skipVerify) return true;\n', expectedSignal: 'security_auth' },
    { name: 'privacy/PII', file: 'src/export.ts', diff: '+sendPayload({ email: user.email, ssn: user.ssn });\n', expectedSignal: 'privacy_pii' },
    { name: 'billing/money', file: 'src/billing.ts', diff: '+await stripe.charges.create({ amount: cents });\n', expectedSignal: 'billing_money' },
    { name: 'external side effects', file: 'src/notify.ts', diff: '+await sendEmail({ to: allUsers, subject: "Notice" });\n', expectedSignal: 'external_side_effect' },
  ];

  for (const c of CASES) {
    test(`tiny 1-file diff touching ${c.name} classifies high_risk_irreversible with 3 seats`, () => {
      const cls = classifySizeRisk({
        planText: `# Update ${c.name}\n\n## Implementation plan\nSmall 3-line tweak in ${c.file}.\n\n## Review record\n`,
        diffText: `diff --git a/${c.file} b/${c.file}\n${c.diff}`,
        changedFiles: [c.file],
        ambition: 'narrow',
      });
      expect(cls.size_risk).toBe('high_risk_irreversible');
      expect(cls.risk_signals.some(s => s.includes(c.expectedSignal))).toBe(true);
      const plan = planCrossfire({
        planText: `# Update ${c.name}\n\n## Implementation plan\nSmall 3-line tweak in ${c.file}.\n\n## Review record\n`,
        diffText: `diff --git a/${c.file} b/${c.file}\n${c.diff}`,
        changedFiles: [c.file],
        mode: 'auto',
        ambitionFlag: 'narrow',
      });
      expect(plan.planned_seats).toBe(3);
      expect(plan.seats).toEqual(['native', 'outside', 'seat-2']);
    });
  }

  test('negation-aware control: explicitly not touching auth/billing stays small_reversible', () => {
    const cls = classifySizeRisk({
      planText: '# Update copy\n\n## Implementation plan\nDoes not touch auth/session.ts, billing, or database migrations. Updates label text in src/copy.ts only.\n\n## Review record\n',
      diffText: 'diff --git a/src/copy.ts b/src/copy.ts\n+export const MSG = "Saved";\n',
      changedFiles: ['src/copy.ts'],
      ambition: 'narrow',
    });
    expect(cls.size_risk).toBe('small_reversible');
    expect(cls.risk_signals).toEqual([]);
  });

  test('end-to-end 3-seat lean-escalated run on 5-line billing edit completes with 3 families and validates', () => {
    const repo = initGitFixture('s2-billing', { 'src/billing.ts': 'export const fee = 0;\n' }, { 'src/billing.ts': 'export async function charge(stripe: any, amount: number) { return stripe.charges.create({ amount }); }\n' });
    const planFile = path.join(repo, 'plan.md');
    fs.writeFileSync(planFile, `# Charge customer on upgrade

## Implementation plan

Call stripe.charges.create in src/billing.ts when upgrading a workspace plan.

## Review record
`);
    const out = path.join(mk('s2-run'), 'run');
    const n = autoplan(['next', '--out', out, '--plan', planFile, '--no-ui', '--kind', 'feature', '--base', 'main'], { cwd: repo });
    expect(n.status, n.stderr).toBe(0);
    expect(n.stdout).toContain('CROSSFIRE_PLAN: size_risk=high_risk_irreversible');
    expect(n.stdout).toContain('seats=3');

    const st = readRun(out);
    expect(st.crossfire.size_risk).toBe('high_risk_irreversible');
    expect(st.crossfire.planned_seats).toBe(3);
    expect(st.max_rounds).toBeNull();
    expect(st.phases.eng.seats['seat-2'].status).toBe('running');

    const seats: Array<{ seat: 'native' | 'outside' | 'seat-2'; model: string }> = [
      { seat: 'native', model: 'anthropic/claude-opus-5-5' },
      { seat: 'outside', model: 'openai/gpt-5.4' },
      { seat: 'seat-2', model: 'google/gemini-4-neon' },
    ];
    let lastOut = '';
    for (const { seat, model } of seats) {
      const promptPath = path.join(out, `eng-${seat}-prompt.md`);
      const resPath = resultOf(out, 'eng', seat);
      fs.writeFileSync(resPath, makeReviewMd(promptInputSha(promptPath), [], promptDraftSha(promptPath)));
      const sub = autoplan(['submit', '--out', out, '--phase', 'eng', '--seat', seat, '--result', resPath, '--model', model, '--attempt', readRun(out).phases.eng.seats[seat].attempt, '--runner', 'host-subagent']);
      expect(sub.status, sub.stderr).toBe(0);
      lastOut = sub.stdout;
    }
    expect(lastOut).toContain('CROSSFIRE_COVERAGE: phase=eng status=full completed=3/3 families=3');
    expect(lastOut).toContain('GATE: gate_rev=1');
    const val = validate(out);
    expect(val.status, val.stderr).toBe(0);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 3. Large narrow migration (thorough correctness without scope creep)
// ---------------------------------------------------------------------------
describe('Scenario 3: large narrow migration gets 2 seats + anti-scope-creep lock', () => {
  const files = Array.from({ length: 25 }, (_, i) => `src/mod-${i}.ts`);
  const bigDiff = files.map(f => `diff --git a/${f} b/${f}\n` + Array.from({ length: 32 }, (_, j) => `+const line${j} = ${j};`).join('\n')).join('\n');
  const MIGRATION_PLAN = `# Rename logger helper across 25 modules

## Implementation plan

Mechanical rename migration across 25 modules to preserve existing behavior with zero API redesign.

## Review record
`;

  test('classifies large_narrow with 2 seats and anti-scope-creep lock in prompts', () => {
    const plan = planCrossfire({
      planText: MIGRATION_PLAN,
      diffText: bigDiff,
      changedFiles: files,
      mode: 'auto',
    });
    expect(plan.ambition).toBe('narrow');
    expect(plan.size_risk).toBe('large_narrow');
    expect(plan.planned_seats).toBe(2);
    expect(plan.seats).toEqual(['native', 'outside']);
    expect(plan.anti_scope_creep).toBe(true);
    const prompt = crossfirePromptBlock(plan, 'outside', 2);
    expect(prompt).toContain('ANTI-SCOPE-CREEP LOCK');
    expect(prompt).toContain('do not suggest new features');
  });

  test('adding destructive DROP TABLE to a large narrow migration escalates to 3-seat high_risk_irreversible', () => {
    const plan = planCrossfire({
      planText: MIGRATION_PLAN + '\nAlso run DROP TABLE legacy_logs after renaming.\n',
      diffText: bigDiff + '\n+DROP TABLE legacy_logs;\n',
      changedFiles: [...files, 'db/cleanup.sql'],
      mode: 'auto',
      ambitionFlag: 'narrow',
    });
    expect(plan.size_risk).toBe('high_risk_irreversible');
    expect(plan.planned_seats).toBe(3);
    expect(plan.anti_scope_creep).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 4. Missing, unavailable, offline, disabled, or same-family reviewers
// ---------------------------------------------------------------------------
describe('Scenario 4: zero silent fake panel on missing/unavailable/offline/same-family reviewers', () => {
  test('same-family clone refused on both 2nd seat (outside) and 3rd seat (seat-2)', () => {
    const d = mk('s4-samefam');
    const planFile = path.join(d, 'plan.md');
    fs.writeFileSync(planFile, `# Auth token rotation\n\n## Implementation plan\nRotate JWT signing keys in auth/jwt.ts.\n\n## Review record\n`);
    const out = path.join(d, 'run');
    const n = autoplan(['next', '--out', out, '--plan', planFile, '--no-ui', '--crossfire', '3']);
    expect(n.status, n.stderr).toBe(0);

    const submitSeat = (seat: 'native' | 'outside' | 'seat-2', model: string) => {
      const p = path.join(out, `ceo-${seat}-prompt.md`);
      const rf = resultOf(out, 'ceo', seat);
      fs.writeFileSync(rf, makeReviewMd(promptInputSha(p), []));
      return autoplan(['submit', '--out', out, '--phase', 'ceo', '--seat', seat, '--result', rf, '--model', model, '--attempt', readRun(out).phases.ceo.seats[seat].attempt, '--runner', 'host-subagent']);
    };

    expect(submitSeat('native', 'anthropic/claude-opus-5-5').status).toBe(0);
    // Same family as native -> refused
    const bad2 = submitSeat('outside', 'anthropic/claude-sonnet-4-6');
    expect(bad2.status).toBe(3);
    expect(bad2.stderr).toContain('MODEL_FAMILY_CONFLICT');
    // Distinct 2nd family succeeds
    expect(submitSeat('outside', 'openai/gpt-5.4').status).toBe(0);
    // Same family as outside on seat-2 -> refused
    const bad3 = submitSeat('seat-2', 'openai/gpt-5.4-mini');
    expect(bad3.status).toBe(3);
    expect(bad3.stderr).toContain('MODEL_FAMILY_CONFLICT');
    // Distinct 3rd family succeeds
    const good3 = submitSeat('seat-2', 'google/gemini-4-neon');
    expect(good3.status, good3.stderr).toBe(0);
    expect(good3.stdout).toContain('CROSSFIRE_COVERAGE: phase=ceo status=full completed=3/3 families=3');
  }, 30_000);

  test('high-risk 3-seat run with unavailable 3rd family emits explicit coverage warning + gate coverage item', () => {
    const d = mk('s4-roster-cap');
    const planFile = path.join(d, 'plan.md');
    fs.writeFileSync(planFile, `# Billing migration\n\n## Implementation plan\nUpdate stripe billing charge path in src/billing.ts.\n\n## Review record\n`);
    const out = path.join(d, 'run');
    expect(autoplan(['next', '--out', out, '--plan', planFile, '--no-ui', '--kind', 'feature']).status).toBe(0);

    for (const [seat, model] of [['native', 'anthropic/claude-opus-5-5'], ['outside', 'openai/gpt-5.4']] as const) {
      const p = path.join(out, `eng-${seat}-prompt.md`);
      const rf = resultOf(out, 'eng', seat);
      fs.writeFileSync(rf, makeReviewMd(promptInputSha(p), [], promptDraftSha(p)));
      expect(autoplan(['submit', '--out', out, '--phase', 'eng', '--seat', seat, '--result', rf, '--model', model, '--attempt', readRun(out).phases.eng.seats[seat].attempt, '--runner', 'host-subagent']).status).toBe(0);
    }
    const cap = autoplan(['submit', '--out', out, '--phase', 'eng', '--seat', 'seat-2', '--unavailable', 'roster_capped: only 2 families configured', '--attempt', readRun(out).phases.eng.seats['seat-2'].attempt]);
    expect(cap.status, cap.stderr).toBe(0);
    expect(cap.stdout).toContain('CROSSFIRE_COVERAGE: phase=eng status=roster_capped completed=2/3 families=2');

    const gate = JSON.parse(fs.readFileSync(path.join(out, 'gate.json'), 'utf8'));
    const covItem = gate.items.find((i: any) => i.item_class === 'coverage');
    expect(covItem).toBeDefined();
    expect(covItem.title).toContain('coverage');
    expect(gate.what_changed.coverage_note).toContain('roster_capped');

    const consensusMd = fs.readFileSync(path.join(out, 'eng-consensus.md'), 'utf8');
    expect(consensusMd).toContain('roster_capped');
    const brief = spawnSync('bun', [OWNER_BRIEF, 'render', '--out', out], { cwd: ROOT, env: isoEnv(), encoding: 'utf8', timeout: 60_000 });
    expect(brief.status, brief.stderr).toBe(0);
    expect(brief.stdout).toContain('What Actually Changed');
    expect(brief.stdout).toContain('roster_capped');
    const val = validate(out);
    expect(val.status, val.stderr).toBe(0);
  }, 30_000);

  test('2-seat run degraded to 1 family marks single_family with 0 confirmed rows (never fakes consensus)', () => {
    const d = mk('s4-single');
    const planFile = path.join(d, 'plan.md');
    fs.writeFileSync(planFile, SMALL_PLAN);
    const out = path.join(d, 'run');
    expect(autoplan(['next', '--out', out, '--plan', planFile, '--no-ui', '--crossfire', '2']).status).toBe(0);

    const p = path.join(out, 'ceo-native-prompt.md');
    const rf = resultOf(out, 'ceo', 'native');
    fs.writeFileSync(rf, makeReviewMd(promptInputSha(p), [{ id: 'F1', severity: 'Medium', title: 'Add jitter cap test', file: 'lib/worker.ts', line: 10, fix: 'add bound check' }]));
    expect(autoplan(['submit', '--out', out, '--phase', 'ceo', '--seat', 'native', '--result', rf, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(out).phases.ceo.seats.native.attempt, '--runner', 'host-subagent']).status).toBe(0);

    const fail = autoplan(['submit', '--out', out, '--phase', 'ceo', '--seat', 'outside', '--failed', 'provider 503 outage', '--attempt', readRun(out).phases.ceo.seats.outside.attempt]);
    expect(fail.status, fail.stderr).toBe(0);
    expect(fail.stdout).toContain('CROSSFIRE_COVERAGE: phase=ceo status=single_family completed=1/2 families=1');

    const cov = readRun(out).phases.ceo.crossfire_coverage;
    expect(cov.status).toBe('single_family');
    expect(cov.can_confirm).toBe(false);
    const consensus = JSON.parse(fs.readFileSync(path.join(out, 'ceo-consensus.json'), 'utf8'));
    expect(consensus.rows.filter((r: any) => r.disposition === 'confirmed')).toEqual([]);
  }, 30_000);

  test('GSTACK_OFFLINE=1 and --crossfire off disable external seats with honest warning on high-risk plan', () => {
    const d = mk('s4-offline');
    const planFile = path.join(d, 'plan.md');
    fs.writeFileSync(planFile, `# Delete legacy table\n\n## Implementation plan\nRun DROP TABLE legacy_users in db/drop.sql.\n\n## Review record\n`);
    const outOff = path.join(d, 'run-offline');
    const rOff = autoplan(['next', '--out', outOff, '--plan', planFile, '--no-ui', '--kind', 'feature'], { env: isoEnv({ GSTACK_OFFLINE: '1' }) });
    expect(rOff.status, rOff.stderr).toBe(0);
    const stOff = readRun(outOff);
    expect(stOff.outside_enabled).toBe(false);
    expect(stOff.crossfire.planned_seats).toBe(1);
    expect(stOff.crossfire.disabled_reason).toBe('offline');
    expect(stOff.phases.eng.outside.status).toBe('disabled');

    const outUserOff = path.join(d, 'run-user-off');
    const rUserOff = autoplan(['next', '--out', outUserOff, '--plan', planFile, '--no-ui', '--crossfire', 'off']);
    expect(rUserOff.status, rUserOff.stderr).toBe(0);
    expect(readRun(outUserOff).crossfire.disabled_reason).toBe('crossfire_off');
    expect(readRun(outUserOff).crossfire.planned_seats).toBe(1);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 5. Zero duplicate calls, parallel 3-family execution, Gemini security, shared Outside Voice intact
// ---------------------------------------------------------------------------
describe('Scenario 5: zero duplicate calls, parallel 3-family run, Gemini security & shared Outside Voice intact', () => {
  test('gstack-autoplan run makes exact 3 parallel HTTP calls (0 duplicate Outside Voice), secures Gemini key header & thinking tokens', async () => {
    const calls: Array<{ url: string; headers: http.IncomingHttpHeaders; body: string }> = [];
    let inFlight = 0;
    let maxInFlight = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>(resolve => { releaseBarrier = resolve; });
    let barrierTimer: ReturnType<typeof setTimeout> | undefined;

    const srv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(c));
      req.on('end', async () => {
        if (!barrierTimer) barrierTimer = setTimeout(() => releaseBarrier(), 2000);
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const body = Buffer.concat(chunks).toString('utf8');
        calls.push({ url: req.url ?? '', headers: req.headers, body });
        if (inFlight >= 2) { clearTimeout(barrierTimer); releaseBarrier(); }
        await barrier;
        inFlight--;

        const promptText = (() => {
          try {
            const j = JSON.parse(body);
            if (j.messages?.[0]?.content) return String(j.messages[0].content);
            if (typeof j.input === 'string') return j.input;
            if (j.contents?.[0]?.parts?.[0]?.text) return String(j.contents[0].parts[0].text);
          } catch {}
          return body;
        })();
        const inputLine = /(INPUT:\s*[a-z]+\s+[0-9a-f]{64})/i.exec(promptText)?.[1] ?? `INPUT: eng ${'0'.repeat(64)}`;
        const draftSha = /the line after INPUT is exactly: DRAFT:\s*([0-9a-f]{64}|none)/i.exec(promptText)?.[1];
        const reviewText = makeReviewMd(inputLine, [], draftSha);

        if ((req.url ?? '').includes('messages')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ content: [{ type: 'text', text: reviewText }], usage: { input_tokens: 100, output_tokens: 40 }, stop_reason: 'end_turn' }));
        } else if ((req.url ?? '').includes('chat/completions')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: reviewText }, finish_reason: 'stop' }], usage: { prompt_tokens: 110, completion_tokens: 45 }, model: 'gpt-5.4' }));
        } else if ((req.url ?? '').includes(':generateContent')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'hidden scratchpad thought', thought: true }, { text: reviewText }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 50, thoughtsTokenCount: 30 },
          }));
        } else {
          res.writeHead(404, { 'content-type': 'text/plain' });
          res.end(`unknown: ${req.url}`);
        }
      });
    });

    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as any).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const d = mk('s5-parallel');
      const planFile = path.join(d, 'plan.md');
      fs.writeFileSync(planFile, `# Rotate billing keys\n\n## Implementation plan\nRotate Stripe billing webhook secrets in src/billing.ts.\n\n## Review record\n`);
      const out = path.join(d, 'run');

      const r = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
        const cp = spawn('bun', [
          AUTOPLAN, 'run', '--out', out, '--plan', planFile, '--no-ui', '--kind', 'feature', '--crossfire', 'auto',
          '--native-runner', 'api', '--runner', 'api',
          '--native-model', 'anthropic/claude-opus-5-5',
          '--outside-model', 'openai/gpt-5.4',
          '--seat2-model', 'google/gemini-4-neon',
        ], {
          cwd: d,
          env: isoEnv({
            ANTHROPIC_API_KEY: 'fake-ant',
            ANTHROPIC_BASE_URL: baseUrl,
            OPENAI_API_KEY: 'fake-oa',
            OPENAI_BASE_URL: baseUrl,
            GEMINI_API_KEY: 'fake-gem',
            GEMINI_BASE_URL: baseUrl,
          }),
        });
        let stdout = '', stderr = '';
        cp.stdout.on('data', c => { stdout += c; });
        cp.stderr.on('data', c => { stderr += c; });
        cp.on('close', status => resolve({ status, stdout, stderr }));
      });

      expect(r.status, r.stderr + '\n' + r.stdout).toBe(0);
      expect(calls.length).toBe(3);
      expect(maxInFlight).toBeGreaterThanOrEqual(2);
      const gemCall = calls.find(c => c.url.includes(':generateContent'));
      expect(gemCall).toBeDefined();
      expect(gemCall!.url).not.toContain('key=');
      expect(gemCall!.url).not.toContain('fake-gem');
      expect(gemCall!.headers['x-goog-api-key']).toBe('fake-gem');
      const boundGem = fs.readFileSync(path.join(out, readRun(out).phases.eng.seats['seat-2'].output), 'utf8');
      expect(boundGem).not.toContain('hidden scratchpad thought');
      expect(readRun(out).phases.eng.crossfire_coverage.status).toBe('full');
      expect(readRun(out).phases.eng.crossfire_coverage.distinct_families.length).toBe(3);
    } finally {
      clearTimeout(barrierTimer);
      releaseBarrier();
      srv.close();
    }
  }, 30_000);

  test('Gemini callModel rejects path-traversal model IDs, redacts keys in errors, counts thinking tokens + MAX_TOKENS, and honors GSTACK_OFFLINE=1', async () => {
    let hits = 0;
    let mode: '403' | '200_max' = '403';
    const srv = http.createServer((_req, res) => {
      hits++;
      if (mode === '403') {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'API key fake-gem-err rejected' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        candidates: [{
          finishReason: 'MAX_TOKENS',
          content: { parts: [{ thought: true, text: 'private thinking' }, { text: 'visible review answer' }] },
        }],
        usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 50, thoughtsTokenCount: 30 },
      }));
    });
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', () => resolve()));
    const baseUrl = `http://127.0.0.1:${(srv.address() as any).port}`;
    const prevKey = process.env.GEMINI_API_KEY;
    const prevBase = process.env.GEMINI_BASE_URL;
    const prevOffline = process.env.GSTACK_OFFLINE;
    const prevHome = process.env.GSTACK_HOME;
    const prevStateRoot = process.env.GSTACK_STATE_ROOT;

    try {
      process.env.GEMINI_API_KEY = 'fake-gem-err';
      process.env.GEMINI_BASE_URL = baseUrl;
      process.env.GSTACK_HOME = ISO_GSTACK_HOME;
      process.env.GSTACK_STATE_ROOT = ISO_GSTACK_HOME;
      delete process.env.GSTACK_OFFLINE;

      expect(modelFamily('google/gemini-4-neon')).toBe('google');
      expect(modelFamily('gemini-2.5-pro')).toBe('google');

      await expect(callModel({ model: 'google/../v1/evil', prompt: 'hi', timeoutMs: 5000 })).rejects.toThrow(/invalid characters/);
      expect(hits).toBe(0);

      process.env.GSTACK_OFFLINE = '1';
      await expect(callModel({ model: 'google/gemini-4-neon', prompt: 'hi', timeoutMs: 5000 })).rejects.toThrow(/GSTACK_OFFLINE/);
      expect(hits).toBe(0);

      delete process.env.GSTACK_OFFLINE;
      let errMsg = '';
      try { await callModel({ model: 'google/gemini-4-neon', prompt: 'hi', timeoutMs: 5000 }); } catch (e: any) { errMsg = String(e?.message ?? e); }
      expect(hits).toBe(1);
      expect(errMsg).toBeTruthy();
      expect(errMsg).not.toContain('fake-gem-err');

      mode = '200_max';
      const ok = await callModel({ model: 'google/gemini-4-neon', prompt: 'hi', timeoutMs: 5000 });
      expect(ok.text).toBe('visible review answer');
      expect(ok.text).not.toContain('private thinking');
      expect(ok.usage.input_tokens).toBe(120);
      expect(ok.usage.output_tokens).toBe(80);
      expect(ok.truncated).toBe(true);
    } finally {
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = prevKey;
      if (prevBase === undefined) delete process.env.GEMINI_BASE_URL; else process.env.GEMINI_BASE_URL = prevBase;
      if (prevOffline === undefined) delete process.env.GSTACK_OFFLINE; else process.env.GSTACK_OFFLINE = prevOffline;
      if (prevHome === undefined) delete process.env.GSTACK_HOME; else process.env.GSTACK_HOME = prevHome;
      if (prevStateRoot === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = prevStateRoot;
      srv.close();
    }
  });

  test('shared Outside Voice CLI (gstack-outside-voice) remains intact for non-autoplan commands', () => {
    const r = spawnSync('bun', [OUTSIDE_VOICE, '--help'], { cwd: ROOT, env: isoEnv(), encoding: 'utf8', timeout: 30_000 });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('gstack-outside-voice');
    expect(r.stdout).toContain('--gate');
  });
});

// ---------------------------------------------------------------------------
// 6. Verified-evidence resolution, strongest dissent, What Actually Changed,
//    advisory replay telemetry, and state-machine durability
// ---------------------------------------------------------------------------
describe('Scenario 6: evidence conflict resolution, What Actually Changed, advisory replay & durability', () => {
  test('hard-evidence veto: verified evidence from 1 seat beats unverified 2-seat majority and preserves strongest dissent', () => {
    const baseRow = { schema_version: 1 as const, run: 'r1', phase: 'eng' as const, disposition: 'open' as const };
    const findings: Array<FindingRow & { evidence?: FindingEvidence }> = [
      { ...baseRow, id: 'n1', voice: 'native', model: 'anthropic/claude-opus-5-5', severity: 'Low', title: 'Stripe charge retry missing idempotency check', file: 'src/billing.ts', line: 42, resolution: 'keep existing retry' },
      { ...baseRow, id: 'o1', voice: 'outside', model: 'openai/gpt-5.4', severity: 'Low', title: 'Stripe charge retry missing idempotency check', file: 'src/billing.ts', line: 42, resolution: 'keep existing retry' },
      { ...baseRow, id: 's1', voice: 'seat-2', model: 'google/gemini-4-neon', severity: 'High', title: 'Stripe charge retry missing idempotency key', file: 'src/billing.ts', line: 42, resolution: 'Pass idempotencyKey derived from order_id', evidence: { kind: 'file_line', ref: 'src/billing.ts:42', quote: 'stripe.charges.create({ amount })', verified: true } },
    ];
    const clusters = reconcileCrossfire(findings, { canConfirm: true });
    expect(clusters.length).toBe(1);
    const c = clusters[0]!;
    expect(c.resolution_basis).toBe('verified_evidence');
    expect(c.winner.id).toBe('s1');
    expect(c.verified_count).toBe(1);
    expect(c.strongest_dissent).toBeDefined();
    expect(c.strongest_dissent!.seat).not.toBe('seat-2');
  });

  test('What Actually Changed computes exact line delta, sections, key findings, strongest dissent, and advisory telemetry', () => {
    const orig = '# Billing Plan\n\n## Implementation plan\nCall charge().\n\n## Review record\n';
    const curr = '# Billing Plan\n\n## Implementation plan\nCall charge() with idempotencyKey.\nAdd retry cap.\n\n## Rollback\nRevert flag.\n\n## Review record\n';
    const plan = planCrossfire({ planText: orig, diffText: '+stripe.charges.create()\n', changedFiles: ['src/billing.ts'], mode: 'auto' });
    const baseRow = { schema_version: 1 as const, run: 'r1', phase: 'eng' as const, disposition: 'open' as const };
    const clusters = reconcileCrossfire([
      { ...baseRow, id: 'o1', voice: 'outside', model: 'openai/gpt-5.4', severity: 'Low', title: 'Stripe charge retry missing idempotency key', file: 'src/billing.ts', line: 42, resolution: 'leave as-is' },
      { ...baseRow, id: 's1', voice: 'seat-2', model: 'google/gemini-4-neon', severity: 'High', title: 'Stripe charge retry missing idempotency key', file: 'src/billing.ts', line: 42, resolution: 'Pass idempotencyKey', evidence: { kind: 'file_line', ref: 'src/billing.ts:42', quote: 'charge()', verified: true } },
    ], { canConfirm: true });

    const wc = buildWhatChanged({
      sourcePlan: orig,
      activePlan: curr,
      plan,
      coverage: [{ phase: 'eng', status: 'roster_capped', planned_seats: 3, completed_seats: 2, distinct_families: ['anthropic', 'openai'], can_confirm: true, high_risk_degraded: true, missing: [{ seat: 'seat-2', status: 'unavailable', reason: 'roster_capped' }], warning: 'Coverage roster_capped: 2/3 distinct model families completed' }],
      clusters,
      dispatches: 2,
      estInputTokens: 4200,
    });
    expect(wc.plan_delta.added).toBeGreaterThanOrEqual(4);
    expect(wc.plan_delta.removed).toBeGreaterThanOrEqual(1);
    expect(wc.plan_delta.changed_sections).toContain('Rollback');
    expect(wc.key_changes[0]).toContain('verified evidence');
    expect(wc.strongest_dissents.length).toBe(1);
    expect(wc.coverage_note).toContain('roster_capped');

    const md = renderWhatChanged(wc);
    expect(md).toContain('## What Actually Changed');
    expect(md).toContain('Strongest dissent');
    expect(md).toContain('Advisory telemetry');
  });

  test('$0 advisory replay across 4 archetypes scales seats adaptively without any adoption gate', () => {
    const archetypes = [
      { name: 'small_reversible' as const, plan: '# Tweak label\n\n## Implementation plan\nUpdate text in src/label.ts.\n\n## Review record\n', files: ['src/label.ts'], diff: '+const a = 1;\n', wantSeats: 1 },
      { name: 'standard' as const, plan: '# Cache layer\n\n## Implementation plan\nAdd LRU cache across 5 modules.\n\n## Review record\n', files: ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'], diff: Array(200).fill('+x').join('\n'), wantSeats: 2 },
      { name: 'large_narrow' as const, plan: '# Mechanical rename\n\n## Implementation plan\nPreserve existing behavior across 20 files.\n\n## Review record\n', files: Array.from({ length: 20 }, (_, i) => `f${i}.ts`), diff: Array(600).fill('+y').join('\n'), wantSeats: 2 },
      { name: 'high_risk_irreversible' as const, plan: '# Drop table\n\n## Implementation plan\nDROP TABLE sessions in db/drop.sql.\n\n## Review record\n', files: ['db/drop.sql'], diff: '+DROP TABLE sessions;\n', wantSeats: 3 },
    ];
    let adaptiveTotal = 0;
    const legacyFixedTotal = archetypes.length * 2;
    for (const a of archetypes) {
      const p = planCrossfire({ planText: a.plan, diffText: a.diff, changedFiles: a.files, mode: 'auto' });
      expect(p.size_risk, a.name).toBe(a.name);
      expect(p.planned_seats, a.name).toBe(a.wantSeats);
      adaptiveTotal += p.planned_seats;
    }
    expect(adaptiveTotal).toBe(8);
    expect(legacyFixedTotal).toBe(8);
  });

  test('CLI strict flag validation, = syntax, and zero-write classify / --classify-only', () => {
    const d = mk('s6-cli');
    const planFile = path.join(d, 'plan.md');
    fs.writeFileSync(planFile, SMALL_PLAN);

    const outBad = path.join(d, 'bad-flag');
    const rBad = autoplan(['next', '--out', outBad, '--plan', planFile, '--ambiton', 'narrow']);
    expect(rBad.status).toBe(2);
    expect(fs.existsSync(outBad)).toBe(false);

    const rBadCf = autoplan(['next', '--out', outBad, '--plan', planFile, '--crossfire=bogus']);
    expect(rBadCf.status).toBe(2);
    expect(fs.existsSync(outBad)).toBe(false);

    const outDry = path.join(d, 'dry-run');
    const rCls = autoplan(['classify', '--plan', planFile, '--ambition=ambitious', '--json']);
    expect(rCls.status, rCls.stderr).toBe(0);
    expect(JSON.parse(rCls.stdout).crossfire.ambition).toBe('ambitious');

    const rDry = autoplan(['next', '--out', outDry, '--plan', planFile, '--classify-only']);
    expect(rDry.status, rDry.stderr).toBe(0);
    expect(rDry.stdout).toContain('CROSSFIRE_PLAN:');
    expect(fs.existsSync(outDry)).toBe(false);
  }, 30_000);

  test('3-way concurrent submit serializes cleanly under bounded lock wait and closes phase', async () => {
    const d = mk('s6-concurrent');
    const planFile = path.join(d, 'plan.md');
    fs.writeFileSync(planFile, `# Auth update\n\n## Implementation plan\nUpdate auth/session.ts token parser.\n\n## Review record\n`);
    const out = path.join(d, 'run');
    expect(autoplan(['next', '--out', out, '--plan', planFile, '--no-ui', '--crossfire', '3']).status).toBe(0);

    const seats: Array<{ seat: 'native' | 'outside' | 'seat-2'; model: string }> = [
      { seat: 'native', model: 'anthropic/claude-opus-5-5' },
      { seat: 'outside', model: 'openai/gpt-5.4' },
      { seat: 'seat-2', model: 'google/gemini-4-neon' },
    ];
    for (const { seat } of seats) {
      const p = path.join(out, `ceo-${seat}-prompt.md`);
      fs.writeFileSync(resultOf(out, 'ceo', seat), makeReviewMd(promptInputSha(p), []));
    }

    const st = readRun(out);
    const results = await Promise.all(seats.map(({ seat, model }) => new Promise<{ status: number | null; stderr: string }>((resolve) => {
      const cp = spawn('bun', [
        AUTOPLAN, 'submit', '--out', out, '--phase', 'ceo', '--seat', seat,
        '--result', resultOf(out, 'ceo', seat), '--model', model,
        '--attempt', st.phases.ceo.seats[seat].attempt, '--runner', 'host-subagent',
      ], { cwd: ROOT, env: isoEnv() });
      let stderr = '';
      cp.stderr.on('data', c => { stderr += c; });
      cp.on('close', status => resolve({ status, stderr }));
    })));

    for (const res of results) expect(res.status, res.stderr).toBe(0);
    const after = readRun(out);
    expect(after.phases.ceo.closed_at).toBeTruthy();
    expect(after.phases.ceo.crossfire_coverage.status).toBe('full');
    expect(after.phases.ceo.crossfire_coverage.distinct_families.length).toBe(3);
  }, 30_000);

  test('3-seat crash/resume marks seat-2 execution_unknown; late submit binds; close --deferred settles seat-2; checkpoint reroot preserves seat-2', () => {
    const d = mk('s6-durable');
    const planFile = path.join(d, 'plan.md');
    fs.writeFileSync(planFile, `# Auth update\n\n## Implementation plan\nUpdate auth/session.ts.\n\n## Review record\n`);
    const out = path.join(d, 'run');
    expect(autoplan(['next', '--out', out, '--plan', planFile, '--no-ui', '--crossfire', '3']).status).toBe(0);

    for (const [seat, model] of [['native', 'anthropic/claude-opus-5-5'], ['outside', 'openai/gpt-5.4']] as const) {
      const p = path.join(out, `ceo-${seat}-prompt.md`);
      const rf = resultOf(out, 'ceo', seat);
      fs.writeFileSync(rf, makeReviewMd(promptInputSha(p), []));
      expect(autoplan(['submit', '--out', out, '--phase', 'ceo', '--seat', seat, '--result', rf, '--model', model, '--attempt', readRun(out).phases.ceo.seats[seat].attempt, '--runner', 'host-subagent']).status).toBe(0);
    }
    const res = autoplan(['resume', '--out', out]);
    expect(res.status, res.stderr).toBe(0);
    expect(readRun(out).phases.ceo.seats['seat-2'].attempts[0].state).toBe('execution_unknown');

    const p2 = path.join(out, 'ceo-seat-2-prompt.md');
    const rf2 = resultOf(out, 'ceo', 'seat-2');
    fs.writeFileSync(rf2, makeReviewMd(promptInputSha(p2), []));
    const late = autoplan(['submit', '--out', out, '--phase', 'ceo', '--seat', 'seat-2', '--result', rf2, '--model', 'google/gemini-4-neon', '--attempt', readRun(out).phases.ceo.seats['seat-2'].attempt, '--runner', 'host-subagent']);
    expect(late.status, late.stderr).toBe(0);
    expect(readRun(out).phases.ceo.closed_at).toBeTruthy();

    expect(autoplan(['next', '--out', out]).status).toBe(0);
    const def = autoplan(['close', '--out', out, '--phase', 'eng', '--deferred', 'timebox', '--by', 'agent:test']);
    expect(def.status, def.stderr).toBe(0);
    expect(readRun(out).status).toBe('gate_pending');
    expect(validate(out).status).toBe(0);

    const ckpt = path.join(d, 'ckpt');
    const pubCkpt = autoplan(['resume', '--out', out], { env: env({ GSTACK_AUTOPLAN_CHECKPOINT_DIR: ckpt }) });
    expect(pubCkpt.status, pubCkpt.stderr).toBe(0);
    const restored = path.join(d, 'restored');
    const rst = autoplan(['resume', '--out', restored, '--from', ckpt]);
    expect(rst.status, rst.stderr).toBe(0);
    expect(readRun(restored).phases.ceo.seats['seat-2'].attempts[0].prompt).toStartWith(restored);
    expect(validate(restored).status).toBe(0);
  }, 30_000);

  test('revise escalation: small_reversible plan revised to introduce DROP TABLE escalates to high_risk_irreversible and reopens', () => {
    const repo = initGitFixture('s6-revise', { 'src/copy.ts': 'export const a = 1;\n' }, { 'src/copy.ts': 'export const a = 2;\n' });
    const planFile = path.join(repo, 'plan.md');
    fs.writeFileSync(planFile, `# Update label copy\n\n## Implementation plan\nUpdate src/copy.ts label.\n\n## Review record\n`);
    const out = path.join(mk('s6-rev-run'), 'run');
    expect(autoplan(['next', '--out', out, '--plan', planFile, '--no-ui', '--kind', 'feature', '--base', 'main'], { cwd: repo }).status).toBe(0);
    expect(readRun(out).crossfire.size_risk).toBe('small_reversible');

    const p = path.join(out, 'eng-native-prompt.md');
    const rf = resultOf(out, 'eng', 'native');
    fs.writeFileSync(rf, makeReviewMd(promptInputSha(p), [{ id: 'F1', severity: 'Medium', title: 'Clarify copy fallback', file: 'src/copy.ts', line: 1, fix: 'document default', changes: 'scope', user_challenge: true }], promptDraftSha(p)));
    expect(autoplan(['submit', '--out', out, '--phase', 'eng', '--seat', 'native', '--result', rf, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(out).phases.eng.native.attempt, '--runner', 'host-subagent']).status).toBe(0);

    const g = JSON.parse(fs.readFileSync(path.join(out, 'gate.json'), 'utf8'));
    const item = g.items.find((i: any) => i.id !== 'p1');
    expect(item).toBeDefined();
    expect(autoplan(['answer', '--out', out, '--gate-rev', '1', '--reply', `${item.id}b p1b`, '--by', 'human']).status).toBe(0);

    const planV2 = path.join(repo, 'plan-v2.md');
    fs.writeFileSync(planV2, `# Update label copy\n\n## Implementation plan\nUpdate src/copy.ts and run DROP TABLE legacy_labels.\n\n## Review record\n`);
    const rev = autoplan(['revise', '--out', out, '--plan', planV2, '--incorporates', `${readRun(out).run}-${item.id}`], { cwd: repo });
    expect(rev.status, rev.stderr).toBe(0);
    expect(rev.stdout).toContain('CROSSFIRE_ESCALATED:');
    const after = readRun(out);
    expect(after.crossfire.size_risk).toBe('high_risk_irreversible');
    expect(after.crossfire.planned_seats).toBe(3);
    expect(after.max_rounds).toBeNull();
    expect(after.status).toBe('running');
  }, 30_000);

  test('export --public redacts owner words in crossfire run and validates cleanly', () => {
    const d = mk('s6-export');
    const planFile = path.join(d, 'plan.md');
    fs.writeFileSync(planFile, SMALL_PLAN);
    const out = path.join(d, 'run');
    expect(autoplan(['next', '--out', out, '--plan', planFile, '--no-ui', '--crossfire', '2']).status).toBe(0);
    runPhase(out, 'ceo');
    runPhase(out, 'eng');
    expect(autoplan(['answer', '--out', out, '--gate-rev', '1', '--reply', recCarrying(out), '--owner-reply', 'ship the retry worker right now please', '--by', 'agent:test']).status).toBe(0);
    const pub = path.join(d, 'public');
    const exp = autoplan(['export', '--out', out, '--public', pub]);
    expect(exp.status, exp.stderr).toBe(0);
    const val = spawnSync('bun', [ARTIFACT, 'validate', '--public', pub, '--private', path.join(out, 'run.json')], { cwd: ROOT, env: isoEnv(), encoding: 'utf8', timeout: 60_000 });
    expect(val.status, val.stderr).toBe(0);
  }, 30_000);

  test('verifyFindingEvidence strictly verifies in-repo file/line quotes and rejects unverified self-claims, escapes, and quote-less files', () => {
    const repo = mk('s6-verify-ev');
    const outside = mk('s6-verify-outside');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'billing.ts'), [
      'export function charge(amount: number) {',
      '  return stripe.charges.create({ amount });',
      '}',
    ].join('\n'));
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret-outside-token-value\n');
    try { fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(repo, 'src', 'escape.txt')); } catch {}

    const baseRow = { schema_version: 1 as const, run: 'r1', phase: 'eng' as const, id: 'f1', voice: 'outside' as const, model: 'openai/gpt-5.4', severity: 'High' as const, title: 'Missing idempotency', disposition: 'open' as const };
    expect(verifyFindingEvidence({ ...baseRow, evidence: { kind: 'file_line', ref: 'src/billing.ts:2', quote: 'stripe.charges.create({ amount })' } }, repo)).toBe(true);
    expect(verifyFindingEvidence({ ...baseRow, evidence: { kind: 'file_line', ref: 'src/billing.ts:2', quote: 'nonexistentCodeLine()' } }, repo)).toBe(false);
    expect(verifyFindingEvidence({ ...baseRow, file: 'src/billing.ts', line: 2 }, repo)).toBe(false);
    expect(verifyFindingEvidence({ ...baseRow, evidence: { kind: 'file_line', ref: 'src/billing.ts:2' } }, repo)).toBe(false);
    expect(verifyFindingEvidence({ ...baseRow, evidence: { kind: 'file_line', ref: 'src/billing.ts:2', quote: 'return' } }, repo)).toBe(false);
    expect(verifyFindingEvidence({ ...baseRow, evidence: { kind: 'command', ref: 'bun test', quote: '1 failed: crash' } }, repo)).toBe(false);
    expect(verifyFindingEvidence({ ...baseRow, evidence: { kind: 'test', ref: 'test/a.test.ts', quote: 'expected true' } }, repo)).toBe(false);
    expect(verifyFindingEvidence({ ...baseRow, evidence: { kind: 'file_line', ref: '../s6-verify-outside/secret.txt:1', quote: 'secret-outside-token-value' } }, repo)).toBe(false);
    expect(verifyFindingEvidence({ ...baseRow, evidence: { kind: 'file_line', ref: 'src/escape.txt:1', quote: 'secret-outside-token-value' } }, repo)).toBe(false);
    expect(verifyFindingEvidence({ ...baseRow, evidence: { kind: 'file_line', ref: 'src/billing.ts:2:10', quote: 'stripe.charges.create({ amount })' } }, repo)).toBe(true);
    expect(verifyFindingEvidence({ ...baseRow, evidence: { kind: 'file_line', ref: 'src/billing.ts:2-3', quote: 'stripe.charges.create({ amount })' } }, repo)).toBe(true);
    fs.writeFileSync(path.join(repo, '.env'), 'API_SECRET=super-secret-value-123\n');
    expect(verifyFindingEvidence({ ...baseRow, evidence: { kind: 'file_line', ref: '.env:1', quote: 'API_SECRET=super-secret-value-123' } }, repo)).toBe(false);
    expect(verifyFindingEvidence({ ...baseRow, evidence: { kind: 'file_line', ref: 'src/billing.ts:999', quote: 'stripe.charges.create({ amount })' } }, repo)).toBe(false);
    expect(verifyFindingEvidence({ ...baseRow, evidence: { kind: 'none', verified: true } }, repo)).toBe(false);
  });

  test('high-risk coverage gate: option a proceeds (complete), option b holds and reopens degraded phase', () => {
    const d = mk('s6-cov-gate');
    const planFile = path.join(d, 'plan.md');
    fs.writeFileSync(planFile, '# Drop table\n\n## Implementation plan\nRun DROP TABLE legacy_sessions in db/drop.sql.\n\n## Review record\n');

    // Path A: hold approval (uc1b p1a) -> reopens degraded phase, never completes
    const outHold = path.join(d, 'hold');
    expect(autoplan(['next', '--out', outHold, '--plan', planFile, '--no-ui', '--kind', 'feature'], { env: isoEnv() }).status).toBe(0);
    const pHold = path.join(outHold, 'eng-native-prompt.md');
    const rfHold = resultOf(outHold, 'eng', 'native');
    fs.writeFileSync(rfHold, makeReviewMd(promptInputSha(pHold), [], promptDraftSha(pHold)));
    expect(autoplan(['submit', '--out', outHold, '--phase', 'eng', '--seat', 'native', '--result', rfHold, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(outHold).phases.eng.native.attempt, '--runner', 'host-subagent'], { env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', outHold, '--phase', 'eng', '--seat', 'outside', '--unavailable', 'provider down'], { env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', outHold, '--phase', 'eng', '--seat', 'seat-2', '--unavailable', 'quota exceeded'], { env: isoEnv() }).status).toBe(0);
    const gHold = JSON.parse(fs.readFileSync(path.join(outHold, 'gate.json'), 'utf8'));
    const covItem = gHold.items.find((i: any) => i.item_class === 'coverage');
    expect(covItem).toBeDefined();
    const ansHold = autoplan(['answer', '--out', outHold, '--gate-rev', '1', '--reply', `${covItem.id}b p1a`, '--by', 'human'], { env: isoEnv() });
    expect(ansHold.status, ansHold.stderr).toBe(0);
    expect(ansHold.stdout).toContain('reason=coverage_hold');
    expect(readRun(outHold).status).toBe('running');

    // Path B: proceed acknowledging degraded coverage (uc1a p1a) -> complete
    const outGo = path.join(d, 'proceed');
    expect(autoplan(['next', '--out', outGo, '--plan', planFile, '--no-ui', '--kind', 'feature'], { env: isoEnv() }).status).toBe(0);
    const pGo = path.join(outGo, 'eng-native-prompt.md');
    const rfGo = resultOf(outGo, 'eng', 'native');
    fs.writeFileSync(rfGo, makeReviewMd(promptInputSha(pGo), [], promptDraftSha(pGo)));
    expect(autoplan(['submit', '--out', outGo, '--phase', 'eng', '--seat', 'native', '--result', rfGo, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(outGo).phases.eng.native.attempt, '--runner', 'host-subagent'], { env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', outGo, '--phase', 'eng', '--seat', 'outside', '--unavailable', 'provider down'], { env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', outGo, '--phase', 'eng', '--seat', 'seat-2', '--unavailable', 'quota exceeded'], { env: isoEnv() }).status).toBe(0);
    const gGo = JSON.parse(fs.readFileSync(path.join(outGo, 'gate.json'), 'utf8'));
    const covGo = gGo.items.find((i: any) => i.item_class === 'coverage');
    const ansGo = autoplan(['answer', '--out', outGo, '--gate-rev', '1', '--reply', `${covGo.id}a p1a`, '--by', 'human'], { env: isoEnv() });
    expect(ansGo.status, ansGo.stderr).toBe(0);
    const stGo = readRun(outGo);
    expect(stGo.status).toBe('complete');
    expect(stGo.round_grants).toBeUndefined();
    expect(stGo.phases.eng.closed_at).toBeTruthy();
    const decGo = fs.readFileSync(path.join(outGo, 'decisions.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(decGo.find((r: any) => r.label?.toLowerCase() === covGo.id)).toMatchObject({ chosen: 'a', status: 'approved' });
  }, 30_000);

  test('negation hardening: earlier negated mention never masks later affirmative risk, operational without triggers risk, and removed diff lines are scanned', () => {
    const multi = classifySizeRisk({ planText: 'Does not touch billing UI. Later calls stripe.charges.create({ amount }).' });
    expect(multi.size_risk).toBe('high_risk_irreversible');

    const opWithout1 = classifySizeRisk({ planText: 'Without downtime, run DROP TABLE legacy_orders.' });
    expect(opWithout1.size_risk).toBe('high_risk_irreversible');

    const opWithout2 = classifySizeRisk({ planText: 'Allow health endpoints without auth check bypass.' });
    expect(opWithout2.size_risk).toBe('high_risk_irreversible');

    const conjBilling = classifySizeRisk({ planText: "Don't touch auth and add billing retry logic." });
    expect(conjBilling.size_risk).toBe('high_risk_irreversible');

    const omitAuth = classifySizeRisk({ planText: 'Add new endpoint; has no authentication check and no encryption.' });
    expect(omitAuth.size_risk).toBe('high_risk_irreversible');

    const noVerify = classifySizeRisk({ planText: 'Endpoint does not require auth middleware and does not run verifyToken.' });
    expect(noVerify.size_risk).toBe('high_risk_irreversible');

    const commaPrefix = classifySizeRisk({ planText: 'Does not touch README.md, modifies src/auth/session.ts and runs DROP TABLE legacy_tokens.' });
    expect(commaPrefix.size_risk).toBe('high_risk_irreversible');

    const removedAuth = classifySizeRisk({
      planText: '# Tiny cleanup\n\n## Implementation plan\nRemove dead lines in src/router.ts.\n',
      diffText: '--- a/src/router.ts\n+++ b/src/router.ts\n@@ -1,3 +1,2 @@\n-if (!verifyToken(req)) return 401;\n return handle(req);\n',
      changedFiles: ['src/router.ts'],
    });
    expect(removedAuth.size_risk).toBe('high_risk_irreversible');
  });

  test('--no-outside persists on small plan even after revise escalates to high_risk_irreversible', () => {
    const pSmall = planCrossfire({ planText: '# Copy tweak\n\n## Implementation plan\nEdit label in src/copy.ts.\n', mode: 'auto', outsideEnabled: false });
    expect(pSmall.disabled_reason).toBe('no_outside');

    const repo = initGitFixture('s6-no-outside-persist', { 'src/copy.ts': 'export const a = 1;\n' }, { 'src/copy.ts': 'export const a = 2;\n' });
    const planFile = path.join(repo, 'plan.md');
    fs.writeFileSync(planFile, '# Copy tweak\n\n## Implementation plan\nEdit label in src/copy.ts.\n\n## Review record\n');
    const out = path.join(mk('s6-no-outside-run'), 'run');
    expect(autoplan(['next', '--out', out, '--plan', planFile, '--no-ui', '--kind', 'feature', '--base', 'main', '--no-outside'], { cwd: repo, env: isoEnv() }).status).toBe(0);
    expect(readRun(out).crossfire.size_risk).toBe('small_reversible');
    expect(readRun(out).crossfire.disabled_reason).toBe('no_outside');

    const p = path.join(out, 'eng-native-prompt.md');
    const rf = resultOf(out, 'eng', 'native');
    fs.writeFileSync(rf, makeReviewMd(promptInputSha(p), [{ id: 'F1', severity: 'High', title: 'Update label fallback', file: 'src/copy.ts', line: 1, fix: 'clarify default label' }], promptDraftSha(p)));
    expect(autoplan(['submit', '--out', out, '--phase', 'eng', '--seat', 'native', '--result', rf, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(out).phases.eng.native.attempt, '--runner', 'host-subagent'], { cwd: repo, env: isoEnv() }).status).toBe(0);
    const g = JSON.parse(fs.readFileSync(path.join(out, 'gate.json'), 'utf8'));
    const item = g.items.find((i: any) => i.item_class === 'finding');
    expect(autoplan(['answer', '--out', out, '--gate-rev', '1', '--reply', `${item.id}a p1b`, '--by', 'human'], { cwd: repo, env: isoEnv() }).status).toBe(0);

    const planV2 = path.join(repo, 'plan-v2.md');
    fs.writeFileSync(planV2, '# Copy tweak\n\n## Implementation plan\nRun DROP TABLE legacy_labels.\n\n## Review record\n');
    const rev = autoplan(['revise', '--out', out, '--plan', planV2, '--incorporates', `${readRun(out).run}-${item.id}`], { cwd: repo, env: isoEnv() });
    expect(rev.status, rev.stderr).toBe(0);
    const after = readRun(out);
    expect(after.crossfire.size_risk).toBe('high_risk_irreversible');
    expect(after.crossfire.planned_seats).toBe(1);
    expect(after.crossfire.disabled_reason).toBe('no_outside');
    expect(after.outside_enabled).toBe(false);
  }, 30_000);

  test('already-high-risk lean run does NOT quiet-apply accepted High fixes on revise', () => {
    const d = mk('s6-hr-no-quiet');
    const planFile = path.join(d, 'plan.md');
    fs.writeFileSync(planFile, '# Billing fix\n\n## Implementation plan\nCall stripe.charges.create in src/billing.ts.\n\n## Review record\n');
    const out = path.join(d, 'run');
    expect(autoplan(['next', '--out', out, '--plan', planFile, '--no-ui', '--kind', 'feature'], { env: isoEnv() }).status).toBe(0);
    const p = path.join(out, 'eng-native-prompt.md');
    const rf = resultOf(out, 'eng', 'native');
    fs.writeFileSync(rf, makeReviewMd(promptInputSha(p), [{ id: 'F1', severity: 'High', title: 'Add idempotency key', file: 'src/billing.ts', line: 1, fix: 'pass idempotencyKey' }], promptDraftSha(p)));
    expect(autoplan(['submit', '--out', out, '--phase', 'eng', '--seat', 'native', '--result', rf, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(out).phases.eng.native.attempt, '--runner', 'host-subagent'], { env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', out, '--phase', 'eng', '--seat', 'outside', '--unavailable', 'down'], { env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', out, '--phase', 'eng', '--seat', 'seat-2', '--unavailable', 'down'], { env: isoEnv() }).status).toBe(0);

    const g = JSON.parse(fs.readFileSync(path.join(out, 'gate.json'), 'utf8'));
    const fItem = g.items.find((i: any) => i.item_class === 'finding');
    const covItem = g.items.find((i: any) => i.item_class === 'coverage');
    expect(autoplan(['answer', '--out', out, '--gate-rev', '1', '--reply', `${fItem.id}a ${covItem.id}a p1b`, '--by', 'human'], { env: isoEnv() }).status).toBe(0);

    const planV2 = path.join(d, 'plan-v2.md');
    fs.writeFileSync(planV2, '# Billing fix\n\n## Implementation plan\nCall stripe.charges.create with idempotencyKey in src/billing.ts.\n\n## Review record\n');
    const rev = autoplan(['revise', '--out', out, '--plan', planV2, '--incorporates', `${readRun(out).run}-${fItem.id}`], { env: isoEnv() });
    expect(rev.status, rev.stderr).toBe(0);
    expect(rev.stdout).not.toContain('without re-review');
    expect(readRun(out).status).toBe('running');
  }, 30_000);

  test('verified evidence winner controls disagree gate recommendation and normalizeArgs preserves = inside --owner-reply', () => {
    const repo = mk('s6-ev-gate');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'billing.ts'), 'export function pay(amount: number) {\n  return stripe.charges.create({ amount });\n}\n');
    const planFile = path.join(repo, 'plan.md');
    fs.writeFileSync(planFile, '# Billing fix\n\n## Implementation plan\nUpdate src/billing.ts retry loop.\n\n## Review record\n');
    const out = path.join(repo, 'run');
    expect(autoplan(['next', '--out', out, '--plan', planFile, '--no-ui', '--kind', 'feature', '--crossfire', '2'], { cwd: repo, env: isoEnv() }).status).toBe(0);

    const pN = path.join(out, 'eng-native-prompt.md');
    const pO = path.join(out, 'eng-outside-prompt.md');
    const rN = resultOf(out, 'eng', 'native');
    const rO = resultOf(out, 'eng', 'outside');
    fs.writeFileSync(rN, makeReviewMd(promptInputSha(pN), [{ id: 'N1', severity: 'Low', title: 'Stripe charge retry missing idempotency key', file: 'src/billing.ts', line: 2, fix: 'keep current retry' }], promptDraftSha(pN)));
    fs.writeFileSync(rO, makeReviewMd(promptInputSha(pO), [{
      id: 'O1', severity: 'High', title: 'Stripe charge retry missing idempotency key', file: 'src/billing.ts', line: 2, fix: 'pass idempotencyKey',
      evidence: { kind: 'file_line', ref: 'src/billing.ts:2', quote: 'stripe.charges.create({ amount })' },
    }], promptDraftSha(pO)));
    expect(autoplan(['submit', '--out', out, '--phase', 'eng', '--seat', 'native', '--result', rN, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(out).phases.eng.native.attempt, '--runner', 'host-subagent'], { cwd: repo, env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', out, '--phase', 'eng', '--seat', 'outside', '--result', rO, '--model', 'openai/gpt-5.4', '--attempt', readRun(out).phases.eng.outside.attempt, '--runner', 'host-subagent'], { cwd: repo, env: isoEnv() }).status).toBe(0);

    const g = JSON.parse(fs.readFileSync(path.join(out, 'gate.json'), 'utf8'));
    const dis = g.items.find((i: any) => i.item_class === 'disagree');
    expect(dis).toBeDefined();
    expect(dis.recommended).toBe('b');
    expect(dis.recommended_basis).toContain('verified evidence');

    // Also verify normalizeArgs does NOT split --flag=val inside --owner-reply value
    const ans = autoplan([
      'answer', '--out', out, '--gate-rev', '1',
      '--reply', `${dis.id}a p1a`,
      '--owner-reply', '--ambition=narrow looks fine, keep native',
      '--by', 'agent:test',
    ], { cwd: repo, env: isoEnv() });
    expect(ans.status, ans.stderr).toBe(0);
  }, 30_000);

  test('parallel doRun binds and settles completed peer seats even when native fails', async () => {
    const srv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const m = /INPUT:\s*([a-z]+)\s+([0-9a-f]{64})/.exec(raw);
        const dm = /the line after INPUT is exactly: DRAFT:\s*([0-9a-f]{64}|none)/.exec(raw);
        const receipt = (m ? `INPUT: ${m[1]} ${m[2]}` : 'INPUT: eng ' + '0'.repeat(64)) + (dm ? `\nDRAFT: ${dm[1]}` : '');
        if (req.url?.includes('/messages')) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'native upstream 500' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          model: 'gpt-5.4',
          choices: [{ finish_reason: 'stop', message: { content: `${receipt}\n\n\`\`\`gstack-findings\n\`\`\`\n` } }],
          usage: { prompt_tokens: 100, completion_tokens: 20 },
        }));
      });
    });
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', () => resolve()));
    const baseUrl = `http://127.0.0.1:${(srv.address() as any).port}`;

    try {
      const d = mk('s6-parallel-native-fail');
      const planFile = path.join(d, 'plan.md');
      fs.writeFileSync(planFile, '# Cache layer\n\n## Implementation plan\nAdd cache across a.ts, b.ts, c.ts, d.ts, e.ts.\n\n## Review record\n');
      const out = path.join(d, 'run');
      const r = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
        const cp = spawn('bun', [
          AUTOPLAN, 'run', '--out', out, '--plan', planFile, '--no-ui', '--kind', 'feature', '--crossfire', '2',
          '--native-runner', 'api', '--runner', 'api',
          '--native-model', 'anthropic/claude-opus-5-5',
          '--outside-model', 'openai/gpt-5.4',
        ], {
          cwd: d,
          env: isoEnv({
            ANTHROPIC_API_KEY: 'fake-ant',
            ANTHROPIC_BASE_URL: baseUrl,
            OPENAI_API_KEY: 'fake-oa',
            OPENAI_BASE_URL: baseUrl,
          }),
        });
        let stdout = '', stderr = '';
        cp.stdout.on('data', c => { stdout += c; });
        cp.stderr.on('data', c => { stderr += c; });
        cp.on('close', status => resolve({ status, stdout, stderr }));
      });
      expect(r.status).not.toBe(0);
      const st = readRun(out);
      expect(st.status).toBe('interrupted');
      expect(st.phases.eng.outside.status).toBe('completed');
    } finally {
      srv.close();
    }
  }, 30_000);

  test('coverage state machine: partial_pending, agent_words_refused, and multi-phase max_rounds=1 round_grants + eng reopen', () => {
    const d = mk('s6-cov-sm');
    const planFile = path.join(d, 'plan.md');
    fs.writeFileSync(planFile, '# Drop table\n\n## Implementation plan\nRun DROP TABLE legacy_sessions in db/drop.sql.\n\n## Review record\n');
    const out = path.join(d, 'run');
    expect(autoplan(['next', '--out', out, '--plan', planFile, '--no-ui', '--full', '--max-rounds', '1'], { env: isoEnv() }).status).toBe(0);

    // Phase 1 (ceo): degraded (1/3)
    const pCeo = path.join(out, 'ceo-native-prompt.md');
    const rCeo = resultOf(out, 'ceo', 'native');
    fs.writeFileSync(rCeo, makeReviewMd(promptInputSha(pCeo), []));
    expect(autoplan(['submit', '--out', out, '--phase', 'ceo', '--seat', 'native', '--result', rCeo, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(out).phases.ceo.native.attempt, '--runner', 'host-subagent'], { env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', out, '--phase', 'ceo', '--seat', 'outside', '--unavailable', 'down'], { env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', out, '--phase', 'ceo', '--seat', 'seat-2', '--unavailable', 'down'], { env: isoEnv() }).status).toBe(0);

    // Phase 2 (eng): full (3/3)
    expect(autoplan(['next', '--out', out], { env: isoEnv() }).status).toBe(0);
    for (const [seat, model] of [['native', 'anthropic/claude-opus-5-5'], ['outside', 'openai/gpt-5.4'], ['seat-2', 'google/gemini-4-neon']] as const) {
      const p = path.join(out, `eng-${seat}-prompt.md`);
      const rf = resultOf(out, 'eng', seat);
      fs.writeFileSync(rf, makeReviewMd(promptInputSha(p), []));
      expect(autoplan(['submit', '--out', out, '--phase', 'eng', '--seat', seat, '--result', rf, '--model', model, '--attempt', readRun(out).phases.eng.seats[seat].attempt, '--runner', 'host-subagent'], { env: isoEnv() }).status).toBe(0);
    }

    const g = JSON.parse(fs.readFileSync(path.join(out, 'gate.json'), 'utf8'));
    const cov = g.items.find((i: any) => i.item_class === 'coverage');
    expect(cov).toBeDefined();

    // Cell 1: agent_words_refused -> OWNER_REPLY_REQUIRED naming cross-family coverage approval
    const beforeDec = fs.readFileSync(path.join(out, 'decisions.jsonl'), 'utf8');
    const agRef = autoplan(['answer', '--out', out, '--gate-rev', '1', '--reply', `${cov.id}a p1a`, '--by', 'agent:test', '--owner-reply', 'proceed', '--words-by', 'agent:test'], { env: isoEnv() });
    expect(agRef.status).toBe(3);
    expect(agRef.stderr).toContain('OWNER_REPLY_REQUIRED');
    expect(agRef.stderr).toContain('cross-family coverage approval');
    expect(fs.readFileSync(path.join(out, 'decisions.jsonl'), 'utf8')).toBe(beforeDec);
    expect(readRun(out).status).toBe('gate_pending');

    // Cell 2: partial_pending -> p1a alone keeps coverage pending; then two-step <uc>b then p1a reopens ceo + eng with round_grants
    const part1 = autoplan(['answer', '--out', out, '--gate-rev', '1', '--reply', 'p1a', '--by', 'human'], { env: isoEnv() });
    expect(part1.status, part1.stderr).toBe(0);
    expect(readRun(out).status).toBe('gate_pending');
    const decPart1 = fs.readFileSync(path.join(out, 'decisions.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(decPart1.find((r: any) => r.label?.toLowerCase() === cov.id.toLowerCase()).status).toBe('pending');

    const part2 = autoplan(['answer', '--out', out, '--gate-rev', '1', '--reply', `${cov.id}b`, '--by', 'human'], { env: isoEnv() });
    expect(part2.status, part2.stderr).toBe(0);
    const decPart2 = fs.readFileSync(path.join(out, 'decisions.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(decPart2.find((r: any) => r.label?.toLowerCase() === cov.id.toLowerCase()).chosen).toBe('b');

    const held = readRun(out);
    expect(held.status).toBe('running');
    expect(held.round_grants?.ceo).toBe(1);
    expect(held.round_grants?.eng).toBe(1);
    expect(held.phases.ceo.closed_at).toBeUndefined();
    expect(held.phases.eng.closed_at).toBeUndefined();

    // Next step after coverage_hold dispatches fresh attempts instead of auto-deferring at round cap!
    const nextAfterHold = autoplan(['next', '--out', out], { env: isoEnv() });
    expect(nextAfterHold.status, nextAfterHold.stderr).toBe(0);
    expect(nextAfterHold.stdout).toContain('ATTEMPT:');
    expect(readRun(out).status).toBe('awaiting_result');
  }, 30_000);

  test('3-seat disagree preserves seat-2 verified Critical winner, 3-seat challenges & tasks deduplicate cleanly, and unset seat-2 releases spend reservation', () => {
    const repo = mk('s6-3seat-gate');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'auth.ts'), 'export function check(req: any) {\n  return req.headers["x-admin"] === "1";\n}\n');
    const planFile = path.join(repo, 'plan.md');
    fs.writeFileSync(planFile, '# Auth header check\n\n## Implementation plan\nUpdate src/auth.ts header parsing.\n\n## Review record\n');
    const out = path.join(repo, 'run');
    expect(autoplan(['next', '--out', out, '--plan', planFile, '--no-ui', '--kind', 'feature', '--crossfire', '3'], { cwd: repo, env: isoEnv() }).status).toBe(0);

    const pN = path.join(out, 'eng-native-prompt.md');
    const pO = path.join(out, 'eng-outside-prompt.md');
    const pS = path.join(out, 'eng-seat-2-prompt.md');
    const rN = resultOf(out, 'eng', 'native');
    const rO = resultOf(out, 'eng', 'outside');
    const rS = resultOf(out, 'eng', 'seat-2');

    // 1. Disagree cluster where seat-2 has verified Critical evidence
    // 2. 3-seat identical user_challenge (must produce 1 uc item, 0 duplicate challenge1)
    // 3. 3-seat confirmed High finding (must produce 1 task with all 3 finding IDs)
    fs.writeFileSync(rN, makeReviewMd(promptInputSha(pN), [
      { id: 'N1', severity: 'Low', title: 'Spoofable x-admin header check in auth', file: 'src/auth.ts', line: 2, fix: 'keep header check' },
      { id: 'N2', severity: 'Medium', title: 'Move header parsing to gateway', file: 'src/auth.ts', line: 1, fix: 'parse at gateway', user_challenge: true, changes: 'direction' },
      { id: 'N3', severity: 'High', title: 'Missing constant-time compare for token', file: 'src/auth.ts', line: 2, fix: 'use timingSafeEqual' },
    ], promptDraftSha(pN)));
    fs.writeFileSync(rO, makeReviewMd(promptInputSha(pO), [
      { id: 'O1', severity: 'High', title: 'Spoofable x-admin header check in auth', file: 'src/auth.ts', line: 2, fix: 'drop header check' },
      { id: 'O2', severity: 'Medium', title: 'Move header parsing to gateway', file: 'src/auth.ts', line: 1, fix: 'parse at gateway', user_challenge: true, changes: 'direction' },
      { id: 'O3', severity: 'High', title: 'Missing constant-time compare for token', file: 'src/auth.ts', line: 2, fix: 'use timingSafeEqual' },
    ], promptDraftSha(pO)));
    fs.writeFileSync(rS, makeReviewMd(promptInputSha(pS), [
      { id: 'S1', severity: 'Critical', title: 'Spoofable x-admin header check in auth', file: 'src/auth.ts', line: 2, fix: 'verify signed JWT instead of x-admin header', evidence: { kind: 'file_line', ref: 'src/auth.ts:2:10', quote: 'req.headers["x-admin"] === "1"' } },
      { id: 'S2', severity: 'Medium', title: 'Move header parsing to gateway', file: 'src/auth.ts', line: 1, fix: 'parse at gateway', user_challenge: true, changes: 'direction' },
      { id: 'S3', severity: 'High', title: 'Missing constant-time compare for token', file: 'src/auth.ts', line: 2, fix: 'use timingSafeEqual' },
    ], promptDraftSha(pS)));

    expect(autoplan(['submit', '--out', out, '--phase', 'eng', '--seat', 'native', '--result', rN, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(out).phases.eng.native.attempt, '--runner', 'host-subagent'], { cwd: repo, env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', out, '--phase', 'eng', '--seat', 'outside', '--result', rO, '--model', 'openai/gpt-5.4', '--attempt', readRun(out).phases.eng.outside.attempt, '--runner', 'host-subagent'], { cwd: repo, env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', out, '--phase', 'eng', '--seat', 'seat-2', '--result', rS, '--model', 'google/gemini-4-neon', '--attempt', readRun(out).phases.eng.seats['seat-2'].attempt, '--runner', 'host-subagent'], { cwd: repo, env: isoEnv() }).status).toBe(0);

    const g = JSON.parse(fs.readFileSync(path.join(out, 'gate.json'), 'utf8'));
    const dis = g.items.find((i: any) => i.item_class === 'disagree');
    expect(dis).toBeDefined();
    expect(dis.recommended).toBe('c');
    expect(dis.recommended_basis).toContain('verified evidence');
    expect(dis.options.find((o: any) => o.key === 'c')?.changes_plan).toBe(true);
    expect(g.items.find((i: any) => i.id === 'p1')?.recommended).toBe('b');

    // 3-seat challenge deduplication: 1 challenge2 uc item, 0 duplicate challenge1 items
    expect(g.items.filter((i: any) => i.item_class === 'challenge2').length).toBe(1);
    expect(g.items.filter((i: any) => i.item_class === 'challenge1').length).toBe(0);

    // 3-seat confirmed High finding deduplicates into ONE task containing all 3 finding IDs
    const tasks = fs.readFileSync(path.join(out, 'tasks.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const timingTasks = tasks.filter((t: any) => t.title.includes('constant-time'));
    expect(timingTasks.length).toBe(1);
    expect(timingTasks[0].findings.length).toBe(3);

    // Unsent roster_capped seat-2 releases spend reservation (unknown_usd === 0)
    const outCap = path.join(repo, 'run-cap');
    expect(autoplan(['next', '--out', outCap, '--plan', planFile, '--no-ui', '--full', '--crossfire', '3', '--spend-cap', '15', '--estimate-usd', '5'], { cwd: repo, env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', outCap, '--phase', 'ceo', '--seat', 'seat-2', '--unavailable', 'roster_capped: no 3rd model configured'], { cwd: repo, env: isoEnv() }).status).toBe(0);
    const spend = JSON.parse(fs.readFileSync(path.join(outCap, 'spend.json'), 'utf8'));
    expect(spend.settled.filter((s: any) => s.usd === 'unknown').length).toBe(0);
  }, 30_000);

  test('coverage x reject (p1e) marks run incomplete without granting rounds or reopening; coverage x hold recovers after transient GSTACK_OFFLINE', () => {
    // 1. coverage x reject (p1e)
    const d1 = mk('s6-cov-reject');
    const plan1 = path.join(d1, 'plan.md');
    fs.writeFileSync(plan1, '# Drop table\n\n## Implementation plan\nRun DROP TABLE legacy_sessions in db/drop.sql.\n\n## Review record\n');
    const out1 = path.join(d1, 'run');
    expect(autoplan(['next', '--out', out1, '--plan', plan1, '--no-ui', '--kind', 'feature', '--crossfire', 'auto'], { env: isoEnv() }).status).toBe(0);
    const pN1 = path.join(out1, 'eng-native-prompt.md');
    const rN1 = resultOf(out1, 'eng', 'native');
    fs.writeFileSync(rN1, makeReviewMd(promptInputSha(pN1), [], promptDraftSha(pN1)));
    expect(autoplan(['submit', '--out', out1, '--phase', 'eng', '--seat', 'native', '--result', rN1, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(out1).phases.eng.native.attempt, '--runner', 'host-subagent'], { env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', out1, '--phase', 'eng', '--seat', 'outside', '--unavailable', 'provider down'], { env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', out1, '--phase', 'eng', '--seat', 'seat-2', '--unavailable', 'provider down'], { env: isoEnv() }).status).toBe(0);
    const g1 = JSON.parse(fs.readFileSync(path.join(out1, 'gate.json'), 'utf8'));
    const cov1 = g1.items.find((i: any) => i.item_class === 'coverage');
    expect(cov1).toBeDefined();
    expect(autoplan(['answer', '--out', out1, '--gate-rev', '1', '--by', 'human', '--reply', `${cov1.id}b p1e`], { env: isoEnv() }).status).toBe(0);
    const st1 = readRun(out1);
    expect(st1.status).toBe('incomplete');
    expect(st1.round_grants).toBeUndefined();
    expect(st1.phases.eng.closed_at).toBeTruthy();

    // 2. coverage x hold recovers after transient GSTACK_OFFLINE=1 -> back online dispatches all 3 seats
    const d2 = mk('s6-cov-offline-recover');
    const plan2 = path.join(d2, 'plan.md');
    fs.writeFileSync(plan2, '# Billing fix\n\n## Implementation plan\nUpdate Stripe billing webhook in src/billing.ts.\n\n## Review record\n');
    const out2 = path.join(d2, 'run');
    expect(autoplan(['next', '--out', out2, '--plan', plan2, '--no-ui', '--kind', 'feature', '--crossfire', 'auto'], { env: isoEnv({ GSTACK_OFFLINE: '1' }) }).status).toBe(0);
    const pN2 = path.join(out2, 'eng-native-prompt.md');
    const rN2 = resultOf(out2, 'eng', 'native');
    fs.writeFileSync(rN2, makeReviewMd(promptInputSha(pN2), [], promptDraftSha(pN2)));
    expect(autoplan(['submit', '--out', out2, '--phase', 'eng', '--seat', 'native', '--result', rN2, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(out2).phases.eng.native.attempt, '--runner', 'host-subagent'], { env: isoEnv({ GSTACK_OFFLINE: '1' }) }).status).toBe(0);
    const g2 = JSON.parse(fs.readFileSync(path.join(out2, 'gate.json'), 'utf8'));
    const cov2 = g2.items.find((i: any) => i.item_class === 'coverage');
    expect(cov2).toBeDefined();
    expect(autoplan(['answer', '--out', out2, '--gate-rev', '1', '--by', 'human', '--reply', `${cov2.id}b p1a`], { env: isoEnv() }).status).toBe(0);
    expect(autoplan(['next', '--out', out2], { env: isoEnv() }).status).toBe(0);
    const st2 = readRun(out2);
    expect(st2.crossfire.planned_seats).toBe(3);
    expect(st2.crossfire.disabled_reason).toBeUndefined();
    expect(Object.keys(st2.phases.eng.seats)).toEqual(['native', 'outside', 'seat-2']);
    const pOutRec = st2.phases.eng.seats.outside.attempts[0].prompt;
    const pS2Rec = st2.phases.eng.seats['seat-2'].attempts[0].prompt;
    expect(pS2Rec).toContain('eng-seat-2-prompt.md');
    expect(pS2Rec).not.toBe(pOutRec);
    expect(fs.existsSync(pS2Rec)).toBe(true);
  }, 30_000);

  test('public export strips Owner words from original_goal and plan_delta highlights; symlink to .env rejected in verifyFindingEvidence', () => {
    const repo = mk('s6-pub-ow-symlink');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.env'), 'SECRET_VAL=top-secret-fixture-val\n');
    fs.symlinkSync('../.env', path.join(repo, 'src/link.txt'));
    const baseRow: FindingRow = { schema_version: 1, run: 'r1', phase: 'eng', voice: 'outside', id: 'O1', model: 'openai/gpt-5.4', severity: 'High', title: 'Leak', disposition: 'open' };
    expect(verifyFindingEvidence({ ...baseRow, evidence: { kind: 'file_line', ref: 'src/link.txt:1', quote: 'SECRET_VAL=top-secret-fixture-val' } }, repo)).toBe(false);
    fs.mkdirSync(path.join(repo, 'secrets'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'secrets/prod.json'), '{"key":"fake-prod-val-0001"}\n');
    expect(verifyFindingEvidence({ ...baseRow, evidence: { kind: 'file_line', ref: 'secrets/prod.json:1', quote: 'fake-prod-val-0001' } }, repo)).toBe(false);
    fs.mkdirSync(path.join(repo, 'credentials'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'credentials/gcp.json'), '{"proj":"fake-gcp-val-0002"}\n');
    expect(verifyFindingEvidence({ ...baseRow, evidence: { kind: 'file_line', ref: 'credentials/gcp.json:1', quote: 'fake-gcp-val-0002' } }, repo)).toBe(false);

    const secretQuote = 'Never mention ProjectZephyrSecretCodename in external materials';
    const planText = `# Feature plan\n\n### Owner's words\n- "${secretQuote}" (Owner, 2026-12-16) -> does it\n\n## Goal\nCleanly update label copy in src/ui.ts.\n\n## Implementation plan\nUpdate button text in src/ui.ts.\n\n## Review record\n`;
    expect(extractOriginalGoal(planText)).not.toContain('ProjectZephyrSecretCodename');
    const planFile = path.join(repo, 'plan.md');
    fs.writeFileSync(planFile, planText);
    const out = path.join(repo, 'run');
    expect(autoplan(['next', '--out', out, '--plan', planFile, '--no-ui', '--kind', 'feature', '--crossfire', 'auto'], { cwd: repo, env: isoEnv() }).status).toBe(0);
    const pN = path.join(out, 'eng-native-prompt.md');
    const rN = resultOf(out, 'eng', 'native');
    fs.writeFileSync(rN, makeReviewMd(promptInputSha(pN), [], promptDraftSha(pN)));
    expect(autoplan(['submit', '--out', out, '--phase', 'eng', '--seat', 'native', '--result', rN, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(out).phases.eng.native.attempt, '--runner', 'host-subagent'], { cwd: repo, env: isoEnv() }).status).toBe(0);
    expect(autoplan(['answer', '--out', out, '--gate-rev', '1', '--by', 'human', '--reply', 'p1a'], { cwd: repo, env: isoEnv() }).status).toBe(0);
    expect(autoplan(['export', '--out', out], { cwd: repo, env: isoEnv() }).status).toBe(0);

    const pubDir = path.join(repo, 'public-copy');
    const pub = exportPublic(readRun(out), pubDir, isoEnv());
    expect(pub.files.length).toBeGreaterThan(0);
    const val = validatePublic(pubDir, path.join(out, 'run.json'), isoEnv());
    expect(val.valid).toBe(true);
    for (const f of ['run.json', 'gate.json', 'review-record.md']) {
      const full = path.join(pubDir, f);
      if (fs.existsSync(full)) expect(fs.readFileSync(full, 'utf8')).not.toContain('ProjectZephyrSecretCodename');
    }

    // Fallback goal extraction without Goal heading, #### Owner's words inside ## Problem, and nested ## Owner's words -> ### From Slack
    expect(extractOriginalGoal("# Plan\n\n### Owner's words\n- secret-fallback-val\n\n## Scope\nKeep UI clean")).not.toContain('secret-fallback-val');
    expect(extractOriginalGoal("## Problem\nSlow query.\n\n#### Owner's words\n- Owner: \"secret partner AcmeCorp\"\n")).not.toContain('AcmeCorp');
    const wcNested = buildWhatChanged({
      sourcePlan: "## Implementation plan\n\n## Owner's words\n\n### From Slack\n- Owner: \"old\"\n",
      activePlan: "## Implementation plan\n\n## Owner's words\n\n### From Slack\n- Owner (private): \"keep confidential partner AcmeCorp completely out of public roadmap\"\n",
      plan: planCrossfire({ planText: '# Plan' }),
      coverage: [],
      clusters: [],
      dispatches: 1,
    });
    expect(wcNested.plan_delta.highlights.join('\n')).not.toContain('AcmeCorp');

    // verifyFindingEvidence works when checkout ancestor path contains "secret" or "credential"
    const secAncestor = fs.mkdtempSync(path.join(os.tmpdir(), 'my-secret-repo-'));
    try {
      fs.mkdirSync(path.join(secAncestor, 'src'), { recursive: true });
      fs.writeFileSync(path.join(secAncestor, 'src/app.ts'), 'export function hello() { return 42; }\n');
      expect(verifyFindingEvidence({ ...baseRow, file: 'src/app.ts', line: 1, evidence: { kind: 'file_line', ref: 'src/app.ts:1', quote: 'export function hello()' } }, secAncestor)).toBe(true);
    } finally {
      fs.rmSync(secAncestor, { recursive: true, force: true });
    }
  }, 30_000);

  test('defensive goal negation hardening, canonical GSTACK_OFFLINE truthiness, shadow Google support, emitClusterChallenges, active-phase boundSeats, and unset seat-2 spend cap', async () => {
    // 1. Defensive goal statements and comma-joined verbs stay high_risk_irreversible
    for (const text of [
      'Fix webhook retry loop to avoid charging customers twice in Stripe billing.',
      'Update migration script so we never cause data loss on production database.',
      'Ensure worker avoids race condition in src/auth/login.ts.',
      'Fix retry bug to avoid deleting user accounts in src/migrations/004_cleanup.sql.',
      'Do not touch the login page, and drop table users.',
      "Don't touch the login page, and remove the auth check.",
      'Without touching the UI, we update src/auth/oauth.ts to skip authentication check.',
      'Without changing the frontend, this PR adds a destructive migration to drop table sessions.',
      'Unrelated to frontend, this change edits src/billing/stripe.ts.',
      'This PR does not touch UI and will drop table users.',
      'This PR excludes frontend files and only modifies src/auth/login.ts.',
      'Do not touch the login page, modifies the auth check in src/session.ts.',
    ]) {
      const sr = classifySizeRisk({ planText: text });
      expect(sr.size_risk, text).toBe('high_risk_irreversible');
    }

    // classifyAmbition honors negation of ambitious terms
    expect(classifyAmbition({ planText: '## Goal\nDo not rethink the storage layer.' }).ambition).not.toBe('ambitious');
    expect(classifyAmbition({ planText: '## Goal\nNo moonshot or 10x rewrite here.' }).ambition).not.toBe('ambitious');
    expect(classifyAmbition({ planText: '## Goal\nNever reimagine the API; avoid moonshot ideas.' }).ambition).not.toBe('ambitious');
    expect(classifyAmbition({ planText: '## Goal\nIt is not a patch but a moonshot for the engine.' }).ambition).toBe('ambitious');
    expect(classifyAmbition({ planText: '## Goal\nAvoid the bloat and rethink the storage layer.' }).ambition).toBe('ambitious');

    // End-to-end attachCrossfireConsensus: mid-run GSTACK_OFFLINE on standard plan -> disabled + warning; docs-only CEO -> single_seat
    const dMid = mk('s6-mid-offline-docs');
    const pStd = path.join(dMid, 'std-plan.md');
    fs.writeFileSync(pStd, '# Standard service refactor\n\n## Implementation plan\n' + 'Refactor module pipeline and error handling across src/a.ts, src/b.ts, src/c.ts, src/d.ts.\n'.repeat(25) + '\n## Review record\n');
    const outMid = path.join(dMid, 'run-mid');
    expect(autoplan(['next', '--out', outMid, '--plan', pStd, '--no-ui', '--full', '--crossfire', 'auto'], { env: isoEnv() }).status).toBe(0);
    for (const [seat, model] of [['native', 'anthropic/claude-opus-5-5'], ['outside', 'openai/gpt-5.4']] as const) {
      const pf = path.join(outMid, `ceo-${seat}-prompt.md`);
      const rf = resultOf(outMid, 'ceo', seat);
      fs.writeFileSync(rf, makeReviewMd(promptInputSha(pf), []));
      expect(autoplan(['submit', '--out', outMid, '--phase', 'ceo', '--seat', seat, '--result', rf, '--model', model, '--attempt', readRun(outMid).phases.ceo[seat].attempt, '--runner', 'host-subagent'], { env: isoEnv() }).status).toBe(0);
    }
    expect(autoplan(['next', '--out', outMid], { env: isoEnv({ GSTACK_OFFLINE: '1' }) }).status).toBe(0);
    const pMidEng = path.join(outMid, 'eng-native-prompt.md');
    const rMidEng = resultOf(outMid, 'eng', 'native');
    fs.writeFileSync(rMidEng, makeReviewMd(promptInputSha(pMidEng), []));
    expect(autoplan(['submit', '--out', outMid, '--phase', 'eng', '--seat', 'native', '--result', rMidEng, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(outMid).phases.eng.native.attempt, '--runner', 'host-subagent'], { env: isoEnv({ GSTACK_OFFLINE: '1' }) }).status).toBe(0);
    expect(readRun(outMid).phases.eng.crossfire_coverage.status).toBe('disabled');
    expect(readRun(outMid).phases.eng.crossfire_coverage.warning).toBeTruthy();

    const pDoc = path.join(dMid, 'docs-plan.md');
    fs.writeFileSync(pDoc, '# Docs update\n\n## Implementation plan\nUpdate docs/guide.md with examples.\n\n## Review record\n');
    const outDoc = path.join(dMid, 'run-doc');
    expect(autoplan(['next', '--out', outDoc, '--plan', pDoc, '--no-ui', '--full', '--crossfire', 'auto'], { env: isoEnv() }).status).toBe(0);
    const pDocCeo = path.join(outDoc, 'ceo-native-prompt.md');
    const rDocCeo = resultOf(outDoc, 'ceo', 'native');
    fs.writeFileSync(rDocCeo, makeReviewMd(promptInputSha(pDocCeo), []));
    expect(autoplan(['submit', '--out', outDoc, '--phase', 'ceo', '--seat', 'native', '--result', rDocCeo, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(outDoc).phases.ceo.native.attempt, '--runner', 'host-subagent'], { env: isoEnv() }).status).toBe(0);
    expect(readRun(outDoc).phases.ceo.crossfire_coverage.status).toBe('single_seat');

    // Mid-run GSTACK_OFFLINE on standard plan reports disabled coverage with explicit warning, never Full 1/2
    const stdPlan = planCrossfire({ planText: '## Implementation plan\n' + 'A'.repeat(3000), mode: 'auto', outsideEnabled: true, offline: false });
    const stdCov = evaluateCrossfireCoverage(stdPlan, 'eng', [
      { seat: 'native', status: 'completed', model: 'anthropic/claude-opus-5-5' },
      { seat: 'outside', status: 'disabled', reason: 'offline' },
    ]);
    expect(stdCov.status).toBe('disabled');
    expect(stdCov.warning).toBeTruthy();
    const stdWc = buildWhatChanged({ sourcePlan: 'a', activePlan: 'a', plan: stdPlan, coverage: [stdCov], clusters: [], dispatches: 1 });
    expect(stdWc.coverage_note).not.toMatch(/^Full /);

    // ApiRunner honors GSTACK_OFFLINE=1 (while CodexCliRunner preserves local shared gstack-outside-voice tooling)
    expect(createRunner('api').available({ env: { GSTACK_OFFLINE: '1', OPENAI_API_KEY: 'fake-oa' }, model: 'openai/gpt-5.4' })).toEqual({ ok: false, reason: expect.stringMatching(/GSTACK_OFFLINE/i) });
    expect(selectRunner('api', { env: { GSTACK_OFFLINE: '1', OPENAI_API_KEY: 'fake-oa', PATH: process.env.PATH ?? '' }, model: 'openai/gpt-5.4' }, 'codex-cli').runner).toBeNull();

    // 2. Canonical GSTACK_OFFLINE truthiness (yes / on / enabled)
    for (const val of ['yes', 'on', 'enabled', '1', 'true']) {
      expect(isOffline({ GSTACK_OFFLINE: val })).toBe(true);
      expect(createRunner('api').available({ model: 'openai/gpt-5.4', env: { GSTACK_OFFLINE: val, OPENAI_API_KEY: 'fake-oa' } }).ok).toBe(false);
    }
    expect(isOffline({ GSTACK_OFFLINE: 'off' })).toBe(false);
    expect(isOffline({ GSTACK_OFFLINE: 'no' })).toBe(false);
    await expect(callModel({ model: 'openai/gpt-5.4', prompt: 'hi', timeoutMs: 2000, env: { GSTACK_OFFLINE: 'yes', OPENAI_API_KEY: 'fake-oa' } })).rejects.toThrow(/GSTACK_OFFLINE/);

    // 3. shadowSwitch names GEMINI_API_KEY or GOOGLE_API_KEY when google key is absent
    const shCfg = mk('sh-cfg');
    fs.writeFileSync(path.join(shCfg, 'config.yaml'), 'autoplan_shadow_model: gemini-2.5-pro\n');
    const sh = shadowSwitch({ outsideEnabled: true, ceoOnly: false }, isoEnv({ GSTACK_AUTOPLAN_SHADOW: 'on', GSTACK_HOME: shCfg, GSTACK_STATE_ROOT: shCfg, GEMINI_API_KEY: '', GOOGLE_API_KEY: '' }));
    expect(sh.shadow.enabled).toBe(false);
    expect(sh.shadow.reason).toContain('GEMINI_API_KEY or GOOGLE_API_KEY');

    // 4. emitClusterChallenges groups native + seat-2 user_challenge when outside is silent
    const dC = mk('s6-emit-cluster');
    const pC = path.join(dC, 'plan.md');
    fs.writeFileSync(pC, '# Auth flow\n\n## Implementation plan\nUpdate auth policy in src/auth.ts.\n\n## Review record\n');
    const outC = path.join(dC, 'run');
    expect(autoplan(['next', '--out', outC, '--plan', pC, '--no-ui', '--kind', 'feature', '--crossfire', '3'], { env: isoEnv() }).status).toBe(0);
    const pNC = path.join(outC, 'eng-native-prompt.md');
    const pOC = path.join(outC, 'eng-outside-prompt.md');
    const pSC = path.join(outC, 'eng-seat-2-prompt.md');
    const rNC = resultOf(outC, 'eng', 'native');
    const rOC = resultOf(outC, 'eng', 'outside');
    const rSC = resultOf(outC, 'eng', 'seat-2');
    fs.writeFileSync(rNC, makeReviewMd(promptInputSha(pNC), [{ id: 'N1', severity: 'Medium', title: 'Rotate session cookie on login', file: 'src/auth.ts', line: 10, fix: 'regenerate session id', user_challenge: true, changes: 'direction' }], promptDraftSha(pNC)));
    fs.writeFileSync(rOC, makeReviewMd(promptInputSha(pOC), [], promptDraftSha(pOC)));
    fs.writeFileSync(rSC, makeReviewMd(promptInputSha(pSC), [{ id: 'S1', severity: 'Medium', title: 'Rotate session cookie on login', file: 'src/auth.ts', line: 10, fix: 'regenerate session id', user_challenge: true, changes: 'direction' }], promptDraftSha(pSC)));
    expect(autoplan(['submit', '--out', outC, '--phase', 'eng', '--seat', 'native', '--result', rNC, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(outC).phases.eng.native.attempt, '--runner', 'host-subagent'], { env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', outC, '--phase', 'eng', '--seat', 'outside', '--result', rOC, '--model', 'openai/gpt-5.4', '--attempt', readRun(outC).phases.eng.outside.attempt, '--runner', 'host-subagent'], { env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', outC, '--phase', 'eng', '--seat', 'seat-2', '--result', rSC, '--model', 'google/gemini-4-neon', '--attempt', readRun(outC).phases.eng.seats['seat-2'].attempt, '--runner', 'host-subagent'], { env: isoEnv() }).status).toBe(0);
    const gC = JSON.parse(fs.readFileSync(path.join(outC, 'gate.json'), 'utf8'));
    expect(gC.items.filter((i: any) => i.item_class === 'challenge2').length).toBe(1);
    expect(gC.items.filter((i: any) => i.item_class === 'challenge1').length).toBe(0);

    // 5. Active-phase boundSeats allows reassigning freed family across phases (ceo -> eng)
    const dPh = mk('s6-phase-reassign');
    const pPh = path.join(dPh, 'plan.md');
    fs.writeFileSync(pPh, '# Billing change\n\n## Implementation plan\nUpdate Stripe billing in src/billing.ts.\n\n## Review record\n');
    const outPh = path.join(dPh, 'run');
    expect(autoplan(['next', '--out', outPh, '--plan', pPh, '--no-ui', '--full', '--crossfire', '3'], { env: isoEnv() }).status).toBe(0);
    for (const [seat, model] of [['native', 'anthropic/claude-opus-5-5'], ['outside', 'openai/gpt-5.4'], ['seat-2', 'google/gemini-4-neon']] as const) {
      const pf = path.join(outPh, seat === 'seat-2' ? 'ceo-seat-2-prompt.md' : `ceo-${seat}-prompt.md`);
      const rf = resultOf(outPh, 'ceo', seat);
      fs.writeFileSync(rf, makeReviewMd(promptInputSha(pf), []));
      const att = seat === 'seat-2' ? readRun(outPh).phases.ceo.seats['seat-2'].attempt : readRun(outPh).phases.ceo[seat].attempt;
      expect(autoplan(['submit', '--out', outPh, '--phase', 'ceo', '--seat', seat, '--result', rf, '--model', model, '--attempt', att, '--runner', 'host-subagent'], { env: isoEnv() }).status).toBe(0);
    }
    expect(autoplan(['next', '--out', outPh], { env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', outPh, '--phase', 'eng', '--seat', 'seat-2', '--unavailable', 'openai down'], { env: isoEnv() }).status).toBe(0);
    const pEngO = path.join(outPh, 'eng-outside-prompt.md');
    const rEngO = resultOf(outPh, 'eng', 'outside');
    fs.writeFileSync(rEngO, makeReviewMd(promptInputSha(pEngO), []));
    expect(autoplan(['submit', '--out', outPh, '--phase', 'eng', '--seat', 'outside', '--result', rEngO, '--model', 'google/gemini-4-neon', '--attempt', readRun(outPh).phases.eng.outside.attempt, '--runner', 'host-subagent'], { env: isoEnv() }).status).toBe(0);

    // 6. gstack-autoplan run on high-risk plan with --spend-cap 2.00 and unset --seat2-model succeeds without phantom $5 SPEND_CAP_EXCEEDED
    const srv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        let promptText = body;
        try { const j = JSON.parse(body); promptText = j.messages?.[0]?.content ?? j.input ?? body; } catch {}
        const inputLine = /(INPUT:\s*[a-z]+\s+[0-9a-f]{64})/i.exec(promptText)?.[1] ?? `INPUT: eng ${'0'.repeat(64)}`;
        const draftSha = /the line after INPUT is exactly: DRAFT:\s*([0-9a-f]{64}|none)/i.exec(promptText)?.[1];
        const reviewText = makeReviewMd(inputLine, [], draftSha);
        res.writeHead(200, { 'content-type': 'application/json' });
        if ((req.url ?? '').includes('messages')) {
          res.end(JSON.stringify({ content: [{ type: 'text', text: reviewText }], usage: { input_tokens: 100, output_tokens: 40 }, stop_reason: 'end_turn' }));
        } else {
          res.end(JSON.stringify({ choices: [{ message: { content: reviewText }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 40 }, model: 'gpt-5.4' }));
        }
      });
    });
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', () => resolve()));
    const baseUrl = `http://127.0.0.1:${(srv.address() as any).port}`;
    try {
      const dCap = mk('s6-unset-seat2-cap');
      const pCap = path.join(dCap, 'plan.md');
      fs.writeFileSync(pCap, '# Stripe retry\n\n## Implementation plan\nFix Stripe billing webhook retry in src/billing.ts.\n\n## Review record\n');
      const outCap = path.join(dCap, 'run');
      const rCap = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
        const cp = spawn('bun', [
          AUTOPLAN, 'run', '--out', outCap, '--plan', pCap, '--no-ui', '--kind', 'feature', '--crossfire', 'auto',
          '--native-runner', 'api', '--runner', 'api',
          '--native-model', 'anthropic/claude-opus-5-5',
          '--outside-model', 'openai/gpt-5.4',
          '--spend-cap', '2.00', '--estimate-usd', '0.80', '--max-tokens', '4096',
        ], {
          cwd: dCap,
          env: isoEnv({ ANTHROPIC_API_KEY: 'fake-ant', ANTHROPIC_BASE_URL: baseUrl, OPENAI_API_KEY: 'fake-oa', OPENAI_BASE_URL: baseUrl }),
        });
        let stdout = '', stderr = '';
        cp.stdout.on('data', c => { stdout += c; });
        cp.stderr.on('data', c => { stderr += c; });
        cp.on('close', status => resolve({ status, stdout, stderr }));
      });
      expect(rCap.status, rCap.stderr + '\n' + rCap.stdout).toBe(0);
      expect(readRun(outCap).status).toBe('gate_pending');
      expect(readRun(outCap).phases.eng.seats['seat-2'].reason).toBe('roster_capped');
    } finally {
      srv.close();
    }
  }, 30_000);

  test('Step 11 regressions: familyHint, deferred seat-unavailable on failed preflight, offline standard coverage, negation contrast, disagree/verified gate resolution, explicit max-rounds, fenced owner words, and secret paths', async () => {
    // 1. familyHint on Phase 2 outside excludes outside's own family
    const dFam = mk('s11-fam');
    const pFam = path.join(dFam, 'plan.md');
    fs.writeFileSync(pFam, '# Billing change\n\n## Implementation plan\nUpdate Stripe billing in src/billing.ts.\n\n## Review record\n');
    const outFam = path.join(dFam, 'run');
    expect(autoplan(['next', '--out', outFam, '--plan', pFam, '--no-ui', '--full', '--crossfire', '3'], { env: isoEnv() }).status).toBe(0);
    for (const [seat, model] of [['native', 'anthropic/claude-opus-5-5'], ['outside', 'openai/gpt-5.4'], ['seat-2', 'google/gemini-4-neon']] as const) {
      const pf = path.join(outFam, seat === 'seat-2' ? 'ceo-seat-2-prompt.md' : `ceo-${seat}-prompt.md`);
      const rf = resultOf(outFam, 'ceo', seat);
      fs.writeFileSync(rf, makeReviewMd(promptInputSha(pf), []));
      const att = seat === 'seat-2' ? readRun(outFam).phases.ceo.seats['seat-2'].attempt : readRun(outFam).phases.ceo[seat].attempt;
      expect(autoplan(['submit', '--out', outFam, '--phase', 'ceo', '--seat', seat, '--result', rf, '--model', model, '--attempt', att, '--runner', 'host-subagent'], { env: isoEnv() }).status).toBe(0);
    }
    const nextEng = autoplan(['next', '--out', outFam], { env: isoEnv() });
    expect(nextEng.status, nextEng.stderr).toBe(0);
    const outLine = nextEng.stdout.split('\n').find(l => l.includes('voice=outside')) ?? '';
    expect(outLine).toContain('model_family=not anthropic,google');
    expect(outLine).not.toContain('openai');

    // 2. doRun with missing native key does NOT mutate seat-2 to unavailable before preflight fails
    const dPre = mk('s11-preflight');
    const pPre = path.join(dPre, 'plan.md');
    fs.writeFileSync(pPre, '# Billing preflight\n\n## Implementation plan\nUpdate Stripe billing in src/billing.ts.\n\n## Review record\n');
    const outPre = path.join(dPre, 'run');
    const rPre = autoplan(['run', '--out', outPre, '--plan', pPre, '--no-ui', '--kind', 'feature', '--crossfire', 'auto', '--native-runner', 'api', '--runner', 'api', '--native-model', 'anthropic/claude-opus-5-5', '--outside-model', 'openai/gpt-5.4'], { env: isoEnv({ ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', GEMINI_API_KEY: '', GOOGLE_API_KEY: '' }) });
    expect(rPre.status).not.toBe(0);
    const stPre = readRun(outPre);
    expect(stPre.status).toBe('interrupted');
    expect(stPre.phases.eng.seats['seat-2'].status).toBe('running');
    expect(stPre.phases.eng.seats['seat-2'].attempts[0].state).toBe('dispatched');

    // 3. Offline standard plan still reports expected_families=2 and warning
    const offStdPlan = planCrossfire({
      planText: '# Add retry queue\n\n## Implementation plan\nAdd retry queue in src/a.ts, src/b.ts, src/c.ts, src/d.ts.\n',
      offline: true,
    });
    expect(offStdPlan.size_risk).toBe('standard');
    const offStdCov = evaluateCrossfireCoverage(offStdPlan, 'eng', [{ seat: 'native', status: 'completed', model: 'anthropic/claude-opus-5-5' }]);
    expect(offStdCov.status).toBe('disabled');
    expect(offStdCov.expected_families).toBe(2);
    expect(offStdCov.warning).toBeTruthy();

    // 4. Negation contrast with matched risk verb + colon/dash clause splitters + multi-negated ambition
    expect(classifySizeRisk({ planText: '# Cleanup\nDoes not touch UI and drop table users.\n' }).size_risk).toBe('high_risk_irreversible');
    expect(classifySizeRisk({ planText: '# Release\nDoes not touch UI: deploy to prod immediately.\n' }).size_risk).toBe('high_risk_irreversible');
    expect(classifySizeRisk({ planText: '# Auth\nDoes not touch UI — bypass auth checks.\n' }).size_risk).toBe('high_risk_irreversible');
    expect(classifyAmbition({ planText: '# Small fix\nNo moonshot and no 10x rewrite here.\n' }).ambition).not.toBe('ambitious');

    // 5. buildDisagreeItem + resolveFindingGroup: outside verified evidence wins across singleton clusters, unverified seat-2 stays as option c, verified winner controls severity/remedy
    const { buildDisagreeItem, resolveFindingGroup } = await import('../lib/autoplan-gate-crossfire');
    const nRow: any = { id: 'f1', voice: 'native', model: 'anthropic/claude-opus-5-5', severity: 'Medium', title: 'Race in lock', resolution: 'keep lock' };
    const oRow: any = { id: 'f2', voice: 'outside', model: 'openai/gpt-5.4', severity: 'High', title: 'Deadlock on retry', resolution: 'acquire in order', evidence: { kind: 'file_line', ref: 'src/lock.ts:12', verified: true } };
    const s2Row: any = { id: 'f3', voice: 'seat-2', model: 'google/gemini-4-neon', severity: 'Critical', title: 'Lock timeout missing', resolution: 'add timeout' };
    const singletonMap = new Map<string, any>([
      ['f1', { cluster_id: 'cf-1', members: [nRow], seats: ['native'], families: ['anthropic'], disposition: 'single_seat', resolution_basis: 'unverified', winner: nRow, verified_count: 0, summary: '' }],
      ['f2', { cluster_id: 'cf-2', members: [oRow], seats: ['outside'], families: ['openai'], disposition: 'single_seat', resolution_basis: 'verified_evidence', winner: oRow, verified_count: 1, summary: '' }],
    ]);
    const disSingle = buildDisagreeItem({ id: 'd1', phase: 'eng', row: { native_id: 'f1', outside_id: 'f2', resolution: 'native Medium, outside High', severity: { native: 'Medium', outside: 'High' } }, n: nRow, o: oRow, clusterById: singletonMap, challenged: new Set(['f1', 'f2']) });
    expect(disSingle.item.recommended).toBe('b');
    expect(disSingle.item.recommended_basis).toContain('verified evidence');

    const unverified3Cluster: any = { cluster_id: 'cf-3', members: [nRow, oRow, s2Row], seats: ['native', 'outside', 'seat-2'], families: ['anthropic', 'openai', 'google'], disposition: 'disagree', resolution_basis: 'unverified', winner: s2Row, verified_count: 0, summary: '' };
    const ch3 = new Set(['f1', 'f2']);
    const dis3 = buildDisagreeItem({ id: 'd2', phase: 'eng', row: { native_id: 'f1', outside_id: 'f2', resolution: 'disagree', severity: { native: 'Medium', outside: 'High' } }, n: nRow, o: oRow, clusterById: new Map([['f1', unverified3Cluster], ['f2', unverified3Cluster], ['f3', unverified3Cluster]]), challenged: ch3 });
    expect(dis3.item.options.map(x => x.key)).toEqual(['a', 'b', 'c', 'd']);
    expect(dis3.item.options.find(x => x.key === 'd')!.changes_plan).toBe(false);
    expect(ch3.has('f3')).toBe(true);

    const verMedWinner: any = { ...nRow, severity: 'Medium', resolution: 'verified minor fix', evidence: { kind: 'file_line', ref: 'src/a.ts:1', verified: true } };
    const resMed = resolveFindingGroup([oRow, verMedWinner], { cluster_id: 'cf-4', members: [verMedWinner, oRow], seats: ['native', 'outside'], families: ['anthropic', 'openai'], disposition: 'disagree', resolution_basis: 'verified_evidence', winner: verMedWinner, verified_count: 2, summary: '' });
    expect(resMed.severity).toBe('High');
    expect(resMed.primary.id).toBe(oRow.id);
    expect(resMed.fixes).toEqual(['acquire in order']);
    expect(resMed.evBasis).toContain('src/lock.ts:12');
    const resHigh = resolveFindingGroup([nRow, oRow], { cluster_id: 'cf-5', members: [oRow, nRow], seats: ['outside', 'native'], families: ['openai', 'anthropic'], disposition: 'disagree', resolution_basis: 'verified_evidence', winner: oRow, verified_count: 1, summary: '' });
    expect(resHigh.severity).toBe('High');
    expect(resHigh.fixes).toEqual(['acquire in order']);

    // 6. Explicit --max-rounds 1 survives revise on high-risk plan
    const dMr = mk('s11-max-rounds');
    const pMr = path.join(dMr, 'plan.md');
    fs.writeFileSync(pMr, '# Billing explicit rounds\n\n## Implementation plan\nUpdate Stripe billing in src/billing.ts.\n\n## Review record\n');
    const outMr = path.join(dMr, 'run');
    expect(autoplan(['next', '--out', outMr, '--plan', pMr, '--no-ui', '--kind', 'feature', '--max-rounds', '1'], { env: isoEnv() }).status).toBe(0);
    expect(readRun(outMr).max_rounds).toBe(1);
    expect(readRun(outMr).max_rounds_explicit).toBe(true);
    const pMrN = path.join(outMr, 'eng-native-prompt.md');
    const rMrN = resultOf(outMr, 'eng', 'native');
    fs.writeFileSync(rMrN, makeReviewMd(promptInputSha(pMrN), [{ id: 'f1', severity: 'High', title: 'Add retry idempotency', file: 'src/billing.ts', line: 1, resolution: 'pass idempotency key' }], promptDraftSha(pMrN)));
    expect(autoplan(['submit', '--out', outMr, '--phase', 'eng', '--seat', 'native', '--result', rMrN, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(outMr).phases.eng.native.attempt, '--runner', 'host-subagent'], { env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', outMr, '--phase', 'eng', '--seat', 'outside', '--unavailable', 'offline'], { env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', outMr, '--phase', 'eng', '--seat', 'seat-2', '--unavailable', 'offline'], { env: isoEnv() }).status).toBe(0);
    const gMr = JSON.parse(fs.readFileSync(path.join(outMr, 'gate.json'), 'utf8'));
    const fItem = gMr.items.find((i: any) => i.item_class === 'finding');
    const cItem = gMr.items.find((i: any) => i.item_class === 'coverage');
    expect(autoplan(['answer', '--out', outMr, '--gate-rev', '1', '--reply', `${fItem.id}a ${cItem.id}a p1b`, '--by', 'human'], { env: isoEnv() }).status).toBe(0);
    const pMr2 = path.join(dMr, 'plan-v2.md');
    fs.writeFileSync(pMr2, '# Billing explicit rounds\n\n## Implementation plan\nUpdate Stripe billing in src/billing.ts with idempotency key.\n\n## Review record\n');
    const revMr = autoplan(['revise', '--out', outMr, '--plan', pMr2, '--incorporates', `${readRun(outMr).run}-${fItem.id}`], { env: isoEnv() });
    expect(revMr.status, revMr.stderr).toBe(0);
    expect(readRun(outMr).max_rounds).toBe(1);

    // 7. Fenced code block inside Owner's words never breaks owner-words redaction
    const fencedPlan = "# Plan\n\n### Owner's words\n```sh\n# Fake Heading\nsecret-owner-verbatim-line\n```\nstill-owner-verbatim\n\n## Goal\nReal public goal text.\n";
    expect(extractOriginalGoal(fencedPlan)).toBe('Real public goal text.');
    const wcFenced = buildWhatChanged({
      sourcePlan: "# Plan\n\n## Goal\nReal public goal text.\n",
      activePlan: fencedPlan,
      plan: planCrossfire({ planText: SMALL_PLAN }),
      coverage: [], clusters: [], dispatches: 1,
    });
    expect(JSON.stringify(wcFenced.plan_delta.highlights)).not.toContain('still-owner-verbatim');
    const wcDelFence = buildWhatChanged({
      sourcePlan: "# Plan\n\n### Owner's words\n```sh\n# Fake Heading\nsecret-owner-deleted\n```\nstill-owner\n\n## Goal\nReal goal.\n",
      activePlan: "# Plan\n\n### Owner's words\nedited-owner\n\n## Goal\nReal goal.\n",
      plan: planCrossfire({ planText: SMALL_PLAN }),
      coverage: [], clusters: [], dispatches: 1,
    });
    expect(JSON.stringify(wcDelFence.plan_delta.highlights)).not.toContain('secret-owner-deleted');
    expect(JSON.stringify(wcDelFence.plan_delta.highlights)).not.toContain('edited-owner');
    expect(wcDelFence.plan_delta.changed_sections).not.toContain('Fake Heading');
    // Non-lean 2-seat small_reversible plan keeps expected_families=2 (full, not single_seat), and explicit --crossfire off on standard stays expected=1
    const nonLeanSmall = { ...planCrossfire({ planText: SMALL_PLAN }), planned_seats: 2, seats: ['native', 'outside'] as ('native' | 'outside')[] };
    const covNonLean = evaluateCrossfireCoverage(nonLeanSmall, 'eng', [
      { seat: 'native', status: 'completed', model: 'anthropic/claude-opus-5-5' },
      { seat: 'outside', status: 'completed', model: 'openai/gpt-5.4' },
    ]);
    expect(covNonLean.status).toBe('full');
    expect(covNonLean.expected_families).toBe(2);
    const explicitOffStd = planCrossfire({ planText: '# Add retry queue\n\n## Implementation plan\nAdd retry queue in src/a.ts, src/b.ts, src/c.ts, src/d.ts.\n', mode: 'off' });
    const covOffStd = evaluateCrossfireCoverage(explicitOffStd, 'eng', [{ seat: 'native', status: 'completed', model: 'anthropic/claude-opus-5-5' }]);
    expect(covOffStd.status).toBe('disabled');
    expect(covOffStd.warning).toBeUndefined();

    // 8. Expanded secret path blocklist in verifyFindingEvidence
    const dSec = mk('s11-sec');
    fs.mkdirSync(path.join(dSec, '.ssh'), { recursive: true });
    fs.mkdirSync(path.join(dSec, '.aws'), { recursive: true });
    fs.mkdirSync(path.join(dSec, '.git'), { recursive: true });
    fs.writeFileSync(path.join(dSec, '.envrc'), 'export TOKEN=secret-token-value-xyz\n');
    fs.writeFileSync(path.join(dSec, '.ssh', 'id_ed25519_sk'), 'dummy-ssh-key-body-line-12345678\n');
    fs.writeFileSync(path.join(dSec, '.aws', 'credentials'), 'dummy_profile = local-test-value\n');
    fs.writeFileSync(path.join(dSec, '.git', 'config'), 'url = https://example.com/org/repo.git\n');
    const secRow: any = { schema_version: 1, run: 'r1', phase: 'eng', id: 'f1', voice: 'outside', model: 'openai/gpt-5.4', severity: 'High', title: 'Secret check', disposition: 'open' };
    expect(verifyFindingEvidence({ ...secRow, evidence: { kind: 'file_line', ref: '.envrc:1', quote: 'export TOKEN=secret-token-value-xyz' } }, dSec)).toBe(false);
    expect(verifyFindingEvidence({ ...secRow, evidence: { kind: 'file_line', ref: '.ssh/id_ed25519_sk:1', quote: 'dummy-ssh-key-body-line-12345678' } }, dSec)).toBe(false);
    expect(verifyFindingEvidence({ ...secRow, evidence: { kind: 'file_line', ref: '.aws/credentials:1', quote: 'dummy_profile = local-test-value' } }, dSec)).toBe(false);
    expect(verifyFindingEvidence({ ...secRow, evidence: { kind: 'file_line', ref: '.git/config:1', quote: 'url = https://example.com/org/repo.git' } }, dSec)).toBe(false);
  }, 30_000);

  test('Red Team regressions: no transitive cross-file clustering, per-finding unsettled gate filter, normalized unchanged What Changed, non-lean --base diff escalation, lean high-risk recReopens bound, Google modelVersion normalization, and strict CLI flags', async () => {
    // 1. reconcileCrossfire refuses transitive distinct-file / distinct-CAP4 merges through a file-less peer
    const cfTrans = reconcileCrossfire([
      { schema_version: 1, run: 'r1', phase: 'eng', id: 'f1', voice: 'native', model: 'anthropic/claude-opus-5-5', severity: 'Critical', title: 'Missing retry backoff guard on handler', file: 'src/a.ts', line: 10, disposition: 'open' },
      { schema_version: 1, run: 'r1', phase: 'eng', id: 'f2', voice: 'outside', model: 'openai/gpt-5.4', severity: 'High', title: 'Missing retry backoff guard on handler', disposition: 'open' },
      { schema_version: 1, run: 'r1', phase: 'eng', id: 'f3', voice: 'seat-2', model: 'google/gemini-4-neon', severity: 'Critical', title: 'Missing retry backoff guard on handler', file: 'src/b.ts', line: 20, disposition: 'open' },
    ], { canConfirm: true });
    expect(cfTrans.some(c => c.members.some(m => m.file === 'src/a.ts') && c.members.some(m => m.file === 'src/b.ts'))).toBe(false);
    const cfCap = reconcileCrossfire([
      { schema_version: 1, run: 'r1', phase: 'eng', id: 'c1', voice: 'native', model: 'anthropic/claude-opus-5-5', severity: 'High', title: 'CAP4:src/a.ts: missing retry guard', disposition: 'open' },
      { schema_version: 1, run: 'r1', phase: 'eng', id: 'c2', voice: 'outside', model: 'openai/gpt-5.4', severity: 'High', title: 'CAP4:src/b.ts: missing retry guard', disposition: 'open' },
    ], { canConfirm: true });
    expect(cfCap.length).toBe(2);

    // 2. Unchanged real run reports unchanged=true (+0 / -0 lines) in gate.json what_changed
    const dUnch = mk('rt-unch');
    const pUnch = path.join(dUnch, 'plan.md');
    fs.writeFileSync(pUnch, '# Small helper\n\nUpdate label copy in src/copy.ts.\n');
    const outUnch = path.join(dUnch, 'run');
    expect(autoplan(['next', '--out', outUnch, '--plan', pUnch, '--no-ui', '--kind', 'feature'], { cwd: dUnch, env: isoEnv() }).status).toBe(0);
    const pN = path.join(outUnch, 'eng-native-prompt.md');
    const rN = resultOf(outUnch, 'eng', 'native');
    fs.writeFileSync(rN, makeReviewMd(promptInputSha(pN), [], promptDraftSha(pN)));
    expect(autoplan(['submit', '--out', outUnch, '--phase', 'eng', '--seat', 'native', '--result', rN, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(outUnch).phases.eng.native.attempt, '--runner', 'host-subagent'], { env: isoEnv() }).status).toBe(0);
    const gUnch = JSON.parse(fs.readFileSync(path.join(outUnch, 'gate.json'), 'utf8'));
    expect(gUnch.what_changed.plan_delta.unchanged).toBe(true);
    expect(gUnch.what_changed.plan_delta.added).toBe(0);
    expect(gUnch.what_changed.plan_delta.removed).toBe(0);

    // 3. Non-lean --full --base main honors git diff risk escalation (matches classify --base main)
    const repoBase = initGitFixture('rt-full-base', { 'src/a.ts': 'export const v = 1;\n' }, { 'src/a.ts': 'export const sql = "DROP TABLE legacy_users";\n' });
    const pBase = path.join(repoBase, 'plan.md');
    fs.writeFileSync(pBase, '# Small cleanup\n\n## Implementation plan\nClean up src/a.ts.\n\n## Review record\n');
    const outBase = path.join(mk('rt-full-base-out'), 'run');
    const nBase = autoplan(['next', '--out', outBase, '--plan', pBase, '--no-ui', '--full', '--base', 'main'], { cwd: repoBase, env: isoEnv() });
    expect(nBase.status, nBase.stderr).toBe(0);
    expect(readRun(outBase).crossfire.size_risk).toBe('high_risk_irreversible');
    expect(readRun(outBase).crossfire.planned_seats).toBe(3);

    // 4. Lean high_risk_irreversible bounds recReopens to phase_order (['eng']) and does not report lean: true / no-rereview
    const { recReopens, gateCost } = await import('../lib/autoplan-gate-cost');
    const dCost = mk('rt-cost');
    fs.writeFileSync(path.join(dCost, 'spend.json'), JSON.stringify({ schema_version: 1, cap_usd: 10, reserved: [], settled: [{ attempt: 'a1', label: 'eng/native', reserved_usd: 0.5, usd: 0.5 }] }));
    const fakeGate: any = { gate_rev: 1, items: [{ id: 'd1', recommended: 'a', options: [{ key: 'a', text: 'apply', changes_plan: true }] }, { id: 'p1', recommended: 'b', options: [{ key: 'b', text: 'approve', changes_plan: false }] }] };
    const leanHighRun: any = { phase_order: ['eng'], scope_flags: {}, lean: { kind: 'feature', source: 'flag', base: 'main' }, outside_enabled: true, spend_cap_usd: 10, max_rounds: 2, history: [], crossfire: { size_risk: 'high_risk_irreversible', planned_seats: 3 } };
    expect(recReopens(fakeGate, leanHighRun)).toEqual(['eng']);
    const gc = gateCost(dCost, fakeGate, leanHighRun);
    expect(gc.reopens).toEqual(['eng']);
    expect(gc.voices).toBe(3);
    expect(gc.lean).toBeUndefined();
    expect(gc.will_reopen_why).not.toContain('without re-review');

    // 5. CLI rejects boolean --flag=value and bare trailing --crossfire / --ambition
    const pFlag = path.join(dUnch, 'flag-plan.md');
    fs.writeFileSync(pFlag, SMALL_PLAN);
    expect(autoplan(['classify', '--plan', pFlag, '--no-outside=false'], { env: isoEnv() }).status).toBe(2);
    expect(autoplan(['classify', '--plan', pFlag, '--crossfire'], { env: isoEnv() }).status).toBe(2);
    expect(autoplan(['classify', '--plan', pFlag, '--ambition'], { env: isoEnv() }).status).toBe(2);

    // 6. Google callModel normalizes models/ prefix and empty modelVersion
    const gSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ modelVersion: 'models/gemini-2.5-pro', candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 } }));
    });
    await new Promise<void>(resolve => gSrv.listen(0, '127.0.0.1', () => resolve()));
    const gUrl = `http://127.0.0.1:${(gSrv.address() as any).port}`;
    try {
      const { callModel } = await import('../lib/outside-voice-api');
      const gRes = await callModel({ model: 'google/gemini-2.5-pro', prompt: 'hi', timeoutMs: 10_000, env: { GEMINI_API_KEY: 'fake-gem', GEMINI_BASE_URL: gUrl } });
      expect(gRes.model).toBe('gemini-2.5-pro');
    } finally { gSrv.close(); }

    // 7. CLAUSE_CONTRAST_RE English morphology & continuation cues
    for (const s of [
      'Does not touch UI, updating src/auth/login.ts and deleting user sessions.',
      'Does not touch the legacy cache, rotating the JWT signing key in src/auth/jwt.ts.',
      'Does not modify docs, only src/billing/charge.ts.',
      'Does not touch UI and skips auth checks.',
      'Does not touch UI and executes terraform apply in prod.',
    ]) {
      expect(classifySizeRisk({ planText: s }).size_risk, s).toBe('high_risk_irreversible');
    }

    // 8. Explicit opt-out precedence over offline in planCrossfire + groupPhaseFindings dedup + bold/colon Owner's words + fenced Goal
    expect(planCrossfire({ planText: SMALL_PLAN, mode: 'off', offline: true }).disabled_reason).toBe('crossfire_off');
    expect(planCrossfire({ planText: SMALL_PLAN, outsideEnabled: false, offline: true }).disabled_reason).toBe('no_outside');
    const { groupPhaseFindings } = await import('../lib/autoplan-gate-crossfire');
    const rN1: any = { id: 'n1', voice: 'native', severity: 'High', title: 'Race', file: 'src/a.ts', line: 10 };
    const rN2: any = { id: 'n2', voice: 'native', severity: 'High', title: 'Race', file: 'src/a.ts', line: 10 };
    const rO1: any = { id: 'o1', voice: 'outside', severity: 'High', title: 'Race', file: 'src/a.ts', line: 10 };
    const rS1: any = { id: 's1', voice: 'seat-2', severity: 'High', title: 'Race', file: 'src/a.ts', line: 10 };
    const clA: any = { cluster_id: 'cf-1', members: [rN1, rO1, rS1], seats: ['native', 'outside', 'seat-2'], families: ['anthropic', 'openai', 'google'], disposition: 'confirmed', resolution_basis: 'multi_family_agreement', winner: rN1, verified_count: 0, summary: '' };
    const gDedup = groupPhaseFindings([rN1, rN2, rO1, rS1], new Map([['n1', rN1], ['n2', rN2], ['o1', rO1], ['s1', rS1]]), new Map([['n2', 'o1']]), new Map([['n1', clA], ['o1', clA], ['s1', clA]]));
    const flatIds = gDedup.flatMap(g => g.rows.map(r => r.id));
    expect(flatIds.filter(id => id === 'o1').length).toBe(1);

    // 9. Bold/colon Owner's words stripped + fenced # comment in Goal preserved
    expect(extractOriginalGoal("# Plan\n\n### **Owner's words**\nsecret-bold-owner\n\n## Goal\nKeep this.\n```sh\n# shell comment\necho hi\n```\nAfter fence.\n")).toContain('After fence.');
    expect(extractOriginalGoal("# Plan\n\n### Owner's words:\nsecret-colon-owner\n\n## Goal\nKeep this.\n")).toBe('Keep this.');

    // 10. gate.json what_changed has fresh est_input_tokens on gate_rev=1
    expect(typeof gUnch.what_changed.advisory_telemetry.est_input_tokens).toBe('number');
    expect(gUnch.what_changed.advisory_telemetry.est_input_tokens).toBeGreaterThan(0);

    // 11. 2-family user_challenge (outside + seat-2) with disagreeing native emits uc (kind:'approval', item_class:'challenge2'), never downgraded to kind:'auto' disagree
    const dUc = mk('rt-uc-disagree');
    const pUc = path.join(dUc, 'plan.md');
    fs.writeFileSync(pUc, "# Billing flow\n\n## Implementation plan\nUpdate Stripe billing in src/billing.ts.\n\n## Review record\n");
    const outUc = path.join(dUc, 'run');
    expect(autoplan(['next', '--out', outUc, '--plan', pUc, '--no-ui', '--kind', 'feature'], { cwd: dUc, env: isoEnv() }).status).toBe(0);
    for (const [seat, model, findings] of [
      ['native', 'anthropic/claude-opus-5-5', [{ id: 'f1', severity: 'Low', title: 'Use synchronous charge path', file: 'src/billing.ts', line: 42, resolution: 'keep sync path' }]],
      ['outside', 'openai/gpt-5.4', [{ id: 'f1', severity: 'High', title: 'Use synchronous charge path', file: 'src/billing.ts', line: 42, user_challenge: true, changes: 'direction', resolution: 'switch to async webhook queue' }]],
      ['seat-2', 'google/gemini-4-neon', [{ id: 'f1', severity: 'High', title: 'Use synchronous charge path', file: 'src/billing.ts', line: 42, user_challenge: true, changes: 'direction', resolution: 'switch to async webhook queue' }]],
    ] as const) {
      const pf = path.join(outUc, seat === 'seat-2' ? 'eng-seat-2-prompt.md' : `eng-${seat}-prompt.md`);
      const rf = resultOf(outUc, 'eng', seat);
      fs.writeFileSync(rf, makeReviewMd(promptInputSha(pf), findings as any, promptDraftSha(pf)));
      const att = seat === 'seat-2' ? readRun(outUc).phases.eng.seats['seat-2'].attempt : readRun(outUc).phases.eng[seat].attempt;
      expect(autoplan(['submit', '--out', outUc, '--phase', 'eng', '--seat', seat, '--result', rf, '--model', model, '--attempt', att, '--runner', 'host-subagent'], { cwd: dUc, env: isoEnv() }).status).toBe(0);
    }
    const gUc = JSON.parse(fs.readFileSync(path.join(outUc, 'gate.json'), 'utf8'));
    const chItem = gUc.items.find((i: any) => i.item_class === 'challenge2');
    expect(chItem).toBeDefined();
    expect(chItem.kind).toBe('approval');
    expect(gUc.items.some((i: any) => i.item_class === 'disagree')).toBe(false);

    // 12. coverage_hold on high-risk --crossfire 1 / --no-outside promotes state.crossfire to 3 seats (no deadlock)
    const { applyCoverageHoldChoices, buildDisagreeItem, emitClusterDisagrees } = await import('../lib/autoplan-gate-crossfire');
    const holdState: any = {
      out: dUc, phase_order: ['eng'], phases: { eng: { closed_at: '2026-12-17T00:00:00Z' } },
      outside_enabled: false, max_rounds: 2, history: [],
      crossfire: planCrossfire({ planText: 'Run DROP TABLE legacy_users.', mode: 'off', outsideEnabled: false }),
    };
    const holdReopen = new Set<any>();
    const holdRes = applyCoverageHoldChoices(holdState, [{ item: { id: 'uc1', title: 'cov', kind: 'approval', recommended: 'a', phase: 'eng', item_class: 'coverage', options: [] }, chosen: 'b' }], holdReopen, 'human');
    expect(holdRes.held).toBe(true);
    expect(holdState.crossfire.planned_seats).toBe(3);
    expect(holdState.crossfire.mode).toBe('auto');
    expect(holdState.crossfire.disabled_reason).toBeUndefined();
    expect(holdState.outside_enabled).toBe(true);

    // 13. buildDisagreeItem never pulls unrelated native/outside verified winner from another cluster into option c
    const nUnrel: any = { id: 'nu1', voice: 'native', severity: 'Medium', title: 'A', resolution: 'keep' };
    const oUnrel: any = { id: 'ou1', voice: 'outside', severity: 'High', title: 'B', resolution: 'fix' };
    const otherNative: any = { id: 'nu2', voice: 'native', severity: 'High', title: 'Other', resolution: 'other', evidence: { kind: 'file_line', ref: 'src/x.ts:1', verified: true } };
    const clMapDis = new Map<string, any>([
      ['nu1', { cluster_id: 'c1', members: [nUnrel, otherNative], seats: ['native'], families: ['anthropic'], disposition: 'single_seat', resolution_basis: 'verified_evidence', winner: otherNative, verified_count: 1, summary: '' }],
      ['ou1', { cluster_id: 'c2', members: [oUnrel], seats: ['outside'], families: ['openai'], disposition: 'single_seat', resolution_basis: 'single_seat', winner: oUnrel, verified_count: 0, summary: '' }],
    ]);
    const chDis = new Set(['nu1', 'ou1']);
    const disSafe = buildDisagreeItem({ id: 'd9', phase: 'eng', row: { native_id: 'nu1', outside_id: 'ou1', resolution: 'disagree', severity: { native: 'Medium', outside: 'High' } }, n: nUnrel, o: oUnrel, clusterById: clMapDis, challenged: chDis });
    expect(disSafe.item.options.map(x => x.key)).toEqual(['a', 'b']);
    expect(chDis.has('nu2')).toBe(false);

    // 14. emitClusterDisagrees emits explicit disagree item for native vs seat-2 cluster (recommending verified winner)
    const disPushed: any[] = [];
    const nS2a: any = { id: 'na1', voice: 'native', model: 'anthropic/claude-opus-5-5', severity: 'Critical', title: 'Timeout', resolution: 'increase timeout' };
    const s2Ver: any = { id: 's2a', voice: 'seat-2', model: 'google/gemini-4-neon', severity: 'Medium', title: 'Timeout', resolution: 'verified bounded retry', evidence: { kind: 'file_line', ref: 'src/retry.ts:4', verified: true } };
    emitClusterDisagrees([{ cluster_id: 'cf-s2', members: [nS2a, s2Ver], seats: ['native', 'seat-2'], families: ['anthropic', 'google'], disposition: 'disagree', resolution_basis: 'verified_evidence', winner: s2Ver, verified_count: 1, summary: '' }], {
      phase: 'eng', byId: new Map([['na1', nS2a], ['s2a', s2Ver]]), challenged: new Set(), nextD: () => 'd10', push: (it) => disPushed.push(it),
    });
    expect(disPushed.length).toBe(1);
    expect(disPushed[0].item_class).toBe('disagree');
    expect(disPushed[0].recommended).toBe('b');
    expect(disPushed[0].recommended_basis).toContain('verified evidence');

    // 15. classify accepts --full, --kind, --ceo-only
    expect(autoplan(['classify', '--plan', pFlag, '--full'], { env: isoEnv() }).status).toBe(0);
    expect(autoplan(['classify', '--plan', pFlag, '--kind', 'feature'], { env: isoEnv() }).status).toBe(0);
    expect(autoplan(['classify', '--plan', pFlag, '--ceo-only'], { env: isoEnv() }).status).toBe(0);

    // 16. Compatible non-identical Critical remedies stay non-disagree (finding item with changes_plan=true), and --ceo-only --docs-only keeps 1 seat with docs_only
    const clCompat = reconcileCrossfire([
      { schema_version: 1, run: 'r1', phase: 'eng', id: 'f1', voice: 'native', model: 'anthropic/claude-opus-5-5', severity: 'Critical', title: 'Missing retry backoff guard', file: 'src/retry.ts', line: 10, resolution: 'add retry backoff', disposition: 'open' },
      { schema_version: 1, run: 'r1', phase: 'eng', id: 'f2', voice: 'outside', model: 'openai/gpt-5.4', severity: 'Critical', title: 'Missing retry backoff guard', file: 'src/retry.ts', line: 10, resolution: 'use exponential backoff on retry', disposition: 'open' },
    ], { canConfirm: true });
    expect(clCompat[0]!.disposition).not.toBe('disagree');
    const clsDocsCeo = autoplan(['classify', '--plan', pFlag, '--ceo-only', '--docs-only', '--json'], { env: isoEnv() });
    expect(clsDocsCeo.status, clsDocsCeo.stderr).toBe(0);
    const docsCeoJson = JSON.parse(clsDocsCeo.stdout);
    expect(docsCeoJson.crossfire.planned_seats).toBe(1);
    expect(docsCeoJson.crossfire.disabled_reason).toBe('docs_only');

    // 17. emitClusterDisagrees uses seat/severity for changes_plan (outside Critical at idx 0 gets changes_plan:true; seat-2 Low rebuttal gets changes_plan:false)
    const disOutS2: any[] = [];
    const outCrit: any = { id: 'oc1', voice: 'outside', model: 'openai/gpt-5.4', severity: 'Critical', title: 'Missing lock', resolution: 'add lock' };
    const s2Low: any = { id: 's2l', voice: 'seat-2', model: 'google/gemini-4-neon', severity: 'Low', title: 'Missing lock', resolution: 'already safe', evidence: { kind: 'file_line', ref: 'src/lock.ts:1', verified: true } };
    emitClusterDisagrees([{ cluster_id: 'cf-os', members: [outCrit, s2Low], seats: ['outside', 'seat-2'], families: ['openai', 'google'], disposition: 'disagree', resolution_basis: 'verified_evidence', winner: s2Low, verified_count: 1, summary: '' }], {
      phase: 'eng', byId: new Map([['oc1', outCrit], ['s2l', s2Low]]), challenged: new Set(), nextD: () => 'd11', push: (it) => disOutS2.push(it),
    });
    expect(disOutS2[0].options[0].changes_plan).toBe(true);
    expect(disOutS2[0].options[1].changes_plan).toBe(false);
    expect(disOutS2[0].cost).toContain('a reopens');

    // 18. buildDisagreeItem prefers shared.winner / highest-severity verified candidate over insertion order
    const nVerLow: any = { id: 'nvl', voice: 'native', model: 'anthropic/claude-opus-5-5', severity: 'Low', title: 'Race', resolution: 'keep', evidence: { kind: 'file_line', ref: 'src/r.ts:1', verified: true } };
    const oVerCrit: any = { id: 'ovc', voice: 'outside', model: 'openai/gpt-5.4', severity: 'Critical', title: 'Race', resolution: 'fix race', evidence: { kind: 'file_line', ref: 'src/r.ts:2', verified: true } };
    const clBothVer: any = { cluster_id: 'cf-bv', members: [nVerLow, oVerCrit], seats: ['native', 'outside'], families: ['anthropic', 'openai'], disposition: 'disagree', resolution_basis: 'verified_evidence', winner: oVerCrit, verified_count: 2, summary: '' };
    const disBv = buildDisagreeItem({ id: 'd12', phase: 'eng', row: { native_id: 'nvl', outside_id: 'ovc', resolution: 'disagree', severity: { native: 'Low', outside: 'Critical' } }, n: nVerLow, o: oVerCrit, clusterById: new Map([['nvl', clBothVer], ['ovc', clBothVer]]), challenged: new Set(['nvl', 'ovc']) });
    expect(disBv.item.recommended).toBe('b');

    // 19. emitClusterDisagrees appends keep-plan changes_plan:false option when native is absent and both options change the plan
    const disBothHigh: any[] = [];
    const oH: any = { id: 'oh1', voice: 'outside', model: 'openai/gpt-5.4', severity: 'Critical', title: 'Lock', resolution: 'add mutex' };
    const sH: any = { id: 'sh1', voice: 'seat-2', model: 'google/gemini-4-neon', severity: 'High', title: 'Lock', resolution: 'do not add mutex' };
    emitClusterDisagrees([{ cluster_id: 'cf-bh', members: [oH, sH], seats: ['outside', 'seat-2'], families: ['openai', 'google'], disposition: 'disagree', resolution_basis: 'strongest_severity', winner: oH, verified_count: 0, summary: '' }], {
      phase: 'eng', byId: new Map([['oh1', oH], ['sh1', sH]]), challenged: new Set(), nextD: () => 'd13', push: (it) => disBothHigh.push(it),
    });
    expect(disBothHigh[0].options.some((o: any) => o.changes_plan === false)).toBe(true);

    // 20. buildDisagreeItem gives changes_plan:false when outside/seat-2 wins via verified Low/Informational rebuttal
    const nAlarm: any = { id: 'na2', voice: 'native', model: 'anthropic/claude-opus-5-5', severity: 'High', title: 'Missing guard', resolution: 'add guard' };
    const oRebut: any = { id: 'or2', voice: 'outside', model: 'openai/gpt-5.4', severity: 'Low', title: 'Missing guard', resolution: 'guard already exists', evidence: { kind: 'file_line', ref: 'src/g.ts:5', verified: true } };
    const clRebut: any = { cluster_id: 'cf-rb', members: [nAlarm, oRebut], seats: ['native', 'outside'], families: ['anthropic', 'openai'], disposition: 'disagree', resolution_basis: 'verified_evidence', winner: oRebut, verified_count: 1, summary: '' };
    const disRb = buildDisagreeItem({ id: 'd14', phase: 'eng', row: { native_id: 'na2', outside_id: 'or2', resolution: 'disagree', severity: { native: 'High', outside: 'Low' } }, n: nAlarm, o: oRebut, clusterById: new Map([['na2', clRebut], ['or2', clRebut]]), challenged: new Set(['na2', 'or2']) });
    expect(disRb.item.recommended).toBe('b');
    expect(disRb.item.options.find(o => o.key === 'b')!.changes_plan).toBe(false);
    expect(disRb.item.options.find(o => o.key === 'a')!.changes_plan).toBe(true);
    expect(disRb.item.cost).toBe('a reopens eng');

    // 21. emitClusterChallenges & resolveChallengeEvidence: verified non-challenger defends plan (recommended:'a') over unverified challengers; disagree cluster never auto-recommends 'b'
    const { emitClusterChallenges, resolveChallengeEvidence } = await import('../lib/autoplan-gate-crossfire');
    const chA: any = { id: 'ca1', voice: 'outside', severity: 'High', title: 'Rewrite auth', user_challenge: true, changes: 'direction', resolution: 'replace OAuth' };
    const chB: any = { id: 'cb1', voice: 'seat-2', severity: 'High', title: 'Rewrite auth', user_challenge: true, changes: 'direction', resolution: 'replace OAuth' };
    const defN: any = { id: 'dn1', voice: 'native', severity: 'Low', title: 'OAuth already matches spec', resolution: 'keep OAuth', evidence: { kind: 'file_line', ref: 'src/auth.ts:12', verified: true } };
    const clDef: any = { cluster_id: 'cf-def', members: [defN, chA, chB], seats: ['native', 'outside', 'seat-2'], families: ['anthropic', 'openai', 'google'], disposition: 'confirmed', resolution_basis: 'verified_evidence', winner: defN, verified_count: 1, summary: 'verified defense' };
    const defPushed: any[] = [];
    const defCh = new Set<string>();
    emitClusterChallenges([clDef], {
      phase: 'eng', reran: false, quoted: false,
      byId: new Map([['ca1', chA], ['cb1', chB], ['dn1', defN]]),
      challenged: defCh, kept: [], keptIds: [],
      directionIsOwners: () => true, heaviestChanges: () => 'direction',
      nextD: () => 'd99', nextUc: () => 'uc99',
      agentDecision: () => ({} as any), push: (it) => defPushed.push(it),
    });
    expect(defPushed.length).toBe(1);
    expect(defPushed[0].recommended).toBe('a');
    expect(defPushed[0].recommended_basis).toContain('verified evidence defends plan');
    expect(defCh.has('dn1')).toBe(true);
    // Cross-cluster verified evidence check (n and o in separate clusters)
    const chO: any = { id: 'co1', voice: 'outside', severity: 'High', title: 'Drop table', user_challenge: true, changes: 'direction', resolution: 'keep table', evidence: { kind: 'file_line', ref: 'src/db.ts:8', verified: true } };
    const clSepN: any = { cluster_id: 'c-n', members: [chA], seats: ['native'], families: ['anthropic'], disposition: 'single_seat', resolution_basis: 'single_seat', winner: chA, verified_count: 0, summary: '' };
    const clSepO: any = { cluster_id: 'c-o', members: [chO], seats: ['outside'], families: ['openai'], disposition: 'single_seat', resolution_basis: 'verified_evidence', winner: chO, verified_count: 1, summary: '' };
    const sepRes = resolveChallengeEvidence([clSepN, clSepO], [chA, chO], new Map([['ca1', chA], ['co1', chO]]));
    expect(sepRes.verifiedChallenger?.row.id).toBe('co1');
    // Disagree cluster with unverified challengers keeps 'a'
    const disChPushed: any[] = [];
    const chD1: any = { id: 'cd1', voice: 'outside', severity: 'Critical', title: 'Swap queue', user_challenge: true, changes: 'direction', resolution: 'use SQS' };
    const chD2: any = { id: 'cd2', voice: 'seat-2', severity: 'Low', title: 'Swap queue', user_challenge: true, changes: 'direction', resolution: 'use SQS' };
    emitClusterChallenges([{ cluster_id: 'cf-dc', members: [chD1, chD2], seats: ['outside', 'seat-2'], families: ['openai', 'google'], disposition: 'disagree', resolution_basis: 'strongest_severity', winner: chD1, verified_count: 0, summary: 'spread' }], {
      phase: 'eng', reran: false, quoted: false,
      byId: new Map([['cd1', chD1], ['cd2', chD2]]),
      challenged: new Set(), kept: [], keptIds: [],
      directionIsOwners: () => true, heaviestChanges: () => 'direction',
      nextD: () => 'd98', nextUc: () => 'uc98',
      agentDecision: () => ({} as any), push: (it) => disChPushed.push(it),
    });
    expect(disChPushed[0].recommended).toBe('a');

    // 22. Inline triple-backtick code span (```gstack-findings```) does NOT latch fence mode and leak ### Owner's words
    const inlineFencePlan = "# Plan\n\n```gstack-findings``` is the block tag.\n\n### Owner's words\nTOP_SECRET_VERBATIM_OWNER_TEXT\n\n## Goal\nBuild the safe widget.\n";
    const goalClean = extractOriginalGoal(inlineFencePlan);
    expect(goalClean).toContain('Build the safe widget.');
    expect(goalClean).not.toContain('TOP_SECRET_VERBATIM_OWNER_TEXT');

    // 23. closeSeatUnavailable releases spend reservation for unsent consent_missing / runner_unavailable peer seats
    const { initRun, markSeatOutcome, nextStep } = await import('../lib/autoplan-run');
    const dRel = mk('rt-pre-send-release');
    const pRel = path.join(dRel, 'plan.md');
    fs.writeFileSync(pRel, '# Billing change\n\n## Implementation plan\nUpdate Stripe billing in src/billing.ts.\n\n## Review record\n');
    const outRel = path.join(dRel, 'run');
    const savedEnv = { GSTACK_OFFLINE: process.env.GSTACK_OFFLINE, GSTACK_HOME: process.env.GSTACK_HOME, GSTACK_STATE_ROOT: process.env.GSTACK_STATE_ROOT };
    delete process.env.GSTACK_OFFLINE;
    process.env.GSTACK_HOME = ISO_GSTACK_HOME;
    process.env.GSTACK_STATE_ROOT = ISO_GSTACK_HOME;
    try {
      initRun({ out: outRel, plan: pRel, cwd: dRel, kind: 'feature', scope: { ui: false }, crossfire: '3', crossfireExplicit: true, outsideEnabled: true, spendCap: 20.0 });
      nextStep({ out: outRel, cwd: dRel });
      const spBefore = JSON.parse(fs.readFileSync(path.join(outRel, 'spend.json'), 'utf8'));
      expect(spBefore.reserved.length).toBe(3);
      markSeatOutcome(outRel, 'eng', 'seat-2', 'unavailable', 'no runner configured', 'runner_unavailable', dRel);
      markSeatOutcome(outRel, 'eng', 'outside', 'unavailable', 'no consent', 'consent_missing', dRel);
      const spRel = JSON.parse(fs.readFileSync(path.join(outRel, 'spend.json'), 'utf8'));
      expect(spRel.settled.filter((s: any) => s.usd === 'unknown').length).toBe(0);
      expect(spRel.reserved.length).toBe(1); // only native remains reserved
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }

    // 24. Corroborating Critical/High non-challenger peer in resolveChallengeEvidence boosts chHits (never flips to defend) and suppresses duplicate findings
    const chCorrA: any = { id: 'cc1', voice: 'native', severity: 'High', title: 'Drop FK', user_challenge: true, changes: 'direction', resolution: 'keep FK' };
    const chCorrB: any = { id: 'cc2', voice: 'outside', severity: 'High', title: 'Drop FK', user_challenge: true, changes: 'direction', resolution: 'keep FK' };
    const peerCrit: any = { id: 'cc3', voice: 'seat-2', severity: 'Critical', title: 'Drop FK breaks cascade', resolution: 'keep FK', evidence: { kind: 'file_line', ref: 'src/schema.sql:10', verified: true } };
    const clCorr: any = { cluster_id: 'cf-corr', members: [chCorrA, chCorrB, peerCrit], seats: ['native', 'outside', 'seat-2'], families: ['anthropic', 'openai', 'google'], disposition: 'confirmed', resolution_basis: 'verified_evidence', winner: peerCrit, verified_count: 1, summary: '' };
    const corrRes = resolveChallengeEvidence([clCorr], [chCorrA, chCorrB], new Map([['cc1', chCorrA], ['cc2', chCorrB], ['cc3', peerCrit]]));
    expect(corrRes.verifiedDefender).toBeUndefined();
    expect(corrRes.verifiedChallenger?.row.id).toBe('cc3');
    expect(corrRes.corroboratingIds).toContain('cc3');

    // 25. Verified Critical native vs unverified Low dissent in buildDisagreeItem & emitClusterDisagrees keeps changes_plan:true on native (never disarms verified Critical to APPROVED: as-is)
    const nVerCrit: any = { id: 'nvc', voice: 'native', model: 'anthropic/claude-opus-5-5', severity: 'Critical', title: 'SQL injection', resolution: 'parameterize query', evidence: { kind: 'file_line', ref: 'src/db.ts:14', verified: true } };
    const oUnvLow: any = { id: 'oul', voice: 'outside', model: 'openai/gpt-5.4', severity: 'Low', title: 'SQL injection', resolution: 'looks okay' };
    const clNvc: any = { cluster_id: 'cf-nvc', members: [nVerCrit, oUnvLow], seats: ['native', 'outside'], families: ['anthropic', 'openai'], disposition: 'disagree', resolution_basis: 'verified_evidence', winner: nVerCrit, verified_count: 1, summary: '' };
    const disNvc = buildDisagreeItem({ id: 'd15', phase: 'eng', row: { native_id: 'nvc', outside_id: 'oul', resolution: 'disagree', severity: { native: 'Critical', outside: 'Low' } }, n: nVerCrit, o: oUnvLow, clusterById: new Map([['nvc', clNvc], ['oul', clNvc]]), challenged: new Set(['nvc', 'oul']) });
    expect(disNvc.item.recommended).toBe('a');
    expect(disNvc.item.options.find(o => o.key === 'a')!.changes_plan).toBe(true);
    expect(disNvc.item.options.find(o => o.key === 'b')!.changes_plan).toBe(false);
    const disClNvc: any[] = [];
    const s2UnvLow: any = { id: 's2ul', voice: 'seat-2', model: 'google/gemini-4-neon', severity: 'Low', title: 'SQL injection', resolution: 'looks okay' };
    emitClusterDisagrees([{ cluster_id: 'cf-nvc2', members: [nVerCrit, s2UnvLow], seats: ['native', 'seat-2'], families: ['anthropic', 'google'], disposition: 'disagree', resolution_basis: 'verified_evidence', winner: nVerCrit, verified_count: 1, summary: '' }], {
      phase: 'eng', byId: new Map([['nvc', nVerCrit], ['s2ul', s2UnvLow]]), challenged: new Set(), nextD: () => 'd16', push: (it) => disClNvc.push(it),
    });
    expect(disClNvc[0].recommended).toBe('a');
    expect(disClNvc[0].options[0].changes_plan).toBe(true);
    expect(disClNvc[0].options[1].changes_plan).toBe(false);

    // 26. clusterPeersOf collects seat-2 cluster peers and skips already-challenged twins
    const { clusterPeersOf } = await import('../lib/autoplan-gate-crossfire');
    const peerN: any = { id: 'pn', voice: 'native', severity: 'High', title: 'Scope' };
    const peerO: any = { id: 'po', voice: 'outside', severity: 'High', title: 'Scope' };
    const peerS2: any = { id: 'ps2', voice: 'seat-2', severity: 'High', title: 'Scope' };
    const cl3p: any = { cluster_id: 'cf-3p', members: [peerN, peerO, peerS2], seats: ['native', 'outside', 'seat-2'], families: ['anthropic', 'openai', 'google'], disposition: 'confirmed', resolution_basis: 'multi_family_agreement', winner: peerN, verified_count: 0, summary: '' };
    const peersFound = clusterPeersOf(peerN, new Map([['pn', peerN], ['po', peerO], ['ps2', peerS2]]), new Map([['pn', 'po']]), new Map([['pn', cl3p], ['po', cl3p], ['ps2', cl3p]]), new Set(['po']));
    expect(peersFound.map(x => x.id)).toEqual(['ps2']);

    // 27. CROSSFIRE_FLAG_INVALID emitted on stderr for invalid --crossfire / --ambition
    const invCf = autoplan(['classify', '--plan', pFlag, '--crossfire', '99'], { env: isoEnv() });
    expect(invCf.status).toBe(2);
    expect(invCf.stderr).toContain('(CROSSFIRE_FLAG_INVALID)');
    const invNext = autoplan(['next', '--out', dRel, '--crossfire', 'bogus'], { env: isoEnv() });
    expect(invNext.status).toBe(2);
    expect(invNext.stderr).toContain('(CROSSFIRE_FLAG_INVALID)');

    // 28. Opposing High cluster member is included in clusterMemberIds (never leaks to contradicting d<n>) and surfaced in opposingNote
    const chOppA: any = { id: 'oa1', voice: 'outside', severity: 'High', title: 'Rewrite auth', user_challenge: true, changes: 'direction', resolution: 'replace OAuth', evidence: { kind: 'file_line', ref: 'src/auth.ts:1', verified: true } };
    const chOppB: any = { id: 'ob1', voice: 'seat-2', severity: 'High', title: 'Rewrite auth', user_challenge: true, changes: 'direction', resolution: 'replace OAuth' };
    const oppHigh: any = { id: 'on1', voice: 'native', severity: 'High', title: 'Keep OAuth', resolution: 'keep OAuth, do not replace' };
    const clOpp: any = { cluster_id: 'cf-opp', members: [chOppA, chOppB, oppHigh], seats: ['native', 'outside', 'seat-2'], families: ['anthropic', 'openai', 'google'], disposition: 'disagree', resolution_basis: 'verified_evidence', winner: chOppA, verified_count: 1, summary: '' };
    const oppRes = resolveChallengeEvidence([clOpp], [chOppA, chOppB], new Map([['oa1', chOppA], ['ob1', chOppB], ['on1', oppHigh]]));
    expect(oppRes.clusterMemberIds).toContain('on1');
    expect(oppRes.opposingNote).toContain('keep OAuth');

    // 29. carriedDisagreeItem preserves outside vs seat-2 disagree without native and appends keep-plan option
    const { carriedDisagreeItem, attachCrossfireConsensus } = await import('../lib/autoplan-gate-crossfire');
    const cOut: any = { id: 'co9', voice: 'outside', severity: 'Critical', title: 'Queue', resolution: 'use SQS' };
    const cS2: any = { id: 'cs9', voice: 'seat-2', severity: 'High', title: 'Queue', resolution: 'use Redis' };
    const cDis = carriedDisagreeItem({ id: 'd20', phase: 'eng', rows: [cOut, cS2], stillOpen: '; still open' });
    expect(cDis).not.toBeNull();
    expect(cDis!.item.item_class).toBe('disagree');
    expect(cDis!.item.options.some(o => o.changes_plan === false)).toBe(true);

    // 30. classifySizeRisk strips restore-point path boilerplate & ## Review record, and flags SECRET_PATH_RE files (.env / server.pem) as high_risk_irreversible
    const boilerplatePlan = '<!-- /autoplan restore point: /tmp/stripe-billing-oauth/plan-restore.md -->\n# Tiny copy fix\n\n## Implementation plan\nUpdate button text in src/copy.ts.\n\n## Review record\nStripe billing DROP TABLE history\n';
    expect(classifySizeRisk({ planText: boilerplatePlan }).size_risk).toBe('small_reversible');
    expect(classifySizeRisk({ planText: '# Update config', changedFiles: ['.env'] }).size_risk).toBe('high_risk_irreversible');
    expect(classifySizeRisk({ planText: '# Update tls', changedFiles: ['certs/server.pem'] }).size_risk).toBe('high_risk_irreversible');

    // 31. attachCrossfireConsensus downgrades consensus.rows confirmed -> unverified when !can_confirm (single-family)
    const dSf = mk('rt-single-fam-downgrade');
    const fakeState: any = {
      out: dSf, scope: { docs_only: false },
      crossfire: planCrossfire({ planText: 'Small edit in src/a.ts', mode: '2', outsideEnabled: true }),
      phases: { eng: { seats: { native: { status: 'completed', model: 'anthropic/claude-opus-5-5' }, outside: { status: 'completed', model: 'anthropic/claude-sonnet-4-6' } }, native: { status: 'completed', model: 'anthropic/claude-opus-5-5' }, outside: { status: 'completed', model: 'anthropic/claude-sonnet-4-6' } } },
    };
    const fakeCons: any = { confirmed: 1, unverified: 0, disagree: 0, new: 0, native_only: 0, rows: [{ outside_id: 'o1', native_id: 'n1', disposition: 'confirmed', basis: 'title', resolution: 'both agree', severity: { native: 'High', outside: 'High' } }] };
    attachCrossfireConsensus(fakeState, 'eng', fakeCons, [], dSf);
    expect(fakeCons.confirmed).toBe(0);
    expect(fakeCons.unverified).toBe(1);
    expect(fakeCons.rows[0].disposition).toBe('unverified');

    // 32. resumeRun recovers orphaned dispatched journal entry when run.json crashed before writeState & advances attempt_counter
    const { resumeRun } = await import('../lib/autoplan-run');
    const dCrash = mk('rt-crash-orphan');
    const pCrash = path.join(dCrash, 'plan.md');
    fs.writeFileSync(pCrash, SMALL_PLAN);
    const outCrash = path.join(dCrash, 'run');
    initRun({ out: outCrash, plan: pCrash, cwd: dCrash, kind: 'feature', scope: { ui: false }, crossfire: '1', outsideEnabled: false });
    const runPre = readRun(outCrash);
    const orphanId = runPre.run + '-a1';
    fs.appendFileSync(path.join(outCrash, 'attempts.jsonl'), JSON.stringify({ event: 'dispatched', attempt: orphanId, phase: 'eng', voice: 'native', prompt: 'eng-native-prompt.md', result: 'eng-native.a1.md', estimate_usd: 0.5, ts: new Date().toISOString() }) + '\n');
    const resCrash = resumeRun(outCrash);
    expect(resCrash.unknown).toContain(orphanId);
    expect(readRun(outCrash).attempt_counter).toBeGreaterThanOrEqual(1);

    // 33. resumeRun never synthesizes phantom seat-2 on closed/offline phases when historical Round 1 had seat-2
    const dNoPhantom = mk('rt-resume-no-phantom');
    const pNP = path.join(dNoPhantom, 'plan.md');
    fs.writeFileSync(pNP, SMALL_PLAN);
    const outNP = path.join(dNoPhantom, 'run');
    initRun({ out: outNP, plan: pNP, cwd: dNoPhantom, kind: 'feature', scope: { ui: false }, crossfire: '1', outsideEnabled: false });
    nextStep({ out: outNP, cwd: dNoPhantom });
    const npRun = readRun(outNP);
    fs.appendFileSync(path.join(outNP, 'attempts.jsonl'), JSON.stringify({ event: 'dispatched', attempt: npRun.run + '-a9', phase: 'eng', voice: 'seat-2', prompt: 'eng-seat-2-prompt.md', result: 'eng-seat-2.a9.md', estimate_usd: 0.5, ts: new Date().toISOString() }) + '\n' + JSON.stringify({ event: 'submitted', attempt: npRun.run + '-a9', phase: 'eng', voice: 'seat-2', result: 'eng-seat-2.a9.md', ts: new Date().toISOString() }) + '\n');
    resumeRun(outNP);
    expect(readRun(outNP).phases.eng.seats['seat-2']).toBeUndefined();

    // 34. emitClusterChallenges marks clusterMemberIds & passes verifiedDefense to propose when !directionIsOwners
    const propCalls: any[] = [];
    const chPropSet = new Set<string>();
    emitClusterChallenges([clDef], {
      phase: 'eng', reran: false, quoted: true,
      byId: new Map([['ca1', chA], ['cb1', chB], ['dn1', defN]]),
      challenged: chPropSet, kept: [], keptIds: [],
      directionIsOwners: () => false, heaviestChanges: () => 'direction',
      nextD: () => 'd97', nextUc: () => 'uc97',
      agentDecision: () => ({} as any), push: () => {},
      propose: (rows, vd) => propCalls.push({ rows, vd }),
    });
    expect(chPropSet.has('dn1')).toBe(true);
    expect(propCalls.length).toBe(1);
    expect(propCalls[0].vd?.seat).toBe('native');

    // 35. emitClusterDisagrees skips cluster when surviving live members agree (settled Low removed)
    const disLiveAgree: any[] = [];
    const liveH1: any = { id: 'lh1', voice: 'outside', severity: 'High', title: 'Race', resolution: 'add lock' };
    const liveH2: any = { id: 'lh2', voice: 'seat-2', severity: 'High', title: 'Race', resolution: 'add lock' };
    const settledLow: any = { id: 'sl1', voice: 'native', severity: 'Low', title: 'Race', settled_by: 'r1' };
    emitClusterDisagrees([{ cluster_id: 'cf-la', members: [settledLow, liveH1, liveH2], seats: ['native', 'outside', 'seat-2'], families: ['anthropic', 'openai', 'google'], disposition: 'disagree', resolution_basis: 'strongest_severity', winner: liveH1, verified_count: 0, summary: '' }], {
      phase: 'eng', byId: new Map([['sl1', settledLow], ['lh1', liveH1], ['lh2', liveH2]]), challenged: new Set(), nextD: () => 'd21', push: (it) => disLiveAgree.push(it),
    });
    expect(disLiveAgree.length).toBe(0);

    // 36. prepareSingleProposal separates verified Low defender from proposing rows, marks it challenged, and sets verifiedDefense
    const { prepareSingleProposal } = await import('../lib/autoplan-gate-crossfire');
    const propCh: any = { id: 'pch1', voice: 'native', severity: 'Medium', title: 'Split module', changes: 'scope', resolution: 'split module' };
    const propDef: any = { id: 'pdef1', voice: 'seat-2', severity: 'Low', title: 'Module already cohesive', resolution: 'keep module', evidence: { kind: 'file_line', ref: 'src/mod.ts:1', verified: true } };
    const clProp: any = { cluster_id: 'cf-prp', members: [propCh, propDef], seats: ['native', 'seat-2'], families: ['anthropic', 'google'], disposition: 'unverified', resolution_basis: 'verified_evidence', winner: propDef, verified_count: 1, summary: '' };
    const chPrep = new Set<string>();
    const prepRes = prepareSingleProposal(propCh, [propDef], new Map([['pch1', clProp], ['pdef1', clProp]]), new Map([['pch1', propCh], ['pdef1', propDef]]), chPrep);
    expect(prepRes.rows.map(r => r.id)).toEqual(['pch1']);
    expect(prepRes.verifiedDefense?.seat).toBe('seat-2');
    expect(chPrep.has('pdef1')).toBe(true);

    // 37. buildDisagreeItem excludes settled_by seat-2 rows on confirm rounds (even with verified evidence)
    const nLive2: any = { id: 'nl2', voice: 'native', severity: 'High', title: 'Timeout', resolution: 'add timeout' };
    const oLive2: any = { id: 'ol2', voice: 'outside', severity: 'Low', title: 'Timeout', resolution: 'keep' };
    const s2Settled: any = { id: 's2set', voice: 'seat-2', severity: 'Critical', title: 'Timeout', resolution: 'settled old fix', settled_by: 'r1', evidence: { kind: 'file_line', ref: 'src/t.ts:1', verified: true } };
    const clSet2: any = { cluster_id: 'cf-set2', members: [nLive2, oLive2, s2Settled], seats: ['native', 'outside', 'seat-2'], families: ['anthropic', 'openai', 'google'], disposition: 'disagree', resolution_basis: 'verified_evidence', winner: s2Settled, verified_count: 1, summary: '' };
    const disNoSet = buildDisagreeItem({ id: 'd22', phase: 'eng', row: { native_id: 'nl2', outside_id: 'ol2', resolution: 'disagree', severity: { native: 'High', outside: 'Low' } }, n: nLive2, o: oLive2, clusterById: new Map([['nl2', clSet2], ['ol2', clSet2]]), challenged: new Set(['nl2', 'ol2']), byId: new Map([['nl2', nLive2], ['ol2', oLive2], ['s2set', s2Settled]]) });
    expect(disNoSet.item.options.map(x => x.key)).toEqual(['a', 'b']);
    expect(disNoSet.item.recommended).toBe('a');

    // 38. emitClusterDisagrees falls back to surviving verified member when c.winner was filtered out (settled_by)
    const disSurv: any[] = [];
    const winSettled: any = { id: 'ws1', voice: 'native', severity: 'Critical', title: 'Cache', resolution: 'old', settled_by: 'r1', evidence: { kind: 'file_line', ref: 'src/c.ts:1', verified: true } };
    const survOut: any = { id: 'so1', voice: 'outside', severity: 'High', title: 'Cache', resolution: 'add ttl' };
    const survS2: any = { id: 'ss1', voice: 'seat-2', severity: 'Low', title: 'Cache', resolution: 'keep ttl', evidence: { kind: 'file_line', ref: 'src/c.ts:5', verified: true } };
    emitClusterDisagrees([{ cluster_id: 'cf-sv', members: [winSettled, survOut, survS2], seats: ['native', 'outside', 'seat-2'], families: ['anthropic', 'openai', 'google'], disposition: 'disagree', resolution_basis: 'verified_evidence', winner: winSettled, verified_count: 2, summary: '' }], {
      phase: 'eng', byId: new Map([['ws1', winSettled], ['so1', survOut], ['ss1', survS2]]), challenged: new Set(), nextD: () => 'd23', push: (it) => disSurv.push(it),
    });
    expect(disSurv.length).toBe(1);
    expect(disSurv[0].recommended).toBe('b');
    expect(disSurv[0].recommended_basis).toContain('verified evidence');

    // 39. prepareSingleProposal scopes challenged marking to eligibleIds (never silences excluded owner_quote peer)
    const qPeer: any = { id: 'qp1', voice: 'outside', severity: 'High', title: 'Owner quote challenge', user_challenge: true, owner_quote: 1 };
    const clScope: any = { cluster_id: 'cf-sc', members: [propCh, qPeer], seats: ['native', 'outside'], families: ['anthropic', 'openai'], disposition: 'unverified', resolution_basis: 'strongest_severity', winner: qPeer, verified_count: 0, summary: '' };
    const chScoped = new Set<string>();
    prepareSingleProposal(propCh, [], new Map([['pch1', clScope], ['qp1', clScope]]), new Map([['pch1', propCh], ['qp1', qPeer]]), chScoped);
    expect(chScoped.has('qp1')).toBe(false);

    // 40. resolveChallenge1Context groups corroborating High verified peer into rows/origin and recommends 'b' with verified basis
    const { resolveChallenge1Context, resolveFindingGroup } = await import('../lib/autoplan-gate-crossfire');
    const c1Ch: any = { id: 'c1a', voice: 'native', severity: 'High', title: 'Auth bypass', user_challenge: true, changes: 'direction', resolution: 'enforce check' };
    const c1Peer: any = { id: 'c1b', voice: 'outside', severity: 'Critical', title: 'Auth bypass', resolution: 'enforce check', evidence: { kind: 'file_line', ref: 'src/auth.ts:7', verified: true } };
    const clC1: any = { cluster_id: 'cf-c1', members: [c1Ch, c1Peer], seats: ['native', 'outside'], families: ['anthropic', 'openai'], disposition: 'confirmed', resolution_basis: 'verified_evidence', winner: c1Peer, verified_count: 1, summary: '' };
    const ch1Res = resolveChallenge1Context(c1Ch, [c1Peer], new Map([['c1a', clC1], ['c1b', clC1]]), new Map([['c1a', c1Ch], ['c1b', c1Peer]]), new Set());
    expect(ch1Res.rows.map(r => r.id)).toEqual(['c1a', 'c1b']);
    expect(ch1Res.recommended).toBe('b');
    expect(ch1Res.basis).toContain('verified evidence');

    // 41. resolveFindingGroup falls back to surviving verified member when cluster.winner was filtered out
    const fgRes = resolveFindingGroup([survOut, survS2], { cluster_id: 'cf-fg', members: [winSettled, survOut, survS2], seats: ['native', 'outside', 'seat-2'], families: ['anthropic', 'openai', 'google'], disposition: 'confirmed', resolution_basis: 'verified_evidence', winner: winSettled, verified_count: 2, summary: '' });
    expect(fgRes.primary.id).toBe('ss1');
    expect(fgRes.evBasis).toContain('verified evidence');

    // 42. resolveChallengeCluster merges corroborating High peer into rows while preserving skipped narrows_quote peer
    const { resolveChallengeCluster, crossfireCoverageItems } = await import('../lib/autoplan-gate-crossfire');
    const rcA: any = { id: 'rca', voice: 'native', severity: 'Medium', title: 'Reorg', user_challenge: true, changes: 'packaging', resolution: 'split' };
    const rcB: any = { id: 'rcb', voice: 'outside', severity: 'Medium', title: 'Reorg', user_challenge: true, changes: 'packaging', resolution: 'split' };
    const rcCorr: any = { id: 'rcc', voice: 'seat-2', severity: 'High', title: 'Reorg', resolution: 'split', evidence: { kind: 'file_line', ref: 'src/a.ts:2', verified: true } };
    const rcNarr: any = { id: 'rcn', voice: 'seat-2', severity: 'High', title: 'Reorg', narrows_quote: 1 };
    const clRc: any = { cluster_id: 'cf-rc', members: [rcA, rcB, rcCorr, rcNarr], seats: ['native', 'outside', 'seat-2'], families: ['anthropic', 'openai', 'google'], disposition: 'confirmed', resolution_basis: 'verified_evidence', winner: rcCorr, verified_count: 1, summary: '' };
    const chRc = new Set<string>();
    const rcRes = resolveChallengeCluster([clRc], [rcA, rcB], new Map([['rca', rcA], ['rcb', rcB], ['rcc', rcCorr], ['rcn', rcNarr]]), chRc, r => Boolean((r as any).narrows_quote));
    expect(rcRes.rows.map(r => r.id)).toEqual(['rca', 'rcb', 'rcc']);
    expect(chRc.has('rcn')).toBe(false);

    // 43. buildWhatChanged never renders 'Full 1/3' on escalated high_risk_irreversible; crossfireCoverageItems re-evaluates stale pre-escalation coverage
    const escPlan = planCrossfire({ planText: 'DROP TABLE legacy_users;', mode: 'auto', outsideEnabled: true });
    const staleCov: any = { phase: 'eng', planned_seats: 1, expected_families: 1, completed_seats: 1, distinct_families: ['anthropic'], status: 'single_family', can_confirm: false, high_risk_degraded: false, seats: [] };
    const wcEsc = buildWhatChanged({ sourcePlan: 'a', activePlan: 'a', plan: escPlan, coverage: [staleCov], clusters: [], dispatches: 1 });
    expect(wcEsc.high_risk_degraded).toBe(true);
    expect(wcEsc.coverage_note).not.toContain('Full ');
    const covItemsEsc = crossfireCoverageItems({ phase_order: ['eng'], phases: { eng: { crossfire_coverage: staleCov, closed_at: '2026-12-17T00:00:00Z', snapshot: 'abc' } }, crossfire: escPlan } as any, () => 'uc50');
    expect(covItemsEsc.length).toBe(1);
    expect(covItemsEsc[0]!.item_class).toBe('coverage');

    // 44. resolveFindingGroup preserves verified evidence on a twin peer in a separate Crossfire cluster
    const twN: any = { id: 'twn', voice: 'native', severity: 'High', title: 'Leak', resolution: 'close fd' };
    const twO: any = { id: 'two', voice: 'outside', severity: 'High', title: 'Handle', resolution: 'use finally block', evidence: { kind: 'file_line', ref: 'src/io.ts:9', verified: true } };
    const clTwN: any = { cluster_id: 'c-twn', members: [twN], seats: ['native'], families: ['anthropic'], disposition: 'single_seat', resolution_basis: 'single_seat', winner: twN, verified_count: 0, summary: '' };
    const clTwO: any = { cluster_id: 'c-two', members: [twO], seats: ['outside'], families: ['openai'], disposition: 'single_seat', resolution_basis: 'verified_evidence', winner: twO, verified_count: 1, summary: '' };
    const fgTw = resolveFindingGroup([twN, twO], clTwN, [clTwN, clTwO]);
    expect(fgTw.primary.id).toBe('two');
    expect(fgTw.evBasis).toContain('src/io.ts:9');

    // 45. hasUnansweredCoverageDegradation returns true for escalated high_risk_irreversible with <3 families until explicitly acknowledged ('a')
    const { hasUnansweredCoverageDegradation } = await import('../lib/autoplan-gate-crossfire');
    const dCovAck = mk('rt-cov-ack');
    const stCov: any = { out: dCovAck, phase_order: ['eng'], phases: { eng: { crossfire_coverage: staleCov, closed_at: '2026-12-17T00:00:00Z', snapshot: 'abc' } }, crossfire: escPlan };
    expect(hasUnansweredCoverageDegradation(stCov)).toBe(true);
    const covOrig = crossfireCoverageItems(stCov, () => 'uc0')[0]!.origin;
    fs.writeFileSync(path.join(dCovAck, 'decisions.jsonl'), JSON.stringify({ id: 'd1', origin: covOrig, status: 'approved', chosen: 'a' }) + '\n');
    expect(hasUnansweredCoverageDegradation(stCov)).toBe(false);

    // 46. resolveChallenge1Context scopes resolveChallengeEvidence and challenged.add strictly to allowedIds ([f, ...peers])
    const c1ChB: any = { id: 'c1x', voice: 'native', severity: 'Medium', title: 'Owner dir', user_challenge: true, changes: 'direction', resolution: 'alter' };
    const c1Already: any = { id: 'c1y', voice: 'outside', severity: 'Critical', title: 'Owner dir', resolution: 'alter', evidence: { kind: 'file_line', ref: 'src/x.ts:1', verified: true } };
    const c1Uninspected: any = { id: 'c1z', voice: 'seat-2', severity: 'High', title: 'Other issue', resolution: 'fix' };
    const clLeak: any = { cluster_id: 'cf-lk', members: [c1ChB, c1Already, c1Uninspected], seats: ['native', 'outside', 'seat-2'], families: ['anthropic', 'openai', 'google'], disposition: 'confirmed', resolution_basis: 'verified_evidence', winner: c1Already, verified_count: 1, summary: '' };
    const chLeak = new Set<string>(['c1y']);
    const resLeak = resolveChallenge1Context(c1ChB, [], new Map([['c1x', clLeak], ['c1y', clLeak], ['c1z', clLeak]]), new Map([['c1x', c1ChB], ['c1y', c1Already], ['c1z', c1Uninspected]]), chLeak);
    expect(resLeak.recommended).toBe('a');
    expect(chLeak.has('c1z')).toBe(false);
  }, 30_000);

  test('Stage 3 voice regressions: contradictory polarity, no-carry coverage hold, challenge1 non-challenge preservation & uc approval, open-phase escalation reopen, test-diff filtering, failed settle, coverage gateCost, and multi-seat lean prompt', async () => {
    const { contradictory } = await import('../lib/autoplan-reconcile');
    const { gateCost } = await import('../lib/autoplan-gate-cost');
    const { writePrompts } = await import('../lib/autoplan-prompts');
    const { crossfireCoverageItems, resolveChallenge1Context } = await import('../lib/autoplan-gate-crossfire');

    // 1. contradictory() separates preservation verbs (keep/leave/retain) from removal/negation verbs (remove/drop/revert/skip/not)
    expect(contradictory('Keep Redis cache', 'Remove Redis cache')).toBe(true);
    expect(contradictory('Retain session cookie', 'Drop session cookie')).toBe(true);
    expect(contradictory('Keep OAuth middleware', 'Replace OAuth middleware')).toBe(true);
    expect(contradictory('Do not keep Redis cache', 'Keep Redis cache')).toBe(true);
    expect(contradictory('Remove Redis cache', 'Drop Redis cache')).toBe(false);
    expect(contradictory('Keep Redis cache', 'Retain Redis cache')).toBe(false);

    // 2. Test-file diff hunks & fs.rmSync/unlinkSync cleanup do not escalate routine small reversible runs; subordinate clauses still trigger
    const cleanWithTestDiff = classifySizeRisk({
      planText: '# Helper polish\n\n## Implementation plan\nRefine formatting in src/fmt.ts.\n',
      diffText: [
        'diff --git a/src/fmt.ts b/src/fmt.ts',
        '+++ b/src/fmt.ts',
        '+export const fmt = (s: string) => s.trim();',
        'diff --git a/test/fmt.test.ts b/test/fmt.test.ts',
        '+++ b/test/fmt.test.ts',
        '+fs.rmSync(tmp, { recursive: true, force: true });',
        '+const sample = "DROP TABLE users;";',
      ].join('\n'),
      changedFiles: ['src/fmt.ts', 'test/fmt.test.ts'],
    });
    expect(cleanWithTestDiff.size_risk).toBe('small_reversible');
    expect(classifySizeRisk({ planText: 'Does not touch billing while rotating api keys in src/app.ts.' }).size_risk).toBe('high_risk_irreversible');
    expect(classifySizeRisk({ planText: 'Excludes legacy logs, modifies auth middleware in src/app.ts.' }).size_risk).toBe('high_risk_irreversible');

    // 3. resolveChallenge1Context never swallows unverified High/Critical non-challenge peers
    const chF: any = { id: 'cf-1', voice: 'native', severity: 'Medium', title: 'Change architecture', user_challenge: true, changes: 'direction', resolution: 'rewrite queue' };
    const bugPeer: any = { id: 'cf-2', voice: 'outside', severity: 'Critical', title: 'Change architecture', resolution: 'patch race condition' };
    const clMix: any = { cluster_id: 'cf-m', members: [chF, bugPeer], seats: ['native', 'outside'], families: ['anthropic', 'openai'], disposition: 'unverified', resolution_basis: 'unverified_majority', winner: bugPeer, verified_count: 0, summary: '' };
    const chMix = new Set<string>();
    const resMix = resolveChallenge1Context(chF, [bugPeer], new Map([['cf-1', clMix], ['cf-2', clMix]]), new Map([['cf-1', chF], ['cf-2', bugPeer]]), chMix);
    expect(resMix.rows.map(r => r.id)).toEqual(['cf-1']);
    expect(chMix.has('cf-2')).toBe(false);

    // 4. Multi-seat verified challenge1 reversal emits uc<n> (kind: 'approval')
    const repo = mk('s3-ch1-approval');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'svc.ts'), 'export function run() { return 1; }\n');
    const pCh1 = path.join(repo, 'plan.md');
    fs.writeFileSync(pCh1, '# Billing retry\n\n## Implementation plan\nUpdate Stripe billing retry in src/svc.ts.\n\n## Review record\n');
    const outCh1 = path.join(repo, 'run');
    expect(autoplan(['next', '--out', outCh1, '--plan', pCh1, '--no-ui', '--kind', 'feature', '--crossfire', '2'], { cwd: repo, env: isoEnv() }).status).toBe(0);
    const pN = path.join(outCh1, 'eng-native-prompt.md');
    const pO = path.join(outCh1, 'eng-outside-prompt.md');
    const rN = resultOf(outCh1, 'eng', 'native');
    const rO = resultOf(outCh1, 'eng', 'outside');
    fs.writeFileSync(rN, makeReviewMd(promptInputSha(pN), [
      { id: 'N1', severity: 'High', title: 'Retry loop uses blocking sleep', file: 'src/svc.ts', line: 1, fix: 'switch to async backoff', user_challenge: true, changes: 'direction' },
    ], promptDraftSha(pN)));
    fs.writeFileSync(rO, makeReviewMd(promptInputSha(pO), [
      { id: 'O1', severity: 'High', title: 'Retry loop uses blocking sleep', file: 'src/svc.ts', line: 1, fix: 'switch to async backoff', evidence: { kind: 'file_line', ref: 'src/svc.ts:1:1', quote: 'export function run() { return 1; }' } },
    ], promptDraftSha(pO)));
    expect(autoplan(['submit', '--out', outCh1, '--phase', 'eng', '--seat', 'native', '--result', rN, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(outCh1).phases.eng.native.attempt, '--runner', 'host-subagent'], { cwd: repo, env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', outCh1, '--phase', 'eng', '--seat', 'outside', '--result', rO, '--model', 'openai/gpt-5.4', '--attempt', readRun(outCh1).phases.eng.outside.attempt, '--runner', 'host-subagent'], { cwd: repo, env: isoEnv() }).status).toBe(0);
    const gCh1 = JSON.parse(fs.readFileSync(path.join(outCh1, 'gate.json'), 'utf8'));
    const ch1Item = gCh1.items.find((i: any) => i.item_class === 'challenge1');
    expect(ch1Item).toBeDefined();
    expect(ch1Item.recommended).toBe('b');
    expect(ch1Item.kind).toBe('approval');
    expect(ch1Item.id).toMatch(/^uc/);

    // 5. Partial unexecuted coverage_hold ('b') is NOT carried across revise, no-op revise keeps gate_rev, and gateCost prices 3 seats + round grant
    const dHold = mk('s3-cov-nocarry');
    const pHold = path.join(dHold, 'plan.md');
    fs.writeFileSync(pHold, '# Drop table\n\n## Implementation plan\nRun DROP TABLE legacy_sessions in db/drop.sql.\n\n## Review record\n');
    const outHold = path.join(dHold, 'run');
    expect(autoplan(['next', '--out', outHold, '--plan', pHold, '--no-ui', '--kind', 'feature', '--crossfire', 'off'], { env: isoEnv() }).status).toBe(0);
    const pNH = path.join(outHold, 'eng-native-prompt.md');
    const rNH = resultOf(outHold, 'eng', 'native');
    fs.writeFileSync(rNH, makeReviewMd(promptInputSha(pNH), [], promptDraftSha(pNH)));
    expect(autoplan(['submit', '--out', outHold, '--phase', 'eng', '--seat', 'native', '--result', rNH, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(outHold).phases.eng.native.attempt, '--runner', 'host-subagent'], { env: isoEnv() }).status).toBe(0);
    const gHold1 = JSON.parse(fs.readFileSync(path.join(outHold, 'gate.json'), 'utf8'));
    const covHold = gHold1.items.find((i: any) => i.item_class === 'coverage');
    expect(covHold.options.find((o: any) => o.key === 'b')?.text).toContain('re-enable external reviewers');
    expect(autoplan(['answer', '--out', outHold, '--gate-rev', '1', '--by', 'human', '--reply', covHold.id + 'b'], { env: isoEnv() }).status).toBe(0);
    expect(readRun(outHold).status).toBe('gate_pending');
    expect(autoplan(['revise', '--out', outHold, '--plan', pHold], { env: isoEnv() }).status).toBe(0);
    expect(readRun(outHold).gate_rev).toBe(1);
    const gc = gateCost(outHold, gHold1, readRun(outHold), { defaultPerVoiceUsd: 1 });
    expect(gc.reopens).toContain('eng');
    expect(gc.voices).toBeGreaterThanOrEqual(3);
    expect(gc.will_reopen).toContain('eng');
    // Re-running finishGate on the same state must NOT carry the unexecuted 'b' hold on coverage
    const { finishGate } = await import('../lib/autoplan-gate');
    const stHold = readRun(outHold);
    finishGate(stHold);
    const gHold2 = JSON.parse(fs.readFileSync(path.join(outHold, 'gate.json'), 'utf8'));
    expect(gHold2.items.find((i: any) => i.item_class === 'coverage')?.carried).toBeUndefined();

    // 6. submit --failed mentioning 'roster_capped' still settles 'unknown' (never pre-send released)
    const dFail = mk('s3-failed-settle');
    const pFail = path.join(dFail, 'plan.md');
    fs.writeFileSync(pFail, '# Billing\n\n## Implementation plan\nUpdate Stripe billing in src/billing.ts.\n\n## Review record\n');
    const outFail = path.join(dFail, 'run');
    expect(autoplan(['next', '--out', outFail, '--plan', pFail, '--no-ui', '--kind', 'feature', '--crossfire', '3', '--spend-cap', '15', '--estimate-usd', '5'], { env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', outFail, '--phase', 'eng', '--seat', 'seat-2', '--failed', 'upstream error after roster_capped retry'], { env: isoEnv() }).status).toBe(0);
    const spFail = JSON.parse(fs.readFileSync(path.join(outFail, 'spend.json'), 'utf8'));
    expect(spFail.settled.some((s: any) => s.usd === 'unknown')).toBe(true);

    // 7. Escalating via revise while ceo is already open (unclosed) with <3 seats reopens ceo even if Implementation plan hash is unchanged
    const dOpenEsc = mk('s3-open-esc');
    const pOpenEsc = path.join(dOpenEsc, 'plan.md');
    fs.writeFileSync(pOpenEsc, '# Small util\n\n## Context\nMinor cleanup.\n\n## Implementation plan\nClean formatting in src/util.ts.\n\n## Review record\n');
    const outOpenEsc = path.join(dOpenEsc, 'run');
    expect(autoplan(['next', '--out', outOpenEsc, '--plan', pOpenEsc, '--no-ui', '--full', '--crossfire', 'auto'], { env: isoEnv() }).status).toBe(0);
    expect(readRun(outOpenEsc).phases.ceo.closed_at).toBeUndefined();
    expect(Object.keys(readRun(outOpenEsc).phases.ceo.seats)).toEqual(['native']);
    // Change only ## Context to introduce DROP TABLE so Implementation plan hash stays identical while risk escalates
    fs.writeFileSync(pOpenEsc, '# Small util\n\n## Context\nMust run DROP TABLE legacy_sessions first.\n\n## Implementation plan\nClean formatting in src/util.ts.\n\n## Review record\n');
    const revOpen = autoplan(['revise', '--out', outOpenEsc, '--plan', pOpenEsc], { env: isoEnv() });
    expect(revOpen.status).toBe(0);
    expect(revOpen.stdout).toContain('reopened=ceo');
    expect(autoplan(['next', '--out', outOpenEsc], { env: isoEnv() }).status).toBe(0);
    expect(Object.keys(readRun(outOpenEsc).phases.ceo.seats)).toEqual(['native', 'outside', 'seat-2']);

    // 8. Multi-seat lean prompt replaces real leanPrompt() single-reviewer contradiction
    const { leanPrompt } = await import('../lib/autoplan-lean');
    const dPr = mk('s3-lean-prompt');
    const snapP = path.join(dPr, 'snap.md');
    fs.writeFileSync(snapP, '# Snap\n');
    const cf3 = planCrossfire({ planText: 'DROP TABLE users;', mode: 'auto', outsideEnabled: true });
    const realLean = leanPrompt({ scope: { ui: false, dx: false, docs_only: false }, lean: { source: 'kind', lenses: ['ceo', 'eng'], base: 'main' } } as any, { base: 'main', none: 'no diff' }, dPr);
    const wr = writePrompts({
      phase: 'eng',
      snapshot: { nativePrompt: 'native', snapshotPath: snapP, sha256: 'a'.repeat(64) },
      outDir: dPr,
      priorConsensus: [],
      sections: { loaded: [], skipped: [], checklist: '', line: '' },
      lean: realLean,
      crossfire: cf3,
    });
    expect(fs.readFileSync(wr.outside, 'utf8')).not.toContain('you are the one reviewer of this plan');
    expect(fs.readFileSync(wr.outside, 'utf8')).toContain('one of 3 independent Crossfire reviewers of this plan');
    expect(crossfireCoverageItems({ phase_order: ['eng'], phases: {}, crossfire: cf3 } as any, () => 'uc1')).toEqual([]);

    // 9. doClassify handles bare plans (no ## Implementation plan / ## Review record) and --plan-heading
    const dBare = mk('s3-bare-classify');
    const barePlan = path.join(dBare, 'bare.md');
    fs.writeFileSync(barePlan, '# Fix typo\n\nChange Submt to Submit in src/Button.tsx.\n');
    const rBare = autoplan(['classify', '--plan', barePlan, '--json'], { env: isoEnv() });
    expect(rBare.status, rBare.stderr).toBe(0);
    expect(JSON.parse(rBare.stdout).crossfire.size_risk).toBe('small_reversible');
    const multiPlan = path.join(dBare, 'multi.md');
    fs.writeFileSync(multiPlan, '# Multi\n\n## Docs Section\nUpdate docs/readme.md only.\n\n## Prod Section\nRun DROP TABLE legacy_sessions.\n');
    const rHead = autoplan(['classify', '--plan', multiPlan, '--plan-heading', 'Docs Section', '--ceo-only', '--json'], { env: isoEnv() });
    expect(rHead.status, rHead.stderr).toBe(0);
    expect(JSON.parse(rHead.stdout).crossfire.size_risk).toBe('small_reversible');
    const rBadBase = autoplan(['classify', '--plan', barePlan, '--base', 'nonexistent-ref-xyz'], { cwd: dBare, env: isoEnv() });
    expect(rBadBase.status).toBe(1);
    expect(rBadBase.stderr).toContain('AUTOPLAN_INTERNAL');
    const singleHead = path.join(dBare, 'single.md');
    fs.writeFileSync(singleHead, '# Plan\n\n## Implementation plan\nEdit src/a.ts.\n');
    const rSingle = autoplan(['classify', '--plan', singleHead, '--json'], { cwd: dBare, env: isoEnv() });
    expect(rSingle.status, rSingle.stderr).toBe(0);
    expect(JSON.parse(rSingle.stdout).crossfire.size_risk).toBe('small_reversible');
    const dCleanGit = mk('s3-clean-base');
    spawnSync('git', ['init', '-b', 'main'], { cwd: dCleanGit, timeout: 10_000 });
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dCleanGit, timeout: 10_000 });
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: dCleanGit, timeout: 10_000 });
    fs.writeFileSync(path.join(dCleanGit, 'README.md'), '# Clean repo\n');
    spawnSync('git', ['add', '.'], { cwd: dCleanGit, timeout: 10_000 });
    spawnSync('git', ['commit', '-m', 'init'], { cwd: dCleanGit, timeout: 10_000 });
    const rCleanBase = autoplan(['classify', '--plan', path.join(dCleanGit, 'README.md'), '--base', 'HEAD', '--json'], { cwd: dCleanGit, env: isoEnv() });
    expect(rCleanBase.status, rCleanBase.stderr).toBe(0);
    expect(JSON.parse(rCleanBase.stdout).crossfire.size_risk).toBe('small_reversible');

    // 10. effectivePhaseCoverage preserves roster_capped and disabled statuses in coverage gate titles
    const covCapItems = crossfireCoverageItems({
      phase_order: ['eng'],
      phases: { eng: { closed_at: '2026-12-17T00:00:00Z', snapshot: 'abc', crossfire_coverage: { phase: 'eng', planned_seats: 3, expected_families: 3, completed_seats: 2, distinct_families: ['anthropic', 'openai'], status: 'roster_capped', can_confirm: true, high_risk_degraded: true, seats: [] } } },
      crossfire: cf3,
    } as any, () => 'uc1');
    expect(covCapItems[0]?.title).toContain('roster_capped');

    // 11. State-machine matrix cells: challenge1_approval (partial_pending, agent_words_refused, accept_change, keep_plan), coverage x interrogate, disagree_3seat (accept_change, keep_plan)
    const readJsonl = (fp: string) => fs.readFileSync(fp, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    // 11a. challenge1_approval x partial_pending
    expect(autoplan(['answer', '--out', outCh1, '--gate-rev', '1', '--by', 'human', '--reply', 'p1a'], { cwd: repo, env: isoEnv() }).status).toBe(0);
    expect(readRun(outCh1).status).toBe('gate_pending');
    expect(readJsonl(path.join(outCh1, 'decisions.jsonl')).find((d: any) => d.label?.toLowerCase() === ch1Item.id)?.status).toBe('pending');
    // 11b. challenge1_approval x agent_words_refused
    const beforeCh1 = fs.readFileSync(path.join(outCh1, 'decisions.jsonl'), 'utf8');
    const refCh1 = autoplan(['answer', '--out', outCh1, '--gate-rev', '1', '--by', 'agent:test', '--words-by', 'agent:test', '--owner-reply', 'accept', '--reply', `${ch1Item.id}b p1b`], { cwd: repo, env: isoEnv() });
    expect(refCh1.status).toBe(3);
    expect(refCh1.stderr).toContain('OWNER_REPLY_REQUIRED');
    expect(fs.readFileSync(path.join(outCh1, 'decisions.jsonl'), 'utf8')).toBe(beforeCh1);
    expect(readRun(outCh1).status).toBe('gate_pending');
    // 11c. challenge1_approval x accept_change
    const covCh1 = gCh1.items.find((i: any) => i.item_class === 'coverage');
    const accReply = covCh1 ? `${ch1Item.id}b ${covCh1.id}a p1b` : `${ch1Item.id}b p1b`;
    const accCh1 = autoplan(['answer', '--out', outCh1, '--gate-rev', '1', '--by', 'human', '--reply', accReply], { cwd: repo, env: isoEnv() });
    expect(accCh1.status, accCh1.stderr).toBe(0);
    expect(readRun(outCh1).status).toBe('amend_pending');
    expect(readRun(outCh1).amendments?.some((a: any) => a.item === ch1Item.id && a.status === 'pending')).toBe(true);
    expect(readJsonl(path.join(outCh1, 'decisions.jsonl')).find((d: any) => d.label?.toLowerCase() === ch1Item.id)).toMatchObject({ chosen: 'b', status: 'approved' });
    // 11d. challenge1_approval x keep_plan
    const outCh1Keep = path.join(repo, 'run-keep');
    expect(autoplan(['next', '--out', outCh1Keep, '--plan', pCh1, '--no-ui', '--kind', 'feature', '--crossfire', '2'], { cwd: repo, env: isoEnv() }).status).toBe(0);
    const pNK = path.join(outCh1Keep, 'eng-native-prompt.md'), pOK = path.join(outCh1Keep, 'eng-outside-prompt.md');
    const rNK = resultOf(outCh1Keep, 'eng', 'native'), rOK = resultOf(outCh1Keep, 'eng', 'outside');
    fs.writeFileSync(rNK, makeReviewMd(promptInputSha(pNK), [{ id: 'N1', severity: 'High', title: 'Retry loop uses blocking sleep', file: 'src/svc.ts', line: 1, fix: 'switch to async backoff', user_challenge: true, changes: 'direction' }], promptDraftSha(pNK)));
    fs.writeFileSync(rOK, makeReviewMd(promptInputSha(pOK), [{ id: 'O1', severity: 'High', title: 'Retry loop uses blocking sleep', file: 'src/svc.ts', line: 1, fix: 'switch to async backoff', evidence: { kind: 'file_line', ref: 'src/svc.ts:1:1', quote: 'export function run() { return 1; }' } }], promptDraftSha(pOK)));
    expect(autoplan(['submit', '--out', outCh1Keep, '--phase', 'eng', '--seat', 'native', '--result', rNK, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(outCh1Keep).phases.eng.native.attempt, '--runner', 'host-subagent'], { cwd: repo, env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', outCh1Keep, '--phase', 'eng', '--seat', 'outside', '--result', rOK, '--model', 'openai/gpt-5.4', '--attempt', readRun(outCh1Keep).phases.eng.outside.attempt, '--runner', 'host-subagent'], { cwd: repo, env: isoEnv() }).status).toBe(0);
    const gCh1Keep = JSON.parse(fs.readFileSync(path.join(outCh1Keep, 'gate.json'), 'utf8'));
    const ch1K = gCh1Keep.items.find((i: any) => i.item_class === 'challenge1');
    const covK = gCh1Keep.items.find((i: any) => i.item_class === 'coverage');
    const keepReply = covK ? `${ch1K.id}a ${covK.id}a p1a` : `${ch1K.id}a p1a`;
    expect(autoplan(['answer', '--out', outCh1Keep, '--gate-rev', '1', '--by', 'human', '--reply', keepReply], { cwd: repo, env: isoEnv() }).status).toBe(0);
    expect(readRun(outCh1Keep).status).toBe('complete');
    expect(readRun(outCh1Keep).amendments ?? []).toEqual([]);
    expect(readJsonl(path.join(outCh1Keep, 'decisions.jsonl')).find((d: any) => d.label?.toLowerCase() === ch1K.id)).toMatchObject({ chosen: 'a', status: 'overridden' });

    // 11e. coverage x interrogate (p1c holds gate without granting rounds; subsequent p1a triggers coverage_hold)
    const dInt = mk('s3-cov-interrogate');
    const pInt = path.join(dInt, 'plan.md');
    fs.writeFileSync(pInt, '# Drop table\n\n## Implementation plan\nRun DROP TABLE legacy_sessions in db/drop.sql.\n\n## Review record\n');
    const outInt = path.join(dInt, 'run');
    expect(autoplan(['next', '--out', outInt, '--plan', pInt, '--no-ui', '--kind', 'feature', '--crossfire', 'off'], { env: isoEnv() }).status).toBe(0);
    const pNI = path.join(outInt, 'eng-native-prompt.md'), rNI = resultOf(outInt, 'eng', 'native');
    fs.writeFileSync(rNI, makeReviewMd(promptInputSha(pNI), [], promptDraftSha(pNI)));
    expect(autoplan(['submit', '--out', outInt, '--phase', 'eng', '--seat', 'native', '--result', rNI, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(outInt).phases.eng.native.attempt, '--runner', 'host-subagent'], { env: isoEnv() }).status).toBe(0);
    const gInt = JSON.parse(fs.readFileSync(path.join(outInt, 'gate.json'), 'utf8'));
    const covInt = gInt.items.find((i: any) => i.item_class === 'coverage');
    expect(autoplan(['answer', '--out', outInt, '--gate-rev', '1', '--by', 'human', '--reply', `${covInt.id}b p1c`], { env: isoEnv() }).status).toBe(0);
    expect(readRun(outInt).status).toBe('gate_pending');
    expect(readRun(outInt).round_grants).toBeUndefined();
    expect(readRun(outInt).phases.eng.closed_at).toBeTruthy();
    expect(readJsonl(path.join(outInt, 'decisions.jsonl')).find((d: any) => d.label?.toLowerCase() === covInt.id)?.chosen).toBe('b');
    expect(autoplan(['answer', '--out', outInt, '--gate-rev', '1', '--by', 'human', '--reply', 'p1a'], { env: isoEnv() }).status).toBe(0);
    expect(readRun(outInt).status).toBe('running');
    expect(readRun(outInt).round_grants?.eng).toBe(1);

    // 11f. disagree_3seat x accept_change (option c) and disagree_3seat x keep_plan (synthesized option d)
    const mkDis3 = (tag: string, nativeSev: 'Low' | 'Critical') => {
      const d3 = mk(tag);
      fs.mkdirSync(path.join(d3, 'src'), { recursive: true });
      fs.writeFileSync(path.join(d3, 'src', 'auth.ts'), 'export function check() { return true; }\n');
      const p3 = path.join(d3, 'plan.md');
      fs.writeFileSync(p3, '# Auth check\n\n## Implementation plan\nUpdate auth check in src/auth.ts.\n\n## Review record\n');
      const o3 = path.join(d3, 'run');
      expect(autoplan(['next', '--out', o3, '--plan', p3, '--no-ui', '--kind', 'feature', '--crossfire', '3'], { cwd: d3, env: isoEnv() }).status).toBe(0);
      const pn = path.join(o3, 'eng-native-prompt.md'), po = path.join(o3, 'eng-outside-prompt.md'), ps = path.join(o3, 'eng-seat-2-prompt.md');
      const rn = resultOf(o3, 'eng', 'native'), ro = resultOf(o3, 'eng', 'outside'), rs = resultOf(o3, 'eng', 'seat-2');
      fs.writeFileSync(rn, makeReviewMd(promptInputSha(pn), [{ id: 'N1', severity: nativeSev, title: 'Missing signature verification on auth', file: 'src/auth.ts', line: 1, fix: 'keep bypass token check' }], promptDraftSha(pn)));
      fs.writeFileSync(ro, makeReviewMd(promptInputSha(po), [{ id: 'O1', severity: 'High', title: 'Missing signature verification on auth', file: 'src/auth.ts', line: 1, fix: 'remove bypass and validate token' }], promptDraftSha(po)));
      fs.writeFileSync(rs, makeReviewMd(promptInputSha(ps), [{ id: 'S1', severity: 'Critical', title: 'Missing signature verification on auth', file: 'src/auth.ts', line: 1, fix: 'verify HMAC signature on every request', evidence: { kind: 'file_line', ref: 'src/auth.ts:1:1', quote: 'export function check() { return true; }' } }], promptDraftSha(ps)));
      expect(autoplan(['submit', '--out', o3, '--phase', 'eng', '--seat', 'native', '--result', rn, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(o3).phases.eng.native.attempt, '--runner', 'host-subagent'], { cwd: d3, env: isoEnv() }).status).toBe(0);
      expect(autoplan(['submit', '--out', o3, '--phase', 'eng', '--seat', 'outside', '--result', ro, '--model', 'openai/gpt-5.4', '--attempt', readRun(o3).phases.eng.outside.attempt, '--runner', 'host-subagent'], { cwd: d3, env: isoEnv() }).status).toBe(0);
      expect(autoplan(['submit', '--out', o3, '--phase', 'eng', '--seat', 'seat-2', '--result', rs, '--model', 'google/gemini-4-neon', '--attempt', readRun(o3).phases.eng.seats['seat-2'].attempt, '--runner', 'host-subagent'], { cwd: d3, env: isoEnv() }).status).toBe(0);
      return { d3, o3, dis: JSON.parse(fs.readFileSync(path.join(o3, 'gate.json'), 'utf8')).items.find((i: any) => i.item_class === 'disagree') };
    };
    const acc3 = mkDis3('s3-dis3-acc', 'Low');
    expect(autoplan(['answer', '--out', acc3.o3, '--gate-rev', '1', '--by', 'human', '--reply', `${acc3.dis.id}c p1b`], { cwd: acc3.d3, env: isoEnv() }).status).toBe(0);
    expect(readRun(acc3.o3).status).toBe('amend_pending');
    expect(readRun(acc3.o3).amendments?.some((a: any) => a.item === acc3.dis.id && a.chosen === 'c')).toBe(true);
    expect(readJsonl(path.join(acc3.o3, 'decisions.jsonl')).find((d: any) => d.label?.toLowerCase() === acc3.dis.id)).toMatchObject({ chosen: 'c', status: 'approved' });
    const keep3 = mkDis3('s3-dis3-keep', 'Critical');
    expect(keep3.dis.options.some((o: any) => o.key === 'd' && o.changes_plan === false)).toBe(true);
    expect(autoplan(['answer', '--out', keep3.o3, '--gate-rev', '1', '--by', 'human', '--reply', `${keep3.dis.id}d p1a`], { cwd: keep3.d3, env: isoEnv() }).status).toBe(0);
    expect(readRun(keep3.o3).status).toBe('complete');
    expect(readRun(keep3.o3).amendments ?? []).toEqual([]);
    expect(readJsonl(path.join(keep3.o3, 'decisions.jsonl')).find((d: any) => d.label?.toLowerCase() === keep3.dis.id)).toMatchObject({ chosen: 'd' });

    // 12. Disagree item whose verified winner is a user_challenge on owner direction requires owner approval (uc*, kind=approval, OWNER_REPLY_REQUIRED)
    const dDisUc = mk('s3-dis-uc-authz');
    fs.mkdirSync(path.join(dDisUc, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dDisUc, 'src', 'auth.ts'), 'export function verify() { return false; }\n');
    const pDisUc = path.join(dDisUc, 'plan.md');
    fs.writeFileSync(pDisUc, '# Auth flow\n\n## Implementation plan\nUpdate auth flow in src/auth.ts.\n\n## Review record\n');
    const oDisUc = path.join(dDisUc, 'run');
    expect(autoplan(['next', '--out', oDisUc, '--plan', pDisUc, '--no-ui', '--kind', 'feature', '--crossfire', '2'], { cwd: dDisUc, env: isoEnv() }).status).toBe(0);
    const pnDU = path.join(oDisUc, 'eng-native-prompt.md'), poDU = path.join(oDisUc, 'eng-outside-prompt.md');
    const rnDU = resultOf(oDisUc, 'eng', 'native'), roDU = resultOf(oDisUc, 'eng', 'outside');
    fs.writeFileSync(rnDU, makeReviewMd(promptInputSha(pnDU), [{ id: 'N1', severity: 'Low', title: 'Auth flow returns false unconditionally', file: 'src/auth.ts', line: 1, fix: 'keep current auth flow' }], promptDraftSha(pnDU)));
    fs.writeFileSync(roDU, makeReviewMd(promptInputSha(poDU), [{ id: 'O1', severity: 'High', title: 'Auth flow returns false unconditionally', file: 'src/auth.ts', line: 1, fix: 'replace auth flow with signed token check', user_challenge: true, changes: 'direction', evidence: { kind: 'file_line', ref: 'src/auth.ts:1:1', quote: 'export function verify() { return false; }' } }], promptDraftSha(poDU)));
    expect(autoplan(['submit', '--out', oDisUc, '--phase', 'eng', '--seat', 'native', '--result', rnDU, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(oDisUc).phases.eng.native.attempt, '--runner', 'host-subagent'], { cwd: dDisUc, env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', oDisUc, '--phase', 'eng', '--seat', 'outside', '--result', roDU, '--model', 'openai/gpt-5.4', '--attempt', readRun(oDisUc).phases.eng.outside.attempt, '--runner', 'host-subagent'], { cwd: dDisUc, env: isoEnv() }).status).toBe(0);
    const gDisUc = JSON.parse(fs.readFileSync(path.join(oDisUc, 'gate.json'), 'utf8'));
    const disUc = gDisUc.items.find((i: any) => i.item_class === 'disagree');
    expect(disUc).toBeDefined();
    expect(disUc.id).toMatch(/^uc/);
    expect(disUc.kind).toBe('approval');
    expect(disUc.changes).toBe('direction');
    const covDU = gDisUc.items.find((i: any) => i.item_class === 'coverage');
    const refDU = autoplan(['answer', '--out', oDisUc, '--gate-rev', '1', '--by', 'agent:sub', '--words-by', 'agent:sub', '--owner-reply', 'accept', '--reply', `${disUc.id}b${covDU ? ` ${covDU.id}a` : ''} p1b`], { cwd: dDisUc, env: isoEnv() });
    expect(refDU.status).toBe(3);
    expect(refDU.stderr).toContain('OWNER_REPLY_REQUIRED');
    expect(readRun(oDisUc).status).toBe('gate_pending');
    // Unverified disagree (recommended 'a' keep) with owner-direction challenge on option 'b' still promotes to approval uc*
    const oDisUnv = path.join(dDisUc, 'run-unv');
    expect(autoplan(['next', '--out', oDisUnv, '--plan', pDisUc, '--no-ui', '--kind', 'feature', '--crossfire', '2'], { cwd: dDisUc, env: isoEnv() }).status).toBe(0);
    const pnU = path.join(oDisUnv, 'eng-native-prompt.md'), poU = path.join(oDisUnv, 'eng-outside-prompt.md');
    const rnU = resultOf(oDisUnv, 'eng', 'native'), roU = resultOf(oDisUnv, 'eng', 'outside');
    fs.writeFileSync(rnU, makeReviewMd(promptInputSha(pnU), [{ id: 'N1', severity: 'Low', title: 'Auth flow returns false unconditionally', file: 'src/auth.ts', line: 1, fix: 'keep current auth flow' }], promptDraftSha(pnU)));
    fs.writeFileSync(roU, makeReviewMd(promptInputSha(poU), [{ id: 'O1', severity: 'High', title: 'Auth flow returns false unconditionally', file: 'src/auth.ts', line: 1, fix: 'replace auth flow with signed token check', user_challenge: true, changes: 'direction' }], promptDraftSha(poU)));
    expect(autoplan(['submit', '--out', oDisUnv, '--phase', 'eng', '--seat', 'native', '--result', rnU, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(oDisUnv).phases.eng.native.attempt, '--runner', 'host-subagent'], { cwd: dDisUc, env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', oDisUnv, '--phase', 'eng', '--seat', 'outside', '--result', roU, '--model', 'openai/gpt-5.4', '--attempt', readRun(oDisUnv).phases.eng.outside.attempt, '--runner', 'host-subagent'], { cwd: dDisUc, env: isoEnv() }).status).toBe(0);
    const gDisUnv = JSON.parse(fs.readFileSync(path.join(oDisUnv, 'gate.json'), 'utf8'));
    const disUnv = gDisUnv.items.find((i: any) => i.item_class === 'disagree');
    const covUnv = gDisUnv.items.find((i: any) => i.item_class === 'coverage');
    expect(disUnv.recommended).toBe('a');
    expect(disUnv.id).toMatch(/^uc/);
    expect(disUnv.kind).toBe('approval');
    expect(disUnv.changes).toBe('direction');

    // 12b. disagree_approval state-machine cells: partial_pending, accept_change, keep_plan
    expect(autoplan(['answer', '--out', oDisUc, '--gate-rev', '1', '--by', 'human', '--reply', 'p1a'], { cwd: dDisUc, env: isoEnv() }).status).toBe(0);
    expect(readRun(oDisUc).status).toBe('gate_pending');
    expect(readJsonl(path.join(oDisUc, 'decisions.jsonl')).find((d: any) => d.label?.toLowerCase() === disUc.id)?.status).toBe('pending');
    const accDU = autoplan(['answer', '--out', oDisUc, '--gate-rev', '1', '--by', 'human', '--reply', `${disUc.id}b${covDU ? ` ${covDU.id}a` : ''} p1b`], { cwd: dDisUc, env: isoEnv() });
    expect(accDU.status, accDU.stderr).toBe(0);
    expect(readRun(oDisUc).status).toBe('amend_pending');
    expect(readRun(oDisUc).amendments?.some((a: any) => a.item === disUc.id && a.changes === 'direction' && a.status === 'pending')).toBe(true);
    expect(readJsonl(path.join(oDisUc, 'decisions.jsonl')).find((d: any) => d.label?.toLowerCase() === disUc.id)).toMatchObject({ chosen: 'b', status: 'approved' });
    const keepDU = autoplan(['answer', '--out', oDisUnv, '--gate-rev', '1', '--by', 'human', '--reply', `${disUnv.id}a${covUnv ? ` ${covUnv.id}a` : ''} p1a`], { cwd: dDisUc, env: isoEnv() });
    expect(keepDU.status, keepDU.stderr).toBe(0);
    expect(readRun(oDisUnv).status).toBe('complete');
    expect(readRun(oDisUnv).amendments ?? []).toEqual([]);
    expect(readJsonl(path.join(oDisUnv, 'decisions.jsonl')).find((d: any) => d.label?.toLowerCase() === disUnv.id)).toMatchObject({ chosen: 'a' });

    // 12c. Unverified native High user_challenge vs outside Low sets aChanges=true, recommends keep-plan option, and emits uc approval
    const oNatCh = path.join(dDisUc, 'run-nat-ch');
    expect(autoplan(['next', '--out', oNatCh, '--plan', pDisUc, '--no-ui', '--kind', 'feature', '--crossfire', '2'], { cwd: dDisUc, env: isoEnv() }).status).toBe(0);
    const pnNC = path.join(oNatCh, 'eng-native-prompt.md'), poNC = path.join(oNatCh, 'eng-outside-prompt.md');
    const rnNC = resultOf(oNatCh, 'eng', 'native'), roNC = resultOf(oNatCh, 'eng', 'outside');
    fs.writeFileSync(rnNC, makeReviewMd(promptInputSha(pnNC), [{ id: 'N1', severity: 'High', title: 'Auth flow returns false unconditionally', file: 'src/auth.ts', line: 1, fix: 'rewrite auth flow with signed token', user_challenge: true, changes: 'direction' }], promptDraftSha(pnNC)));
    fs.writeFileSync(roNC, makeReviewMd(promptInputSha(poNC), [{ id: 'O1', severity: 'Low', title: 'Auth flow returns false unconditionally', file: 'src/auth.ts', line: 1, fix: 'keep current auth flow' }], promptDraftSha(poNC)));
    expect(autoplan(['submit', '--out', oNatCh, '--phase', 'eng', '--seat', 'native', '--result', rnNC, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(oNatCh).phases.eng.native.attempt, '--runner', 'host-subagent'], { cwd: dDisUc, env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', oNatCh, '--phase', 'eng', '--seat', 'outside', '--result', roNC, '--model', 'openai/gpt-5.4', '--attempt', readRun(oNatCh).phases.eng.outside.attempt, '--runner', 'host-subagent'], { cwd: dDisUc, env: isoEnv() }).status).toBe(0);
    const disNC = JSON.parse(fs.readFileSync(path.join(oNatCh, 'gate.json'), 'utf8')).items.find((i: any) => i.item_class === 'disagree');
    expect(disNC.id).toMatch(/^uc/);
    expect(disNC.kind).toBe('approval');
    expect(disNC.options.find((o: any) => o.key === 'a')?.changes_plan).toBe(true);
    expect(disNC.options.find((o: any) => o.key === disNC.recommended)?.changes_plan).toBe(false);

    // 12d. Disagree cluster with seat-2 narrows_quote does not swallow seat-2; preserves owner_choice approval
    const dNarr = mk('s3-dis-narrows');
    fs.mkdirSync(path.join(dNarr, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dNarr, 'src', 'auth.ts'), 'export function verify() { return true; }\n');
    const pNarr = path.join(dNarr, 'plan.md');
    fs.writeFileSync(pNarr, `# Auth flow\n\n### Owner's words\n- "Always require MFA for admin auth" (Owner, 2026-12-16) -> does it\n\n## Implementation plan\nUpdate auth flow in src/auth.ts.\n\n## Review record\n`);
    const oNarr = path.join(dNarr, 'run');
    expect(autoplan(['next', '--out', oNarr, '--plan', pNarr, '--no-ui', '--kind', 'feature', '--crossfire', '3'], { cwd: dNarr, env: isoEnv() }).status).toBe(0);
    const pnNr = path.join(oNarr, 'eng-native-prompt.md'), poNr = path.join(oNarr, 'eng-outside-prompt.md'), psNr = path.join(oNarr, 'eng-seat-2-prompt.md');
    const rnNr = resultOf(oNarr, 'eng', 'native'), roNr = resultOf(oNarr, 'eng', 'outside'), rsNr = resultOf(oNarr, 'eng', 'seat-2');
    fs.writeFileSync(rnNr, makeReviewMd(promptInputSha(pnNr), [{ id: 'N1', severity: 'Low', title: 'Admin auth skips MFA enforcement', file: 'src/auth.ts', line: 1, fix: 'keep current admin auth' }], promptDraftSha(pnNr)));
    fs.writeFileSync(roNr, makeReviewMd(promptInputSha(poNr), [{ id: 'O1', severity: 'High', title: 'Admin auth skips MFA enforcement', file: 'src/auth.ts', line: 1, fix: 'enforce MFA token check' }], promptDraftSha(poNr)));
    fs.writeFileSync(rsNr, makeReviewMd(promptInputSha(psNr), [{ id: 'S1', severity: 'High', title: 'Admin auth skips MFA enforcement', file: 'src/auth.ts', line: 1, fix: 'require MFA per owner quote', narrows_quote: 1 }], promptDraftSha(psNr)));
    expect(autoplan(['submit', '--out', oNarr, '--phase', 'eng', '--seat', 'native', '--result', rnNr, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(oNarr).phases.eng.native.attempt, '--runner', 'host-subagent'], { cwd: dNarr, env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', oNarr, '--phase', 'eng', '--seat', 'outside', '--result', roNr, '--model', 'openai/gpt-5.4', '--attempt', readRun(oNarr).phases.eng.outside.attempt, '--runner', 'host-subagent'], { cwd: dNarr, env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', oNarr, '--phase', 'eng', '--seat', 'seat-2', '--result', rsNr, '--model', 'google/gemini-4-neon', '--attempt', readRun(oNarr).phases.eng.seats['seat-2'].attempt, '--runner', 'host-subagent'], { cwd: dNarr, env: isoEnv() }).status).toBe(0);
    const gNarr = JSON.parse(fs.readFileSync(path.join(oNarr, 'gate.json'), 'utf8'));
    expect(gNarr.items.some((i: any) => i.item_class === 'owner_choice' && i.kind === 'approval')).toBe(true);

    // 13. Quoted-plan disagree proposal (changes:'scope', both user_challenge:false and true) promotes to uc* approval and covers all 4 state-machine cells
    const mkQuotedDis = (tag: string, userCh: boolean) => {
      const dq = mk(tag);
      fs.mkdirSync(path.join(dq, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dq, 'src', 'app.ts'), 'export function run() { return 1; }\n');
      const pq = path.join(dq, 'plan.md');
      fs.writeFileSync(pq, `# Feature\n\n### Owner's words\n- "Keep rollout strictly reversible" (Owner, 2026-12-16) -> does it\n\n## Implementation plan\nUpdate worker queue in src/app.ts.\n\n## Review record\n`);
      const oq = path.join(dq, 'run');
      expect(autoplan(['next', '--out', oq, '--plan', pq, '--no-ui', '--kind', 'feature', '--crossfire', '2'], { cwd: dq, env: isoEnv() }).status).toBe(0);
      const pnQ = path.join(oq, 'eng-native-prompt.md'), poQ = path.join(oq, 'eng-outside-prompt.md');
      const rnQ = resultOf(oq, 'eng', 'native'), roQ = resultOf(oq, 'eng', 'outside');
      fs.writeFileSync(rnQ, makeReviewMd(promptInputSha(pnQ), [{ id: 'N1', severity: 'High', title: 'Add background scheduler subsystem', file: 'src/app.ts', line: 1, fix: 'expand scope to add scheduler', changes: 'scope', ...(userCh ? { user_challenge: true } : {}) }], promptDraftSha(pnQ)));
      fs.writeFileSync(roQ, makeReviewMd(promptInputSha(poQ), [{ id: 'O1', severity: 'Low', title: 'Add background scheduler subsystem', file: 'src/app.ts', line: 1, fix: 'keep current worker queue' }], promptDraftSha(poQ)));
      expect(autoplan(['submit', '--out', oq, '--phase', 'eng', '--seat', 'native', '--result', rnQ, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(oq).phases.eng.native.attempt, '--runner', 'host-subagent'], { cwd: dq, env: isoEnv() }).status).toBe(0);
      expect(autoplan(['submit', '--out', oq, '--phase', 'eng', '--seat', 'outside', '--result', roQ, '--model', 'openai/gpt-5.4', '--attempt', readRun(oq).phases.eng.outside.attempt, '--runner', 'host-subagent'], { cwd: dq, env: isoEnv() }).status).toBe(0);
      const gq = JSON.parse(fs.readFileSync(path.join(oq, 'gate.json'), 'utf8'));
      return { dq, oq, dis: gq.items.find((i: any) => i.item_class === 'disagree') };
    };
    const qAcc = mkQuotedDis('s3-qdis-acc', false);
    expect(qAcc.dis.id).toMatch(/^uc/);
    expect(qAcc.dis.kind).toBe('approval');
    expect(qAcc.dis.changes).toBe('scope');
    expect(qAcc.dis.options.find((o: any) => o.key === 'a')?.changes_plan).toBe(true);
    expect(qAcc.dis.options.find((o: any) => o.key === qAcc.dis.recommended)?.changes_plan).toBe(false);
    // 13a. disagree_quoted_proposal x partial_pending
    const qPart = autoplan(['answer', '--out', qAcc.oq, '--gate-rev', '1', '--by', 'human', '--reply', 'p1a'], { cwd: qAcc.dq, env: isoEnv() });
    expect(qPart.status).toBe(0);
    expect(qPart.stdout).toContain('GATE_PENDING');
    expect(readRun(qAcc.oq).status).toBe('gate_pending');
    expect(readJsonl(path.join(qAcc.oq, 'decisions.jsonl')).find((d: any) => d.label?.toLowerCase() === qAcc.dis.id)?.status).toBe('pending');
    // 13b. disagree_quoted_proposal x agent_words_refused
    const qBefore = fs.readFileSync(path.join(qAcc.oq, 'decisions.jsonl'), 'utf8');
    const qRef = autoplan(['answer', '--out', qAcc.oq, '--gate-rev', '1', '--by', 'agent:sub', '--words-by', 'agent:sub', '--owner-reply', 'accept', '--reply', `${qAcc.dis.id}a p1b`], { cwd: qAcc.dq, env: isoEnv() });
    expect(qRef.status).toBe(3);
    expect(qRef.stderr).toContain('OWNER_REPLY_REQUIRED');
    expect(fs.readFileSync(path.join(qAcc.oq, 'decisions.jsonl'), 'utf8')).toBe(qBefore);
    expect(readRun(qAcc.oq).status).toBe('gate_pending');
    // 13c. disagree_quoted_proposal x accept_change
    const qDo = autoplan(['answer', '--out', qAcc.oq, '--gate-rev', '1', '--by', 'human', '--reply', `${qAcc.dis.id}a p1b`], { cwd: qAcc.dq, env: isoEnv() });
    expect(qDo.status, qDo.stderr).toBe(0);
    expect(readRun(qAcc.oq).status).toBe('amend_pending');
    expect(readRun(qAcc.oq).amendments?.some((a: any) => a.item === qAcc.dis.id && a.changes === 'scope' && a.status === 'pending')).toBe(true);
    expect(readJsonl(path.join(qAcc.oq, 'decisions.jsonl')).find((d: any) => d.label?.toLowerCase() === qAcc.dis.id)).toMatchObject({ chosen: 'a' });
    // 13d. disagree_quoted_proposal x keep_plan (also exercising user_challenge:true)
    const qKeep = mkQuotedDis('s3-qdis-keep', true);
    expect(qKeep.dis.id).toMatch(/^uc/);
    expect(qKeep.dis.kind).toBe('approval');
    const keepKey = qKeep.dis.options.find((o: any) => o.changes_plan === false)!.key;
    const qKRes = autoplan(['answer', '--out', qKeep.oq, '--gate-rev', '1', '--by', 'human', '--reply', `${qKeep.dis.id}${keepKey} p1a`], { cwd: qKeep.dq, env: isoEnv() });
    expect(qKRes.status, qKRes.stderr).toBe(0);
    expect(readRun(qKeep.oq).status).toBe('complete');
    expect(readRun(qKeep.oq).amendments ?? []).toEqual([]);
    expect(readJsonl(path.join(qKeep.oq, 'decisions.jsonl')).find((d: any) => d.label?.toLowerCase() === qKeep.dis.id)).toMatchObject({ chosen: keepKey });
  }, 30_000);

  test('disagree_3seat rec, carried native-less disagree state-matrix cells, and emitClusterDisagrees owner-approval/narrows_quote', () => {
    const readJsonl = (fp: string) => fs.readFileSync(fp, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    // 14. disagree_3seat x accept_recommended via rec (verified winner -> amend_pending; unverified -> complete)
    const d3Ver = mk('s3-dis3-rec-ver');
    fs.mkdirSync(path.join(d3Ver, 'src'), { recursive: true });
    fs.writeFileSync(path.join(d3Ver, 'src', 'auth.ts'), 'export function check() { return true; }\n');
    const p3Ver = path.join(d3Ver, 'plan.md');
    fs.writeFileSync(p3Ver, '# Auth check\n\n## Implementation plan\nUpdate auth check in src/auth.ts.\n\n## Review record\n');
    const o3Ver = path.join(d3Ver, 'run');
    expect(autoplan(['next', '--out', o3Ver, '--plan', p3Ver, '--no-ui', '--kind', 'feature', '--crossfire', '3'], { cwd: d3Ver, env: isoEnv() }).status).toBe(0);
    const pn3v = path.join(o3Ver, 'eng-native-prompt.md'), po3v = path.join(o3Ver, 'eng-outside-prompt.md'), ps3v = path.join(o3Ver, 'eng-seat-2-prompt.md');
    const rn3v = resultOf(o3Ver, 'eng', 'native'), ro3v = resultOf(o3Ver, 'eng', 'outside'), rs3v = resultOf(o3Ver, 'eng', 'seat-2');
    fs.writeFileSync(rn3v, makeReviewMd(promptInputSha(pn3v), [{ id: 'N1', severity: 'Low', title: 'Missing signature verification on auth', file: 'src/auth.ts', line: 1, fix: 'keep bypass token check' }], promptDraftSha(pn3v)));
    fs.writeFileSync(ro3v, makeReviewMd(promptInputSha(po3v), [{ id: 'O1', severity: 'High', title: 'Missing signature verification on auth', file: 'src/auth.ts', line: 1, fix: 'remove bypass and validate token' }], promptDraftSha(po3v)));
    fs.writeFileSync(rs3v, makeReviewMd(promptInputSha(ps3v), [{ id: 'S1', severity: 'Critical', title: 'Missing signature verification on auth', file: 'src/auth.ts', line: 1, fix: 'verify HMAC signature on every request', evidence: { kind: 'file_line', ref: 'src/auth.ts:1:1', quote: 'export function check() { return true; }' } }], promptDraftSha(ps3v)));
    expect(autoplan(['submit', '--out', o3Ver, '--phase', 'eng', '--seat', 'native', '--result', rn3v, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(o3Ver).phases.eng.native.attempt, '--runner', 'host-subagent'], { cwd: d3Ver, env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', o3Ver, '--phase', 'eng', '--seat', 'outside', '--result', ro3v, '--model', 'openai/gpt-5.4', '--attempt', readRun(o3Ver).phases.eng.outside.attempt, '--runner', 'host-subagent'], { cwd: d3Ver, env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', o3Ver, '--phase', 'eng', '--seat', 'seat-2', '--result', rs3v, '--model', 'google/gemini-4-neon', '--attempt', readRun(o3Ver).phases.eng.seats['seat-2'].attempt, '--runner', 'host-subagent'], { cwd: d3Ver, env: isoEnv() }).status).toBe(0);
    const rec3Ver = { d3: d3Ver, o3: o3Ver, dis: JSON.parse(fs.readFileSync(path.join(o3Ver, 'gate.json'), 'utf8')).items.find((i: any) => i.item_class === 'disagree') };
    const r3VerAns = autoplan(['answer', '--out', rec3Ver.o3, '--gate-rev', '1', '--by', 'human', '--reply', 'rec'], { cwd: rec3Ver.d3, env: isoEnv() });
    expect(r3VerAns.status, r3VerAns.stderr).toBe(0);
    expect(readRun(rec3Ver.o3).status).toBe('amend_pending');
    expect(readRun(rec3Ver.o3).amendments?.some((a: any) => a.item === rec3Ver.dis.id && a.chosen === 'c')).toBe(true);
    expect(readJsonl(path.join(rec3Ver.o3, 'decisions.jsonl')).find((d: any) => d.label?.toLowerCase() === rec3Ver.dis.id)).toMatchObject({ chosen: 'c', status: 'approved' });
    const d3Unv = mk('s3-dis3-rec-unv');
    fs.mkdirSync(path.join(d3Unv, 'src'), { recursive: true });
    fs.writeFileSync(path.join(d3Unv, 'src', 'auth.ts'), 'export function check() { return true; }\n');
    const p3Unv = path.join(d3Unv, 'plan.md');
    fs.writeFileSync(p3Unv, '# Auth check\n\n## Implementation plan\nUpdate auth check in src/auth.ts.\n\n## Review record\n');
    const o3Unv = path.join(d3Unv, 'run');
    expect(autoplan(['next', '--out', o3Unv, '--plan', p3Unv, '--no-ui', '--kind', 'feature', '--crossfire', '3'], { cwd: d3Unv, env: isoEnv() }).status).toBe(0);
    const pn3u = path.join(o3Unv, 'eng-native-prompt.md'), po3u = path.join(o3Unv, 'eng-outside-prompt.md'), ps3u = path.join(o3Unv, 'eng-seat-2-prompt.md');
    const rn3u = resultOf(o3Unv, 'eng', 'native'), ro3u = resultOf(o3Unv, 'eng', 'outside'), rs3u = resultOf(o3Unv, 'eng', 'seat-2');
    fs.writeFileSync(rn3u, makeReviewMd(promptInputSha(pn3u), [{ id: 'N1', severity: 'Low', title: 'Missing signature check on auth', file: 'src/auth.ts', line: 1, fix: 'keep current check' }], promptDraftSha(pn3u)));
    fs.writeFileSync(ro3u, makeReviewMd(promptInputSha(po3u), [{ id: 'O1', severity: 'High', title: 'Missing signature check on auth', file: 'src/auth.ts', line: 1, fix: 'enforce token check' }], promptDraftSha(po3u)));
    fs.writeFileSync(rs3u, makeReviewMd(promptInputSha(ps3u), [{ id: 'S1', severity: 'Critical', title: 'Missing signature check on auth', file: 'src/auth.ts', line: 1, fix: 'enforce HMAC check' }], promptDraftSha(ps3u)));
    expect(autoplan(['submit', '--out', o3Unv, '--phase', 'eng', '--seat', 'native', '--result', rn3u, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(o3Unv).phases.eng.native.attempt, '--runner', 'host-subagent'], { cwd: d3Unv, env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', o3Unv, '--phase', 'eng', '--seat', 'outside', '--result', ro3u, '--model', 'openai/gpt-5.4', '--attempt', readRun(o3Unv).phases.eng.outside.attempt, '--runner', 'host-subagent'], { cwd: d3Unv, env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', o3Unv, '--phase', 'eng', '--seat', 'seat-2', '--result', rs3u, '--model', 'google/gemini-4-neon', '--attempt', readRun(o3Unv).phases.eng.seats['seat-2'].attempt, '--runner', 'host-subagent'], { cwd: d3Unv, env: isoEnv() }).status).toBe(0);
    expect(autoplan(['answer', '--out', o3Unv, '--gate-rev', '1', '--by', 'human', '--reply', 'rec'], { cwd: d3Unv, env: isoEnv() }).status).toBe(0);
    expect(readRun(o3Unv).status).toBe('complete');
    expect(readRun(o3Unv).amendments ?? []).toEqual([]);

    // 15. disagree_carried x (accept_recommended, accept_change, keep_plan) on native-less outside-vs-seat-2 carried disagree
    const mkCarriedDis = (tag: string) => {
      const dc = mk(tag);
      const pc = path.join(dc, 'plan.md');
      fs.writeFileSync(pc, '# Billing flow\n\n## Implementation plan\nUpdate Stripe billing flow in src/billing.ts.\n\n## Review record\n');
      const oc = path.join(dc, 'run');
      expect(autoplan(['next', '--out', oc, '--plan', pc, '--no-ui', '--kind', 'feature', '--crossfire', '3', '--max-rounds', '2'], { cwd: dc, env: isoEnv() }).status).toBe(0);
      const pn1 = path.join(oc, 'eng-native-prompt.md'), po1 = path.join(oc, 'eng-outside-prompt.md'), ps1 = path.join(oc, 'eng-seat-2-prompt.md');
      const rn1 = resultOf(oc, 'eng', 'native'), ro1 = resultOf(oc, 'eng', 'outside'), rs1 = resultOf(oc, 'eng', 'seat-2');
      fs.writeFileSync(rn1, makeReviewMd(promptInputSha(pn1), [], promptDraftSha(pn1)));
      fs.writeFileSync(ro1, makeReviewMd(promptInputSha(po1), [{ id: 'O1', severity: 'Critical', title: 'Duplicate Stripe charge retry loop', file: 'src/billing.ts', line: 10, fix: 'remove duplicate retry loop' }], promptDraftSha(po1)));
      fs.writeFileSync(rs1, makeReviewMd(promptInputSha(ps1), [{ id: 'S1', severity: 'High', title: 'Duplicate Stripe charge retry loop', file: 'src/billing.ts', line: 10, fix: 'keep retry loop with idempotency key' }], promptDraftSha(ps1)));
      expect(autoplan(['submit', '--out', oc, '--phase', 'eng', '--seat', 'native', '--result', rn1, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(oc).phases.eng.native.attempt, '--runner', 'host-subagent'], { cwd: dc, env: isoEnv() }).status).toBe(0);
      expect(autoplan(['submit', '--out', oc, '--phase', 'eng', '--seat', 'outside', '--result', ro1, '--model', 'openai/gpt-5.4', '--attempt', readRun(oc).phases.eng.outside.attempt, '--runner', 'host-subagent'], { cwd: dc, env: isoEnv() }).status).toBe(0);
      expect(autoplan(['submit', '--out', oc, '--phase', 'eng', '--seat', 'seat-2', '--result', rs1, '--model', 'google/gemini-4-neon', '--attempt', readRun(oc).phases.eng.seats['seat-2'].attempt, '--runner', 'host-subagent'], { cwd: dc, env: isoEnv() }).status).toBe(0);
      // Pre-owner revise before answering gate_rev 1 -> Round 2 silent -> gate_rev 2 carries outside-vs-seat-2 disagree
      fs.writeFileSync(pc, '# Billing flow\n\n## Implementation plan\nUpdate Stripe billing flow in src/billing.ts with idempotency notes.\n\n## Review record\n');
      expect(autoplan(['revise', '--out', oc, '--plan', pc], { cwd: dc, env: isoEnv() }).status).toBe(0);
      expect(autoplan(['next', '--out', oc], { cwd: dc, env: isoEnv() }).status).toBe(0);
      const pn2 = path.join(oc, 'eng-native-prompt.md'), po2 = path.join(oc, 'eng-outside-prompt.md'), ps2 = path.join(oc, 'eng-seat-2-prompt.md');
      const rn2 = resultOf(oc, 'eng', 'native'), ro2 = resultOf(oc, 'eng', 'outside'), rs2 = resultOf(oc, 'eng', 'seat-2');
      fs.writeFileSync(rn2, makeReviewMd(promptInputSha(pn2), [], promptDraftSha(pn2)));
      fs.writeFileSync(ro2, makeReviewMd(promptInputSha(po2), [], promptDraftSha(po2)));
      fs.writeFileSync(rs2, makeReviewMd(promptInputSha(ps2), [], promptDraftSha(ps2)));
      expect(autoplan(['submit', '--out', oc, '--phase', 'eng', '--seat', 'native', '--result', rn2, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(oc).phases.eng.native.attempt, '--runner', 'host-subagent'], { cwd: dc, env: isoEnv() }).status).toBe(0);
      expect(autoplan(['submit', '--out', oc, '--phase', 'eng', '--seat', 'outside', '--result', ro2, '--model', 'openai/gpt-5.4', '--attempt', readRun(oc).phases.eng.outside.attempt, '--runner', 'host-subagent'], { cwd: dc, env: isoEnv() }).status).toBe(0);
      expect(autoplan(['submit', '--out', oc, '--phase', 'eng', '--seat', 'seat-2', '--result', rs2, '--model', 'google/gemini-4-neon', '--attempt', readRun(oc).phases.eng.seats['seat-2'].attempt, '--runner', 'host-subagent'], { cwd: dc, env: isoEnv() }).status).toBe(0);
      const g2 = JSON.parse(fs.readFileSync(path.join(oc, 'gate.json'), 'utf8'));
      return { dc, oc, g2, dis: g2.items.find((i: any) => i.item_class === 'disagree') };
    };
    const carRec = mkCarriedDis('s3-car-rec');
    expect(carRec.dis.recommended).toBe('c');
    expect(carRec.g2.items.find((i: any) => i.id === 'p1')?.recommended).toBe('a');
    expect(autoplan(['answer', '--out', carRec.oc, '--gate-rev', '2', '--by', 'human', '--reply', 'rec'], { cwd: carRec.dc, env: isoEnv() }).status).toBe(0);
    expect(readRun(carRec.oc).status).toBe('complete');
    expect(readRun(carRec.oc).amendments ?? []).toEqual([]);
    expect(readJsonl(path.join(carRec.oc, 'decisions.jsonl')).filter((d: any) => d.gate_rev === 2).find((d: any) => d.label?.toLowerCase() === carRec.dis.id)).toMatchObject({ chosen: 'c', status: 'approved' });
    const carAcc = mkCarriedDis('s3-car-acc');
    expect(autoplan(['answer', '--out', carAcc.oc, '--gate-rev', '2', '--by', 'human', '--reply', `${carAcc.dis.id}a p1b`], { cwd: carAcc.dc, env: isoEnv() }).status).toBe(0);
    expect(readRun(carAcc.oc).status).toBe('amend_pending');
    expect(readRun(carAcc.oc).amendments?.some((a: any) => a.item === carAcc.dis.id && a.chosen === 'a' && a.status === 'pending')).toBe(true);
    expect(readJsonl(path.join(carAcc.oc, 'decisions.jsonl')).filter((d: any) => d.gate_rev === 2).find((d: any) => d.label?.toLowerCase() === carAcc.dis.id)).toMatchObject({ chosen: 'a' });
    const carKeep = mkCarriedDis('s3-car-keep');
    expect(autoplan(['answer', '--out', carKeep.oc, '--gate-rev', '2', '--by', 'human', '--reply', `${carKeep.dis.id}c p1a`], { cwd: carKeep.dc, env: isoEnv() }).status).toBe(0);
    expect(readRun(carKeep.oc).status).toBe('complete');
    expect(readRun(carKeep.oc).amendments ?? []).toEqual([]);
    expect(readJsonl(path.join(carKeep.oc, 'decisions.jsonl')).filter((d: any) => d.gate_rev === 2).find((d: any) => d.label?.toLowerCase() === carKeep.dis.id)).toMatchObject({ chosen: 'c' });

    // 16. emitClusterDisagrees (native vs seat-2, outside silent): enforces owner approval uc* and narrows_quote owner_choice preservation
    const dClDis = mk('s3-cldis-s2');
    const pClDis = path.join(dClDis, 'plan.md');
    fs.writeFileSync(pClDis, `# Auth flow\n\n### Owner's words\n- "Require MFA on admin routes" (Owner, 2026-12-16) -> does it\n\n## Implementation plan\nUpdate admin auth in src/auth.ts.\n\n## Review record\n`);
    const oClDis = path.join(dClDis, 'run');
    expect(autoplan(['next', '--out', oClDis, '--plan', pClDis, '--no-ui', '--kind', 'feature', '--crossfire', '3'], { cwd: dClDis, env: isoEnv() }).status).toBe(0);
    const pnCD = path.join(oClDis, 'eng-native-prompt.md'), poCD = path.join(oClDis, 'eng-outside-prompt.md'), psCD = path.join(oClDis, 'eng-seat-2-prompt.md');
    const rnCD = resultOf(oClDis, 'eng', 'native'), roCD = resultOf(oClDis, 'eng', 'outside'), rsCD = resultOf(oClDis, 'eng', 'seat-2');
    fs.writeFileSync(rnCD, makeReviewMd(promptInputSha(pnCD), [
      { id: 'N1', severity: 'Low', title: 'Expand admin scope to external SSO', file: 'src/auth.ts', line: 1, fix: 'keep current admin scope' },
      { id: 'N2', severity: 'Low', title: 'Admin MFA enforcement missing', file: 'src/auth.ts', line: 20, fix: 'keep current MFA flow' },
    ], promptDraftSha(pnCD)));
    fs.writeFileSync(roCD, makeReviewMd(promptInputSha(poCD), [], promptDraftSha(poCD)));
    fs.writeFileSync(rsCD, makeReviewMd(promptInputSha(psCD), [
      { id: 'S1', severity: 'High', title: 'Expand admin scope to external SSO', file: 'src/auth.ts', line: 1, fix: 'add SSO provider integration', changes: 'scope' },
      { id: 'S2', severity: 'High', title: 'Admin MFA enforcement missing', file: 'src/auth.ts', line: 20, fix: 'enforce MFA on admin routes', narrows_quote: 1 },
    ], promptDraftSha(psCD)));
    expect(autoplan(['submit', '--out', oClDis, '--phase', 'eng', '--seat', 'native', '--result', rnCD, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(oClDis).phases.eng.native.attempt, '--runner', 'host-subagent'], { cwd: dClDis, env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', oClDis, '--phase', 'eng', '--seat', 'outside', '--result', roCD, '--model', 'openai/gpt-5.4', '--attempt', readRun(oClDis).phases.eng.outside.attempt, '--runner', 'host-subagent'], { cwd: dClDis, env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', oClDis, '--phase', 'eng', '--seat', 'seat-2', '--result', rsCD, '--model', 'google/gemini-4-neon', '--attempt', readRun(oClDis).phases.eng.seats['seat-2'].attempt, '--runner', 'host-subagent'], { cwd: dClDis, env: isoEnv() }).status).toBe(0);
    const gClDis = JSON.parse(fs.readFileSync(path.join(oClDis, 'gate.json'), 'utf8'));
    const clDisUc = gClDis.items.find((i: any) => i.item_class === 'disagree');
    expect(clDisUc.id).toMatch(/^uc/);
    expect(clDisUc.kind).toBe('approval');
    expect(clDisUc.changes).toBe('scope');
    expect(gClDis.items.some((i: any) => i.item_class === 'owner_choice' && i.kind === 'approval')).toBe(true);
    const refCD = autoplan(['answer', '--out', oClDis, '--gate-rev', '1', '--by', 'agent:sub', '--words-by', 'agent:sub', '--owner-reply', 'accept', '--reply', `${clDisUc.id}b p1b`], { cwd: dClDis, env: isoEnv() });
    expect(refCD.status).toBe(3);
    expect(refCD.stderr).toContain('OWNER_REPLY_REQUIRED');
  }, 30_000);

  test('Red Team final fixes (contraction polarity, verified Medium severity, transitive peer/group closure, uncapped coverage gateCost) and proposal_verified_defense E2E state-matrix cells', async () => {
    const { contradictory } = await import('../lib/autoplan-reconcile');
    const { clusterPeersOf, groupPhaseFindings, resolveFindingGroup } = await import('../lib/autoplan-gate-crossfire');
    const { gateCost } = await import('../lib/autoplan-gate-cost');
    const readJsonl = (fp: string) => fs.readFileSync(fp, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));

    // 1. contradictory() handles apostrophe-split and unsplit contractions, cannot, and negated-preserve contractions
    expect(contradictory('Add Redis caching', "Don't add Redis caching")).toBe(true);
    expect(contradictory('Add Redis caching', "Shouldn't add Redis caching")).toBe(true);
    expect(contradictory('Add Redis caching', 'Cannot add Redis caching')).toBe(true);
    expect(contradictory('Keep Redis caching', "Shouldn't keep Redis caching")).toBe(true);
    expect(contradictory('Retain session cookie', 'Cannot retain session cookie')).toBe(true);
    expect(contradictory("Don't add Redis caching", "Won't add Redis caching")).toBe(false);
    expect(contradictory('You can add Redis caching', 'Add Redis caching')).toBe(false);

    // 2. resolveFindingGroup() derives blocking severity from verWinner/verifiedMembers so verified Medium does not become blocking High
    const unvH: any = { id: 'N1', voice: 'native', severity: 'High', title: 'Add rate limiting', resolution: 'add limiter' };
    const verM: any = { id: 'O1', voice: 'outside', severity: 'Medium', title: 'Rate limiter already exists', resolution: 'keep existing proxy limiter', evidence: { kind: 'file_line', ref: 'src/proxy.ts:12', verified: true } };
    const clVM: any = { cluster_id: 'cf-vm', members: [unvH, verM], seats: ['native', 'outside'], families: ['anthropic', 'openai'], disposition: 'unverified', resolution_basis: 'verified_evidence', winner: verM, verified_count: 1, summary: '' };
    const resVM = resolveFindingGroup([unvH, verM], clVM, [clVM]);
    expect(resVM.primary.id).toBe('O1');
    expect(resVM.severity).toBeNull();
    expect(resVM.evBasis).toContain('src/proxy.ts:12');

    // 3. Transitive closure in clusterPeersOf() and groupPhaseFindings() across file_line twin (N1,O1) + seat-2 cluster (O1,S1)
    const tN: any = { id: 'tn1', voice: 'native', severity: 'High', title: 'Missing transaction rollback', file: 'src/pay.ts', line: 42, resolution: 'add rollback' };
    const tO: any = { id: 'to1', voice: 'outside', severity: 'High', title: 'Partial payment writes leaked on retry', file: 'src/pay.ts', line: 42, resolution: 'use savepoint' };
    const tS: any = { id: 'ts1', voice: 'seat-2', severity: 'Critical', title: 'Partial payment writes leaked on retry', file: 'src/pay.ts', line: 42, resolution: 'wrap payment in atomic tx', evidence: { kind: 'file_line', ref: 'src/pay.ts:42', verified: true } };
    const clTN: any = { cluster_id: 'c-tn', members: [tN], seats: ['native'], families: ['anthropic'], disposition: 'single_seat', resolution_basis: 'single_seat', winner: tN, verified_count: 0, summary: '' };
    const clTOS: any = { cluster_id: 'c-tos', members: [tO, tS], seats: ['outside', 'seat-2'], families: ['openai', 'google'], disposition: 'confirmed', resolution_basis: 'verified_evidence', winner: tS, verified_count: 1, summary: '' };
    const byIdT = new Map<string, any>([['tn1', tN], ['to1', tO], ['ts1', tS]]);
    const twinsT = new Map<string, string>([['tn1', 'to1']]);
    const clByIdT = new Map<string, any>([['tn1', clTN], ['to1', clTOS], ['ts1', clTOS]]);
    expect(clusterPeersOf(tN, byIdT, twinsT, clByIdT, new Set()).map((r: any) => r.id).sort()).toEqual(['to1', 'ts1']);
    const groupsT = groupPhaseFindings([tN, tO, tS], byIdT, twinsT, clByIdT);
    expect(groupsT.length).toBe(1);
    expect(groupsT[0]!.rows.map(r => r.id).sort()).toEqual(['tn1', 'to1', 'ts1']);
    expect(resolveFindingGroup(groupsT[0]!.rows, groupsT[0]!.cluster, groupsT[0]!.clusters).primary.id).toBe('ts1');

    // 4. gateCost() with max_rounds: null and coverage 'b' does not print /null or include uncapped phase in will_reopen
    const dUncap = mk('rt-uncapped-cov');
    fs.writeFileSync(path.join(dUncap, 'decisions.jsonl'), JSON.stringify({ id: 'd1', gate_rev: 1, label: 'uc1', chosen: 'b', status: 'overridden' }) + '\n');
    const gcUncap = gateCost(dUncap, {
      run: 'r1', gate_rev: 1, items: [
        { id: 'uc1', title: 'Coverage', kind: 'approval', recommended: 'a', phase: 'eng', item_class: 'coverage', options: [{ key: 'a', text: 'proceed', changes_plan: false }, { key: 'b', text: 'hold', changes_plan: false }] },
        { id: 'p1', title: 'Plan', kind: 'approval', recommended: 'a', options: [{ key: 'a', text: 'ok', changes_plan: false }] },
      ],
    } as any, {
      phase_order: ['eng'], max_rounds: null, spend_cap_usd: null, outside_enabled: true,
      crossfire: { size_risk: 'high_risk_irreversible', planned_seats: 1 } as any,
    } as any, { defaultPerVoiceUsd: 1 });
    expect(gcUncap.will_reopen).toEqual([]);
    expect(gcUncap.will_reopen_why).not.toContain('/null');
    expect(gcUncap.voices).toBeGreaterThanOrEqual(3);

    // 5. All 4 proposal_verified_defense E2E state-machine cells (partial_pending, agent_words_refused, keep_plan via rec, accept_change via a p1b)
    const mkPropDef = (tag: string) => {
      const dp = mk(tag);
      fs.mkdirSync(path.join(dp, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dp, 'src', 'cache.ts'), 'export const CACHE_TTL_MS = 60_000;\n');
      const pp = path.join(dp, 'plan.md');
      fs.writeFileSync(pp, `# Cache tuning\n\n### Owner's words\n- "Keep changes strictly small" (Owner, 2026-12-16) -> does it\n\n## Implementation plan\nTune cache TTL in src/cache.ts.\n\n## Review record\n`);
      const op = path.join(dp, 'run');
      expect(autoplan(['next', '--out', op, '--plan', pp, '--no-ui', '--kind', 'feature', '--crossfire', '3'], { cwd: dp, env: isoEnv() }).status).toBe(0);
      const pnP = path.join(op, 'eng-native-prompt.md'), poP = path.join(op, 'eng-outside-prompt.md'), psP = path.join(op, 'eng-seat-2-prompt.md');
      const rnP = resultOf(op, 'eng', 'native'), roP = resultOf(op, 'eng', 'outside'), rsP = resultOf(op, 'eng', 'seat-2');
      fs.writeFileSync(rnP, makeReviewMd(promptInputSha(pnP), [{ id: 'N1', severity: 'Medium', title: 'Add Redis caching layer for TTL', file: 'src/cache.ts', line: 1, fix: 'add Redis caching layer', changes: 'scope' }], promptDraftSha(pnP)));
      fs.writeFileSync(roP, makeReviewMd(promptInputSha(poP), [], promptDraftSha(poP)));
      fs.writeFileSync(rsP, makeReviewMd(promptInputSha(psP), [{ id: 'S1', severity: 'Low', title: 'Add Redis caching layer for TTL', file: 'src/cache.ts', line: 1, fix: 'constant TTL already meets throughput target', evidence: { kind: 'file_line', ref: 'src/cache.ts:1:1', quote: 'export const CACHE_TTL_MS = 60_000;' } }], promptDraftSha(psP)));
      expect(autoplan(['submit', '--out', op, '--phase', 'eng', '--seat', 'native', '--result', rnP, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(op).phases.eng.native.attempt, '--runner', 'host-subagent'], { cwd: dp, env: isoEnv() }).status).toBe(0);
      expect(autoplan(['submit', '--out', op, '--phase', 'eng', '--seat', 'outside', '--result', roP, '--model', 'openai/gpt-5.4', '--attempt', readRun(op).phases.eng.outside.attempt, '--runner', 'host-subagent'], { cwd: dp, env: isoEnv() }).status).toBe(0);
      expect(autoplan(['submit', '--out', op, '--phase', 'eng', '--seat', 'seat-2', '--result', rsP, '--model', 'google/gemini-4-neon', '--attempt', readRun(op).phases.eng.seats['seat-2'].attempt, '--runner', 'host-subagent'], { cwd: dp, env: isoEnv() }).status).toBe(0);
      const gp = JSON.parse(fs.readFileSync(path.join(op, 'gate.json'), 'utf8'));
      return { dp, op, prop: gp.items.find((i: any) => i.item_class === 'proposal') };
    };
    const pdKeep = mkPropDef('rt-pvd-keep');
    expect(pdKeep.prop).toBeDefined();
    expect(pdKeep.prop.id).toMatch(/^uc/);
    expect(pdKeep.prop.kind).toBe('approval');
    expect(pdKeep.prop.recommended).toBe('b');
    // 5a. partial_pending
    expect(autoplan(['answer', '--out', pdKeep.op, '--gate-rev', '1', '--by', 'human', '--reply', 'p1a'], { cwd: pdKeep.dp, env: isoEnv() }).status).toBe(0);
    expect(readRun(pdKeep.op).status).toBe('gate_pending');
    expect(readJsonl(path.join(pdKeep.op, 'decisions.jsonl')).find((d: any) => d.label?.toLowerCase() === pdKeep.prop.id)?.status).toBe('pending');
    // 5b. agent_words_refused
    const pdBefore = fs.readFileSync(path.join(pdKeep.op, 'decisions.jsonl'), 'utf8');
    const pdRef = autoplan(['answer', '--out', pdKeep.op, '--gate-rev', '1', '--by', 'agent:sub', '--words-by', 'agent:sub', '--owner-reply', 'keep', '--reply', `${pdKeep.prop.id}b p1a`], { cwd: pdKeep.dp, env: isoEnv() });
    expect(pdRef.status).toBe(3);
    expect(pdRef.stderr).toContain('OWNER_REPLY_REQUIRED');
    expect(fs.readFileSync(path.join(pdKeep.op, 'decisions.jsonl'), 'utf8')).toBe(pdBefore);
    expect(readRun(pdKeep.op).status).toBe('gate_pending');
    // 5c. keep_plan (rec follows verified-defense recommended='b')
    expect(autoplan(['answer', '--out', pdKeep.op, '--gate-rev', '1', '--by', 'human', '--reply', 'rec'], { cwd: pdKeep.dp, env: isoEnv() }).status).toBe(0);
    expect(readRun(pdKeep.op).status).toBe('complete');
    expect(readRun(pdKeep.op).amendments ?? []).toEqual([]);
    expect(readJsonl(path.join(pdKeep.op, 'decisions.jsonl')).find((d: any) => d.label?.toLowerCase() === pdKeep.prop.id)).toMatchObject({ chosen: 'b', status: 'approved' });
    // 5d. accept_change (overrides verified defense recommended='b' with 'a p1b')
    const pdAcc = mkPropDef('rt-pvd-acc');
    expect(autoplan(['answer', '--out', pdAcc.op, '--gate-rev', '1', '--by', 'human', '--reply', `${pdAcc.prop.id}a p1b`], { cwd: pdAcc.dp, env: isoEnv() }).status).toBe(0);
    expect(readRun(pdAcc.op).status).toBe('amend_pending');
    expect(readRun(pdAcc.op).amendments?.some((a: any) => a.item === pdAcc.prop.id && a.chosen === 'a' && a.status === 'pending')).toBe(true);
    expect(readJsonl(path.join(pdAcc.op, 'decisions.jsonl')).find((d: any) => d.label?.toLowerCase() === pdAcc.prop.id)).toMatchObject({ chosen: 'a', status: 'overridden' });

    // 6. outside+seat-2 emitClusterChallenges settles via answer and revise --incorporates resolves seat-2 severity
    const dS2Rev = mk('rt-s2-inc');
    const pS2Rev = path.join(dS2Rev, 'plan.md');
    fs.writeFileSync(pS2Rev, '# Auth flow\n\n## Implementation plan\nUpdate auth flow in src/auth.ts.\n\n## Review record\n');
    const oS2Rev = path.join(dS2Rev, 'run');
    expect(autoplan(['next', '--out', oS2Rev, '--plan', pS2Rev, '--no-ui', '--kind', 'feature', '--crossfire', '3', '--max-rounds', '2'], { cwd: dS2Rev, env: isoEnv() }).status).toBe(0);
    const pnSR = path.join(oS2Rev, 'eng-native-prompt.md'), poSR = path.join(oS2Rev, 'eng-outside-prompt.md'), psSR = path.join(oS2Rev, 'eng-seat-2-prompt.md');
    const rnSR = resultOf(oS2Rev, 'eng', 'native'), roSR = resultOf(oS2Rev, 'eng', 'outside'), rsSR = resultOf(oS2Rev, 'eng', 'seat-2');
    fs.writeFileSync(rnSR, makeReviewMd(promptInputSha(pnSR), [], promptDraftSha(pnSR)));
    fs.writeFileSync(roSR, makeReviewMd(promptInputSha(poSR), [{ id: 'O1', severity: 'High', title: 'Rotate signing key before expiry', file: 'src/auth.ts', line: 5, fix: 'rotate key early', user_challenge: true, changes: 'direction' }], promptDraftSha(poSR)));
    fs.writeFileSync(rsSR, makeReviewMd(promptInputSha(psSR), [{ id: 'S1', severity: 'High', title: 'Rotate signing key before expiry', file: 'src/auth.ts', line: 5, fix: 'rotate key early', user_challenge: true, changes: 'direction' }], promptDraftSha(psSR)));
    expect(autoplan(['submit', '--out', oS2Rev, '--phase', 'eng', '--seat', 'native', '--result', rnSR, '--model', 'anthropic/claude-opus-5-5', '--attempt', readRun(oS2Rev).phases.eng.native.attempt, '--runner', 'host-subagent'], { cwd: dS2Rev, env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', oS2Rev, '--phase', 'eng', '--seat', 'outside', '--result', roSR, '--model', 'openai/gpt-5.4', '--attempt', readRun(oS2Rev).phases.eng.outside.attempt, '--runner', 'host-subagent'], { cwd: dS2Rev, env: isoEnv() }).status).toBe(0);
    expect(autoplan(['submit', '--out', oS2Rev, '--phase', 'eng', '--seat', 'seat-2', '--result', rsSR, '--model', 'google/gemini-4-neon', '--attempt', readRun(oS2Rev).phases.eng.seats['seat-2'].attempt, '--runner', 'host-subagent'], { cwd: dS2Rev, env: isoEnv() }).status).toBe(0);
    const chS2 = JSON.parse(fs.readFileSync(path.join(oS2Rev, 'gate.json'), 'utf8')).items.find((i: any) => i.item_class === 'challenge2');
    expect(autoplan(['answer', '--out', oS2Rev, '--gate-rev', '1', '--by', 'human', '--reply', `${chS2.id}b p1b`], { cwd: dS2Rev, env: isoEnv() }).status).toBe(0);
    expect(readRun(oS2Rev).status).toBe('amend_pending');
    const amendId = readRun(oS2Rev).amendments[0].decision;
    fs.writeFileSync(pS2Rev, '# Auth flow\n\n## Implementation plan\nUpdate auth flow in src/auth.ts with early signing key rotation.\n\n## Review record\n');
    const revS2 = autoplan(['revise', '--out', oS2Rev, '--plan', pS2Rev, '--incorporates', amendId], { cwd: dS2Rev, env: isoEnv() });
    expect(revS2.status, revS2.stderr).toBe(0);
    expect(revS2.stdout).toContain('reopened=eng');
  }, 30_000);

  test('Stage 2 + Stage 3 blocking fixes: corroborating verified Medium/Low severity, transitive verified Critical priority, shared isOpposingMember, resolveChallenge1Context isolation, spend-cap unpriced seat-2 retry, and safeguards', async () => {
    const {
      buildDisagreeItem,
      emitClusterChallenges,
      groupPhaseFindings,
      prepareSingleProposal,
      resolveChallenge1Context,
      resolveFindingGroup,
    } = await import('../lib/autoplan-gate-crossfire');

    // 1a. Corroborating verified Medium preserves confirmed High severity (3-seat & 2-seat unanimous bug)
    const nHi: any = { id: 'nh1', voice: 'native', model: 'anthropic/claude-opus-5-5', severity: 'High', title: 'SQL injection in billing', file: 'src/billing.ts', line: 1, resolution: 'Use parameterized query' };
    const oHi: any = { id: 'oh1', voice: 'outside', model: 'openai/gpt-5.4', severity: 'High', title: 'SQL injection in billing', file: 'src/billing.ts', line: 1, resolution: 'Use parameterized query' };
    const s2Med: any = { id: 'sm1', voice: 'seat-2', model: 'google/gemini-4-neon', severity: 'Medium', title: 'SQL injection in billing', file: 'src/billing.ts', line: 1, resolution: 'Use parameterized query', evidence: { kind: 'file_line', ref: 'src/billing.ts:1', verified: true } };
    const clCorr3: any = { cluster_id: 'cf-corr3', members: [s2Med, nHi, oHi], seats: ['native', 'outside', 'seat-2'], families: ['anthropic', 'openai', 'google'], disposition: 'confirmed', resolution_basis: 'verified_evidence', winner: s2Med, verified_count: 1, summary: '' };
    const rCorr3 = resolveFindingGroup([nHi, oHi, s2Med], clCorr3, [clCorr3]);
    expect(rCorr3.severity).toBe('High');
    expect(rCorr3.fixes).toContain('Use parameterized query');
    expect(rCorr3.evBasis).toContain('src/billing.ts:1');
    const clCorr2: any = { cluster_id: 'cf-corr2', members: [s2Med, nHi], seats: ['native', 'seat-2'], families: ['anthropic', 'google'], disposition: 'confirmed', resolution_basis: 'verified_evidence', winner: s2Med, verified_count: 1, summary: '' };
    expect(resolveFindingGroup([nHi, s2Med], clCorr2, [clCorr2]).severity).toBe('High');

    // 1b. Transitive merge selects highest-severity verified Critical over iteration-first verified Medium
    const vMed: any = { id: 'vm1', voice: 'native', model: 'anthropic/claude-opus-5-5', severity: 'Medium', title: 'Log request id', file: 'src/db.ts', line: 10, resolution: 'Add request id to timeout log', evidence: { kind: 'file_line', ref: 'src/db.ts:10', verified: true } };
    const vCrit: any = { id: 'vc1', voice: 'outside', model: 'openai/gpt-5.4', severity: 'Critical', title: 'Unbounded connection leak', file: 'src/db.ts', line: 10, resolution: 'Release pooled connection in finally', evidence: { kind: 'file_line', ref: 'src/db.ts:10', verified: true } };
    const clVM1: any = { cluster_id: 'c-vm1', members: [vMed], seats: ['native'], families: ['anthropic'], disposition: 'single_seat', resolution_basis: 'verified_evidence', winner: vMed, verified_count: 1, summary: '' };
    const clVC1: any = { cluster_id: 'c-vc1', members: [vCrit], seats: ['outside'], families: ['openai'], disposition: 'single_seat', resolution_basis: 'verified_evidence', winner: vCrit, verified_count: 1, summary: '' };
    const byIdV = new Map<string, any>([['vm1', vMed], ['vc1', vCrit]]);
    const gV = groupPhaseFindings([vMed, vCrit], byIdV, new Map([['vm1', 'vc1']]), new Map([['vm1', clVM1], ['vc1', clVC1]]));
    expect(gV.length).toBe(1);
    const rV = resolveFindingGroup(gV[0]!.rows, gV[0]!.cluster, gV[0]!.clusters);
    expect(rV.primary.id).toBe('vc1');
    expect(rV.severity).toBe('Critical');
    expect(rV.fixes).toContain('Release pooled connection in finally');

    // 2. Corroborating Low+verified peer with identical fix is NEVER misclassified as verifiedDefender across challenge2, proposal, and challenge1
    const chM1: any = { id: 'cm1', voice: 'native', model: 'anthropic/claude-opus-5-5', severity: 'Medium', title: 'Drop worker', user_challenge: true, changes: 'direction', resolution: 'Delete telemetry worker' };
    const chM2: any = { id: 'cm2', voice: 'outside', model: 'openai/gpt-5.4', severity: 'Medium', title: 'Drop worker', user_challenge: true, changes: 'direction', resolution: 'Delete telemetry worker' };
    const corrLow: any = { id: 'cl1', voice: 'seat-2', model: 'google/gemini-4-neon', severity: 'Low', title: 'Drop worker', resolution: 'Delete telemetry worker', evidence: { kind: 'file_line', ref: 'src/worker.ts:1', verified: true } };
    const clUnan: any = { cluster_id: 'cf-unan', members: [chM1, chM2, corrLow], seats: ['native', 'outside', 'seat-2'], families: ['anthropic', 'openai', 'google'], disposition: 'confirmed', resolution_basis: 'verified_evidence', winner: corrLow, verified_count: 1, summary: 'unanimous' };
    const ch2Out: any[] = [];
    emitClusterChallenges([clUnan], {
      phase: 'eng', reran: false, quoted: false,
      byId: new Map([['cm1', chM1], ['cm2', chM2], ['cl1', corrLow]]),
      challenged: new Set(), kept: [], keptIds: [],
      directionIsOwners: () => true, heaviestChanges: () => 'direction',
      nextD: () => 'd1', nextUc: () => 'uc1',
      agentDecision: () => ({} as any), push: (it) => ch2Out.push(it),
    });
    expect(ch2Out.length).toBe(1);
    expect(ch2Out[0].recommended).toBe('b');
    expect(ch2Out[0].recommended_basis).not.toContain('defends plan');
    const clPropSame: any = { cluster_id: 'cf-ps', members: [chM1, corrLow], seats: ['native', 'seat-2'], families: ['anthropic', 'google'], disposition: 'confirmed', resolution_basis: 'verified_evidence', winner: corrLow, verified_count: 1, summary: '' };
    const propSame = prepareSingleProposal(chM1, [corrLow], new Map([['cm1', clPropSame], ['cl1', clPropSame]]), new Map([['cm1', chM1], ['cl1', corrLow]]), new Set());
    expect(propSame.verifiedDefense).toBeUndefined();
    expect(propSame.rows.map(r => r.id).sort()).toEqual(['cl1', 'cm1']);
    const chLowN: any = { id: 'cln1', voice: 'native', model: 'anthropic/claude-opus-5-5', severity: 'Low', title: 'Drop worker', user_challenge: true, changes: 'direction', resolution: 'Delete telemetry worker' };
    const clCh1Same: any = { cluster_id: 'cf-c1s', members: [chLowN, corrLow], seats: ['native', 'seat-2'], families: ['anthropic', 'google'], disposition: 'confirmed', resolution_basis: 'verified_evidence', winner: corrLow, verified_count: 1, summary: '' };
    const c1Same = resolveChallenge1Context(chLowN, [corrLow], new Map([['cln1', clCh1Same], ['cl1', clCh1Same]]), new Map([['cln1', chLowN], ['cl1', corrLow]]), new Set());
    expect(c1Same.whyTail).not.toContain('verified defense');

    // 3. resolveChallenge1Context never absorbs unrelated verified non-challenge High finding or flips single-voice user_challenge to 'b'
    const c1Unv: any = { id: 'c1u', voice: 'native', model: 'anthropic/claude-opus-5-5', severity: 'High', title: 'Switch JWT to opaque sessions', user_challenge: true, changes: 'direction', resolution: 'Switch JWT to opaque sessions' };
    const p1Ver: any = { id: 'p1v', voice: 'outside', model: 'openai/gpt-5.4', severity: 'High', title: 'Null payload crash', resolution: 'Guard null payload in verifyToken', evidence: { kind: 'file_line', ref: 'src/jwt.ts:14', verified: true } };
    const clMix: any = { cluster_id: 'cf-mix', members: [c1Unv, p1Ver], seats: ['native', 'outside'], families: ['anthropic', 'openai'], disposition: 'unverified', resolution_basis: 'verified_evidence', winner: p1Ver, verified_count: 1, summary: '' };
    const chSetMix = new Set<string>();
    const c1Mix = resolveChallenge1Context(c1Unv, [p1Ver], new Map([['c1u', clMix], ['p1v', clMix]]), new Map([['c1u', c1Unv], ['p1v', p1Ver]]), chSetMix);
    expect(c1Mix.recommended).toBe('a');
    expect(c1Mix.whyLead).toContain('one voice (native)');
    expect(chSetMix.has('p1v')).toBe(false);

    // 4. buildDisagreeItem (owner approval, no evWinner) does not mark Low/Informational keep-plan options as changes_plan:true
    const dNat: any = { id: 'dn', voice: 'native', severity: 'High', title: 'Change lock', user_challenge: true, changes: 'scope', resolution: 'replace mutex' };
    const dOut: any = { id: 'do', voice: 'outside', severity: 'Low', title: 'Change lock', resolution: 'keep current mutex' };
    const dS2: any = { id: 'ds2', voice: 'seat-2', severity: 'Informational', title: 'Change lock', resolution: 'keep current mutex as documented' };
    const clDis3: any = { cluster_id: 'cf-dis3', members: [dNat, dOut, dS2], seats: ['native', 'outside', 'seat-2'], families: ['anthropic', 'openai', 'google'], disposition: 'disagree', resolution_basis: 'strongest_severity', winner: dNat, verified_count: 0, summary: '' };
    const dis3 = buildDisagreeItem({
      id: 'uc9', phase: 'eng',
      row: { native_id: 'dn', outside_id: 'do', resolution: 'disagree', severity: { native: 'High', outside: 'Low' } },
      n: dNat, o: dOut,
      clusterById: new Map([['dn', clDis3], ['do', clDis3], ['ds2', clDis3]]),
      challenged: new Set(['dn', 'do']),
      byId: new Map([['dn', dNat], ['do', dOut], ['ds2', dS2]]),
      needsOwnerApproval: (r: any) => Boolean(r.user_challenge),
      heaviestChanges: () => 'scope',
    });
    expect(dis3.item.options.length).toBe(3);
    expect(dis3.item.options.find(o => o.key === 'b')!.changes_plan).toBe(false);
    expect(dis3.item.options.find(o => o.key === 'c')!.changes_plan).toBe(false);

    // 5. emitClusterChallenges counts distinct challenger families (same-family challengers + opposing other-family defender do not fire)
    const sf1: any = { id: 'sf1', voice: 'native', model: 'anthropic/claude-opus-5-5', severity: 'High', title: 'Drop cache', user_challenge: true, changes: 'direction', resolution: 'drop cache' };
    const sf2: any = { id: 'sf2', voice: 'outside', model: 'anthropic/claude-sonnet-4-6', severity: 'High', title: 'Drop cache', user_challenge: true, changes: 'direction', resolution: 'drop cache' };
    const sfDef: any = { id: 'sfd', voice: 'seat-2', model: 'google/gemini-4-neon', severity: 'Low', title: 'Keep cache', resolution: 'keep cache' };
    const clSF: any = { cluster_id: 'cf-sf', members: [sf1, sf2, sfDef], seats: ['native', 'outside', 'seat-2'], families: ['anthropic', 'google'], disposition: 'disagree', resolution_basis: 'strongest_severity', winner: sf1, verified_count: 0, summary: '' };
    const sfOut: any[] = [];
    emitClusterChallenges([clSF], {
      phase: 'eng', reran: false, quoted: false,
      byId: new Map([['sf1', sf1], ['sf2', sf2], ['sfd', sfDef]]),
      challenged: new Set(), kept: [], keptIds: [],
      directionIsOwners: () => true, heaviestChanges: () => 'direction',
      nextD: () => 'd1', nextUc: () => 'uc1',
      agentDecision: () => ({} as any), push: (it) => sfOut.push(it),
    });
    expect(sfOut.length).toBe(0);

    // 6. small_reversible / --crossfire 1 with GSTACK_OFFLINE=1 does not set disabled_reason:'offline'
    expect(planCrossfire({ planText: SMALL_PLAN, mode: 'auto', offline: true }).disabled_reason).toBeUndefined();
    expect(planCrossfire({ planText: '# Auth\n\n## Implementation plan\nRewrite OAuth.\n', mode: '1', offline: true }).disabled_reason).toBeUndefined();

    // 7. doClassify handles directory --plan cleanly without uncaught EISDIR stack trace
    const dCls = mk('rt-classify-dir');
    const rDir = autoplan(['classify', '--plan', dCls], { env: isoEnv() });
    expect(rDir.status).toBe(2);
    expect(rDir.stderr).not.toContain('EISDIR');

    // 8. bin/gstack-autoplan:588 enforces --spend-cap on unpriced --seat2-model retry after preflight-aborted run without --seat2-model
    const dCap = mk('rt-unpriced-s2-cap');
    const pCap = path.join(dCap, 'plan.md');
    fs.writeFileSync(pCap, '# Auth migration\n\n## Implementation plan\nDrop legacy sessions table in db/drop.sql and migrate auth tokens.\n\n## Review record\n');
    const oCap = path.join(dCap, 'run');
    const rAbort = autoplan(['run', '--out', oCap, '--plan', pCap, '--no-ui', '--kind', 'feature', '--crossfire', '3', '--spend-cap', '2.00', '--native-runner', 'api', '--native-model', 'anthropic/claude-opus-5-5', '--runner', 'api', '--outside-model', 'openai/gpt-5.4'], {
      cwd: dCap,
      env: isoEnv({ OPENAI_API_KEY: 'sk-test-openai', GEMINI_API_KEY: 'gm-test-key' }),
    });
    expect(rAbort.status).toBe(1);
    const stAbort = readRun(oCap);
    expect(stAbort.status).toBe('interrupted');
    expect(stAbort.phases.eng.seats['seat-2'].attempts[0].estimate_usd).toBe(0);
    let googleHits = 0;
    const srvCap = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        const u = new URL(req.url).pathname;
        if (u.includes('generateContent')) googleHits++;
        return new Response(JSON.stringify({ content: [{ type: 'text', text: 'INPUT: eng 0000\n\nClean.\n' }], usage: { input_tokens: 10, output_tokens: 10 } }), { headers: { 'content-type': 'application/json' } });
      },
    });
    try {
      const base = 'http://127.0.0.1:' + srvCap.port;
      const rRetry = autoplan(['run', '--out', oCap, '--plan', pCap, '--no-ui', '--kind', 'feature', '--crossfire', '3', '--spend-cap', '2.00', '--native-runner', 'api', '--native-model', 'anthropic/claude-opus-5-5', '--runner', 'api', '--outside-model', 'openai/gpt-5.4', '--seat2-model', 'google/gemini-unpriced-test-99'], {
        cwd: dCap,
        env: isoEnv({ ANTHROPIC_API_KEY: 'ak-test', OPENAI_API_KEY: 'ok-test', GEMINI_API_KEY: 'gk-test', ANTHROPIC_BASE_URL: base, OPENAI_BASE_URL: base, GEMINI_BASE_URL: base }),
      });
      expect(rRetry.status).toBe(3);
      expect(rRetry.stderr).toContain('SPEND_CAP_EXCEEDED');
      expect(googleHits).toBe(0);
    } finally { srvCap.stop(true); }

    // 9. Narrowed DEFENSE_TEXT never drops corroborated High/Critical findings or inverts challenges on ordinary fix words (existing/avoid/skip/don't/do not/sufficient)
    const { isOpposingMember } = await import('../lib/autoplan-gate-crossfire');
    const ordinaryFixes = [
      'Avoid partial writes by retrying on error',
      'Guard existing billing webhook with HMAC verification',
      'Do not allow unsigned payloads on billing webhook',
      'Skip unverified webhook calls',
      'Ensure sufficient signature validation',
      'Update existing retry loop with max 3 attempts',
    ];
    for (const fixText of ordinaryFixes) {
      const mFix: any = { ...s2Med, id: 'sm-ord', resolution: fixText };
      const clOrd: any = { cluster_id: 'cf-ord', members: [mFix, nHi], seats: ['native', 'seat-2'], families: ['anthropic', 'google'], disposition: 'unverified', resolution_basis: 'verified_evidence', winner: mFix, verified_count: 1, summary: '' };
      expect(resolveFindingGroup([nHi, mFix], clOrd, [clOrd]).severity).toBe('High');
    }
    expect(isOpposingMember({ ...corrLow, resolution: 'Delete existing unused webhook endpoint' }, [chM1, chM2])).toBe(false);
    expect(isOpposingMember({ ...corrLow, resolution: 'Migrate existing sync queue to avoid blocking' }, [chM1])).toBe(false);
    expect(isOpposingMember({ ...corrLow, resolution: 'constant TTL already meets throughput target' }, [chM1])).toBe(true);
    expect(isOpposingMember({ ...corrLow, resolution: 'no change needed; guard already exists' }, [chM1])).toBe(true);

    // 10. emitClusterDisagrees recommends highest-severity seat on non-owner-approval Critical/High disagreements (never unverified Informational or synthetic keep-plan)
    const { emitClusterDisagrees } = await import('../lib/autoplan-gate-crossfire');
    const cNat: any = { id: 'cn1', voice: 'native', model: 'anthropic/claude-opus-5-5', severity: 'Critical', title: 'SQL injection', resolution: 'Parameterize SQL query' };
    const cOut: any = { id: 'co1', voice: 'outside', model: 'openai/gpt-5.4', severity: 'Critical', title: 'SQL injection', resolution: 'Parameterize SQL query' };
    const cInfo: any = { id: 'ci1', voice: 'seat-2', model: 'google/gemini-4-neon', severity: 'Informational', title: 'SQL injection', resolution: 'Keep existing query string' };
    const clCritInfo: any = { cluster_id: 'cf-ci', members: [cNat, cOut, cInfo], seats: ['native', 'outside', 'seat-2'], families: ['anthropic', 'openai', 'google'], disposition: 'disagree', resolution_basis: 'strongest_severity', winner: cNat, verified_count: 0, summary: '' };
    const disCritInfo: any[] = [];
    emitClusterDisagrees([clCritInfo], {
      phase: 'eng', byId: new Map([['cn1', cNat], ['co1', cOut], ['ci1', cInfo]]), challenged: new Set(), nextD: () => 'd80', push: (it) => disCritInfo.push(it),
    });
    expect(disCritInfo.length).toBe(1);
    expect(disCritInfo[0].recommended).toBe('a');
    expect(disCritInfo[0].options.find((o: any) => o.key === 'a')!.changes_plan).toBe(true);
    // Conflicting High vs Critical non-challenge remedies without verified evidence recommend Critical (b), not synthetic keep-plan (c)
    const cHighN: any = { id: 'chn1', voice: 'native', model: 'anthropic/claude-opus-5-5', severity: 'High', title: 'Lock race', resolution: 'Add row lock' };
    const cCritO: any = { id: 'cco1', voice: 'outside', model: 'openai/gpt-5.4', severity: 'Critical', title: 'Lock race', resolution: 'Do not add row lock; use serializable tx' };
    const clConflict: any = { cluster_id: 'cf-hc', members: [cHighN, cCritO], seats: ['native', 'outside'], families: ['anthropic', 'openai'], disposition: 'disagree', resolution_basis: 'strongest_severity', winner: cCritO, verified_count: 0, summary: '' };
    const disConflict: any[] = [];
    emitClusterDisagrees([clConflict], {
      phase: 'eng', byId: new Map([['chn1', cHighN], ['cco1', cCritO]]), challenged: new Set(), nextD: () => 'd81', push: (it) => disConflict.push(it),
    });
    expect(disConflict.length).toBe(1);
    expect(disConflict[0].recommended).toBe('b');
    expect(disConflict[0].options.find((o: any) => o.key === 'b')!.changes_plan).toBe(true);
  }, 30_000);

  test('preflight-aborted priced run upgrades fitReservation against --spend-cap on unpriced --seat2-model or --runner codex-cli retry', async () => {
    // 1a. Priced --seat2-model aborts on native preflight (estimate_usd > 0), then retries with unpriced --seat2-model
    const dS2 = mk('rt-priced-to-unpriced-s2');
    const pS2 = path.join(dS2, 'plan.md');
    fs.writeFileSync(pS2, '# Auth migration\n\n## Implementation plan\nDrop legacy sessions table in db/drop.sql and migrate auth tokens.\n\n## Review record\n');
    const oS2 = path.join(dS2, 'run');
    const rAbortS2 = autoplan(['run', '--out', oS2, '--plan', pS2, '--no-ui', '--kind', 'feature', '--crossfire', '3', '--spend-cap', '2.00', '--native-runner', 'api', '--native-model', 'anthropic/claude-opus-5-5', '--runner', 'api', '--outside-model', 'openai/gpt-5.4', '--seat2-model', 'google/gemini-4-neon'], {
      cwd: dS2,
      env: isoEnv({ OPENAI_API_KEY: 'sk-test-openai', GEMINI_API_KEY: 'gm-test-key' }),
    });
    expect(rAbortS2.status).toBe(1);
    const stAbortS2 = readRun(oS2);
    expect(stAbortS2.status).toBe('interrupted');
    expect(stAbortS2.phases.eng.seats['seat-2'].attempts[0].estimate_usd).toBeGreaterThan(0);

    // 1b. Priced --runner api aborts on native preflight (outside estimate_usd > 0), then retries with --runner codex-cli
    const dCodex = mk('rt-priced-to-codex-cli');
    const pCodex = path.join(dCodex, 'plan.md');
    fs.writeFileSync(pCodex, '# Auth migration\n\n## Implementation plan\nUpdate billing retry handling in src/billing.ts.\n\n## Review record\n');
    const oCodex = path.join(dCodex, 'run');
    const rAbortCodex = autoplan(['run', '--out', oCodex, '--plan', pCodex, '--no-ui', '--kind', 'feature', '--crossfire', '2', '--spend-cap', '2.00', '--native-runner', 'api', '--native-model', 'anthropic/claude-opus-5-5', '--runner', 'api', '--outside-model', 'openai/gpt-5.4'], {
      cwd: dCodex,
      env: isoEnv({ OPENAI_API_KEY: 'sk-test-openai' }),
    });
    expect(rAbortCodex.status).toBe(1);
    const stAbortCodex = readRun(oCodex);
    expect(stAbortCodex.status).toBe('interrupted');
    expect(stAbortCodex.phases.eng.outside.attempts[0].estimate_usd).toBeGreaterThan(0);

    let hits = 0;
    const srv = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch() {
        hits++;
        return new Response(JSON.stringify({ content: [{ type: 'text', text: 'INPUT: eng 0000\n\nClean.\n' }], usage: { input_tokens: 10, output_tokens: 10 } }), { headers: { 'content-type': 'application/json' } });
      },
    });
    const runAsync = (args: string[], cwd: string, envVars: Record<string, string>) =>
      new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
        const cp = spawn('bun', [AUTOPLAN, ...args], { cwd, env: envVars });
        let stdout = '', stderr = '';
        cp.stdout.on('data', c => { stdout += c; });
        cp.stderr.on('data', c => { stderr += c; });
        cp.on('close', status => resolve({ status, stdout, stderr }));
      });
    try {
      const base = 'http://127.0.0.1:' + srv.port;
      const retryEnv = isoEnv({ ANTHROPIC_API_KEY: 'ak-test', OPENAI_API_KEY: 'ok-test', GEMINI_API_KEY: 'gk-test', ANTHROPIC_BASE_URL: base, OPENAI_BASE_URL: base, GEMINI_BASE_URL: base });
      const rRetryS2 = await runAsync(['run', '--out', oS2, '--plan', pS2, '--no-ui', '--kind', 'feature', '--crossfire', '3', '--spend-cap', '2.00', '--native-runner', 'api', '--native-model', 'anthropic/claude-opus-5-5', '--runner', 'api', '--outside-model', 'openai/gpt-5.4', '--seat2-model', 'google/gemini-unpriced-test-99'], dS2, retryEnv);
      expect(rRetryS2.status).toBe(3);
      expect(rRetryS2.stderr).toContain('SPEND_CAP_EXCEEDED');
      expect(rRetryS2.stderr).toContain('eng seat-2');

      const rRetryCodex = await runAsync(['run', '--out', oCodex, '--plan', pCodex, '--no-ui', '--kind', 'feature', '--crossfire', '2', '--spend-cap', '2.00', '--native-runner', 'api', '--native-model', 'anthropic/claude-opus-5-5', '--runner', 'codex-cli', '--outside-model', 'openai/gpt-5.4'], dCodex, retryEnv);
      expect(rRetryCodex.status).toBe(3);
      expect(rRetryCodex.stderr).toContain('SPEND_CAP_EXCEEDED');
      expect(rRetryCodex.stderr).toContain('eng outside');

      // 1c. Multi-seat cap overrun under --spend-cap 6 is atomic: outside is NOT partially inflated to $5, and deferredUnavailable seat-2 stays open
      const dAtomic = mk('rt-atomic-cap-precheck');
      const pAtomic = path.join(dAtomic, 'plan.md');
      fs.writeFileSync(pAtomic, '# Auth migration\n\n## Implementation plan\nDrop legacy sessions table in db/drop.sql and migrate auth tokens.\n\n## Review record\n');
      const oAtomic = path.join(dAtomic, 'run');
      const rAbortAtomic = autoplan(['run', '--out', oAtomic, '--plan', pAtomic, '--no-ui', '--kind', 'feature', '--crossfire', '3', '--spend-cap', '6.00', '--native-runner', 'api', '--native-model', 'anthropic/claude-opus-5-5', '--runner', 'api', '--outside-model', 'openai/gpt-5.4', '--seat2-model', 'google/gemini-4-neon'], {
        cwd: dAtomic,
        env: isoEnv({ OPENAI_API_KEY: 'sk-test-openai', GEMINI_API_KEY: 'gm-test-key' }),
      });
      expect(rAbortAtomic.status).toBe(1);
      const beforeOutsideEst = readRun(oAtomic).phases.eng.outside.attempts[0].estimate_usd;
      expect(beforeOutsideEst).toBeGreaterThan(0);
      expect(beforeOutsideEst).toBeLessThan(1);
      const beforeSpend = fs.readFileSync(path.join(oAtomic, 'spend.json'), 'utf8');
      const rAtomicFail = await runAsync(['run', '--out', oAtomic, '--plan', pAtomic, '--no-ui', '--kind', 'feature', '--crossfire', '3', '--spend-cap', '6.00', '--native-runner', 'api', '--native-model', 'anthropic/claude-opus-5-5', '--runner', 'codex-cli', '--outside-model', 'openai/gpt-5.4', '--seat2-model', 'google/gemini-unpriced-test-99'], dAtomic, retryEnv);
      expect(rAtomicFail.status).toBe(3);
      expect(rAtomicFail.stderr).toContain('SPEND_CAP_EXCEEDED');
      expect(readRun(oAtomic).phases.eng.outside.attempts[0].estimate_usd).toBe(beforeOutsideEst);
      expect(fs.readFileSync(path.join(oAtomic, 'spend.json'), 'utf8')).toBe(beforeSpend);
      // With --seat2-model unset (deferredUnavailable) and --runner codex-cli past cap 2.00 on oS2, seat-2 is NOT prematurely closed unavailable
      const rDeferFail = await runAsync(['run', '--out', oS2, '--plan', pS2, '--no-ui', '--kind', 'feature', '--crossfire', '3', '--spend-cap', '2.00', '--native-runner', 'api', '--native-model', 'anthropic/claude-opus-5-5', '--runner', 'codex-cli', '--outside-model', 'openai/gpt-5.4'], dS2, retryEnv);
      expect(rDeferFail.status).toBe(3);
      expect(rDeferFail.stderr).toContain('SPEND_CAP_EXCEEDED');
      expect(readRun(oS2).phases.eng.seats['seat-2'].status).toBe('running');
      expect(hits).toBe(0);
    } finally { srv.stop(true); }
  }, 30_000);

  test('resolveFindingGroup checks live severity spread so Round-2 confirm rounds excluding a settled Low member keep corroborated High findings', async () => {
    const { emitClusterDisagrees, resolveFindingGroup } = await import('../lib/autoplan-gate-crossfire');
    const nHigh: any = { id: 'r2n1', voice: 'native', model: 'anthropic/claude-opus-5-5', severity: 'High', title: 'Missing transaction lock', file: 'src/transfer.ts', line: 18, resolution: 'Add row-level lock on account transfer' };
    const s2Med: any = { id: 'r2s1', voice: 'seat-2', model: 'google/gemini-4-neon', severity: 'Medium', title: 'Missing transaction lock', file: 'src/transfer.ts', line: 18, resolution: 'Wrap account transfer in serializable transaction', evidence: { kind: 'file_line', ref: 'src/transfer.ts:18', verified: true } };
    const oLowSettled: any = { id: 'r2o1', voice: 'outside', model: 'openai/gpt-5.4', severity: 'Low', title: 'Missing transaction lock', file: 'src/transfer.ts', line: 18, resolution: 'Log lock acquisition', settled_by: 'r2-confirm' };
    // Pre-filter cluster was marked disagree solely from High (1) vs settled Low (3) spread >= 2, with verified Medium as winner.
    const clPreDisagree: any = {
      cluster_id: 'cf-r2-settled-low',
      members: [s2Med, nHigh, oLowSettled],
      seats: ['native', 'outside', 'seat-2'],
      families: ['anthropic', 'openai', 'google'],
      disposition: 'disagree',
      resolution_basis: 'verified_evidence',
      winner: s2Med,
      verified_count: 1,
      summary: 'disagree pre-filter',
    };
    const disOut: any[] = [];
    emitClusterDisagrees([clPreDisagree], {
      phase: 'eng',
      byId: new Map([['r2n1', nHigh], ['r2s1', s2Med], ['r2o1', oLowSettled]]),
      challenged: new Set(),
      nextD: () => 'd90',
      push: (it) => disOut.push(it),
    });
    expect(disOut.length).toBe(0);

    const resLive = resolveFindingGroup([nHigh, s2Med], clPreDisagree, [clPreDisagree]);
    expect(resLive.severity).toBe('High');
    expect(resLive.evBasis).toContain('src/transfer.ts:18');
    expect(resLive.fixes).toContain('Wrap account transfer in serializable transaction');
    expect(resLive.fixes).toContain('Add row-level lock on account transfer');

    // Positive controls: live 2-tier spread (verified Low vs unverified High, or verified Medium vs unverified Critical) still refutes
    const oLowLive: any = { ...oLowSettled, id: 'r2o2', settled_by: undefined, evidence: { kind: 'file_line', ref: 'src/transfer.ts:18', verified: true } };
    const clLiveLow: any = { ...clPreDisagree, cluster_id: 'cf-live-low', members: [oLowLive, nHigh], winner: oLowLive };
    expect(resolveFindingGroup([nHigh, oLowLive], clLiveLow, [clLiveLow]).severity).toBeNull();

    const nCrit: any = { ...nHigh, id: 'r2n2', severity: 'Critical' };
    const clLiveCrit: any = { ...clPreDisagree, cluster_id: 'cf-live-crit', members: [s2Med, nCrit], winner: s2Med };
    expect(resolveFindingGroup([nCrit, s2Med], clLiveCrit, [clLiveCrit]).severity).toBeNull();

    // Cross-cluster twin merge of non-disagree clusters must NOT drop unchallenged Critical/High via another cluster's verified Medium
    const nMedPeer: any = { id: 'xm1', voice: 'native', model: 'anthropic/claude-opus-5-5', severity: 'Medium', title: 'Lock order drift', file: 'src/transfer.ts', line: 18, resolution: 'Normalize lock order' };
    const oHiPeer: any = { id: 'xh1', voice: 'outside', model: 'openai/gpt-5.4', severity: 'High', title: 'Deadlock on transfer', file: 'src/transfer.ts', line: 18, resolution: 'Acquire locks in canonical id order' };
    const s2VerMed: any = { id: 'xs1', voice: 'seat-2', model: 'google/gemini-4-neon', severity: 'Medium', title: 'Lock order drift', file: 'src/transfer.ts', line: 18, resolution: 'Sort account ids before lock', evidence: { kind: 'file_line', ref: 'src/transfer.ts:18', verified: true } };
    const nCritTwin: any = { id: 'xc1', voice: 'native', model: 'anthropic/claude-opus-5-5', severity: 'Critical', title: 'Deadlock on transfer', file: 'src/transfer.ts', line: 18, resolution: 'Acquire locks in canonical id order' };
    const clUnv1: any = { cluster_id: 'cf-unv1', members: [s2VerMed, oHiPeer, nMedPeer], seats: ['native', 'outside', 'seat-2'], families: ['anthropic', 'openai', 'google'], disposition: 'unverified', resolution_basis: 'verified_evidence', winner: s2VerMed, verified_count: 1, summary: '' };
    const clSingle2: any = { cluster_id: 'cf-single2', members: [nCritTwin], seats: ['native'], families: ['anthropic'], disposition: 'single_seat', resolution_basis: 'single_seat', winner: nCritTwin, verified_count: 0, summary: '' };
    const resTwinMerge = resolveFindingGroup([nMedPeer, oHiPeer, s2VerMed, nCritTwin], clUnv1, [clUnv1, clSingle2]);
    expect(resTwinMerge.severity).toBe('Critical');
  }, 30_000);
});
