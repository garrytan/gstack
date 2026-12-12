import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin/gstack-design-doc-find');
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'design-doc-find-'));
  temps.push(dir);
  const home = path.join(dir, 'home');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo, timeout: 10_000 });
  const baseEnv = { PATH: process.env.PATH!, HOME: home, GIT_CEILING_DIRECTORIES: dir };
  const write = (file: string, ageSeconds: number, body = '# Design\n') => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    const t = Date.now() / 1000 - ageSeconds;
    fs.utimesSync(file, t, t);
    return file;
  };
  const run = (env: Record<string, string> = {}, args = ['proj', 'feat-x']) => {
    const r = spawnSync(BIN, args, { cwd: repo, env: { ...baseEnv, ...env }, encoding: 'utf8', timeout: 10_000 });
    return { status: r.status ?? -1, stdout: (r.stdout ?? '').trim(), stderr: (r.stderr ?? '').trim() };
  };
  const find = (env: Record<string, string> = {}, args = ['proj', 'feat-x']) =>
    execFileSync(BIN, args, { cwd: repo, env: { ...baseEnv, ...env }, encoding: 'utf8', timeout: 10_000 }).trim();
  return { dir, home, repo, baseEnv, write, run, find };
}

describe('gstack-design-doc-find', () => {
  test('default root is ~/.gstack and prints nothing when no doc exists', () => {
    const f = fixture();
    expect(f.find()).toBe('');
    const doc = f.write(path.join(f.home, '.gstack/projects/proj/user-main-design-20260101.md'), 100);
    expect(f.find()).toBe(doc);
  });

  test('GSTACK_HOME moves the state root', () => {
    const f = fixture();
    f.write(path.join(f.home, '.gstack/projects/proj/user-main-design-a.md'), 10);
    const custom = path.join(f.dir, 'custom-state');
    const doc = f.write(path.join(custom, 'projects/proj/user-main-design-b.md'), 100);
    expect(f.find({ GSTACK_HOME: custom })).toBe(doc);
  });

  test('a branch-specific doc wins over a newer generic doc', () => {
    const f = fixture();
    const branch = f.write(path.join(f.home, '.gstack/projects/proj/user-feat-x-design-1.md'), 500);
    f.write(path.join(f.home, '.gstack/projects/proj/user-main-design-2.md'), 10);
    expect(f.find()).toBe(branch);
    expect(f.find({}, ['proj', 'other'])).toBe(path.join(f.home, '.gstack/projects/proj/user-main-design-2.md'));
  });

  test('a repo docs/designs doc wins only when at least as fresh; a root DESIGN.md never does (#2839)', () => {
    const f = fixture();
    const local = f.write(path.join(f.home, '.gstack/projects/proj/user-feat-x-design-1.md'), 100);
    const designs = f.write(path.join(f.repo, 'docs/designs/plan.md'), 10);
    expect(f.find()).toBe(designs);
    fs.utimesSync(designs, Date.now() / 1000 - 1000, Date.now() / 1000 - 1000);
    expect(f.find()).toBe(local);
    const top = f.write(path.join(f.repo, 'DESIGN.md'), 0);
    expect(f.find()).toBe(local);
    fs.rmSync(local);
    expect(f.find()).toBe(designs);
    fs.rmSync(designs);
    expect(top).toBe(path.join(f.repo, 'DESIGN.md'));
    expect(f.find()).toBe('');
  });

  test('a repo doc is used when the state root has none', () => {
    const f = fixture();
    const designs = f.write(path.join(f.repo, 'docs/designs/plan.md'), 1000);
    expect(f.find()).toBe(designs);
  });

  test('usage errors exit 2', () => {
    const f = fixture();
    expect(() => f.find({}, [])).toThrow();
  });
});

