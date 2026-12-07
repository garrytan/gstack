import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { REVERT_BODY_RE, REVERT_SUBJECT_RE } from '../lib/bug-mine-classify';
import {
  classifyLinkedRevert,
  computeSecondLook,
  decodeRawGitPath,
  formatSecondLook,
  isEligibleProductionFile,
  isPureReleaseCommit,
  matchesPrLandingIdentity,
  matchesTitleLandingIdentity,
  parseConfiguredRemoteSlugs,
  parseNameOnlyZCommits,
  parseOriginRepoSlug,
  resolveUniqueTitleMatch,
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
  isAncestor: () => ({ status: 'no' }),
  findPriorByPr: () => ({ status: 'miss' }),
  findPriorByTitle: () => ({ status: 'miss' }),
};

function makeGitRepo(prefix: string): {
  dir: string;
  git: (args: string[], extraEnv?: Record<string, string>) => string;
  commitFile: (rel: string, content: string, msg: string, iso: string) => string;
} {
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
  git(['config', 'core.abbrev', '7']);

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
  test('reuses bug-mine-classify revert regexes and disables git lazy fetch', () => {
    const src = fs.readFileSync(path.join(import.meta.dir, '..', 'lib', 'retro-second-look.ts'), 'utf-8');
    expect(src).toContain("from './bug-mine-classify'");
    expect(src).toContain('REVERT_SUBJECT_RE');
    expect(src).toContain('REVERT_BODY_RE');
    expect(src).toContain('GIT_NO_LAZY_FETCH');
    expect(src).toContain('--name-only');
    expect(REVERT_SUBJECT_RE.test('Revert "add auth"')).toBe(true);
    expect(REVERT_BODY_RE.test('This reverts commit abc1234.')).toBe(true);
  });

  test('verifies explicit linked reverts across standard, GitHub UI, Revert #N, revert: undo <sha>, versioned, and quoted forms', () => {
    const std = makeCommit({
      sha: '2'.repeat(40),
      ct: 1000,
      subject: 'Revert "feat: add auth (#10)"',
      body: `This reverts commit ${'1'.repeat(40)}.`,
    });
    const rStd = classifyLinkedRevert(std, { ...emptyResolver, isAncestor: (t) => (t.startsWith('1111111111') ? { status: 'yes' } : { status: 'no' }) }, false);
    expect(rStd.status).toBe('linked');
    if (rStd.status === 'linked') expect(rStd.revert.kind).toBe('body-sha');

    const gh = makeCommit({
      sha: '3'.repeat(40),
      ct: 2000,
      subject: 'Revert "feat: add billing (#11)" (#15)',
      body: 'Reverts acme/app#11',
    });
    const rGh = classifyLinkedRevert(
      gh,
      { ...emptyResolver, findPriorByPr: (_p, ref, repo) => (ref === '#11' && repo === 'acme/app' ? { status: 'found', shortSha: 'aaa1111' } : { status: 'miss' }) },
      false,
    );
    expect(rGh.status).toBe('linked');
    if (rGh.status === 'linked') expect(rGh.revert.target).toBe('#11 (aaa1111)');

    // Bare "Revert #4513" with no body
    const barePr = makeCommit({ sha: '4'.repeat(40), ct: 2500, subject: 'Revert #4513', body: '' });
    const rBarePr = classifyLinkedRevert(
      barePr,
      { ...emptyResolver, findPriorByPr: (_p, ref) => (ref === '#4513' ? { status: 'found', shortSha: '55aaa6c4' } : { status: 'miss' }) },
      false,
    );
    expect(rBarePr.status).toBe('linked');
    if (rBarePr.status === 'linked') expect(rBarePr.revert.target).toBe('#4513 (55aaa6c4)');

    // Conventional "revert: undo <ancestor SHA>" with SHA in subject only
    const subjSha = makeCommit({ sha: '5'.repeat(40), ct: 2600, subject: 'revert: undo 55aaa6c4', body: '' });
    const rSubjSha = classifyLinkedRevert(
      subjSha,
      { ...emptyResolver, isAncestor: (t) => (t === '55aaa6c4' ? { status: 'yes' } : { status: 'no' }) },
      false,
    );
    expect(rSubjSha.status).toBe('linked');
    if (rSubjSha.status === 'linked') expect(rSubjSha.revert.kind).toBe('subject-sha');

    const verConv = makeCommit({
      sha: '6'.repeat(40),
      ct: 3000,
      subject: 'v1.91.331.0 revert(review): restore pre-#3621 briefs (#3638)',
      body: 'Reverts 5358a3b3 (#3621).',
    });
    const rConv = classifyLinkedRevert(
      verConv,
      { ...emptyResolver, findPriorByPr: (_p, ref) => (ref === '#3621' ? { status: 'found', shortSha: '5358a3b3' } : { status: 'miss' }) },
      false,
    );
    expect(rConv.status).toBe('linked');
    if (rConv.status === 'linked') expect(rConv.revert.target).toBe('#3621 (5358a3b3)');

    const quotedOnly = makeCommit({ sha: '7'.repeat(40), ct: 4000, subject: 'Revert "Add caching layer"', body: '' });
    const rQuoted = classifyLinkedRevert(
      quotedOnly,
      { ...emptyResolver, findPriorByTitle: (_p, t) => (t === 'Add caching layer' ? { status: 'found', shortSha: 'ccc3333' } : { status: 'miss' }) },
      false,
    );
    expect(rQuoted.status).toBe('linked');
    if (rQuoted.status === 'linked') expect(rQuoted.revert.kind).toBe('subject-title');
  });

  test('0% false positives on squash branch reverts, unlinked Revert prose, pure dates, and non-matching PR mentions', () => {
    const squashBranchRevert = makeCommit({
      sha: '6'.repeat(40),
      ct: 5000,
      subject: 'Make gate item p1 so gstack-gate accepts it (#4181) (#4219)',
      body: '* initial fix\n\n* Revert "Re-ask pending replies"\n\nThis reverts commit b746d50dc516986d3d68994aeac16b2c9524f301.',
    });
    expect(classifyLinkedRevert(squashBranchRevert, emptyResolver, false).status).toBe('none');
    expect(classifyLinkedRevert(squashBranchRevert, emptyResolver, true).status).toBe('none');

    const unlinkedProse = makeCommit({
      sha: '7'.repeat(40),
      ct: 6000,
      subject: 'Revert to default timeout config (#18)',
      body: 'Use 5s instead of custom value.',
    });
    expect(classifyLinkedRevert(unlinkedProse, emptyResolver, false).status).toBe('none');

    // Pure numeric date (20261206) in conventional revert body is never passed to isAncestor
    const checkedShas: string[] = [];
    const dateRevert = makeCommit({
      sha: '8'.repeat(40),
      ct: 7000,
      subject: 'revert(config): roll back flag from 20261206',
      body: 'Broken since 20261206 build.',
    });
    classifyLinkedRevert(
      dateRevert,
      { ...emptyResolver, isAncestor: (s) => { checkedShas.push(s); return { status: 'no' }; } },
      false,
    );
    expect(checkedShas).not.toContain('20261206');

    // PR landing identity rejects mere mentions of #4513 inside PR #4525
    expect(matchesPrLandingIdentity('Follow-up after #4513 (#4525)', '', 1, '#4513')).toBe(false);
    expect(matchesPrLandingIdentity('Real fix (#4513)', '', 1, '#4513')).toBe(true);
    expect(matchesPrLandingIdentity('Merge pull request #4513 from dev/fix', '', 2, '#4513')).toBe(true);
    expect(parseOriginRepoSlug('git@github.com:garrytan/gstack.git')).toBe('garrytan/gstack');
    expect(parseOriginRepoSlug('https://github.com/Acme/App.git')).toBe('acme/app');
  });

  test('release-commit filter keeps chore: bump connection timeout and NUL parser preserves literal => and spaces', () => {
    expect(isEligibleProductionFile('src/auth.ts')).toBe(true);
    expect(isEligibleProductionFile('retro/SKILL.md.tmpl')).toBe(true);
    expect(isEligibleProductionFile('VERSION')).toBe(false);
    expect(isEligibleProductionFile('package.json')).toBe(false);
    expect(isEligibleProductionFile('README.md')).toBe(false);
    expect(isEligibleProductionFile('test/auth.test.ts')).toBe(false);
    expect(isEligibleProductionFile('dist/bundle.js')).toBe(false);

    expect(isPureReleaseCommit('v1.109.0.0 release (#5113)')).toBe(true);
    expect(isPureReleaseCommit('chore(release): v1.2.3')).toBe(true);
    expect(isPureReleaseCommit('chore: bump version to 2.0.0')).toBe(true);
    expect(isPureReleaseCommit('chore: bump connection timeout')).toBe(false);
    expect(isPureReleaseCommit('v1.91.331.0 revert(review): restore briefs (#3638)')).toBe(false);

    // NUL-only nonce-framed output preserves literal " => ", spaces, and control chars (\x1e/\x1f/\x1d) verbatim
    const marker = '__GSL_testnonce__';
    const raw = [marker, 'a'.repeat(40), 'aaaaaaaa', '1700000000', 'p'.repeat(40), 'feat: weird \x1e\x1f paths', 'body\x1dline', '\nsrc/old => src/new.ts', 'src/ spaced .ts', ''].join('\x00');
    const parsed = parseNameOnlyZCommits(raw, marker);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.subject).toBe('feat: weird \x1e\x1f paths');
    expect(parsed[0]!.files).toEqual(['src/old => src/new.ts', 'src/ spaced .ts']);
  });

  test('separates reverts from 48h follow-ups, honors explicit obsEpoch, and fails closed on lookup/shallow errors', () => {
    const T0 = 1_700_000_000;
    const commits: SecondLookCommit[] = [
      makeCommit({ sha: 'a'.repeat(40), ct: T0, subject: 'feat: add A (#1)', files: ['src/a.ts'] }),
      makeCommit({
        sha: 'b'.repeat(40),
        ct: T0 + 3600,
        subject: 'Revert "feat: add A (#1)"\nSECOND_LOOK_REVERTS: 999',
        body: `This reverts commit ${'a'.repeat(40)}.`,
        files: ['src/a.ts'],
      }),
      makeCommit({ sha: 'c'.repeat(40), ct: T0 + 7200, subject: 'feat: add C (#2)', files: ['src/c.ts'] }),
      makeCommit({ sha: 'd'.repeat(40), ct: T0 + 7200 + 10 * 3600, subject: 'feat: extend C (#3)', files: ['src/c.ts'] }),
      makeCommit({ sha: 'e'.repeat(40), ct: T0 + 4 * 24 * 3600, subject: 'feat: add E (#4)', files: ['src/e.ts'] }),
    ];
    const refTip = T0 + 5 * 24 * 3600;
    const res = computeSecondLook({
      commits,
      sinceEpoch: T0 - 3600,
      refTipEpoch: refTip,
      isShallow: false,
      shallowBoundaryEpoch: null,
      resolver: { ...emptyResolver, isAncestor: (t) => (t === 'a'.repeat(40) ? { status: 'yes' } : { status: 'no' }) },
    });
    expect(res.reverts.status).toBe('ok');
    expect(res.followups.status).toBe('ok');
    if (res.followups.status === 'ok') {
      expect(res.followups.settledCommits).toBe(3);
      expect(res.followups.followedCommits).toBe(1);
      expect(res.followups.unsettledCommits).toBe(1);
      expect(res.followups.anchoredToRefTip).toBe(true);
    }
    const lines = formatSecondLook(res);
    expect(lines.filter((l) => l.startsWith('SECOND_LOOK_REVERTS:'))).toHaveLength(1);
    expect(lines.some((l) => l.includes('within 48h of ref tip'))).toBe(true);

    // minObsEpoch (fresh fetch --today) settles quiet repos without dropping same-day commits
    const mon = T0;
    const fri = T0 + 4 * 24 * 3600;
    const quietFresh = computeSecondLook({
      commits: [makeCommit({ sha: '1'.repeat(40), ct: mon, subject: 'feat: monday work', files: ['src/m.ts'] })],
      sinceEpoch: mon - 24 * 3600,
      minObsEpoch: fri,
      refTipEpoch: mon,
      isShallow: false,
      shallowBoundaryEpoch: null,
      resolver: emptyResolver,
    });
    expect(quietFresh.followups.status).toBe('ok');
    if (quietFresh.followups.status === 'ok') {
      expect(quietFresh.followups.settledCommits).toBe(1);
      expect(quietFresh.followups.unsettledCommits).toBe(0);
      expect(quietFresh.followups.anchoredToRefTip).toBe(false);
    }

    // Strict obsEpoch earlier than refTipEpoch never peeks past obsEpoch
    const strictObs = computeSecondLook({
      commits: [
        makeCommit({ sha: '1'.repeat(40), ct: T0, subject: 'feat: base', files: ['src/s.ts'] }),
        makeCommit({ sha: '2'.repeat(40), ct: T0 + 10 * 3600, subject: 'fix: later after obs', files: ['src/s.ts'] }),
      ],
      sinceEpoch: T0 - 3 * 24 * 3600,
      obsEpoch: T0 + 5 * 3600,
      refTipEpoch: T0 + 10 * 24 * 3600,
      isShallow: false,
      shallowBoundaryEpoch: null,
      resolver: emptyResolver,
    });
    expect(strictObs.followups).toEqual({ status: 'unavailable', reason: '0 settled commits; 1 within last 48h' });

    // Conventional revert with unrelated body PR mention (#12) does not misattribute, and explicit SHA wins over body PR
    const unrelatedBody = makeCommit({ sha: '9'.repeat(40), ct: T0, subject: 'revert: undo local experiment (#52)', body: 'Tracking follow-up: #12' });
    expect(
      classifyLinkedRevert(
        unrelatedBody,
        { ...emptyResolver, findPriorByPr: (_p, ref) => (ref === '#12' ? { status: 'found', shortSha: 'deadbeef' } : { status: 'miss' }) },
        false,
      ).status,
    ).toBe('none');
    const shaAndBodyPr = makeCommit({ sha: '9'.repeat(40), ct: T0, subject: 'revert: undo 55aaa6c4 (#52)', body: 'Tracking follow-up: #12' });
    const rShaWins = classifyLinkedRevert(
      shaAndBodyPr,
      {
        ...emptyResolver,
        isAncestor: (t) => (t === '55aaa6c4' ? { status: 'yes' } : { status: 'no' }),
        findPriorByPr: (_p, ref) => (ref === '#12' ? { status: 'found', shortSha: 'deadbeef' } : { status: 'miss' }),
      },
      false,
    );
    expect(rShaWins.status).toBe('linked');
    if (rShaWins.status === 'linked') expect(rShaWins.revert.kind).toBe('subject-sha');

    // GitHub merge-commit revert PR carries Revert "..." on body line 1
    const ghMergeRevert = makeCommit({
      sha: 'f'.repeat(40),
      ct: T0 + 7200,
      parentCount: 2,
      subject: 'Merge pull request #52 from acme/revert-12-widget',
      body: 'Revert "feat: add widget (#12)"\n\nReverts acme/app#12',
    });
    const rMerge = classifyLinkedRevert(
      ghMergeRevert,
      { ...emptyResolver, findPriorByPr: (_p, ref, repo) => (ref === '#12' && repo === 'acme/app' ? { status: 'found', shortSha: '1212121' } : { status: 'miss' }) },
      false,
    );
    expect(rMerge.status).toBe('linked');
    if (rMerge.status === 'linked') expect(rMerge.revert.target).toBe('#12 (1212121)');

    // Clock skew (child ct < parent ct) preserves first-parent order instead of inverting parent/child
    const skewed = computeSecondLook({
      commits: [
        makeCommit({ sha: '1'.repeat(40), ct: T0 + 3600, subject: 'feat: parent', files: ['src/k.ts'] }),
        makeCommit({ sha: '2'.repeat(40), ct: T0, subject: 'feat: skewed child', files: ['src/k.ts'] }),
      ],
      sinceEpoch: T0 - 3600,
      obsEpoch: T0 + 5 * 24 * 3600,
      refTipEpoch: T0 + 3600,
      isShallow: false,
      shallowBoundaryEpoch: null,
      resolver: emptyResolver,
    });
    expect(skewed.followups.status).toBe('ok');
    if (skewed.followups.status === 'ok') expect(skewed.followups.followedCommits).toBe(0);

    // Post-window revert lookup error does not mark in-window SECOND_LOOK_REVERTS unavailable
    const postWinErr = computeSecondLook({
      commits: [
        makeCommit({ sha: '1'.repeat(40), ct: T0, subject: 'feat: in-window (#1)', files: ['src/p.ts'] }),
        makeCommit({
          sha: '2'.repeat(40),
          ct: T0 + 2 * 24 * 3600 + 3600,
          subject: 'Revert "feat: in-window (#1)"',
          body: `This reverts commit ${'1'.repeat(40)}.`,
          files: ['src/p.ts'],
        }),
      ],
      sinceEpoch: T0 - 3600,
      untilEpoch: T0 + 2 * 24 * 3600,
      obsEpoch: T0 + 6 * 24 * 3600,
      refTipEpoch: T0 + 6 * 24 * 3600,
      isShallow: false,
      shallowBoundaryEpoch: null,
      resolver: { ...emptyResolver, isAncestor: () => ({ status: 'error', reason: 'git lookup timed out' }) },
    });
    expect(postWinErr.reverts).toEqual({ status: 'ok', reverts: [] });
    expect(postWinErr.followups).toEqual({ status: 'unavailable', reason: 'git lookup timed out' });

    // Resolver timeout/error on a production commit fails BOTH reverts and followups closed (never shrinks denominator)
    const errRes = computeSecondLook({
      commits: [
        makeCommit({ sha: 'a'.repeat(40), ct: T0, subject: 'feat: add A (#1)', files: ['src/a.ts'] }),
        makeCommit({ sha: 'b'.repeat(40), ct: T0 + 3600, subject: 'Revert "feat: add A (#1)"', body: `This reverts commit ${'a'.repeat(40)}.`, files: ['src/a.ts'] }),
      ],
      sinceEpoch: T0 - 3600,
      obsEpoch: T0 + 5 * 24 * 3600,
      refTipEpoch: T0 + 3600,
      isShallow: false,
      shallowBoundaryEpoch: null,
      resolver: { ...emptyResolver, isAncestor: () => ({ status: 'error', reason: 'git lookup timed out' }) },
    });
    expect(errRes.reverts).toEqual({ status: 'unavailable', reason: 'git lookup timed out' });
    expect(errRes.followups).toEqual({ status: 'unavailable', reason: 'git lookup timed out' });

    // Negative control: lookup error on a non-production commit marks reverts unavailable without breaking followups
    const docsErrRes = computeSecondLook({
      commits: [
        makeCommit({ sha: 'a'.repeat(40), ct: T0, subject: 'feat: add A (#1)', files: ['src/a.ts'] }),
        makeCommit({ sha: 'b'.repeat(40), ct: T0 + 3600, subject: 'Revert "docs: tweak"', body: `This reverts commit ${'c'.repeat(40)}.`, files: ['README.md', 'cli/smoke.bats'] }),
      ],
      sinceEpoch: T0 - 3600,
      obsEpoch: T0 + 5 * 24 * 3600,
      refTipEpoch: T0 + 3600,
      isShallow: false,
      shallowBoundaryEpoch: null,
      resolver: { ...emptyResolver, isAncestor: () => ({ status: 'error', reason: 'git lookup timed out' }) },
    });
    expect(docsErrRes.reverts).toEqual({ status: 'unavailable', reason: 'git lookup timed out' });
    expect(docsErrRes.followups.status).toBe('ok');
    if (docsErrRes.followups.status === 'ok') expect(docsErrRes.followups.settledCommits).toBe(1);

    // Unreadable shallow boundary fails closed
    const shallowUnreadable = computeSecondLook({
      commits: [makeCommit({ sha: '1'.repeat(40), ct: T0, subject: 'feat: x', files: ['src/x.ts'] })],
      sinceEpoch: T0 - 3600,
      refTipEpoch: T0 + 5 * 24 * 3600,
      isShallow: true,
      shallowBoundaryEpoch: null,
      resolver: emptyResolver,
    });
    expect(shallowUnreadable.reverts).toEqual({ status: 'unavailable', reason: 'shallow history boundary unreadable' });
    expect(shallowUnreadable.followups).toEqual({ status: 'unavailable', reason: 'shallow history boundary unreadable' });
  });
});

