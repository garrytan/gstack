import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { REVERT_BODY_RE, REVERT_SUBJECT_RE } from '../lib/bug-mine-classify';
import {
  classifyLinkedRevert,
  computeSecondLook,
  formatSecondLook,
  isEligibleProductionFile,
  isPureReleaseCommit,
  matchesPrLandingIdentity,
  parseNameOnlyZCommits,
  parseOriginRepoSlug,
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

    // Resolver timeout/error propagates unavailable and does NOT count candidate as unlabeled follow-up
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
    expect(errRes.followups.status).toBe('ok');
    if (errRes.followups.status === 'ok') {
      expect(errRes.followups.followedCommits).toBe(0);
    }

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
        // Without origin remote, "Reverts acme/app#11" fails closed; subject "#11" in Revert "feat: add billing (#11)" still links cleanly
        // Verify other/repo#11 ("Revert \"external thing\" (#20)" with Reverts other/repo#11) NEVER links!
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
});
