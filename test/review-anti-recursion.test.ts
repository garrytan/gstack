/**
 * GST-6852: Stop recursive review-of-review loops while preserving actual correctness checks.
 *
 * Part 1: Step 14.5 broad documentation audits cap at 1 pass per PR/ship cycle with bounded
 * direct verification for follow-up fixes (broad-cap, snapshot --verify-of, verify-prompt,
 * and ship/sections/documentation.md).
 *
 * Part 2: Non-executable prose/policy/template edits and non-billing review-ledger / round-cap
 * plumbing do not falsely trigger targeted (money) or invalidate a clean runtime targeted carry,
 * while real billing/payment/charge/invoice/pricing/auth/secret/security/data/gate diffs remain
 * strictly protected.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { classifyDiff, depthOfCommitInput } from '../lib/review-depth';
import { isMoneyPath, matchRisk, NON_MONEY_LEDGER_QUALIFIERS, RISK_RULES } from '../lib/review-risk';
import { TARGETED_RULES, targetedClasses, type TargetedInput } from '../lib/review-targeted';
import { ruledCarries, targetedDelta } from '../lib/review-targeted-delta';
import { admitBroadAudit, DOCS_BROAD_AUDIT_CAP, docsVerifyPrompt, parseDocsResultFile, type DocsResult } from '../lib/ship-docs-result';
import { docsChangeSince, parseReviewTargeted, plainDocsSince, ruledEditsSince, targetedClassesSince } from '../lib/ship-receipt-depth';
import { checkoutTree } from '../lib/review-brief';
import { EXIT } from '../lib/headless-artifacts';
import { BASE_POLICY, cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';

setDefaultTimeout(120_000);
const ROOT = path.resolve(import.meta.dir, '..');
const dirs: string[] = [];
const repos: FixtureRepo[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  while (repos.length) cleanup(repos.pop()!);
});

const commit = (repo: FixtureRepo, files: Record<string, string>, msg: string) => {
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo.work, f)), { recursive: true });
    fs.writeFileSync(path.join(repo.work, f), text);
  }
  repo.git('add', '-A');
  repo.git('commit', '-q', '-m', msg);
  return repo.git('rev-parse', 'HEAD');
};

const targetedInput = (paths: string[], o: Partial<TargetedInput> = {}): TargetedInput => ({
  paths,
  added: {},
  removed: {},
  scope: { SCOPE_AUTH: 'false' },
  gateTagged: 0,
  ...o,
});

const SAMPLE_PRIOR_RESULT: DocsResult = {
  schema_version: 1,
  audit_id: 'docs-broad-1',
  status: 'blocked',
  files_updated: [],
  files_reviewed: ['docs/review-policy.md', 'docs/skills.md'],
  blockers: ['docs/review-policy.md:686 still documents bare ledger paths as money without naming non-billing qualifiers'],
  decisions: ['docs/skills.md:12 wording note on Step 14.5 cap'],
  documentation_section: 'Broad audit found one accuracy blocker in docs/review-policy.md.',
};

describe('Part 1: Step 14.5 broad documentation audit 1-pass cap and bounded direct verification (GST-6852)', () => {
  // Value: protects=Step 14.5 broad audits cap at 1 pass per PR/ship cycle and follow-ups use bounded direct verification
  //   instead of recursive broad sweeps; fails_when=a second broad audit is admitted after one completes, a corrupt state
  //   fails open, or verify-prompt accepts traversal/globs/malformed results; seam=lib/ship-docs-result.ts & gstack-docs-candidate
  test('admitBroadAudit and gstack-docs-candidate broad-cap enforce the 1-pass broad cap and allow bounded verify', () => {
    expect(DOCS_BROAD_AUDIT_CAP).toBe(1);
    expect(admitBroadAudit(null, 'broad')).toEqual({ allowed: true, kind: 'broad' });
    const completed = {
      schema_version: 1 as const,
      broad_completed: { audit_id: 'docs-broad-1', status: 'blocked' as const, recorded_at: '2026-12-14T06:00:00.000Z' },
    };
    const blockedSecond = admitBroadAudit(completed, 'broad');
    expect(blockedSecond.allowed).toBe(false);
    if (!blockedSecond.allowed) {
      expect(blockedSecond.code).toBe('DOCS_BROAD_AUDIT_CAP_REACHED');
      expect(blockedSecond.prior.audit_id).toBe('docs-broad-1');
    }
    expect(admitBroadAudit(completed, 'verify')).toEqual({
      allowed: true,
      kind: 'verify',
      prior: completed.broad_completed,
    });

    const repo = makeFixtureRepo({ prefix: 'gst6852-cap-' });
    repos.push(repo);
    const state = path.join(repo.root, 'docs-broad-cap.json');
    const priorFile = path.join(repo.root, 'docs-broad-1-result.json');
    fs.writeFileSync(priorFile, JSON.stringify(SAMPLE_PRIOR_RESULT) + '\n');

    const allowFirst = runBin(repo, 'gstack-docs-candidate', ['broad-cap', '--state', state, '--kind', 'broad']);
    expect([allowFirst.status, allowFirst.out.trim()]).toEqual([0, 'DOCS_BROAD_CAP: allow kind=broad (0/1 broad audit used)']);

    const recorded = runBin(repo, 'gstack-docs-candidate', ['broad-cap', '--state', state, '--kind', 'broad', '--record', priorFile]);
    expect(recorded.status, recorded.err).toBe(0);
    expect(recorded.out).toContain('DOCS_BROAD_CAP: recorded audit_id=docs-broad-1 status=blocked');

    const refusedSecond = runBin(repo, 'gstack-docs-candidate', ['broad-cap', '--state', state, '--kind', 'broad']);
    expect(refusedSecond.status).toBe(3);
    expect(refusedSecond.out).toContain('DOCS_BROAD_CAP: refused kind=broad');
    expect(refusedSecond.out).toContain('DOCS_BROAD_AUDIT_CAP_REACHED');
    expect(refusedSecond.out).toContain('docs-broad-1');

    const allowVerify = runBin(repo, 'gstack-docs-candidate', ['broad-cap', '--state', state, '--kind', 'verify']);
    expect(allowVerify.status, allowVerify.err).toBe(0);
    expect(allowVerify.out).toContain('DOCS_BROAD_CAP: allow kind=verify (prior=docs-broad-1; bounded direct verification only)');

    const corrupt = path.join(repo.root, 'corrupt-broad-cap.json');
    fs.writeFileSync(corrupt, '{not-json');
    const corruptBroad = runBin(repo, 'gstack-docs-candidate', ['broad-cap', '--state', corrupt, '--kind', 'broad']);
    expect(corruptBroad.status).toBe(3);
    expect(corruptBroad.out).toContain('DOCS_BROAD_AUDIT_CAP_REACHED');
  });

  // Value: protects=follow-up fixes to broad-audit findings run strictly bounded direct verification on the named findings
  //   and exact changed paths without sweeping untouched docs; fails_when=verify-prompt omits the no-broad-sweep guard or
  //   admits globs/traversal, or snapshot --verify-of allows an un-narrowed sweep without --docs; seam=gstack-docs-candidate
  test('verify-prompt and snapshot --verify-of enforce bounded direct verification scope', () => {
    const prompt = docsVerifyPrompt(SAMPLE_PRIOR_RESULT, 'docs-verify-2', ['docs/review-policy.md', 'docs/skills.md'], {
      mode: 'read-only',
      branch: 'fix/stop-recursive-review-loops',
      base: 'main',
    });
    expect(prompt).toContain('BROAD AUDIT CAP (1 PASS)');
    expect(prompt).toContain('docs-broad-1');
    expect(prompt).toContain('Do NOT run another broad documentation sweep');
    expect(prompt).toContain('- docs/review-policy.md');
    expect(prompt).toContain('- docs/skills.md');
    expect(prompt).toContain('[blocker] docs/review-policy.md:686');
    expect(prompt).toContain('<<<PRIOR_FINDINGS');
    expect(() => docsVerifyPrompt(SAMPLE_PRIOR_RESULT, 'docs-verify-2', [])).toThrow();
    expect(() => docsVerifyPrompt(SAMPLE_PRIOR_RESULT, 'docs-verify-2', ['../escape.md'])).toThrow();
    expect(() => docsVerifyPrompt(SAMPLE_PRIOR_RESULT, 'docs-verify-2', ['docs/*.md'])).toThrow();

    const badResult = parseDocsResultFile('{"schema_version":1,"audit_id":"x","status":"current","files_updated":["a.md"],"files_reviewed":[],"blockers":[],"decisions":[],"documentation_section":"ok"}');
    expect(badResult.ok).toBe(false);

    const repo = makeFixtureRepo({ prefix: 'gst6852-verify-' });
    repos.push(repo);
    commit(repo, { 'docs/review-policy.md': '# Review policy\n', 'docs/guide.md': '# Guide\n' }, 'seed docs');
    repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-q', '-b', 'feat');
    commit(repo, { 'docs/review-policy.md': '# Review policy\n\nClarified non-billing ledger rule.\n' }, 'fix doc blocker');

    const priorFile = path.join(repo.root, 'docs-broad-1-result.json');
    fs.writeFileSync(priorFile, JSON.stringify(SAMPLE_PRIOR_RESULT) + '\n');

    const cliPrompt = runBin(repo, 'gstack-docs-candidate', [
      'verify-prompt', priorFile, '--audit-id', 'docs-verify-2', '--paths', 'docs/review-policy.md', '--mode', 'read-only',
    ]);
    expect(cliPrompt.status, cliPrompt.err).toBe(0);
    expect(cliPrompt.out).toContain('BROAD AUDIT CAP (1 PASS)');
    expect(cliPrompt.out).toContain('- docs/review-policy.md');

    const unnarrowed = runBin(repo, 'gstack-docs-candidate', [
      'snapshot', '--out', path.join(repo.root, 'bad-pre.json'), '--audit-id', 'docs-verify-2', '--mode', 'read-only', '--base', 'main', '--verify-of', priorFile,
    ]);
    expect(unnarrowed.status).toBe(1);
    expect(unnarrowed.err).toContain('--verify-of requires explicit --docs');

    const prePath = path.join(repo.root, 'v2-pre.json');
    const postPath = path.join(repo.root, 'v2-post.json');
    const pre = runBin(repo, 'gstack-docs-candidate', [
      'snapshot', '--out', prePath, '--audit-id', 'docs-verify-2', '--mode', 'read-only', '--base', 'main',
      '--select', 'docs/review-policy.md', '--docs', 'docs/review-policy.md', '--verify-of', priorFile,
    ]);
    expect(pre.status, pre.err).toBe(0);
    expect(pre.out).toContain('AUDIT_KIND: verify (prior=docs-broad-1; bounded direct verification)');
    expect(JSON.parse(fs.readFileSync(prePath, 'utf8'))).toMatchObject({ audit_kind: 'verify', verify_of: 'docs-broad-1' });

    const post = runBin(repo, 'gstack-docs-candidate', [
      'snapshot', '--out', postPath, '--audit-id', 'docs-verify-2', '--mode', 'read-only', '--base', 'main',
      '--select', 'docs/review-policy.md', '--docs', 'docs/review-policy.md', '--pre', prePath,
    ]);
    expect(post.status, post.err).toBe(0);
    expect(JSON.parse(fs.readFileSync(postPath, 'utf8'))).toMatchObject({ audit_kind: 'verify', verify_of: 'docs-broad-1' });
  });

  // Value: protects=generated ship/sections/documentation.md publishes the 1-pass broad audit cap and bounded verification
  //   contract alongside existing attempt-budget invariants; fails_when=template drift drops the cap; seam=ship/sections/documentation.md
  test('ship/sections/documentation.md documents the 1-pass broad audit cap and bounded direct verification', () => {
    const doc = fs.readFileSync(path.join(ROOT, 'ship', 'sections', 'documentation.md'), 'utf8');
    expect(doc).toContain('Broad audit cap (1 pass)');
    expect(doc).toContain('gstack-docs-candidate broad-cap');
    expect(doc).toContain('--verify-of <prior-result.json>');
    expect(doc).toContain('verify-prompt');
    expect(doc).toContain('an initial audit plus ONE repair/re-audit');
    expect(doc).toContain('never a third attempt');
  });
});

describe('Part 2: Anti-recursion money/prose/carry classification with real correctness checks preserved (GST-6852)', () => {
  // Value: protects=pure doc, policy-prose, and skill-template edits never falsely trigger targeted (money) while keeping
  //   secret, security, auth, data, eval, policy, and executable-file protection intact; fails_when=prose wording like
  //   --credits or spend_cap triggers money, or an executable/secret/security line in prose stops firing; seam=lib/review-risk.ts
  test('negative controls: non-executable prose/policy/skill edits never trigger money, while secrets/security/executables still fire', () => {
    const proseCases: Array<[string, string[]]> = [
      ['capy/skill/gstack/SKILL.md', ['Run gstack-ship-budget note --credits "$GSTACK_SHIP_CREDITS" after each step.']],
      ['docs/review-policy.md', ['| money | any spend_cap spelling, billing, pricing, credits, or cap_usd |']],
      ['docs/ship-policy.md', ['trial_reservation_usd above 0 and at most 100; bisect --spend-cap 5']],
      ['ship/sections/budget-handoff.md.tmpl', ['Print the spend table (spent, reserved, credits, budget).']],
      ['eval-plan/SKILL.md.tmpl', ['Seat-metered arms hold none of the cap and settle unknown charges in the ledger.']],
      ['captain/templates/spend-ceiling.md', ['Routine internal token/dollar adjustments within CREW_SHARE.']],
      ['captain/templates/flaky-ledger.md', ['## Open flaky tests in the ledger']],
    ];
    for (const [p, lines] of proseCases) {
      const risk = matchRisk({ codePaths: [p], added: { [p]: lines }, scopeAuth: false });
      expect(risk.has('money'), `${p} must not trigger money`).toBe(false);
      expect(targetedClasses(targetedInput([p], { added: { [p]: lines } })).classes, `${p} targeted`).toEqual([]);
      expect(classifyDiff({ paths: [p], gateTagged: 0, added: { [p]: lines } }).class).toBe('code');
    }

    const execProse = matchRisk({
      codePaths: ['scripts/charge.md'],
      executables: ['scripts/charge.md'],
      added: { 'scripts/charge.md': ['#!/usr/bin/env bash', 'spend_cap_usd=5'] },
      scopeAuth: false,
    });
    expect(execProse.has('money')).toBe(true);

    const secretProse = targetedClasses(targetedInput(['capy/skill/gstack/SKILL.md'], {
      added: { 'capy/skill/gstack/SKILL.md': ['export key=$OPENAI_API_KEY'] },
    }));
    expect(secretProse.classes).toContain('secret');

    const securityProse = matchRisk({
      codePaths: ['docs/review-policy.md'],
      added: { 'docs/review-policy.md': ['const html = dangerouslySetInnerHTML({ __html: userInput });'] },
      scopeAuth: false,
    });
    expect(securityProse.has('security')).toBe(true);
  });

  // Value: protects=non-billing review-ledger and review-round-cap plumbing (like PR #5373) does not falsely trigger
  //   targeted (money), while real financial ledgers and spend/budget/cost caps always do; fails_when=lib/review-ledger.ts
  //   or BranchRoundLedger cap lines fire money, or lib/spend-ledger.ts / src/ledger.ts / spendCap drops money; seam=lib/review-risk.ts
  test('non-billing review-ledger paths and review-round cap+ledger lines do not trigger money; real billing ledgers and spend caps still do', () => {
    for (const p of ['lib/review-ledger.ts', 'lib/review-ledger-id.ts', 'scripts/size-ledger.ts', 'lib/branch-ledger.ts']) {
      expect(isMoneyPath(p.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)), p).toBe(false);
      expect(matchRisk({ codePaths: [p], added: { [p]: ['export const count = 1;'] }, scopeAuth: false }).has('money'), p).toBe(false);
    }

    const pr5373Lines = [
      'const capRefusedHere = ledger.stops.some(s => s.source === "cap-refusal" && s.head === head);',
      'function appendCapRefusalStop(ledger: BranchRoundLedger, cap: number) { ledger.stops.push({ cap }); }',
      'const msg = "PR_REVIEW_HISTORY: rounds=" + p.rounds + " cap=" + p.cap + " source=branch-ledger";',
      'const note = "STOP_RECORD: pre-PR stop recorded in branch round ledger (crew/docs/troubleshooting.md#pr-round-cap)";',
    ];
    expect(targetedClasses(targetedInput(['lib/branch-review-rounds.ts'], {
      added: { 'lib/branch-review-rounds.ts': pr5373Lines },
    })).classes).toEqual([]);

    for (const p of ['lib/spend-ledger.ts', 'lib/budget-ledger.ts', 'src/ledger.ts', 'src/accounting/ledger.ts', 'lib/review-spend-ledger.ts', 'src/billing/invoice.ts', 'lib/pricing.ts', 'lib/ship-budget.ts']) {
      expect(matchRisk({ codePaths: [p], added: {}, scopeAuth: false }).has('money'), `${p} must stay money`).toBe(true);
      expect(targetedClasses(targetedInput([p])).classes, `${p} targeted`).toEqual(['money']);
    }

    expect(targetedClasses(targetedInput(['lib/review-ledger.ts'], {
      added: { 'lib/review-ledger.ts': ['export const spend_cap_usd = 25;'] },
    })).classes).toEqual(['money']);

    const realMoneyLines = [
      'const spend_cap_usd = 25;',
      'if (total > capUsd) throw new Error("over cap");',
      'const budgetCap = 50;',
      'const costCap = 10;',
      'const client = new Anthropic();',
      'bindCheck(ledger, m, configs);',
      'reserveSession(ledger, item);',
      'await charge(customer, amount);',
      'const billed = compatMayHaveBilled(err);',
      'const usageTokens = usage.input_tokens;',
    ];
    for (const line of realMoneyLines) {
      expect(matchRisk({ codePaths: ['src/run.ts'], added: { 'src/run.ts': [line] }, scopeAuth: false }).has('money'), line).toBe(true);
      expect(depthOfCommitInput({ paths: ['src/run.ts'], gateTagged: 0, added: { 'src/run.ts': [line] }, perPath: [{ path: 'src/run.ts', lines: 1, binary: false }] }).depth, line).toBe('full');
    }

    expect(targetedClasses(targetedInput(['src/auth/session.ts'], { scope: { SCOPE_AUTH: 'true' } })).classes).toEqual(['auth']);
    expect(targetedClasses(targetedInput(['src/client.ts'], { added: { 'src/client.ts': ['const k = process.env.OPENAI_API_KEY;'] } })).classes).toEqual(['secret']);
    expect(targetedClasses(targetedInput(['src/app.ts'], { gateTagged: 1 })).classes).toEqual(['gate']);
    expect(matchRisk({ codePaths: ['src/db/users.ts'], added: { 'src/db/users.ts': ['db.exec("DELETE FROM users WHERE id = 1");'] }, scopeAuth: false }).has('data')).toBe(true);
    expect(NON_MONEY_LEDGER_QUALIFIERS.length).toBeGreaterThan(0);
    expect(RISK_RULES).toMatch(/^[0-9a-f]{16}$/);
    expect(TARGETED_RULES).toMatch(/^[0-9a-f]{16}$/);
  });

  // Value: protects=after a clean targeted (money) read on real billing code, ruled review-policy/SKILL prose follow-ups and
  //   plain docs mentioning a review ledger carry the clean targeted record without false invalidation, while real billing/numeric/
  //   financial-ledger claims or runtime billing edits still refuse carry; seam=targetedClassesSince, docsChangeSince, ruledCarries, parseReviewTargeted
  test('clean runtime targeted (money) carry survives review-prose follow-ups and review-ledger docs, but refuses real billing/claim edits', () => {
    const repo = makeFixtureRepo({ prefix: 'gst6852-carry-', policy: BASE_POLICY });
    repos.push(repo);
    repo.git('checkout', '-q', '-b', 'feat');
    const readHead = commit(repo, {
      'src/billing.ts': 'export const spend_cap_usd = 25;\nexport function charge(n: number) { if (n > spend_cap_usd) throw new Error("cap"); return n; }\n',
    }, 'real billing change');

    const out = path.join(repo.root, 'read');
    const ledger = path.join(out, 'review-ledger.jsonl');
    const mb = repo.git('merge-base', 'origin/main', 'HEAD');
    const render = runBin(repo, 'gstack-review-dispatch', ['render', '--role', 'targeted', '--classes', 'money', '--diff-base', mb, '--out', out]);
    expect(render.status, render.err).toBe(0);
    const briefFile = /file=(\S+)/.exec(render.out)![1]!;
    expect(runBin(repo, 'gstack-review-dispatch', ['sent', '--ledger', ledger, '--role', 'targeted', '--sent', briefFile]).status).toBe(0);
    fs.writeFileSync(path.join(out, 'targeted.out'), `REVIEWED_TREE: ${checkoutTree(repo.work)}\nNO FINDINGS\n`);
    expect(runBin(repo, 'gstack-review-dispatch', ['collect', '--ledger', ledger, '--role', 'targeted', '--output', path.join(out, 'targeted.out'), '--merged', path.join(out, 'merged.jsonl')]).status).toBe(0);
    fs.writeFileSync(path.join(out, 'judged.jsonl'), '');
    expect(runBin(repo, 'gstack-review-dispatch', ['judge', '--ledger', ledger, '--merged', path.join(out, 'merged.jsonl'), '--judged', path.join(out, 'judged.jsonl')]).status).toBe(0);
    const targetedJson = path.join(repo.root, 'targeted.json');
    expect(runBin(repo, 'gstack-review-dispatch', ['verify', '--ledger', ledger, '--targeted-out', targetedJson]).status).toBe(0);
    const ran = JSON.parse(runBin(repo, 'gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json']).out).targeted.targeted_patch_id as string;

    const plainDocHead = commit(repo, { 'docs/notes.md': '# Notes\n\nRecorded in the review ledger.\n' }, 'plain review-ledger doc');
    expect(docsChangeSince(repo.work, readHead, plainDocHead, 'main')?.verdict).toBe('plain');
    expect(plainDocsSince(repo.work, readHead, plainDocHead, 'main')).toBe(true);
    expect(targetedDelta(repo.work, 'main', readHead, ran)).toMatchObject({ state: 'skip', carried: true });
    const writePlain = runBin(repo, 'gstack-ship-receipt', ['write', '--base', 'main', '--session-kind', 'unattended', '--review-targeted', `@${targetedJson}`, '--json']);
    expect(writePlain.status, writePlain.err).toBe(EXIT.ok);

    repo.git('reset', '-q', '--hard', readHead);
    const proseHead = commit(repo, {
      'docs/review-policy.md': '# Review Policy\n\nDocuments --credits and spend_cap handling.\n',
      'capy/skill/gstack/SKILL.md': '# gstack\n\nUses --credits "$GSTACK_SHIP_CREDITS".\n',
    }, 'review prose followup');
    expect(targetedClassesSince(repo.work, readHead, proseHead, 'main')).toEqual([]);
    const env = { GSTACK_APPROVALS_MIRROR: '0' };
    expect(runBin(repo, 'gstack-approvals', ['rule', '--finding', 'edit:docs/review-policy.md', '--head', proseHead, '--reason', 'prose clarification after clean targeted read', '--by', 'GStack Minder (GSTA-36)', '--words', 'ship it with the wording fix'], env).status).toBe(0);
    expect(runBin(repo, 'gstack-approvals', ['rule', '--finding', 'edit:capy/skill/gstack/SKILL.md', '--head', proseHead, '--reason', 'prose clarification after clean targeted read', '--by', 'GStack Minder (GSTA-36)', '--words', 'ship it with the wording fix'], env).status).toBe(0);
    const savedEnv = Object.fromEntries(Object.keys(repo.env).map(k => [k, process.env[k]]));
    Object.assign(process.env, repo.env, env);
    try {
      expect(ruledCarries(repo.work, 'main', readHead, ran)).toBe(true);
      expect(ruledEditsSince(repo.work, readHead, proseHead, 'main')?.unruled).toEqual([]);
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      delete process.env.GSTACK_APPROVALS_MIRROR;
    }
    const writeRuled = runBin(repo, 'gstack-ship-receipt', ['write', '--base', 'main', '--session-kind', 'unattended', '--review-targeted', `@${targetedJson}`, '--json'], env);
    expect(writeRuled.status, writeRuled.err).toBe(EXIT.ok);

    repo.git('reset', '-q', '--hard', readHead);
    const finDocHead = commit(repo, { 'docs/notes.md': '# Notes\n\nRecorded in the ledger.\n' }, 'bare financial ledger doc');
    expect(docsChangeSince(repo.work, readHead, finDocHead, 'main')?.verdict).toBe('claim');
    expect(runBin(repo, 'gstack-ship-receipt', ['write', '--base', 'main', '--session-kind', 'unattended', '--review-targeted', `@${targetedJson}`, '--json']).status).toBe(EXIT.fail);

    repo.git('reset', '-q', '--hard', readHead);
    const billEditHead = commit(repo, {
      'src/billing.ts': 'export const spend_cap_usd = 500;\nexport function charge(n: number) { if (n > spend_cap_usd) throw new Error("cap"); return n; }\n',
    }, 'raise spend cap');
    expect(targetedClassesSince(repo.work, readHead, billEditHead, 'main')).toEqual(['money']);
    expect(runBin(repo, 'gstack-ship-receipt', ['write', '--base', 'main', '--session-kind', 'unattended', '--review-targeted', `@${targetedJson}`, '--json']).status).toBe(EXIT.fail);

    const direct = parseReviewTargeted(JSON.parse(fs.readFileSync(targetedJson, 'utf8')), 'same', () => 'same', () => []);
    expect(direct.ok).toBe(true);
  });
});
