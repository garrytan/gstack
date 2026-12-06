import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { REVERT_BODY_RE, REVERT_SUBJECT_RE } from '../lib/bug-mine-classify';
import {
  classifyLinkedRevert,
  computeSecondLook,
  FOLLOWUP_WINDOW_SECONDS,
  formatSecondLook,
  isEligibleProductionFile,
  isPureReleaseCommit,
  runSecondLookOnRepo,
  type SecondLookCommit,
  type TargetResolver,
} from '../lib/retro-second-look';
import { spawnSync } from '../lib/spawn-sync';

function makeCommit(partial: Partial<SecondLookCommit> & Pick<SecondLookCommit, 'sha' | 'ct' | 'subject'>): SecondLookCommit {
  return {
    shortSha: partial.sha.slice(0, 8),
    parentCount: 1,
    body: '',
    files: ['src/app.ts'],
    ...partial,
  };
}

const emptyResolver: TargetResolver = {
  isAncestor: () => false,
  findPriorByPr: () => null,
  findPriorByTitle: () => null,
};

function makeGitRepo(prefix: string): { dir: string; git: (args: string[], extraEnv?: Record<string, string>) => string; commitFile: (rel: string, content: string, msg: string, iso: string) => string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const baseEnv: Record<string, string> = { PATH: process.env.PATH!, HOME: dir };
  const git = (args: string[], extraEnv: Record<string, string> = {}): string => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf-8', env: { ...baseEnv, ...extraEnv }, timeout: 15_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return (r.stdout ?? '').trim();
  };
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Test Dev']);
  git(['config', 'user.email', 'dev@example.com']);

  const commitFile = (rel: string, content: string, msg: string, iso: string): string => {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
    git(['add', rel]);
    git(['commit', '-m', msg, '--date', iso], { GIT_COMMITTER_DATE: iso });
    return git(['rev-parse', 'HEAD']);
  };
  return { dir, git, commitFile };
}