describe('retro-second-look real git integration', () => {
  test('PR landing identity, cross-repo qualifier, merge-commit workflows, literal => filenames, --until, and shallow clones', () => {
    const { dir, git, commitFile } = makeGitRepo('gstack-sl-git-');
    let shallowDir = '';
    try {
      git(['remote', 'add', 'origin', 'https://github.com/acme/app.git']);
      const cAuth = commitFile('src/auth.ts', 'export const a = 1;\n', 'feat: add session auth (#10)', '2026-11-01T10:00:00Z');
      const cBill = commitFile('src/billing.ts', 'export const b = 1;\n', 'feat: add billing (#11)', '2026-11-01T12:00:00Z');
      // Mention #11 inside a later PR #12 to prove resolver resolves #11 to cBill, not #12!
      commitFile('src/notes.ts', 'export const n = 1;\n', 'Follow-up after #11 (#12)', '2026-11-01T14:00:00Z');

      // Merge-commit workflow: 3 WIP commits on a branch touching src/branch.ts should NOT count as 48h follow-ups
      git(['checkout', '-b', 'feat-branch']);
      commitFile('src/branch.ts', 'export const v = 1;\n', 'wip 1', '2026-11-02T09:00:00Z');
      commitFile('src/branch.ts', 'export const v = 2;\n', 'wip 2', '2026-11-02T10:00:00Z');
      git(['checkout', 'main']);
      // Also touch src/shared.ts on main, then modify it during merge conflict resolution!
      commitFile('src/shared.ts', 'export const s = 1;\n', 'feat: base shared (#13)', '2026-11-02T08:00:00Z');
      git(['merge', '--no-ff', '--no-commit', 'feat-branch']);
      fs.writeFileSync(path.join(dir, 'src/shared.ts'), 'export const s = 2;\n');
      git(['add', 'src/shared.ts']);
      git(['commit', '-m', 'Merge pull request #14 from acme/feat-branch', '--date', '2026-11-02T14:00:00Z'], {
        GIT_COMMITTER_DATE: '2026-11-02T14:00:00Z',
      });

      // Literal " => " in filename (POSIX; NTFS forbids ">") stays distinct from src/new.ts (no false follow-up!)
      if (process.platform !== 'win32') {
        commitFile('src/old => src/new.ts', 'export const x = 1;\n', 'feat: arrow path (#15)', '2026-11-03T10:00:00Z');
      }
      commitFile('src/new.ts', 'export const y = 1;\n', 'feat: plain new path (#16)', '2026-11-03T12:00:00Z');

      // chore: bump connection timeout MUST NOT be excluded as a release bump
      commitFile('src/client.ts', 'export const t = 5;\n', 'feat: add client (#17)', '2026-11-04T10:00:00Z');
      commitFile('src/client.ts', 'export const t = 10;\n', 'chore: bump connection timeout (#18)', '2026-11-04T15:00:00Z');

      // Explicit linked revert 1 (standard git revert SHA)
      commitFile('src/auth.ts', 'export const a = 0;\n', `Revert "feat: add session auth (#10)"\n\nThis reverts commit ${cAuth}.`, '2026-11-05T10:00:00Z');
      // Explicit linked revert 2 (GitHub UI revert PR pointing to acme/app#11 — must match cBill, not #12!)
      commitFile('src/billing.ts', 'export const b = 0;\n', 'Revert "feat: add billing (#11)" (#19)\n\nReverts acme/app#11', '2026-11-05T12:00:00Z');
      // Negative control: qualified revert naming a DIFFERENT repo (other/repo#11) must NOT match local #11
      commitFile('src/other.ts', 'export const o = 0;\n', 'Revert "external thing" (#20)\n\nReverts other/repo#11', '2026-11-05T14:00:00Z');

      // Tip commit 5 days later so earlier commits settle
      commitFile('src/tip.ts', 'export const tip = true;\n', 'feat: latest work (#21)', '2026-11-12T10:00:00Z');

      const cBillShort = git(['rev-parse', '--short', cBill]);
      const sinceFull = Math.floor(Date.parse('2026-11-01T00:00:00Z') / 1000);
      const res = runSecondLookOnRepo({ cwd: dir, ref: 'main', sinceEpoch: sinceFull });
      expect(res.reverts.status).toBe('ok');
      if (res.reverts.status === 'ok') {
        expect(res.reverts.reverts).toHaveLength(2);
        expect(res.reverts.reverts[1]!.target).toBe(`#11 (${cBillShort})`);
      }

      // Removing origin remote causes repo-qualified "Reverts acme/app#11" to fail closed (only SHA revert matches)
      git(['remote', 'remove', 'origin']);
      const noOriginRes = runSecondLookOnRepo({ cwd: dir, ref: 'main', sinceEpoch: sinceFull });
      expect(noOriginRes.reverts.status).toBe('ok');
      if (noOriginRes.reverts.status === 'ok') {
        expect(noOriginRes.reverts.reverts).toHaveLength(1);
        expect(noOriginRes.reverts.reverts[0]!.kind).toBe('body-sha');
        expect(noOriginRes.reverts.reverts.some((r) => r.subject.includes('external thing'))).toBe(false);
      }
      git(['remote', 'add', 'origin', 'https://github.com/acme/app.git']);
      expect(res.followups.status).toBe('ok');
      if (res.followups.status === 'ok') {
        // Expected 48h follow-ups ONLY on src/shared.ts (merge conflict edit +6h) and src/client.ts (chore: bump timeout +5h)!
        // src/branch.ts WIP commits did NOT inflate; src/old => src/new.ts did NOT collide with src/new.ts!
        expect(res.followups.topFiles.map((f) => f.file)).toEqual(['src/client.ts', 'src/shared.ts']);
        expect(res.followups.followedCommits).toBe(2);
      }

      // Shallow clone (--depth 2) cuts into the window -> unavailable
      shallowDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-sl-shallow-'));
      const cloneUrl = `file://${dir.replace(/\\/g, '/')}`;
      const cloneRes = spawnSync('git', ['clone', '--depth', '2', cloneUrl, shallowDir], { encoding: 'utf-8', timeout: 15_000 });
      expect(cloneRes.status).toBe(0);
      const shallowRes = runSecondLookOnRepo({ cwd: shallowDir, ref: 'HEAD', sinceEpoch: sinceFull });
      expect(shallowRes.reverts).toEqual({ status: 'unavailable', reason: 'shallow history cuts into window' });
      expect(shallowRes.followups).toEqual({ status: 'unavailable', reason: 'shallow history cuts into window' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      if (shallowDir) fs.rmSync(shallowDir, { recursive: true, force: true });
    }
  });

  test('handles GitLab/GitHub merge reverts, foreign qualifiers, subject PR precedence, ambiguous titles, clock-skew triplets, test-path parity, and non-UTF-8 keys', () => {
    const T0 = 1_700_000_000;

    // Fix 2: GitLab Merge branch bodies with Revert !N, custom titles, and This reverts merge request !N + negative controls
    const glDirect = makeCommit({
      sha: 'a'.repeat(40), ct: T0, parentCount: 2,
      subject: "Merge branch 'revert-11' into 'main'",
      body: 'Revert !11\n\nSee merge request acme/app!20',
    });
    const rGlDirect = classifyLinkedRevert(
      glDirect,
      { ...emptyResolver, findPriorByPr: (_p, ref) => (ref === '!11' ? { status: 'found', shortSha: 'gl11111' } : { status: 'miss' }) },
      false,
    );
    expect(rGlDirect.status).toBe('linked');
    if (rGlDirect.status === 'linked') expect(rGlDirect.revert.target).toBe('!11 (gl11111)');

    const glBodyLine = makeCommit({
      sha: 'b'.repeat(40), ct: T0, parentCount: 2,
      subject: "Merge branch 'rollback-billing' into 'main'",
      body: 'Rollback billing rollout\n\nRevert !11\n\nSee merge request acme/app!21',
    });
    const rGlBodyLine = classifyLinkedRevert(
      glBodyLine,
      { ...emptyResolver, findPriorByPr: (_p, ref) => (ref === '!11' ? { status: 'found', shortSha: 'gl11111' } : { status: 'miss' }) },
      false,
    );
    expect(rGlBodyLine.status).toBe('linked');

    const glUiRevert = makeCommit({
      sha: 'c'.repeat(40), ct: T0, parentCount: 2,
      subject: "Merge branch 'revert-abc123' into 'main'",
      body: 'Revert "feat: add billing"\n\nThis reverts merge request !11\n\nSee merge request acme/app!22',
    });
    const rGlUiRevert = classifyLinkedRevert(
      glUiRevert,
      { ...emptyResolver, findPriorByPr: (_p, ref) => (ref === '!11' ? { status: 'found', shortSha: 'gl11111' } : { status: 'miss' }) },
      false,
    );
    expect(rGlUiRevert.status).toBe('linked');

    // Negative controls: routine GitLab MR prose + squash bullet + self MR footer must never link
    const glRoutine = makeCommit({
      sha: 'd'.repeat(40), ct: T0, parentCount: 2,
      subject: "Merge branch 'feat-metrics' into 'main'",
      body: 'Add billing metrics\n\nFollow-up to !11 (do not revert !11).\n\n* Revert !11\n\nSee merge request acme/app!23',
    });
    expect(
      classifyLinkedRevert(
        glRoutine,
        { ...emptyResolver, findPriorByPr: () => ({ status: 'found', shortSha: 'gl11111' }) },
        false,
      ).status,
    ).toBe('none');

    // Fix 2b: title landing identity matches GitHub/GitLab merge-commit body line 1, never non-merge bodies
    expect(matchesTitleLandingIdentity('Merge pull request #11 from acme/cache', 'Add caching layer\n\nDetails', 2, 'Add caching layer')).toBe(true);
    expect(matchesTitleLandingIdentity("Merge branch 'cache' into 'main'", 'Add caching layer\n\nSee merge request acme/app!11', 2, 'Add caching layer')).toBe(true);
    expect(matchesTitleLandingIdentity('feat: unrelated', 'Add caching layer', 1, 'Add caching layer')).toBe(false);
    expect(matchesTitleLandingIdentity('Merge pull request #12 from acme/other', 'Other title\n\nAdd caching layer', 2, 'Add caching layer')).toBe(false);

    // Fix 3: foreign repo qualifier never falls back to unqualified #11 or title or shallow unverifiable
    const prCalls: Array<{ ref: string; repo?: string }> = [];
    let titleCalled = false;
    const foreignCommit = makeCommit({
      sha: 'e'.repeat(40), ct: T0,
      subject: 'Revert "upstream feature (#11)" (#20)',
      body: 'Reverts other/repo#11',
    });
    const rForeign = classifyLinkedRevert(
      foreignCommit,
      {
        ...emptyResolver,
        findPriorByPr: (_p, ref, repo) => {
          prCalls.push({ ref, repo });
          if (repo) return { status: 'foreign' };
          return { status: 'found', shortSha: 'local11' };
        },
        findPriorByTitle: () => { titleCalled = true; return { status: 'found', shortSha: 'local11' }; },
      },
      true,
    );
    expect(rForeign).toEqual({ status: 'unlinked-revert', reason: 'foreign' });
    expect(prCalls).toEqual([{ ref: '#11', repo: 'other/repo' }]);
    expect(titleCalled).toBe(false);
    expect(parseOriginRepoSlug('git@gitlab.com:org/team/app.git')).toBe('org/team/app');
    expect(parseOriginRepoSlug('https://gitlab.com/Org/Team/App.git')).toBe('org/team/app');
    expect(parseOriginRepoSlug('https://gitlab.com/Org/Team/App.git/')).toBe('org/team/app');
    expect(parseOriginRepoSlug('https://github.com/acme/app.git///')).toBe('acme/app');

    // Fix 4: explicit subject #11 beats incidental body 'commit <sha>', and incidental body SHA never links alone
    const subjPrVsBodySha = makeCommit({
      sha: 'f'.repeat(40), ct: T0,
      subject: 'Revert #11',
      body: 'Keep the change from commit abcd1234.',
    });
    const rPrWins = classifyLinkedRevert(
      subjPrVsBodySha,
      {
        ...emptyResolver,
        isAncestor: (t) => (t === 'abcd1234' ? { status: 'yes' } : { status: 'no' }),
        findPriorByPr: (_p, ref) => (ref === '#11' ? { status: 'found', shortSha: 'pr11sha' } : { status: 'miss' }),
      },
      false,
    );
    expect(rPrWins.status).toBe('linked');
    if (rPrWins.status === 'linked') {
      expect(rPrWins.revert.kind).toBe('subject-pr');
      expect(rPrWins.revert.target).toBe('#11 (pr11sha)');
    }
    // Negative control: missing PR #999 + incidental 'commit abcd1234' does NOT link abcd1234
    const missingPrIncidentalSha = makeCommit({
      sha: 'f'.repeat(40), ct: T0,
      subject: 'Revert #999',
      body: 'Keep the change from commit abcd1234.',
    });
    expect(
      classifyLinkedRevert(
        missingPrIncidentalSha,
        { ...emptyResolver, isAncestor: (t) => (t === 'abcd1234' ? { status: 'yes' } : { status: 'no' }) },
        false,
      ).status,
    ).toBe('none');
    // Positive control: explicit 'Reverts commit abcd1234.' in body still links
    const explicitBodyRevertSha = makeCommit({
      sha: 'f'.repeat(40), ct: T0,
      subject: 'Revert broken rollout',
      body: 'Reverts commit abcd1234.',
    });
    const rBodyRevertSha = classifyLinkedRevert(
      explicitBodyRevertSha,
      { ...emptyResolver, isAncestor: (t) => (t === 'abcd1234' ? { status: 'yes' } : { status: 'no' }) },
      false,
    );
    expect(rBodyRevertSha.status).toBe('linked');
    if (rBodyRevertSha.status === 'linked') expect(rBodyRevertSha.revert.target).toBe('abcd1234');

    // Fix 5: ambiguous identical-title reverts fail closed, stay excluded from unlabeled follow-ups, and never flag unverifiable-shallow
    const ambTitle = makeCommit({ sha: 'a'.repeat(40), ct: T0, subject: 'Revert "fix: lint"', body: '' });
    expect(
      classifyLinkedRevert(ambTitle, { ...emptyResolver, findPriorByTitle: () => ({ status: 'ambiguous' }) }, false),
    ).toEqual({ status: 'unlinked-revert', reason: 'ambiguous' });
    expect(
      classifyLinkedRevert(ambTitle, { ...emptyResolver, findPriorByTitle: () => ({ status: 'ambiguous' }) }, true),
    ).toEqual({ status: 'unlinked-revert', reason: 'ambiguous' });

    // Fix 6: non-adjacent clock-skew triplets (backward skew 11:00 -> 10:00 -> 12:00 AND forward skew)
    const backSkew = computeSecondLook({
      commits: [
        makeCommit({ sha: 'a'.repeat(40), shortSha: 'aaaa111', ct: T0 + 3600, subject: 'feat: first', files: ['src/s.ts'] }),
        makeCommit({ sha: 'b'.repeat(40), shortSha: 'bbbb222', ct: T0, subject: 'feat: skewed mid', files: ['src/s.ts'] }),
        makeCommit({ sha: 'c'.repeat(40), shortSha: 'cccc333', ct: T0 + 7200, subject: 'feat: third', files: ['src/s.ts'] }),
      ],
      sinceEpoch: T0 - 3600,
      obsEpoch: T0 + 5 * 24 * 3600,
      refTipEpoch: T0 + 7200,
      isShallow: false,
      shallowBoundaryEpoch: null,
      resolver: emptyResolver,
    });
    expect(backSkew.followups.status).toBe('ok');
    if (backSkew.followups.status === 'ok') {
      expect(backSkew.followups.settledCommits).toBe(3);
      expect(backSkew.followups.followedCommits).toBe(2);
      expect(backSkew.followups.topFiles[0]).toEqual({ file: 'src/s.ts', count: 2, sample: 'aaaa111->cccc333(1.0h)' });
    }
    const fwdSkew = computeSecondLook({
      commits: [
        makeCommit({ sha: 'a'.repeat(40), shortSha: 'aaaa111', ct: T0, subject: 'feat: first', files: ['src/s.ts'] }),
        makeCommit({ sha: 'b'.repeat(40), shortSha: 'bbbb222', ct: T0 + 72 * 3600, subject: 'feat: future skew', files: ['src/s.ts'] }),
        makeCommit({ sha: 'c'.repeat(40), shortSha: 'cccc333', ct: T0 + 2 * 3600, subject: 'feat: third', files: ['src/s.ts'] }),
      ],
      sinceEpoch: T0 - 3600,
      obsEpoch: T0 + 6 * 24 * 3600,
      refTipEpoch: T0 + 72 * 3600,
      isShallow: false,
      shallowBoundaryEpoch: null,
      resolver: emptyResolver,
    });
    expect(fwdSkew.followups.status).toBe('ok');
    if (fwdSkew.followups.status === 'ok') {
      expect(fwdSkew.followups.followedCommits).toBe(1);
      expect(fwdSkew.followups.topFiles[0]?.sample).toBe('aaaa111->cccc333(2.0h)');
    }

    // Fix 8: .bats / .tftest.hcl / engine sidecar test-path parity with gstack-retro-metrics + negative controls
    expect(isEligibleProductionFile('cli/smoke.bats')).toBe(false);
    expect(isEligibleProductionFile('CLI/SMOKE.BATS')).toBe(false);
    expect(isEligibleProductionFile('infra/vpc.tftest.hcl')).toBe(false);
    expect(isEligibleProductionFile('infra/VPC.TFTEST.HCL')).toBe(false);
    expect(isEligibleProductionFile('src/AuthTests.swift')).toBe(false);
    expect(isEligibleProductionFile('src/foo.test.d.ts')).toBe(false);
    expect(isEligibleProductionFile('assets/hero.png.import')).toBe(false);
    expect(isEligibleProductionFile('Assets/Player.cs.meta')).toBe(false);
    expect(isEligibleProductionFile('documentation/guide.ts')).toBe(false);
    expect(isEligibleProductionFile('notes.markdown')).toBe(false);
    expect(isEligibleProductionFile('infra/main.hcl')).toBe(true);
    expect(isEligibleProductionFile('scripts/deploy.sh')).toBe(true);
    expect(isEligibleProductionFile('src/latest.ts')).toBe(true);
    expect(isEligibleProductionFile('src/respect.ts')).toBe(true);
    expect(isEligibleProductionFile('src/manifest.ts')).toBe(true);
    expect(isEligibleProductionFile('src/ApiSpec.ts')).toBe(true);
    expect(isEligibleProductionFile('my_test.d/app.ts')).toBe(true);

    // Fix 9: non-UTF-8 POSIX path keys stay injective across 0xFE, 0xFF, literal U+FFFD, BOM, and literal \\xfe
    const kFe = decodeRawGitPath(Buffer.concat([Buffer.from('src/'), Buffer.from([0xfe]), Buffer.from('.ts')]));
    const kFf = decodeRawGitPath(Buffer.concat([Buffer.from('src/'), Buffer.from([0xff]), Buffer.from('.ts')]));
    const kFffd = decodeRawGitPath(Buffer.from('src/\uFFFD.ts', 'utf-8'));
    const kLit = decodeRawGitPath(Buffer.from('src/\\xfe.ts', 'utf-8'));
    const kBom = decodeRawGitPath(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('a.ts')]));
    const kAstral = decodeRawGitPath(Buffer.from('src/\uD808\uDC80.ts', 'utf-8'));
    expect(new Set([kFe, kFf, kFffd, kLit]).size).toBe(4);
    expect(kBom).not.toBe('a.ts');
    expect(kAstral).toBe('src/\uD808\uDC80.ts');
    expect(isEligibleProductionFile(kFe)).toBe(true);
    expect(isEligibleProductionFile(decodeRawGitPath(Buffer.concat([Buffer.from('dir_'), Buffer.from([0xfe]), Buffer.from('/a.bats')])))).toBe(false);

    const marker = '__GSL_rawbytes__';
    const nul = Buffer.from([0]);
    const rawBuf = Buffer.concat([
      Buffer.from(marker), nul, Buffer.from('b'.repeat(40)), nul, Buffer.from('bbbb222'), nul, Buffer.from(String(T0 + 3600)), nul,
      Buffer.from('a'.repeat(40)), nul, Buffer.from('feat: ff'), nul, Buffer.from(''), nul,
      Buffer.from('\nsrc/'), Buffer.from([0xff]), Buffer.from('.ts'), nul,
      Buffer.from(marker), nul, Buffer.from('a'.repeat(40)), nul, Buffer.from('aaaa111'), nul, Buffer.from(String(T0)), nul,
      Buffer.from(''), nul, Buffer.from('feat: fe'), nul, Buffer.from(''), nul,
      Buffer.from('\nsrc/'), Buffer.from([0xfe]), Buffer.from('.ts'), nul,
    ]);
    const parsedRaw = parseNameOnlyZCommits(rawBuf, marker);
    expect(parsedRaw).toHaveLength(2);
    expect(parsedRaw[0]!.files[0]).not.toBe(parsedRaw[1]!.files[0]);
    const rawFollow = computeSecondLook({
      commits: parsedRaw,
      sinceEpoch: T0 - 3600, obsEpoch: T0 + 5 * 24 * 3600, refTipEpoch: T0 + 3600,
      isShallow: false, shallowBoundaryEpoch: null, resolver: emptyResolver,
    });
    expect(rawFollow.followups.status).toBe('ok');
    if (rawFollow.followups.status === 'ok') expect(rawFollow.followups.followedCommits).toBe(0);
  });

  test('real git repo: log.showSignature=true, GitLab/GitHub merge reverts, foreign qualifiers, subject PR precedence, ambiguous titles, and non-UTF-8 trees', () => {
    const { dir, git, commitFile } = makeGitRepo('gstack-sl-edge-');
    const auxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-sl-gpg-'));
    try {
      git(['remote', 'add', 'origin', 'https://github.com/acme/app.git']);
      const cAuth = commitFile('src/auth.ts', 'export const a = 1;\n', 'feat: add auth (#10)', '2026-11-01T08:00:00Z');
      const cBill = commitFile('src/billing.ts', 'export const b = 1;\n', 'feat: add billing (#11)', '2026-11-01T09:00:00Z');
      const cBillShort = git(['rev-parse', '--short', cBill]);

      // GitLab MR !15 landing via merge commit
      git(['checkout', '-b', 'gl-feat']);
      commitFile('src/gl.ts', 'export const g = 1;\n', 'wip gl', '2026-11-01T10:00:00Z');
      git(['checkout', 'main']);
      git(['merge', '--no-ff', 'gl-feat', '-m', "Merge branch 'gl-feat' into 'main'\n\nAdd GitLab billing\n\nSee merge request acme/app!15"], {
        GIT_AUTHOR_DATE: '2026-11-01T11:00:00Z', GIT_COMMITTER_DATE: '2026-11-01T11:00:00Z',
      });
      const cGlShort = git(['rev-parse', '--short', 'HEAD']);

      // GitHub merge commit #30 with PR title in body line 1
      git(['checkout', '-b', 'gh-cache']);
      commitFile('src/cache.ts', 'export const c = 1;\n', 'wip cache', '2026-11-01T12:00:00Z');
      git(['checkout', 'main']);
      git(['merge', '--no-ff', 'gh-cache', '-m', 'Merge pull request #30 from acme/gh-cache\n\nAdd caching layer'], {
        GIT_AUTHOR_DATE: '2026-11-01T13:00:00Z', GIT_COMMITTER_DATE: '2026-11-01T13:00:00Z',
      });
      const cCacheShort = git(['rev-parse', '--short', 'HEAD']);

      // Two duplicate-title commits for ambiguous-title negative control
      commitFile('src/lint1.ts', 'export const l1 = 1;\n', 'fix: lint', '2026-11-01T14:00:00Z');
      commitFile('src/lint2.ts', 'export const l2 = 1;\n', 'fix: lint', '2026-11-01T15:00:00Z');

      // 1. GitLab revert merge commit with Revert !15 in body
      git(['checkout', '-b', 'gl-rev']);
      commitFile('src/gl.ts', 'export const g = 0;\n', 'revert gl', '2026-11-02T08:00:00Z');
      git(['checkout', 'main']);
      git(['merge', '--no-ff', 'gl-rev', '-m', "Merge branch 'revert-15' into 'main'\n\nRevert !15\n\nSee merge request acme/app!25"], {
        GIT_AUTHOR_DATE: '2026-11-02T09:00:00Z', GIT_COMMITTER_DATE: '2026-11-02T09:00:00Z',
      });

      // 2. GitHub title-only revert merge commit matching #30's merge-commit body
      git(['checkout', '-b', 'gh-rev-cache']);
      commitFile('src/cache.ts', 'export const c = 0;\n', 'revert cache', '2026-11-02T10:00:00Z');
      git(['checkout', 'main']);
      git(['merge', '--no-ff', 'gh-rev-cache', '-m', 'Merge pull request #31 from acme/revert-30\n\nRevert "Add caching layer"'], {
        GIT_AUTHOR_DATE: '2026-11-02T11:00:00Z', GIT_COMMITTER_DATE: '2026-11-02T11:00:00Z',
      });

      // 3. Subject #11 beats incidental body 'commit <cAuth>.'
      commitFile('src/billing.ts', 'export const b = 0;\n', `Revert #11\n\nKeep the change from commit ${cAuth}.`, '2026-11-02T12:00:00Z');

      // 4. Negative controls: foreign qualifier with matching PR & title, and ambiguous title-only revert
      commitFile('src/neg1.ts', 'export const n1 = 0;\n', 'Revert "feat: add billing (#11)" (#40)\n\nReverts other/repo#11', '2026-11-02T13:00:00Z');
      commitFile('src/neg2.ts', 'export const n2 = 0;\n', 'Revert "fix: lint"', '2026-11-02T14:00:00Z');

      // 5. Non-UTF-8 POSIX tree paths via git mktree -z (cross-platform): 0xFE -> 0xFF (+1h) -> 0xFE (+2h)
      // Preserve prior tree entries in src/ so each commit modifies ONLY its target raw-byte file.
      const extraSrcEntries = new Map<number, string>();
      const baseSrcListing = spawnSync('git', ['ls-tree', '-z', 'main:src'], { cwd: dir, timeout: 15_000 });
      expect(baseSrcListing.status).toBe(0);
      const baseSrcBuf = Buffer.isBuffer(baseSrcListing.stdout) ? baseSrcListing.stdout : Buffer.alloc(0);
      const mkNonUtf8Commit = (byte: number, content: string, msg: string, iso: string) => {
        const blobRes = spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: dir, input: content, encoding: 'utf-8', timeout: 15_000 });
        expect(blobRes.status).toBe(0);
        extraSrcEntries.set(byte, blobRes.stdout.trim());
        const extraChunks = [...extraSrcEntries.entries()].map(([b, blob]) =>
          Buffer.concat([Buffer.from(`100644 blob ${blob}\t`), Buffer.from([b]), Buffer.from('.ts\0')]),
        );
        const srcTreeRes = spawnSync('git', ['mktree', '-z'], {
          cwd: dir, input: Buffer.concat([baseSrcBuf, ...extraChunks]), encoding: 'utf-8', timeout: 15_000,
        });
        expect(srcTreeRes.status).toBe(0);
        const rootTreeRes = spawnSync('git', ['mktree', '-z'], {
          cwd: dir, input: Buffer.from(`040000 tree ${srcTreeRes.stdout.trim()}\tsrc\0`), encoding: 'utf-8', timeout: 15_000,
        });
        expect(rootTreeRes.status).toBe(0);
        const parent = git(['rev-parse', 'main']);
        const commitRes = spawnSync('git', ['commit-tree', rootTreeRes.stdout.trim(), '-p', parent, '-m', msg], {
          cwd: dir, encoding: 'utf-8', timeout: 15_000,
          env: { ...process.env, HOME: auxDir, GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso },
        });
        expect(commitRes.status).toBe(0);
        git(['update-ref', 'refs/heads/main', commitRes.stdout.trim()]);
      };
      mkNonUtf8Commit(0xfe, 'export const f = 1;\n', 'feat: raw fe 1', '2026-11-03T10:00:00Z');
      mkNonUtf8Commit(0xff, 'export const g = 1;\n', 'feat: raw ff 1', '2026-11-03T11:00:00Z');
      mkNonUtf8Commit(0xfe, 'export const f = 2;\n', 'feat: raw fe 2', '2026-11-03T12:00:00Z');

      // 6. Settling tip commit with gpgsig header + git config log.showSignature true
      mkNonUtf8Commit(0xee, 'export const tip = 1;\n', 'feat: tip settle', '2026-11-10T10:00:00Z');
      const rawTip = git(['cat-file', 'commit', 'main']);
      const hdrEnd = rawTip.indexOf('\n\n');
      const signedTip = `${rawTip.slice(0, hdrEnd)}\ngpgsig -----BEGIN PGP SIGNATURE-----\n fake\n -----END PGP SIGNATURE-----${rawTip.slice(hdrEnd)}`;
      const signedHash = spawnSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], {
        cwd: dir, input: signedTip, encoding: 'utf-8', timeout: 15_000,
      });
      expect(signedHash.status).toBe(0);
      git(['update-ref', 'refs/heads/main', signedHash.stdout.trim()]);
      git(['config', 'log.showSignature', 'true']);
      if (process.platform !== 'win32') {
        const fakeGpg = path.join(auxDir, 'fake-gpg.sh');
        fs.writeFileSync(fakeGpg, '#!/bin/sh\necho "gpg: Signature made test" >&2\nexit 0\n', { mode: 0o755 });
        git(['config', 'gpg.program', fakeGpg]);
        // Prove that raw git log without -c log.showSignature=false IS polluted by signature output
        expect(git(['log', '-1', '--format=%ct', 'main'])).toContain('gpg: Signature made test');
      }

      const sinceFull = Math.floor(Date.parse('2026-11-01T00:00:00Z') / 1000);
      const res = runSecondLookOnRepo({ cwd: dir, ref: 'main', sinceEpoch: sinceFull });
      expect(res.reverts.status).toBe('ok');
      if (res.reverts.status === 'ok') {
        expect(res.reverts.reverts.map((r) => ({ kind: r.kind, target: r.target }))).toEqual([
          { kind: 'subject-pr', target: `!15 (${cGlShort})` },
          { kind: 'subject-title', target: cCacheShort },
          { kind: 'subject-pr', target: `#11 (${cBillShort})` },
        ]);
      }
      expect(res.followups.status).toBe('ok');
      if (res.followups.status === 'ok') {
        const lines = formatSecondLook(res);
        expect(lines.some((l) => l.includes('1|src/\\xfe.ts|'))).toBe(true);
        expect(lines.some((l) => l.includes('src/\\xff.ts'))).toBe(false);
        expect(lines.some((l) => l.includes('\uFFFD'))).toBe(false);
      }
      // 7. Fork clone (origin=alice/app, upstream=acme/app): upstream-qualified revert links while foreign still fails closed
      git(['remote', 'set-url', 'origin', 'https://github.com/alice/app.git']);
      git(['remote', 'add', 'upstream', 'ssh://git@github.com:22/acme/app.git']);
      const forkRes = runSecondLookOnRepo({ cwd: dir, ref: 'main', sinceEpoch: sinceFull });
      expect(forkRes.reverts.status).toBe('ok');
      if (forkRes.reverts.status === 'ok') {
        expect(forkRes.reverts.reverts).toHaveLength(3);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(auxDir, { recursive: true, force: true });
    }
  });

  test('backdated commit does not hide earlier in-window commits (--since-as-filter), and parser guards conditional rollbacks, foreign inferred PRs, squash bullets, contradictory PR titles, truncated scans, SSH URI ports, display escaping, and O(n log n) skew', () => {
    const T0 = 1_700_000_000;

    // Conditional rollback instruction in merge body is NOT a completed revert
    const rollbackPlan = makeCommit({
      sha: 'a'.repeat(40), ct: T0, parentCount: 2,
      subject: "Merge branch 'feat-rollout' into 'main'",
      body: 'Rollback plan:\nRevert !11 if error rates rise.\n\nSee merge request acme/app!29',
    });
    expect(
      classifyLinkedRevert(rollbackPlan, { ...emptyResolver, findPriorByPr: () => ({ status: 'found', shortSha: 'gl11111' }) }, false).status,
    ).toBe('none');

    // Confirmed explicit foreign target stops inferred PR lookups (#42) too
    const foreignStopsInferred = makeCommit({
      sha: 'b'.repeat(40), ct: T0,
      subject: 'Revert "Fix #42 (#11)" (#20)',
      body: 'Reverts other/repo#11',
    });
    expect(
      classifyLinkedRevert(
        foreignStopsInferred,
        {
          ...emptyResolver,
          findPriorByPr: (_p, ref, repo) => (repo ? { status: 'foreign' } : ref === '#42' ? { status: 'found', shortSha: 'loc4242' } : { status: 'miss' }),
        },
        false,
      ),
    ).toEqual({ status: 'unlinked-revert', reason: 'foreign' });

    // Foreign ref mentioned incidentally INSIDE quoted title still allows title lookup
    const foreignInTitleOnly = makeCommit({
      sha: 'c'.repeat(40), ct: T0,
      subject: 'Revert "Port fix from vercel/next.js#123"',
      body: '',
    });
    const rInTitle = classifyLinkedRevert(
      foreignInTitleOnly,
      {
        ...emptyResolver,
        findPriorByPr: (_p, _r, repo) => (repo ? { status: 'foreign' } : { status: 'miss' }),
        findPriorByTitle: () => ({ status: 'found', shortSha: 'abc1234' }),
      },
      false,
    );
    expect(rInTitle.status).toBe('linked');
    if (rInTitle.status === 'linked') expect(rInTitle.revert.kind).toBe('subject-title');

    // Squash bullet '* Reverts other/project#11' never suppresses explicit subject 'Revert #11'
    const bulletForeign = makeCommit({
      sha: 'd'.repeat(40), ct: T0,
      subject: 'Revert #11',
      body: '* Reverts other/project#11',
    });
    const rBullet = classifyLinkedRevert(
      bulletForeign,
      { ...emptyResolver, findPriorByPr: (_p, ref, repo) => (!repo && ref === '#11' ? { status: 'found', shortSha: 'loc1111' } : { status: 'foreign' }) },
      false,
    );
    expect(rBullet.status).toBe('linked');
    if (rBullet.status === 'linked') expect(rBullet.revert.target).toBe('#11 (loc1111)');

    // Contradictory PR number in quoted title (#999 vs #12) rejects title fallback
    expect(matchesTitleLandingIdentity('Add caching (#12)', '', 1, 'Add caching (#999)')).toBe(false);
    expect(matchesTitleLandingIdentity('Merge pull request #12 from acme/cache', 'Add caching', 2, 'Add caching (#999)')).toBe(false);
    expect(matchesTitleLandingIdentity('Merge pull request #12 from acme/cache', 'Add caching', 2, 'Add caching (#12)')).toBe(true);

    // Truncated title scan without two exact matches reports unavailable (error); two exact matches remain proven ambiguity
    const singleEntry = [{ shortSha: 'aaa1111', parentCount: 1, subject: 'Add caching', body: '' }];
    const dupEntries = [
      { shortSha: 'aaa1111', parentCount: 1, subject: 'Add caching', body: '' },
      { shortSha: 'bbb2222', parentCount: 1, subject: 'Add caching', body: '' },
    ];
    expect(resolveUniqueTitleMatch(singleEntry, 'Add caching', false)).toEqual({ status: 'found', shortSha: 'aaa1111' });
    expect(resolveUniqueTitleMatch(singleEntry, 'Add caching', true)).toEqual({ status: 'error', reason: 'title lookup exceeded scan limit' });
    expect(resolveUniqueTitleMatch(dupEntries, 'Add caching', true)).toEqual({ status: 'ambiguous' });

    // URI-style SSH remote with port parses group/app cleanly (never 2222/group/app)
    expect(parseOriginRepoSlug('ssh://git@gitlab.example:2222/group/app.git')).toBe('group/app');
    expect(parseOriginRepoSlug('ssh://git@gitlab.example:2222/org/team/app.git')).toBe('org/team/app');
    expect([...parseConfiguredRemoteSlugs('origin\thttps://github.com/alice/app.git (fetch)\nupstream\tssh://git@gitlab.example:2222/group/app.git (fetch)')].sort()).toEqual(['alice/app', 'group/app']);

    // Display escaping distinguishes raw 0xFE from literal \\xfe
    const rawFeKey = decodeRawGitPath(Buffer.concat([Buffer.from('src/'), Buffer.from([0xfe]), Buffer.from('.ts')]));
    const litFeKey = 'src/\\xfe.ts';
    const dispRes = computeSecondLook({
      commits: [
        makeCommit({ sha: 'a'.repeat(40), shortSha: 'a1', ct: T0, subject: 'feat: raw 1', files: [rawFeKey] }),
        makeCommit({ sha: 'b'.repeat(40), shortSha: 'b1', ct: T0 + 1800, subject: 'feat: raw 2', files: [rawFeKey] }),
        makeCommit({ sha: 'c'.repeat(40), shortSha: 'c1', ct: T0, subject: 'feat: lit 1', files: [litFeKey] }),
        makeCommit({ sha: 'd'.repeat(40), shortSha: 'd1', ct: T0 + 1800, subject: 'feat: lit 2', files: [litFeKey] }),
      ],
      sinceEpoch: T0 - 3600, obsEpoch: T0 + 5 * 24 * 3600, refTipEpoch: T0 + 1800,
      isShallow: false, shallowBoundaryEpoch: null, resolver: emptyResolver,
    });
    const dispLines = formatSecondLook(dispRes).filter((l) => l.startsWith('SECOND_LOOK_FOLLOWUP_FILE:'));
    expect(dispLines).toHaveLength(2);
    expect(new Set(dispLines.map((l) => l.split('|')[1])).size).toBe(2);

    // O(n log n) follow-up scan stays fast on 2,000 strictly decreasing timestamps
    const decreasing = Array.from({ length: 2000 }, (_, idx) =>
      makeCommit({ sha: idx.toString(16).padStart(40, '0'), ct: T0 + (2000 - idx) * 60, subject: `feat: c${idx}`, files: ['src/hot.ts'] }),
    );
    const decRes = computeSecondLook({
      commits: decreasing, sinceEpoch: T0, obsEpoch: T0 + 10 * 24 * 3600, refTipEpoch: T0 + 2000 * 60,
      isShallow: false, shallowBoundaryEpoch: null, resolver: emptyResolver,
    });
    expect(decRes.followups.status).toBe('ok');
    if (decRes.followups.status === 'ok') expect(decRes.followups.followedCommits).toBe(0);

    // Real git: backdated commit sitting between two in-window commits must NOT hide earlier in-window commit
    const { dir, commitFile } = makeGitRepo('gstack-sl-backdate-');
    try {
      commitFile('src/a.ts', 'export const a = 1;\n', 'feat: in-window before backdate', '2026-11-05T10:00:00Z');
      commitFile('src/b.ts', 'export const b = 1;\n', 'feat: backdated clock skew', '2026-10-01T10:00:00Z');
      commitFile('src/a.ts', 'export const a = 2;\n', 'feat: follow-up after backdate', '2026-11-05T12:00:00Z');
      commitFile('src/tip.ts', 'export const t = 1;\n', 'feat: settle tip', '2026-11-12T10:00:00Z');
      const sinceNov = Math.floor(Date.parse('2026-11-01T00:00:00Z') / 1000);
      const res = runSecondLookOnRepo({ cwd: dir, ref: 'main', sinceEpoch: sinceNov });
      expect(res.followups.status).toBe('ok');
      if (res.followups.status === 'ok') {
        expect(res.followups.settledCommits).toBe(2);
        expect(res.followups.followedCommits).toBe(1);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('handles trailing-slash and remote-less repos, fork/upstream qualifiers, foreign SHA suppression, squash-bullet SHAs, quoted landing-PR precedence, explicit reason subjects, ambiguous follow-up exclusion, and linear backslash escaping', () => {
    const T0 = 1_700_000_000;

    // 1. Fork vs upstream GitLab footer qualifier enforcement
    expect(
      matchesPrLandingIdentity("Merge branch 'feat' into 'main'", 'Add billing\n\nSee merge request upstream/app!11', 2, '!11', 'fork/app'),
    ).toBe(false);
    expect(
      matchesPrLandingIdentity("Merge branch 'feat' into 'main'", 'Add billing\n\nSee merge request upstream/app!11', 2, '!11', 'upstream/app'),
    ).toBe(true);

    // 2. Confirmed foreign target also suppresses fallback/loose SHA lookups inside quoted title
    const foreignWithCommitTitle = makeCommit({
      sha: '1'.repeat(40), ct: T0,
      subject: 'Revert "Document commit abc1234" (#20)',
      body: 'Reverts other/repo#11',
    });
    expect(
      classifyLinkedRevert(
        foreignWithCommitTitle,
        {
          ...emptyResolver,
          isAncestor: (t) => (t === 'abc1234' ? { status: 'yes' } : { status: 'no' }),
          findPriorByPr: (_p, _r, repo) => (repo ? { status: 'foreign' } : { status: 'miss' }),
        },
        false,
      ),
    ).toEqual({ status: 'unlinked-revert', reason: 'foreign' });

    // 3. Canonical SHA search stops at squash-bullet boundary even when effective subject starts with Revert
    const glSquashSha = makeCommit({
      sha: '2'.repeat(40), ct: T0, parentCount: 2,
      subject: "Merge branch 'revert-11' into 'main'",
      body: 'Revert !11\n\n* This reverts commit abc1234.\n\nSee merge request acme/app!25',
    });
    const rGlSquash = classifyLinkedRevert(
      glSquashSha,
      {
        ...emptyResolver,
        isAncestor: (t) => (t === 'abc1234' ? { status: 'yes' } : { status: 'no' }),
        findPriorByPr: (_p, ref) => (ref === '!11' ? { status: 'found', shortSha: 'gl11111' } : { status: 'miss' }),
      },
      false,
    );
    expect(rGlSquash.status).toBe('linked');
    if (rGlSquash.status === 'linked') {
      expect(rGlSquash.revert.kind).toBe('subject-pr');
      expect(rGlSquash.revert.target).toBe('!11 (gl11111)');
    }

    // 4. Trailing landing suffix (#11) inside quoted title beats earlier incidental issue ref (#42)
    const quotedIssueVsPr = makeCommit({
      sha: '3'.repeat(40), ct: T0,
      subject: 'Revert "#42: prevent cache eviction (#11)" (#20)',
      body: '',
    });
    const rTrailPr = classifyLinkedRevert(
      quotedIssueVsPr,
      {
        ...emptyResolver,
        findPriorByPr: (_p, ref) =>
          ref === '#42' ? { status: 'found', shortSha: 'iss4242' }
            : ref === '#11' ? { status: 'found', shortSha: 'pr11111' }
              : { status: 'miss' },
      },
      false,
    );
    expect(rTrailPr.status).toBe('linked');
    if (rTrailPr.status === 'linked') expect(rTrailPr.revert.target).toBe('#11 (pr11111)');

    // 5. Explicit subject with reason text still links, while conditional rollback stays rejected
    const reasonSubject = makeCommit({ sha: '4'.repeat(40), ct: T0, subject: 'Revert #11 because it caused a regression', body: '' });
    const rReason = classifyLinkedRevert(
      reasonSubject,
      { ...emptyResolver, findPriorByPr: (_p, ref) => (ref === '#11' ? { status: 'found', shortSha: 'pr11111' } : { status: 'miss' }) },
      false,
    );
    expect(rReason.status).toBe('linked');
    const condSubject = makeCommit({ sha: '5'.repeat(40), ct: T0, subject: 'Revert !11 if canary fails', body: '' });
    expect(
      classifyLinkedRevert(condSubject, { ...emptyResolver, findPriorByPr: () => ({ status: 'found', shortSha: 'gl11111' }) }, false).status,
    ).toBe('none');

    // 6. Ambiguous title revert is excluded from unlabeled follow-ups (never inflates denominator)
    const ambFollow = computeSecondLook({
      commits: [
        makeCommit({ sha: 'a'.repeat(40), shortSha: 'a1', ct: T0, subject: 'Add feature', files: ['src/f.ts'] }),
        makeCommit({ sha: 'b'.repeat(40), shortSha: 'b1', ct: T0 + 3600, subject: 'Add feature', files: ['src/f.ts'] }),
        makeCommit({ sha: 'c'.repeat(40), shortSha: 'c1', ct: T0 + 7200, subject: 'Revert "Add feature"', files: ['src/f.ts'] }),
      ],
      sinceEpoch: T0 - 3600, obsEpoch: T0 + 5 * 24 * 3600, refTipEpoch: T0 + 7200,
      isShallow: false, shallowBoundaryEpoch: null,
      resolver: { ...emptyResolver, findPriorByTitle: () => ({ status: 'ambiguous' }) },
    });
    expect(ambFollow.reverts).toEqual({ status: 'ok', reverts: [] });
    expect(ambFollow.followups.status).toBe('ok');
    if (ambFollow.followups.status === 'ok') {
      expect(ambFollow.followups.settledCommits).toBe(2);
      expect(ambFollow.followups.followedCommits).toBe(1);
    }

    // 7. Linear-time backslash escaping (50k backslashes completes well under 2s)
    const longRun = '\\'.repeat(50_000) + 'xfe';
    const tStart = Date.now();
    const escapedLines = formatSecondLook({
      reverts: { status: 'ok', reverts: [{ shortSha: 'abc1234', kind: 'body-sha', target: 'def5678', subject: longRun }] },
      followups: { status: 'unavailable', reason: 'none' },
    });
    expect(Date.now() - tStart).toBeLessThan(2_000);
    expect(escapedLines[1]).toContain('\\\\\\');

    // 8. Real git: remote-less repo & trailing-slash .git/ remote preserve GitHub Revert-button matching;
    //    fork + upstream remotes reject fork/app!11 against See merge request upstream/app!11
    const { dir, git, commitFile } = makeGitRepo('gstack-sl-remotes-');
    try {
      commitFile('src/feat.ts', 'export const f = 1;\n', 'Add feature (#1)', '2026-11-01T10:00:00Z');
      commitFile('src/feat.ts', 'export const f = 0;\n', 'Revert "Add feature (#1)" (#2)\n\nReverts acme/app#1', '2026-11-01T11:00:00Z');
      git(['checkout', '-b', 'up-mr']);
      commitFile('src/mr.ts', 'export const m = 1;\n', 'wip mr', '2026-11-01T12:00:00Z');
      git(['checkout', 'main']);
      git(['merge', '--no-ff', 'up-mr', '-m', "Merge branch 'up-mr' into 'main'\n\nAdd MR\n\nSee merge request upstream/app!11"], {
        GIT_AUTHOR_DATE: '2026-11-01T13:00:00Z', GIT_COMMITTER_DATE: '2026-11-01T13:00:00Z',
      });
      commitFile('src/mr.ts', 'export const m = 0;\n', 'Revert "Add MR (!11)" (!12)\n\nReverts fork/app!11', '2026-11-01T14:00:00Z');
      commitFile('src/tip.ts', 'export const t = 1;\n', 'feat: settle', '2026-11-08T10:00:00Z');

      const since = Math.floor(Date.parse('2026-11-01T00:00:00Z') / 1000);
      // Without remotes, repo-qualified GitHub revert fails closed (matches base contract); explicit GitLab footer still rejected on slug mismatch
      const noRemoteRes = runSecondLookOnRepo({ cwd: dir, ref: 'main', sinceEpoch: since });
      expect(noRemoteRes.reverts.status).toBe('ok');
      if (noRemoteRes.reverts.status === 'ok') {
        expect(noRemoteRes.reverts.reverts).toHaveLength(0);
      }

      git(['remote', 'add', 'origin', 'https://github.com/acme/app.git/']);
      const slashRes = runSecondLookOnRepo({ cwd: dir, ref: 'main', sinceEpoch: since });
      expect(slashRes.reverts.status).toBe('ok');
      if (slashRes.reverts.status === 'ok') {
        expect(slashRes.reverts.reverts).toHaveLength(1);
        expect(slashRes.reverts.reverts[0]!.kind).toBe('subject-pr');
      }

      git(['remote', 'add', 'fork', 'https://gitlab.com/fork/app.git']);
      git(['remote', 'add', 'upstream', 'https://gitlab.com/upstream/app.git']);
      const dualRemoteRes = runSecondLookOnRepo({ cwd: dir, ref: 'main', sinceEpoch: since });
      expect(dualRemoteRes.reverts.status).toBe('ok');
      if (dualRemoteRes.reverts.status === 'ok') {
        expect(dualRemoteRes.reverts.reverts).toHaveLength(1);
        expect(dualRemoteRes.reverts.reverts[0]!.target).toContain('#1');
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