describe('rendered Design Doc Check block', () => {
  const rendered = fs.readFileSync(path.join(ROOT, 'plan-ceo-review/sections/review-sections.md'), 'utf8');
  const block = rendered.slice(rendered.indexOf('DESIGN=$(~/.claude/skills/gstack/bin/gstack-design-doc-find'))
    .split('\n').slice(0, 2).join('\n');

  test('the generated skill renders one helper invocation', () => {
    expect(block).toContain('gstack-design-doc-find "$SLUG" "$BRANCH"');
    expect(block).toContain('echo "Design doc found: $DESIGN"');
    expect(block).toContain('echo "No design doc found"');
  });

  test('finds an office-hours doc under a custom GSTACK_HOME and keeps the default-root result', () => {
    const f = fixture();
    const installed = path.join(f.home, '.claude/skills/gstack/bin');
    fs.mkdirSync(installed, { recursive: true });
    for (const bin of ['gstack-design-doc-find', 'gstack-paths', 'gstack-state-root.sh']) {
      fs.copyFileSync(path.join(ROOT, 'bin', bin), path.join(installed, bin));
      fs.chmodSync(path.join(installed, bin), 0o755);
    }
    const run = (env: Record<string, string>) => execFileSync('bash', ['-c', `SLUG=proj; BRANCH=main; ${block}`],
      { cwd: f.repo, env: { PATH: process.env.PATH!, HOME: f.home, GIT_CEILING_DIRECTORIES: f.dir, ...env }, encoding: 'utf8', timeout: 10_000 }).trim();
    const custom = path.join(f.dir, 'custom-state');
    const doc = f.write(path.join(custom, 'projects/proj/garry-main-design-20261003-120000.md'), 60);
    expect(run({ GSTACK_HOME: custom })).toBe(`Design doc found: ${doc}`);
    expect(run({})).toBe('No design doc found');
    const legacy = f.write(path.join(f.home, '.gstack/projects/proj/garry-main-design-20261001-120000.md'), 60);
    expect(run({})).toBe(`Design doc found: ${legacy}`);
  });
  test('decision memos are never returned as design docs (GST-3024)', () => {
    const f = fixture();
    f.write(path.join(f.home, '.gstack/projects/proj/user-feat-x-memo-20261117.md'), 10);
    f.write(path.join(f.repo, 'docs/memos/pricing-test.md'), 5);
    expect(f.find()).toBe('');
    const doc = f.write(path.join(f.home, '.gstack/projects/proj/user-feat-x-design-20261101.md'), 1000);
    expect(f.find()).toBe(doc);
    expect(f.find({}, ['proj', 'other'])).toBe(doc);
  });
  test('a memo on a design-named branch is not a design doc (GST-3024)', () => {
    const f = fixture();
    f.write(path.join(f.home, '.gstack/projects/proj/user-feat-design-v2-memo-20261117-100000.md'), 10);
    expect(f.find()).toBe('');
    const doc = f.write(path.join(f.home, '.gstack/projects/proj/user-feat-design-v2-design-20261101-100000.md'), 1000);
    expect(f.find()).toBe(doc);
  });
  test('names containing "memo" still find real design docs (GST-3024)', () => {
    const f = fixture();
    const local = f.write(path.join(f.home, '.gstack/projects/proj/user-feat-memo-design-20261101-100000.md'), 1000);
    expect(f.find({}, ['proj', 'feat-memo'])).toBe(local);
    const repo = f.write(path.join(f.repo, 'docs/designs/add-memo-export.md'), 5);
    expect(f.find({}, ['proj', 'feat-memo'])).toBe(repo);
  });
  test('a /design-review audit summary is never returned as the design doc (#4615)', () => {
    const f = fixture();
    f.write(path.join(f.home, '.gstack/projects/proj/user-feat-x-design-audit-20261121-100000.md'), 10);
    expect(f.find()).toBe('');
    expect(f.find({}, ['proj', 'other'])).toBe('');
    const doc = f.write(path.join(f.home, '.gstack/projects/proj/user-feat-x-design-20261101-100000.md'), 1000);
    expect(f.find()).toBe(doc);
    expect(f.find({}, ['proj', 'other'])).toBe(doc);
  });
  test('a branch named after a design audit still finds its design doc, not its audit summary (#4615)', () => {
    const f = fixture();
    const args = ['proj', 'fix-design-audit'];
    f.write(path.join(f.home, '.gstack/projects/proj/user-fix-design-audit-design-audit-20261121-100000.md'), 10);
    expect(f.find({}, args)).toBe('');
    const doc = f.write(path.join(f.home, '.gstack/projects/proj/user-fix-design-audit-design-20261101-100000.md'), 1000);
    expect(f.find({}, args)).toBe(doc);
  });
});