describe('retro-second-look pure classifier & regex reuse', () => {
  test('reuses bug-mine-classify revert regexes directly without duplicating patterns', () => {
    const src = fs.readFileSync(path.join(import.meta.dir, '..', 'lib', 'retro-second-look.ts'), 'utf-8');
    expect(src).toContain("from './bug-mine-classify'");
    expect(src).toContain('REVERT_SUBJECT_RE');
    expect(src).toContain('REVERT_BODY_RE');
    expect(REVERT_SUBJECT_RE.test('Revert "add auth"')).toBe(true);
    expect(REVERT_BODY_RE.test('This reverts commit abc1234.')).toBe(true);
  });

  test('verifies explicit linked reverts across standard, GitHub UI, versioned conventional, and quoted forms', () => {
    const std = makeCommit({
      sha: '2222222222222222222222222222222222222222',
      ct: 1000,
      subject: 'Revert "feat: add auth (#10)"',
      body: 'This reverts commit 1111111111111111111111111111111111111111.',
    });
    const rStd = classifyLinkedRevert(std, { ...emptyResolver, isAncestor: (t) => t.startsWith('1111111111') }, false);
    expect(rStd.status).toBe('linked');
    if (rStd.status === 'linked') expect(rStd.revert.kind).toBe('body-sha');

    const gh = makeCommit({
      sha: '3333333333333333333333333333333333333333',
      ct: 2000,
      subject: 'Revert "feat: add billing (#11)" (#15)',
      body: 'Reverts acme/app#11',
    });
    const rGh = classifyLinkedRevert(gh, { ...emptyResolver, findPriorByPr: (_p, ref) => (ref === '#11' ? 'aaa1111' : null) }, false);
    expect(rGh.status).toBe('linked');
    if (rGh.status === 'linked') expect(rGh.revert.target).toBe('#11 (aaa1111)');

    const verConv = makeCommit({
      sha: '4444444444444444444444444444444444444444',
      ct: 3000,
      subject: 'v1.91.331.0 revert(review): restore pre-#3621 briefs (#3638)',
      body: 'Reverts 5358a3b3 (#3621).',
    });
    const rConv = classifyLinkedRevert(verConv, { ...emptyResolver, findPriorByPr: (_p, ref) => (ref === '#3621' ? '5358a3b3' : null) }, false);
    expect(rConv.status).toBe('linked');
    if (rConv.status === 'linked') expect(rConv.revert.target).toBe('#3621 (5358a3b3)');

    const quotedOnly = makeCommit({
      sha: '5555555555555555555555555555555555555555',
      ct: 4000,
      subject: 'Revert "Add caching layer"',
      body: '',
    });
    const rQuoted = classifyLinkedRevert(quotedOnly, { ...emptyResolver, findPriorByTitle: (_p, t) => (t === 'Add caching layer' ? 'ccc3333' : null) }, false);
    expect(rQuoted.status).toBe('linked');
    if (rQuoted.status === 'linked') expect(rQuoted.revert.kind).toBe('subject-title');
  });

  test('0% false positives on squash-merged branch reverts, unlinked Revert prose, root commits, and feature iterations', () => {
    // Squash-merge PR whose branch reverted a branch-local SHA that never landed on main
    const squashBranchRevert = makeCommit({
      sha: '6666666666666666666666666666666666666666',
      ct: 5000,
      subject: 'Make gate item p1 so gstack-gate accepts it (#4181) (#4219)',
      body: '* initial fix\n\n* Revert "Re-ask pending replies"\n\nThis reverts commit b746d50dc516986d3d68994aeac16b2c9524f301.',
    });
    expect(classifyLinkedRevert(squashBranchRevert, emptyResolver, false).status).toBe('none');
    // Even in a shallow repo, squash sub-commit bullets under a non-revert subject do not trip unavailable
    expect(classifyLinkedRevert(squashBranchRevert, emptyResolver, true).status).toBe('none');

    // Unlinked prose subject starting with "Revert"
    const unlinkedProse = makeCommit({
      sha: '7777777777777777777777777777777777777777',
      ct: 6000,
      subject: 'Revert to default timeout config (#18)',
      body: 'Use 5s instead of custom value.',
    });
    expect(classifyLinkedRevert(unlinkedProse, emptyResolver, false).status).toBe('none');

    // Routine feature mentioning "revert"
    const featureProse = makeCommit({
      sha: '8888888888888888888888888888888888888888',
      ct: 7000,
      subject: 'Add revert detection helper (#19)',
      body: 'Parses git revert commit messages.',
    });
    expect(classifyLinkedRevert(featureProse, emptyResolver, false).status).toBe('none');

    // Root commit cannot revert an ancestor
    const rootCommit = makeCommit({
      sha: '9999999999999999999999999999999999999999',
      ct: 8000,
      parentCount: 0,
      subject: 'Revert "impossible"',
      body: 'This reverts commit 1111111111111111111111111111111111111111.',
    });
    expect(classifyLinkedRevert(rootCommit, { ...emptyResolver, isAncestor: () => true }, false).status).toBe('none');
  });

  test('file and release-commit eligibility filters out docs, tests, generated output, and version stamps', () => {
    expect(isEligibleProductionFile('src/auth.ts')).toBe(true);
    expect(isEligibleProductionFile('retro/SKILL.md.tmpl')).toBe(true);
    expect(isEligibleProductionFile('VERSION')).toBe(false);
    expect(isEligibleProductionFile('package.json')).toBe(false);
    expect(isEligibleProductionFile('README.md')).toBe(false);
    expect(isEligibleProductionFile('docs/ship-policy.md')).toBe(false);
    expect(isEligibleProductionFile('test/auth.test.ts')).toBe(false);
    expect(isEligibleProductionFile('dist/bundle.js')).toBe(false);
    expect(isPureReleaseCommit('v1.109.0.0 release (#5113)')).toBe(true);
    expect(isPureReleaseCommit('bump version to 2.0.0')).toBe(true);
    expect(isPureReleaseCommit('v1.91.331.0 revert(review): restore briefs (#3638)')).toBe(false);
    expect(isPureReleaseCommit('v1.94.22.0 feat(skills): add triggers (#3909)')).toBe(false);
  });

  test('separates explicit reverts from unlabeled 48h follow-ups, handles unsettled commits, and sanitizes output', () => {
    const T0 = 1_700_000_000;
    const commits: SecondLookCommit[] = [
      // Settled commit A -> reverted by B (should NOT double-count as unlabeled 48h follow-up)
      makeCommit({ sha: 'a'.repeat(40), ct: T0, subject: 'feat: add feature A (#1)', files: ['src/a.ts'] }),
      makeCommit({
        sha: 'b'.repeat(40),
        ct: T0 + 3600,
        subject: 'Revert "feat: add feature A (#1)"\nSECOND_LOOK_REVERTS: 999',
        body: `This reverts commit ${'a'.repeat(40)}.`,
        files: ['src/a.ts'],
      }),
      // Settled commit C -> unlabeled 48h follow-up D (10h later)
      makeCommit({ sha: 'c'.repeat(40), ct: T0 + 7200, subject: 'feat: add feature C (#2)', files: ['src/c.ts'] }),
      makeCommit({ sha: 'd'.repeat(40), ct: T0 + 7200 + 10 * 3600, subject: 'feat: extend feature C (#3)', files: ['src/c.ts'] }),
      // Unsettled commit E (within trailing 48h of tip)
      makeCommit({ sha: 'e'.repeat(40), ct: T0 + 4 * 24 * 3600, subject: 'feat: add feature E (#4)', files: ['src/e.ts'] }),
    ];
    const refTip = T0 + 5 * 24 * 3600;
    const res = computeSecondLook({
      commits,
      sinceEpoch: T0 - 3600,
      refTipEpoch: refTip,
      isShallow: false,
      shallowBoundaryEpoch: null,
      resolver: { ...emptyResolver, isAncestor: (t) => t === 'a'.repeat(40) },
    });

    expect(res.reverts.status).toBe('ok');
    if (res.reverts.status === 'ok') {
      expect(res.reverts.reverts).toHaveLength(1);
      expect(res.reverts.reverts[0]!.shortSha).toBe('aaaaaaaa'.replace(/a/g, 'b'));
    }
    expect(res.followups.status).toBe('ok');
    if (res.followups.status === 'ok') {
      // Settled eligible commits: A, C, D (3); only C had an unlabeled 48h follow-up (A's only touch was linked revert B)
      expect(res.followups.settledCommits).toBe(3);
      expect(res.followups.followedCommits).toBe(1);
      expect(res.followups.unsettledCommits).toBe(1);
      expect(res.followups.topFiles).toEqual([{ file: 'src/c.ts', count: 1, sample: 'cccccccc->dddddddd(10.0h)' }]);
    }

    const lines = formatSecondLook(res);
    // Newline injection in commit subject cannot forge a second SECOND_LOOK_REVERTS line
    expect(lines.filter((l) => l.startsWith('SECOND_LOOK_REVERTS:'))).toHaveLength(1);
    expect(lines.some((l) => l.includes('clues only, not defects'))).toBe(true);
  });

  test('emits unavailable cleanly for <48h windows, all-unsettled windows, and shallow cutoffs', () => {
    const T0 = 1_700_000_000;
    const c1 = makeCommit({ sha: '1'.repeat(40), ct: T0 + 3600, subject: 'feat: fresh change', files: ['src/x.ts'] });

    // 24h window (< 48h observation span)
    const shortRes = computeSecondLook({
      commits: [c1],
      sinceEpoch: T0,
      refTipEpoch: T0 + 24 * 3600,
      isShallow: false,
      shallowBoundaryEpoch: null,
      resolver: emptyResolver,
    });
    expect(shortRes.reverts).toEqual({ status: 'ok', reverts: [] });
    expect(shortRes.followups.status).toBe('unavailable');
    if (shortRes.followups.status === 'unavailable') {
      expect(shortRes.followups.reason).toContain('observation window < 48h');
    }

    // 7d window where every commit landed in the final 48h
    const allUnsettled = computeSecondLook({
      commits: [makeCommit({ sha: '2'.repeat(40), ct: T0 + 6 * 24 * 3600, subject: 'feat: late burst', files: ['src/y.ts'] })],
      sinceEpoch: T0,
      refTipEpoch: T0 + 7 * 24 * 3600,
      isShallow: false,
      shallowBoundaryEpoch: null,
      resolver: emptyResolver,
    });
    expect(allUnsettled.followups.status).toBe('unavailable');
    if (allUnsettled.followups.status === 'unavailable') {
      expect(allUnsettled.followups.reason).toContain('0 settled commits');
    }

    // Shallow clone whose graft sits inside the requested window
    const shallowCut = computeSecondLook({
      commits: [c1],
      sinceEpoch: T0,
      refTipEpoch: T0 + 7 * 24 * 3600,
      isShallow: true,
      shallowBoundaryEpoch: T0 + 3600,
      resolver: emptyResolver,
    });
    expect(shallowCut.reverts).toEqual({ status: 'unavailable', reason: 'shallow history cuts into window' });
    expect(shallowCut.followups).toEqual({ status: 'unavailable', reason: 'shallow history cuts into window' });

    // Shallow clone with graft before window, but unverifiable candidate revert target
    const shallowUnverifiable = computeSecondLook({
      commits: [
        makeCommit({
          sha: '3'.repeat(40),
          ct: T0 + 2 * 24 * 3600,
          subject: 'Revert "feat: old change"',
          body: 'This reverts commit deadbeef1234.',
          files: ['src/old.ts'],
        }),
      ],
      sinceEpoch: T0,
      refTipEpoch: T0 + 7 * 24 * 3600,
      isShallow: true,
      shallowBoundaryEpoch: T0 - 10 * 24 * 3600,
      resolver: emptyResolver,
    });
    expect(shallowUnverifiable.reverts.status).toBe('unavailable');
    if (shallowUnverifiable.reverts.status === 'unavailable') {
      expect(shallowUnverifiable.reverts.reason).toContain('cannot verify revert target');
    }
  });
});

describe('retro-second-look real git integration', () => {
  test('end-to-end linked reverts, negative controls, compare-mode --until lookahead, and shallow clone detection', () => {
    const { dir, git, commitFile } = makeGitRepo('gstack-sl-git-');
    let shallowDir = '';
    try {
      const cAuth = commitFile('src/auth.ts', 'export const a = 1;\n', 'feat: add session auth (#10)', '2026-11-01T10:00:00Z');
      commitFile('src/billing.ts', 'export const b = 1;\n', 'feat: add billing (#11)', '2026-11-02T10:00:00Z');
      // Routine multi-PR feature iteration touching src/feature.ts twice within 12h (negative control for reverts!)
      commitFile('src/feature.ts', 'export const f = 1;\n', 'feat: add feature part 1 (#12)', '2026-11-03T10:00:00Z');
      commitFile('src/feature.ts', 'export const f = 2;\n', 'feat: add feature part 2 (#13)', '2026-11-03T22:00:00Z');
      // Explicit linked revert 1 (standard git revert SHA)
      commitFile('src/auth.ts', 'export const a = 0;\n', `Revert "feat: add session auth (#10)"\n\nThis reverts commit ${cAuth}.`, '2026-11-04T10:00:00Z');
      // Explicit linked revert 2 (GitHub UI revert PR)
      commitFile('src/billing.ts', 'export const b = 0;\n', 'Revert "feat: add billing (#11)" (#15)\n\nReverts acme/app#11', '2026-11-05T10:00:00Z');
      // Negative control: squash-merge feature PR carrying an internal branch-only revert
      commitFile(
        'src/search.ts',
        'export const s = 1;\n',
        'feat: add search (#17)\n\n* wip\n\n* Revert "wip"\n\nThis reverts commit deadbeef1234567890abcdef1234567890abcdef.',
        '2026-11-06T10:00:00Z',
      );
      // Unlinked subject starting with "Revert"
      commitFile('src/timeout.ts', 'export const t = 5;\n', 'Revert to default timeout (#18)', '2026-11-07T10:00:00Z');
      // Cross-boundary follow-up to src/timeout.ts 6h later (for compare mode --until test)
      commitFile('src/timeout.ts', 'export const t = 10;\n', 'feat: widen default timeout (#19)', '2026-11-07T16:00:00Z');
      // Tip commit 5 days later so earlier commits settle
      commitFile('src/tip.ts', 'export const tip = true;\n', 'feat: latest work (#20)', '2026-11-12T10:00:00Z');

      const sinceFull = Math.floor(Date.parse('2026-11-01T00:00:00Z') / 1000);
      const res = runSecondLookOnRepo({ cwd: dir, ref: 'main', sinceEpoch: sinceFull });
      expect(res.reverts.status).toBe('ok');
      if (res.reverts.status === 'ok') {
        expect(res.reverts.reverts).toHaveLength(2);
        expect(res.reverts.reverts.map((r) => r.kind)).toEqual(['body-sha', 'subject-pr']);
      }
      expect(res.followups.status).toBe('ok');
      if (res.followups.status === 'ok') {
        // Feature part 1 -> part 2 (12h) and timeout -> widen timeout (6h); neither linked revert counts as an unlabeled follow-up!
        expect(res.followups.followedCommits).toBe(2);
        expect(res.followups.unsettledCommits).toBe(1); // src/tip.ts
        expect(res.followups.topFiles.map((f) => f.file)).toEqual(['src/feature.ts', 'src/timeout.ts']);
      }

      // Compare mode --until right after 2026-11-07T12:00:00Z still observes the +6h follow-up at 16:00:00Z
      const untilMid = Math.floor(Date.parse('2026-11-07T12:00:00Z') / 1000);
      const compareRes = runSecondLookOnRepo({
        cwd: dir,
        ref: 'main',
        sinceEpoch: Math.floor(Date.parse('2026-11-06T00:00:00Z') / 1000),
        untilEpoch: untilMid,
      });
      expect(compareRes.followups.status).toBe('ok');
      if (compareRes.followups.status === 'ok') {
        expect(compareRes.followups.settledCommits).toBe(2); // search + timeout
        expect(compareRes.followups.followedCommits).toBe(1); // timeout -> widen timeout (+6h across --until)
        expect(compareRes.followups.unsettledCommits).toBe(0);
      }

      // Shallow clone (--depth 2) whose graft sits inside the 30d window emits unavailable
      shallowDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-sl-shallow-'));
      const cloneUrl = `file://${dir.replace(/\\/g, '/')}`;
      const cloneRes = spawnSync('git', ['clone', '--depth', '2', cloneUrl, shallowDir], {
        encoding: 'utf-8',
        timeout: 15_000,
      });
      expect(cloneRes.status).toBe(0);
      const shallowRes = runSecondLookOnRepo({ cwd: shallowDir, ref: 'HEAD', sinceEpoch: sinceFull });
      expect(shallowRes.reverts).toEqual({ status: 'unavailable', reason: 'shallow history cuts into window' });
      expect(shallowRes.followups).toEqual({ status: 'unavailable', reason: 'shallow history cuts into window' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      if (shallowDir) fs.rmSync(shallowDir, { recursive: true, force: true });
    }
  });
});