describe('exact Branch: metadata ranking and approved-first discovery', () => {
  test('checkout beats a newer feature-checkout design (both with Branch: metadata and legacy filenames)', () => {
    const f = fixture();
    const checkout = f.write(
      path.join(f.home, '.gstack/projects/proj/user-checkout-design-20261201-100000.md'),
      500,
      '# Design: Checkout\n\nBranch: checkout\nStatus: APPROVED\n',
    );
    f.write(
      path.join(f.home, '.gstack/projects/proj/user-feature-checkout-design-20261202-100000.md'),
      10,
      '# Design: Feature Checkout\n\nBranch: feature-checkout\nStatus: APPROVED\n',
    );
    const r = f.run({}, ['proj', 'checkout']);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(checkout);
    expect(r.stderr).toBe('');

    // Legacy files without Branch: headers also prefer exact single-token prefix over suffix matches.
    const fLegacy = fixture();
    const legacyCheckout = fLegacy.write(
      path.join(fLegacy.home, '.gstack/projects/proj/user-checkout-design-20261201-100000.md'),
      500,
    );
    fLegacy.write(
      path.join(fLegacy.home, '.gstack/projects/proj/user-feature-checkout-design-20261202-100000.md'),
      10,
    );
    const rLegacy = fLegacy.run({}, ['proj', 'checkout']);
    expect(rLegacy.status).toBe(0);
    expect(rLegacy.stdout).toBe(legacyCheckout);
    expect(rLegacy.stderr).toBe('');
  });

  test('feature/cart and feature-cart stay distinct via raw Branch: metadata', () => {
    const f = fixture();
    const slashDoc = f.write(
      path.join(f.home, '.gstack/projects/proj/user-feature-cart-design-20261201-100000.md'),
      500,
      '# Design: Slash Cart\n\nBranch: feature/cart\nStatus: APPROVED\n',
    );
    const dashDoc = f.write(
      path.join(f.home, '.gstack/projects/proj/user-feature-cart-design-20261202-100000.md'),
      10,
      '# Design: Dash Cart\n\nBranch: feature-cart\nStatus: APPROVED\n',
    );
    const rSlash = f.run({}, ['proj', 'feature/cart']);
    expect(rSlash).toEqual({ status: 0, stdout: slashDoc, stderr: '' });
    const rDash = f.run({}, ['proj', 'feature-cart']);
    expect(rDash).toEqual({ status: 0, stdout: dashDoc, stderr: '' });
  });

  test('discloses ambiguous legacy fallback when only a sanitized or suffix match exists', () => {
    const f = fixture();
    const sanitized = f.write(
      path.join(f.home, '.gstack/projects/proj/user-feature-cart-design-20261201-100000.md'),
      100,
      '# Design: Legacy\n\nBranch: feature-cart\nStatus: APPROVED\n',
    );
    const rSan = f.run({}, ['proj', 'feature/cart']);
    expect(rSan.status).toBe(0);
    expect(rSan.stdout).toBe(sanitized);
    expect(rSan.stderr).toContain('ambiguous legacy fallback');
    expect(rSan.stderr).toContain('feature-cart');
    expect(rSan.stderr).toContain('feature/cart');

    const fSuffix = fixture();
    const suffix = fSuffix.write(
      path.join(fSuffix.home, '.gstack/projects/proj/jane-doe-checkout-design-20261201-100000.md'),
      100,
    );
    const rSuffix = fSuffix.run({}, ['proj', 'checkout']);
    expect(rSuffix.status).toBe(0);
    expect(rSuffix.stdout).toBe(suffix);
    expect(rSuffix.stderr).toContain('ambiguous legacy fallback');
  });

  test('returns newest Status: APPROVED over a newer Status: DRAFT with a one-line stderr note, and --include-drafts picks the draft', () => {
    const f = fixture();
    const approved = f.write(
      path.join(f.home, '.gstack/projects/proj/user-checkout-design-20261201-100000.md'),
      500,
      '# Design: Checkout v1\n\nBranch: checkout\nStatus: APPROVED\n',
    );
    const draft = f.write(
      path.join(f.home, '.gstack/projects/proj/user-checkout-design-20261202-100000.md'),
      10,
      '# Design: Checkout v2\n\nBranch: checkout\nStatus: DRAFT\n',
    );

    const def = f.run({}, ['proj', 'checkout']);
    expect(def.status).toBe(0);
    expect(def.stdout).toBe(approved);
    expect(def.stderr.split('\n')).toHaveLength(1);
    expect(def.stderr).toContain(draft);
    expect(def.stderr).toContain('--include-drafts');

    const inc = f.run({}, ['--include-drafts', 'proj', 'checkout']);
    expect(inc).toEqual({ status: 0, stdout: draft, stderr: '' });

    // An older draft never triggers a newer-draft warning.
    const newerApproved = f.write(
      path.join(f.home, '.gstack/projects/proj/user-checkout-design-20261203-100000.md'),
      1,
      '# Design: Checkout v3\n\nBranch: checkout\nStatus: APPROVED\n',
    );
    expect(f.run({}, ['proj', 'checkout'])).toEqual({ status: 0, stdout: newerApproved, stderr: '' });
  });

  test('an older branch-unscoped repo doc does not shadow an exact-branch local Status: DRAFT', () => {
    const f = fixture();
    execFileSync('git', ['checkout', '-q', '-b', 'feature/cart'], { cwd: f.repo, timeout: 10_000 });
    f.write(
      path.join(f.repo, 'docs/designs/legacy.md'),
      500,
      '# Design: Unscoped Legacy Repo Doc\n',
    );
    const branchDraft = f.write(
      path.join(f.home, '.gstack/projects/proj/user-feature-cart-design-20261201-100000.md'),
      10,
      '# Design: Cart Draft\n\nBranch: feature/cart\nStatus: DRAFT\n',
    );
    const r = f.run({}, ['proj', 'feature-cart']);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(branchDraft);
    expect(r.stderr).toContain('Status: DRAFT');

    // A newer unscoped repo Status: DRAFT still never shadows an approved exact-branch local doc.
    const approvedLocal = f.write(
      path.join(f.home, '.gstack/projects/proj/user-feature-cart-design-20261201-090000.md'),
      200,
      '# Design: Cart Approved\n\nBranch: feature/cart\nStatus: APPROVED\n',
    );
    const newerUnscopedRepoDraft = f.write(
      path.join(f.repo, 'docs/designs/wip-draft.md'),
      5,
      '# Design: Unscoped Repo Draft\n\nStatus: DRAFT\n',
    );
    const r2 = f.run({}, ['proj', 'feature-cart']);
    expect(r2.status).toBe(0);
    expect(r2.stdout).toBe(approvedLocal);
    expect(r2.stderr).toContain(newerUnscopedRepoDraft);
    // A newer off-branch (tier 4) or ambiguous (tier 3) local Status: DRAFT must NOT shadow
    // an older branch-unscoped APPROVED repo doc (tier 2).
    const fWorse = fixture();
    const repoApproved = fWorse.write(
      path.join(fWorse.repo, 'docs/designs/a.md'),
      500,
      '# Design: Repo Approved\n\nStatus: APPROVED\n',
    );
    fWorse.write(
      path.join(fWorse.home, '.gstack/projects/proj/user-other-design-1.md'),
      10,
      '# Design: Other Draft\n\nBranch: other-branch\nStatus: DRAFT\n',
    );
    const rOff = fWorse.run({}, ['proj', 'feat-x']);
    expect(rOff.status).toBe(0);
    expect(fs.realpathSync(rOff.stdout)).toBe(fs.realpathSync(repoApproved));
    expect(rOff.stderr).not.toContain('no approved design doc found');

    // Tier-3 ambiguous local DRAFT also loses to an older tier-2 APPROVED repo doc.
    fWorse.write(
      path.join(fWorse.home, '.gstack/projects/proj/jane-doe-feat-x-design-20261201-100000.md'),
      5,
      '# Design: Ambiguous Draft\n\nStatus: DRAFT\n',
    );
    const rAmb = fWorse.run({}, ['proj', 'feat-x']);
    expect(rAmb.status).toBe(0);
    expect(fs.realpathSync(rAmb.stdout)).toBe(fs.realpathSync(repoApproved));
    expect(rAmb.stderr).not.toContain('no approved design doc found');
  });

  test('approved-first ranking preserves #542 DESIGN_PLAN_COPY and STALE_DESIGN_DOC warnings for a newer draft plan copy', () => {
    const f = fixture();
    const olderApproved = f.write(
      path.join(f.home, '.gstack/projects/proj/user-feature-x-design-20261101-100000.md'),
      500,
      '# Design: Feature X v1\n\nBranch: feature-x\nStatus: APPROVED\n',
    );
    const newerDraft = f.write(
      path.join(f.home, '.gstack/projects/proj/user-feature-x-design-20261201-100000.md'),
      100,
      '# Design: Feature X v2\n\nBranch: feature-x\nStatus: DRAFT\n',
    );
    const planCopy = f.write(
      path.join(f.dir, 'host-plan.md'),
      10,
      '# Design: Feature X v2\n\nBranch: feature-x\nStatus: APPROVED\n',
    );
    fs.writeFileSync(newerDraft + '.plan-copy', planCopy + '\n');

    const before = f.run({}, ['proj', 'feature-x']);
    expect(before.status).toBe(0);
    expect(before.stdout).toBe(olderApproved);
    expect(before.stderr).toContain(newerDraft);
    expect(before.stderr).toContain('DESIGN_PLAN_COPY: ' + planCopy);
    expect(before.stderr).toContain('cp "' + planCopy + '" "' + newerDraft + '"');
    expect(before.stderr).toContain('STALE_DESIGN_DOC:');

    // If the older approved doc also had a stale .plan-copy pointing to the same host plan file,
    // the newer session (newerDraft) still owns the write-through command so the older doc is not clobbered.
    fs.writeFileSync(olderApproved + '.plan-copy', planCopy + '\n');
    const sharedCopy = f.run({}, ['proj', 'feature-x']);
    expect(sharedCopy.status).toBe(0);
    expect(sharedCopy.stderr).toContain('cp "' + planCopy + '" "' + newerDraft + '"');
    expect(sharedCopy.stderr).not.toContain('cp "' + planCopy + '" "' + olderApproved + '"');

    // Writing the plan copy through promotes newerDraft to APPROVED and clears STALE_DESIGN_DOC.
    fs.copyFileSync(planCopy, newerDraft);
    const after = f.run({}, ['proj', 'feature-x']);
    expect(after.status).toBe(0);
    expect(after.stdout).toBe(newerDraft);
    expect(after.stderr).toContain('DESIGN_PLAN_COPY: ' + planCopy);
    expect(after.stderr).not.toContain('STALE_DESIGN_DOC:');
  });

  test('a newer repo Status: DRAFT does not shadow an approved state-root doc unless --include-drafts is passed', () => {
    const f = fixture();
    const approved = f.write(
      path.join(f.home, '.gstack/projects/proj/user-checkout-design-20261201-100000.md'),
      500,
      '# Design: Checkout\n\nBranch: checkout\nStatus: APPROVED\n',
    );
    const repoDraft = f.write(
      path.join(f.repo, 'docs/designs/checkout-restart.md'),
      10,
      '# Design: Checkout Restart\n\nBranch: checkout\nStatus: DRAFT\n',
    );
    const def = f.run({}, ['proj', 'checkout']);
    expect(def.status).toBe(0);
    expect(def.stdout).toBe(approved);
    expect(def.stderr).toContain(repoDraft);
    expect(def.stderr).toContain('--include-drafts');

    const inc = f.run({}, ['proj', 'checkout', '--include-drafts']);
    expect(inc.status).toBe(0);
    expect(fs.realpathSync(inc.stdout)).toBe(fs.realpathSync(repoDraft));
    expect(inc.stderr).toBe('');
  });

  test('a draft-only branch labels the draft on stderr; fenced or conflicting Status lines cannot promote a draft', () => {
    const f = fixture();
    const draftOnly = f.write(
      path.join(f.home, '.gstack/projects/proj/user-checkout-design-20261201-100000.md'),
      100,
      '# Design: Draft Only\n\nBranch: checkout\nStatus: DRAFT\n```markdown\nStatus: APPROVED\n```\n\n## Body\nStatus: APPROVED\n',
    );
    const r = f.run({}, ['proj', 'checkout']);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(draftOnly);
    expect(r.stderr).toContain('Status: DRAFT');

    const conflicting = f.write(
      path.join(f.home, '.gstack/projects/proj/user-checkout-design-20261202-100000.md'),
      10,
      '# Design: Conflicting\n\nBranch: checkout\nStatus: DRAFT\nStatus: APPROVED\n',
    );
    const r2 = f.run({}, ['proj', 'checkout']);
    expect(r2.status).toBe(0);
    expect(r2.stdout).toBe(conflicting);
    expect(r2.stderr).toContain('Status: DRAFT');
  });

  test('an explicitly off-branch repo doc never shadows an exact-branch state-root doc', () => {
    const f = fixture();
    const checkout = f.write(
      path.join(f.home, '.gstack/projects/proj/user-checkout-design-20261201-100000.md'),
      500,
      '# Design: Checkout\n\nBranch: checkout\nStatus: APPROVED\n',
    );
    f.write(
      path.join(f.repo, 'docs/designs/feature-checkout.md'),
      10,
      '# Design: Feature Checkout\n\nBranch: feature-checkout\nStatus: APPROVED\n',
    );
    expect(f.run({}, ['proj', 'checkout'])).toEqual({ status: 0, stdout: checkout, stderr: '' });
  });

  test('off-branch local plan-copy never warns or overwrites when an exact-branch repo doc wins', () => {
    const f = fixture();
    const repoDoc = f.write(
      path.join(f.repo, 'docs/designs/feat-a.md'),
      500,
      '# Design: Feat A\n\nBranch: feat-a\nStatus: APPROVED\n',
    );
    const offBranchLocal = f.write(
      path.join(f.home, '.gstack/projects/proj/user-feat-b-design-20261201-100000.md'),
      10,
      '# Design: Feat B Wednesday edits\n\nBranch: feat-b\nStatus: APPROVED\n',
    );
    const olderPlanCopy = f.write(
      path.join(f.dir, 'tuesday-plan.md'),
      100,
      '# Design: Feat B Tuesday copy\n\nBranch: feat-b\nStatus: APPROVED\n',
    );
    fs.writeFileSync(offBranchLocal + '.plan-copy', olderPlanCopy + '\n');

    const r = f.run({}, ['proj', 'feat-a']);
    expect(r.status).toBe(0);
    expect(fs.realpathSync(r.stdout)).toBe(fs.realpathSync(repoDoc));
    expect(r.stderr).not.toContain('DESIGN_PLAN_COPY:');
    expect(r.stderr).not.toContain('STALE_DESIGN_DOC:');

    // Even when the local doc shares the same tier (unscoped repo doc vs same-branch local doc),
    // a plan copy OLDER than the local write destination never emits STALE_DESIGN_DOC.
    const fSame = fixture();
    const sameRepo = fSame.write(
      path.join(fSame.repo, 'docs/designs/shared.md'),
      500,
      '# Design: Shared Monday\n\nBranch: feat-a\nStatus: APPROVED\n',
    );
    const sameLocal = fSame.write(
      path.join(fSame.home, '.gstack/projects/proj/user-feat-a-design-20261201-100000.md'),
      10,
      '# Design: Shared Wednesday\n\nBranch: feat-a\nStatus: DRAFT\n',
    );
    const tuesdayCopy = fSame.write(
      path.join(fSame.dir, 'tuesday-same.md'),
      100,
      '# Design: Shared Tuesday\n\nBranch: feat-a\nStatus: DRAFT\n',
    );
    fs.writeFileSync(sameLocal + '.plan-copy', tuesdayCopy + '\n');
    const rSame = fSame.run({}, ['proj', 'feat-a']);
    expect(rSame.status).toBe(0);
    expect(fs.realpathSync(rSame.stdout)).toBe(fs.realpathSync(sameRepo));
    expect(rSame.stderr).not.toContain('STALE_DESIGN_DOC:');
  });

  test('non-ASCII and leading-hyphen sanitized branch names resolve to exact raw git branch', () => {
    // All-non-ASCII branch: gstack-slug outputs "unknown", matching Branch: 決済 over Branch: unknown.
    const fAscii = fixture();
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: fAscii.repo, timeout: 10_000 });
    execFileSync('git', ['checkout', '-q', '-b', '決済'], { cwd: fAscii.repo, timeout: 10_000 });
    const slugOut = execFileSync(path.join(ROOT, 'bin', 'gstack-slug'), ['--get', 'BRANCH'], {
      cwd: fAscii.repo, env: fAscii.baseEnv, encoding: 'utf8', timeout: 10_000,
    }).trim();
    expect(slugOut).toBe('unknown');
    const exactNonAscii = fAscii.write(
      path.join(fAscii.home, '.gstack/projects/proj/user-unknown-design-20261201-100000.md'),
      500,
      '# Design: Payments\n\nBranch: 決済\nStatus: APPROVED\n',
    );
    fAscii.write(
      path.join(fAscii.home, '.gstack/projects/proj/user-unknown-design-20261202-100000.md'),
      10,
      '# Design: Unrelated Unknown\n\nBranch: unknown\nStatus: APPROVED\n',
    );
    const rAscii = fAscii.run({}, ['proj', slugOut]);
    expect(rAscii.status).toBe(0);
    expect(rAscii.stdout).toBe(exactNonAscii);
    expect(rAscii.stderr).toBe('');

    // Leading-hyphen sanitized branch (決済/cart -> -cart): accepted without -- and matches Branch: 決済/cart.
    const fHyphen = fixture();
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: fHyphen.repo, timeout: 10_000 });
    execFileSync('git', ['checkout', '-q', '-b', '決済/cart'], { cwd: fHyphen.repo, timeout: 10_000 });
    const hyphenSlug = execFileSync(path.join(ROOT, 'bin', 'gstack-slug'), ['--get', 'BRANCH'], {
      cwd: fHyphen.repo, env: fHyphen.baseEnv, encoding: 'utf8', timeout: 10_000,
    }).trim();
    expect(hyphenSlug).toBe('-cart');
    const exactHyphen = fHyphen.write(
      path.join(fHyphen.home, '.gstack/projects/proj/user--cart-design-20261201-100000.md'),
      500,
      '# Design: Slash Non-ASCII Cart\n\nBranch: 決済/cart\nStatus: APPROVED\n',
    );
    const rHyphen = fHyphen.run({}, ['proj', hyphenSlug]);
    expect(rHyphen.status).toBe(0);
    expect(rHyphen.stdout).toBe(exactHyphen);
    expect(rHyphen.stderr).toBe('');
  });

  test('unknown flags exit 2', () => {
    const f = fixture();
    const r = f.run({}, ['--unknown-flag', 'proj', 'checkout']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('usage:');
  });

  test('direct /plan-*-review discovery and /office-hours Phase 5 agree on raw slash branch and approved-first selection', () => {
    const f = fixture();
    const installed = path.join(f.home, '.claude/skills/gstack/bin');
    fs.mkdirSync(installed, { recursive: true });
    for (const bin of ['gstack-design-doc-find', 'gstack-paths', 'gstack-state-root.sh', 'gstack-slug', 'gstack-remote-identity.sh']) {
      fs.copyFileSync(path.join(ROOT, 'bin', bin), path.join(installed, bin));
      fs.chmodSync(path.join(installed, bin), 0o755);
    }

    // Seed one commit so feature/cart and feature-cart are real Git branches, and verify /office-hours Phase 5 records RAW_BRANCH separately from BRANCH_SLUG.
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'init'], {
      cwd: f.repo,
      env: { ...f.baseEnv, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' },
      timeout: 10_000,
    });
    execFileSync('git', ['checkout', '-q', '-b', 'feature/cart'], { cwd: f.repo, timeout: 10_000 });
    const handoff = fs.readFileSync(path.join(ROOT, 'office-hours/sections/design-and-handoff.md'), 'utf8');
    const phase5Fence = handoff.slice(handoff.indexOf('## Phase 5: Design Doc')).match(/```bash\n([\s\S]*?)\n```/)![1]!;
    const phase5Out = spawnSync('bash', ['-c', phase5Fence], {
      cwd: f.repo,
      env: { ...f.baseEnv, GSTACK_PROJECT_SLUG: 'proj' },
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(phase5Out.status, phase5Out.stderr).toBe(0);
    expect(phase5Out.stdout).toContain('BRANCH_SLUG=feature-cart RAW_BRANCH=feature/cart');
    expect(handoff).toContain('Branch: {RAW_BRANCH}');

    const approvedSlash = f.write(
      path.join(f.home, '.gstack/projects/proj/user-feature-cart-design-20261201-100000.md'),
      500,
      '# Design: Slash Cart Approved\n\nBranch: feature/cart\nStatus: APPROVED\n',
    );
    const newerDraftSlash = f.write(
      path.join(f.home, '.gstack/projects/proj/user-feature-cart-design-20261202-100000.md'),
      20,
      '# Design: Slash Cart Draft\n\nBranch: feature/cart\nStatus: DRAFT\n',
    );
    // Newer approved doc on colliding dash branch must NOT win while on feature/cart.
    f.write(
      path.join(f.home, '.gstack/projects/proj/user-feature-cart-design-20261203-100000.md'),
      10,
      '# Design: Dash Cart Approved\n\nBranch: feature-cart\nStatus: APPROVED\n',
    );

    const renderedSkills = [
      'plan-ceo-review/sections/review-sections.md',
      'plan-eng-review/SKILL.md',
      'autoplan/sections/intake-and-preflight.md',
    ];
    for (const rel of renderedSkills) {
      const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      const start = text.indexOf('DESIGN=$(~/.claude/skills/gstack/bin/gstack-design-doc-find');
      expect(start, rel).toBeGreaterThan(-1);
      const discoveryBlock = text.slice(start).split('\n').slice(0, 2).join('\n');
      expect(discoveryBlock, rel).toContain('gstack-design-doc-find "$SLUG" "$BRANCH"');

      const res = spawnSync(
        'bash',
        ['-c', `SLUG=proj; BRANCH=$(~/.claude/skills/gstack/bin/gstack-slug --get BRANCH); ${discoveryBlock}`],
        { cwd: f.repo, env: f.baseEnv, encoding: 'utf8', timeout: 10_000 },
      );
      expect(res.status, `${rel}: ${res.stderr}`).toBe(0);
      expect(res.stdout.trim(), rel).toBe(`Design doc found: ${approvedSlash}`);
      expect(res.stderr.trim(), rel).toContain(newerDraftSlash);
      expect(res.stderr.trim(), rel).toContain('--include-drafts');
    }

    // Switching to feature-cart finds the dash doc instead of the slash doc.
    execFileSync('git', ['checkout', '-q', '-b', 'feature-cart'], { cwd: f.repo, timeout: 10_000 });
    const ceoText = fs.readFileSync(path.join(ROOT, 'plan-ceo-review/sections/review-sections.md'), 'utf8');
    const block = ceoText.slice(ceoText.indexOf('DESIGN=$(~/.claude/skills/gstack/bin/gstack-design-doc-find')).split('\n').slice(0, 2).join('\n');
    const dashRes = spawnSync(
      'bash',
      ['-c', `SLUG=proj; BRANCH=$(~/.claude/skills/gstack/bin/gstack-slug --get BRANCH); ${block}`],
      { cwd: f.repo, env: f.baseEnv, encoding: 'utf8', timeout: 10_000 },
    );
    expect(dashRes.status, dashRes.stderr).toBe(0);
    expect(dashRes.stdout.trim()).toBe(`Design doc found: ${path.join(f.home, '.gstack/projects/proj/user-feature-cart-design-20261203-100000.md')}`);
    expect(dashRes.stderr.trim()).toBe('');
  });
});
