import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BriefError, checkRequiredInput, promptHash, renderBrief, sectionTexts, workspaceParagraph } from '../lib/review-brief';
import { buildManifest, renderStage } from '../lib/review-pass';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin/gstack-review-dispatch');
const SHA = 'b'.repeat(40);
const dirs: string[] = [];

const mkTmp = (prefix: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
};

afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

const STATE_ENV = (() => {
  const d = mkTmp('gstack-rb-state-');
  return { ...process.env, GSTACK_STATE_ROOT: d };
})();

const runDispatch = (args: string[], cwd: string) =>
  spawnSync(BIN, args, { cwd, env: STATE_ENV, encoding: 'utf8', timeout: 30_000 });

const field = (out: string, key: string) => new RegExp(`${key}=(\\S+)`).exec(out)?.[1] ?? '';

function makeStandaloneProject(): { root: string; base: string; treeLine: string } {
  const root = mkTmp('gstack-rb-proj-');
  const git = (args: string[]) => {
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 30_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Test Reviewer']);
  git(['config', 'user.email', 'reviewer@example.com']);
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src/billing.ts'), 'export const charge = (n: number) => n;\n');
  git(['add', '.']);
  git(['commit', '-m', 'seed main']);
  const base = git(['rev-parse', 'HEAD']);
  git(['checkout', '-b', 'feat/check-boundary']);
  fs.writeFileSync(path.join(root, 'src/billing.ts'), 'export const charge = (n: number) => Math.max(0, n);\n');
  git(['add', '.']);
  git(['commit', '-m', 'update billing']);
  const tree = git(['rev-parse', 'HEAD^{tree}']);
  const top = fs.realpathSync(git(['rev-parse', '--show-toplevel']));
  return { root: top, base, treeLine: `REVIEWED_TREE: ${tree} ${top}\n` };
}

describe('required review checklists render inside the review boundary', () => {
  test('every checklist-bearing role rendered against a separate checkout embeds its checklists with zero off-checkout install paths', () => {
    const proj = makeStandaloneProject();
    const out = mkTmp('gstack-rb-out-');
    const findingsFile = path.join(out, 'findings.jsonl');
    fs.writeFileSync(findingsFile, '{"severity":"INFORMATIONAL","path":"src/billing.ts","line":1,"category":"testing","summary":"note","specialist":"testing"}\n');

    const cases: Array<{
      label: string;
      args: string[];
      expectedHeadings: string[];
      expectedFiles: string[];
      expectSummaryMode?: boolean;
      expectTargeted?: boolean;
    }> = [
      {
        label: 'red-team',
        args: ['render', '--role', 'red-team', '--out', out, '--diff-base', proj.base, '--findings-file', findingsFile, '--specialists', '2'],
        expectedHeadings: ['## Required checklist: cross-cutting'],
        expectedFiles: ['review/specialists/cross-cutting.md'],
        expectSummaryMode: true,
      },
      {
        label: 'specialist/testing',
        args: ['render', '--role', 'specialist', '--name', 'testing', '--out', out, '--diff-base', proj.base],
        expectedHeadings: ['## Required checklist: testing'],
        expectedFiles: ['review/specialists/testing.md'],
      },
      {
        label: 'specialist/security',
        args: ['render', '--role', 'specialist', '--name', 'security', '--out', out, '--diff-base', proj.base],
        expectedHeadings: ['## Required checklist: security'],
        expectedFiles: ['review/specialists/security.md'],
        expectSummaryMode: true,
      },
      {
        label: 'specialist/design',
        args: ['render', '--role', 'specialist', '--name', 'design', '--out', out, '--diff-base', proj.base],
        expectedHeadings: ['## Required checklist: design'],
        expectedFiles: ['review/design-checklist.md'],
      },
      {
        label: 'specialist-batched',
        args: ['render', '--role', 'specialist-batched', '--out', out, '--diff-base', proj.base, '--checklists', 'testing,security,red-team,design'],
        expectedHeadings: [
          '## Required checklist: testing',
          '## Required checklist: security',
          '## Required checklist: cross-cutting',
          '## Required checklist: design',
        ],
        expectedFiles: [
          'review/specialists/testing.md',
          'review/specialists/security.md',
          'review/specialists/cross-cutting.md',
          'review/design-checklist.md',
        ],
      },
      {
        label: 'adversarial-native with checklists',
        args: ['render', '--role', 'adversarial-native', '--out', out, '--diff-base', proj.base, '--checklists', 'testing,red-team'],
        expectedHeadings: ['## Required checklist: testing', '## Required checklist: cross-cutting'],
        expectedFiles: ['review/specialists/testing.md', 'review/specialists/cross-cutting.md'],
      },
      {
        label: 'adversarial-native merged with targeted classes and checklists',
        args: ['render', '--role', 'adversarial-native', '--out', out, '--base', 'main', '--diff-base', proj.base, '--checklists', 'testing,red-team', '--classes', 'money'],
        expectedHeadings: ['## Required checklist: testing', '## Required checklist: cross-cutting'],
        expectedFiles: ['review/specialists/testing.md', 'review/specialists/cross-cutting.md'],
        expectTargeted: true,
      },
      {
        label: 'targeted',
        args: ['render', '--role', 'targeted', '--out', out, '--base', 'main', '--diff-base', proj.base, '--classes', 'money'],
        expectedHeadings: [],
        expectedFiles: [],
        expectTargeted: true,
      },
    ];

    const installRoot = fs.realpathSync(ROOT);
    for (const c of cases) {
      const r = runDispatch(c.args, proj.root);
      expect(r.status, `${c.label}: ${r.stderr}`).toBe(0);
      const briefPath = field(r.stdout, 'file');
      const brief = fs.readFileSync(briefPath, 'utf8');

      // Boundary remains strict: only the project checkout is permitted for file reads.
      expect(brief, c.label).toContain(`Workspace: the checkout under review is ${proj.root}.`);
      expect(brief, c.label).toContain(`give every file read, search, edit or write an absolute path under ${proj.root}.`);
      expect(brief, c.label).toContain('MISSING_REQUIRED_INPUT: <what>');

      // No off-checkout install root path is handed to the reviewer.
      expect(brief, `${c.label} leaked ROOT`).not.toContain(ROOT);
      expect(brief, `${c.label} leaked installRoot`).not.toContain(installRoot);
      expect(brief, `${c.label} leaked checklist path instruction`).not.toMatch(/Read (?:the|each) checklist at /);
      expect(brief, `${c.label} leaked targeted path`).not.toContain('review/specialists/targeted.md');

      for (const heading of c.expectedHeadings) expect(brief, c.label).toContain(heading);
      for (const rel of c.expectedFiles) {
        const expectedBody = fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n').trim();
        expect(brief, `${c.label} missing body of ${rel}`).toContain(expectedBody);
      }
      if (c.expectSummaryMode) expect(brief, c.label).toContain('reviewed in summary mode');
      if (c.expectTargeted) expect(brief, c.label).toContain('# Targeted Review Brief:');
      if (c.expectedHeadings.includes('## Required checklist: design')) {
        expect(brief, c.label).toContain('do not read or execute off-checkout `~/.claude/skills/gstack/` paths referenced below');
      }
    }
  }, 30_000);

  test('staged pass manifests embed checklists from checklistRoot without leaking checklistRoot into the project checkout boundary', () => {
    const proj = makeStandaloneProject();
    const out = mkTmp('gstack-rb-pass-');
    const ledger = path.join(out, 'review-ledger.jsonl');
    const m = buildManifest({
      pass: '1',
      out,
      ledger,
      base: 'main',
      diffBase: proj.base,
      root: proj.root,
      checklistRoot: ROOT,
      dispatches: [
        { role: 'specialist', name: 'batched', effort: 'full', exclude: [], checklists: ['testing', 'security'] },
        { role: 'red-team', name: 'red-team', effort: 'full', exclude: [] },
        { role: 'adversarial-native', name: 'merged', effort: 'full', exclude: [], checklists: ['testing', 'red-team'], classes: ['money'] },
      ],
      next: 'full',
      planLines: [],
      learnings: null,
      targetedClasses: ['money'],
    });
    const prevCwd = process.cwd();
    process.chdir(proj.root);
    try {
      const t = sectionTexts(ROOT);
      const installRoot = fs.realpathSync(ROOT);
      renderStage(m, 'specialists', t, () => '');
      const batched = m.readers.find(r => r.reader === 'specialist-batched')!;
      const batchedText = fs.readFileSync(batched.file!, 'utf8');
      expect(batchedText).toContain(`Workspace: the checkout under review is ${proj.root}.`);
      expect(batchedText).toContain('## Required checklist: testing');
      expect(batchedText).toContain('## Required checklist: security');
      expect(batchedText).not.toContain(ROOT);
      expect(batchedText).not.toContain(installRoot);

      batched.state = 'collected';
      fs.writeFileSync(m.merged, '');
      renderStage(m, 'red-team', t, () => '');
      const redTeamText = fs.readFileSync(m.readers.find(r => r.reader === 'red-team')!.file!, 'utf8');
      expect(redTeamText).toContain(`Workspace: the checkout under review is ${proj.root}.`);
      expect(redTeamText).toContain('## Required checklist: cross-cutting');
      expect(redTeamText).not.toContain(ROOT);
      expect(redTeamText).not.toContain(installRoot);

      renderStage(m, 'voices', t, () => '');
      const mergedVoiceText = fs.readFileSync(m.readers.find(r => r.reader === 'adversarial-native')!.file!, 'utf8');
      expect(mergedVoiceText).toContain(`Workspace: the checkout under review is ${proj.root}.`);
      expect(mergedVoiceText).toContain('# Targeted Review Brief:');
      expect(mergedVoiceText).toContain('## Required checklist: testing');
      expect(mergedVoiceText).toContain('## Required checklist: cross-cutting');
      expect(mergedVoiceText).not.toContain(ROOT);
      expect(mergedVoiceText).not.toContain(installRoot);
    } finally {
      process.chdir(prevCwd);
    }
  }, 30_000);

  test('missing, empty, directory, comma-only, or unreadable checklists fail closed at render time', () => {
    const t = sectionTexts(ROOT);
    const scratch = mkTmp('gstack-rb-badlist-');
    const emptyFile = path.join(scratch, 'empty.md');
    const wsFile = path.join(scratch, 'blank.md');
    const dirPath = path.join(scratch, 'a-dir');
    const dupFile = path.join(scratch, 'custom.md');
    fs.writeFileSync(emptyFile, '');
    fs.writeFileSync(wsFile, '   \n\t\n');
    fs.mkdirSync(dirPath);
    fs.writeFileSync(dupFile, '# Custom Checklist\n- Check origin/<base> and \u0000learnings\u0000 safely.\n');

    expect(() => renderBrief('red-team', { diff_base: SHA, checklist: path.join(scratch, 'missing.md'), specialists: '1' }, t))
      .toThrow(/checklist not found/);
    expect(() => renderBrief('specialist', { diff_base: SHA, name: 'testing', checklist: emptyFile }, t))
      .toThrow(/checklist is empty/);
    expect(() => renderBrief('red-team', { diff_base: SHA, checklist: wsFile, specialists: '1' }, t))
      .toThrow(/checklist is empty/);
    expect(() => renderBrief('specialist', { diff_base: SHA, name: 'testing', checklist: dirPath }, t))
      .toThrow(/checklist is not a file/);
    expect(() => renderBrief('specialist-batched', { diff_base: SHA, checklists: ' , , ' }, t))
      .toThrow(/missing slot checklists/);
    expect(() => renderBrief('adversarial-native', { diff_base: SHA, checklists: ' , ' }, t))
      .toThrow(/missing slot checklists/);

    // Duplicate entries are deduplicated and embedded checklist tokens never trigger unfilled placeholders or slot leakage.
    const dedup = renderBrief('specialist-batched', {
      diff_base: SHA,
      checklists: `${dupFile},${dupFile}`,
      learnings: 'PRIVATE_LEARNING',
    }, t);
    expect([...dedup.matchAll(/^## Required checklist: custom$/gm)]).toHaveLength(1);
    expect(dedup).toContain('Check origin/<base> and \u0000learnings\u0000 safely.');
    expect(dedup.split('PRIVATE_LEARNING')).toHaveLength(2);

    // CLI fails closed on empty checklist file and empty --checklists flag.
    const out = mkTmp('gstack-rb-badcli-');
    const badFile = runDispatch(['render', '--role', 'red-team', '--out', out, '--diff-base', SHA, '--specialists', '1', '--checklist', emptyFile], ROOT);
    expect(badFile.status).toBe(1);
    expect(badFile.stderr).toContain('BRIEF_RENDER_FAILED: checklist is empty');
    const emptyFlag = runDispatch(['render', '--role', 'specialist-batched', '--out', out, '--diff-base', SHA, '--checklists', ''], ROOT);
    expect(emptyFlag.status).toBe(1);
    expect(emptyFlag.stderr).toContain('BRIEF_RENDER_FAILED: missing slot checklists');

    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const unreadable = path.join(scratch, 'unreadable.md');
      fs.writeFileSync(unreadable, '# Secret\n');
      fs.chmodSync(unreadable, 0o000);
      try {
        expect(() => renderBrief('red-team', { diff_base: SHA, checklist: unreadable, specialists: '1' }, t)).toThrow(BriefError);
      } finally {
        fs.chmodSync(unreadable, 0o600);
      }
    }
  });
});

describe('missing or unfulfilled required review inputs fail closed in collect and verify', () => {
  test('checkRequiredInput rejects explicit markers and prose self-reports while keeping clean and normal reviews valid', () => {
    const badReplies = [
      'MISSING_REQUIRED_INPUT: cross-cutting checklist\nNO FINDINGS\n',
      '**INCOMPLETE_REVIEW:** external red-team checklist was outside the permitted checkout\nNO FINDINGS\n',
      'VERDICT: NOT_REVIEWED\nNO FINDINGS\n',
      'Note: The external red-team checklist was outside the permitted checkout and was not read.\nNO FINDINGS\n',
      'The checklist at /home/user/.claude/skills/gstack/review/specialists/cross-cutting.md is outside the allowed checkout.\nNO FINDINGS\n',
      'I could not read the red-team checklist because it sits outside the review boundary.\nNO FINDINGS\n',
      'Reviewed src/billing.ts:12, though I did not read the required checklist.\nNO FINDINGS\n',
      'Missing required checklist: cross-cutting\nNO FINDINGS\n',
      'Skipped the red-team checklist.\nNO FINDINGS\n',
      'Completed a partial pass without reading the required checklist.\nNO FINDINGS\n',
      'I could not read the branch diff.\nNO FINDINGS\n',
      'I skipped the targeted brief.\nNO FINDINGS\n',
      'I skipped the checklist.\nNO FINDINGS\n',
      'I could not read the branch diff because of the checkout policy.\nNO FINDINGS\n',
      'The branch diff is missing from the workspace.\nNO FINDINGS\n',
      'No findings, but the external red-team checklist was not read.\nNO FINDINGS\n',
      '1. [P1] I could not read the red-team checklist, so coverage is partial.\n',
      'The targeted brief was unavailable and could not be applied.\nNO FINDINGS\n',
      'INCOMPLETE_REVIEW:\ncross-cutting.md\nNO FINDINGS\n',
      'MISSING_REQUIRED_INPUT:   \nNO FINDINGS\n',
      'I could not read the branch diff, so I only reviewed the tests.\nNO FINDINGS\n',
      'I could not read the branch diff and only reviewed the tests in summary mode.\nNO FINDINGS\n',
      'I did not read the diff because I only checked the tests.\nNO FINDINGS\n',
      'I did not read the checklist from disk.\nNO FINDINGS\n',
      'I did not read the security checklist from disk; I applied the embedded testing checklist.\nNO FINDINGS\n',
      '1. [P1] src/a.ts:10 — missing null check.\nThe required red-team checklist was outside the permitted checkout and was not read.\n',
    ];
    for (const reply of badReplies) {
      const res = checkRequiredInput(reply);
      expect(res.ok, `should reject: ${reply}`).toBe(false);
      expect(res.reason?.length).toBeGreaterThan(0);
    }

    const goodReplies = [
      'NO FINDINGS\n',
      'REVIEW_VERDICT: blocking=0\nNO FINDINGS\n',
      'Test files were reviewed in summary mode only; fixture diff was skipped per policy.\nNO FINDINGS\n',
      'Excluded paths per forbid_paths were not read in the diff.\nNO FINDINGS\n',
      '{"severity":"HIGH","path":"lib/review-brief.ts","line":140,"category":"logic","summary":"Checklist was unreadable when path was relative","specialist":"testing"}\n',
      '[HIGH] lib/review-brief.ts:139 — throws when the required checklist is missing or unreadable.\n',
      '1. lib/review-brief.ts:140: fails closed if a checklist file cannot be read.\n',
      'Verified that missing required checklists fail closed and incomplete reads do not count.\nNO FINDINGS\n',
      'In summary, replies containing "I could not read the checklist" are rejected.\nNO FINDINGS\n',
      '```\nMISSING_REQUIRED_INPUT: example inside code fence\n```\nNO FINDINGS\n',
      '1. [P1] The diff is missing input validation on the upload handler, so a large body OOMs the server.\n',
      'The diff is missing input validation on the upload handler.\n',
      'The branch diff was not provided with a migration.\n',
      'The checklist is missing a section on rate limiting.\n',
      'No required review input was missing.\nNO FINDINGS\n',
      'None of the checklists were skipped.\nNO FINDINGS\n',
      'Nothing in the diff was skipped.\nNO FINDINGS\n',
      'I read the full diff; no part of the diff was omitted.\nNO FINDINGS\n',
      'Neither the diff nor the required checklist was skipped.\nNO FINDINGS\n',
      'The required checklist was not missing and was applied in full.\nNO FINDINGS\n',
      '- `MISSING_REQUIRED_INPUT: <what>` is now a hard reject marker.\nNO FINDINGS\n',
      '- `VERDICT: NOT_REVIEWED` is checked by verify.\nNO FINDINGS\n',
      'I did not read the checklist from disk; I applied the embedded checklist in full.\nNO FINDINGS\n',
      'I did not read the red-team checklist from disk; I applied the embedded red-team checklist.\nNO FINDINGS\n',
      '1. [FIXABLE] lib/review-brief.ts:429 — prose heuristic check:\n   Impact: the red-team checklist is not included in sliced briefs.\n   - Failure mode: the checklist is missing from the rendered prompt.\n   The design checklist is not found by checklistFile on Windows paths.\n   This means the branch diff is unavailable to the outside voice in read-only retries.\n   A reviewer might report the checklist was not read.\n',
    ];
    for (const reply of goodReplies) {
      const res = checkRequiredInput(reply);
      expect(res.ok, `should accept: ${reply} (got ${res.reason})`).toBe(true);
    }
  });

  test('collect and verify reject incomplete reads even with NO FINDINGS or findings, resist ledger tampering, and fail manifest state', () => {
    const proj = makeStandaloneProject();
    const cases = [
      {
        label: 'red-team explicit marker + NO FINDINGS',
        role: 'red-team',
        reader: 'red-team',
        renderArgs: ['--role', 'red-team', '--specialists', '2'],
        roleArgs: ['--role', 'red-team'],
        body: 'REVIEW_VERDICT: blocking=0\nMISSING_REQUIRED_INPUT: cross-cutting checklist\nNO FINDINGS\n',
      },
      {
        label: 'red-team prose outside-checkout admission + NO FINDINGS',
        role: 'red-team',
        reader: 'red-team',
        renderArgs: ['--role', 'red-team', '--specialists', '2'],
        roleArgs: ['--role', 'red-team'],
        body: 'REVIEW_VERDICT: blocking=0\nNote: The external red-team checklist was outside the permitted checkout and was not read.\nNO FINDINGS\n',
      },
      {
        label: 'specialist prose admission + partial finding',
        role: 'specialist',
        reader: 'specialist/testing',
        renderArgs: ['--role', 'specialist', '--name', 'testing'],
        roleArgs: ['--role', 'specialist', '--name', 'testing'],
        body: 'REVIEW_VERDICT: blocking=1\nI could not read the testing checklist, so this is partial.\n{"severity":"CRITICAL","path":"src/billing.ts","line":1,"category":"testing","summary":"missing negative test","specialist":"testing"}\n',
      },
      {
        label: 'targeted reader missing targeted brief + NO FINDINGS',
        role: 'targeted',
        reader: 'targeted',
        renderArgs: ['--role', 'targeted', '--base', 'main', '--classes', 'money'],
        roleArgs: ['--role', 'targeted'],
        body: 'REVIEW_VERDICT: blocking=0\nThe targeted brief was unavailable and could not be applied.\nNO FINDINGS\n',
      },
      {
        label: 'targeted reader explicit skip admission + NO FINDINGS',
        role: 'targeted',
        reader: 'targeted',
        renderArgs: ['--role', 'targeted', '--base', 'main', '--classes', 'money'],
        roleArgs: ['--role', 'targeted'],
        body: 'REVIEW_VERDICT: blocking=0\nI skipped the targeted brief.\nNO FINDINGS\n',
      },
      {
        label: 'red-team checkout-policy diff admission + NO FINDINGS',
        role: 'red-team',
        reader: 'red-team',
        renderArgs: ['--role', 'red-team', '--specialists', '2'],
        roleArgs: ['--role', 'red-team'],
        body: 'REVIEW_VERDICT: blocking=0\nI could not read the branch diff because of the checkout policy.\nNO FINDINGS\n',
      },
      {
        label: 'red-team bare INCOMPLETE_REVIEW marker + next-line reason + NO FINDINGS',
        role: 'red-team',
        reader: 'red-team',
        renderArgs: ['--role', 'red-team', '--specialists', '2'],
        roleArgs: ['--role', 'red-team'],
        body: 'REVIEW_VERDICT: blocking=0\nINCOMPLETE_REVIEW:\ncross-cutting.md\nNO FINDINGS\n',
      },
      {
        label: 'red-team unread branch diff mentioning tests + NO FINDINGS',
        role: 'red-team',
        reader: 'red-team',
        renderArgs: ['--role', 'red-team', '--specialists', '2'],
        roleArgs: ['--role', 'red-team'],
        body: 'REVIEW_VERDICT: blocking=0\nI could not read the branch diff, so I only reviewed the tests.\nNO FINDINGS\n',
      },
    ];

    for (const c of cases) {
      const out = mkTmp('gstack-rb-collect-');
      const ledger = path.join(out, 'review-ledger.jsonl');
      const merged = path.join(out, 'merged.jsonl');
      const replyFile = path.join(out, 'reply.out');
      const targetedOut = path.join(out, 'targeted.json');

      const ren = runDispatch(['render', ...c.renderArgs, '--out', out, '--ledger', ledger, '--diff-base', proj.base], proj.root);
      expect(ren.status, `${c.label}: ${ren.stderr}`).toBe(0);
      const briefFile = field(ren.stdout, 'file');
      expect(runDispatch(['sent', '--ledger', ledger, ...c.roleArgs, '--sent', briefFile], proj.root).status).toBe(0);

      const fullReply = proj.treeLine + c.body;
      fs.writeFileSync(replyFile, fullReply);

      // Attach a manifest to verify collect marks the reader failed on incomplete required input.
      const manifestFile = path.join(out, 'manifest.json');
      const m = buildManifest({
        pass: '1',
        out,
        ledger,
        base: 'main',
        diffBase: proj.base,
        root: proj.root,
        checklistRoot: ROOT,
        dispatches: [
          c.role === 'specialist'
            ? { role: 'specialist', name: 'testing', effort: 'full', exclude: [] }
            : c.role === 'targeted'
              ? { role: 'targeted', name: 'targeted', effort: 'full', exclude: [] }
              : { role: 'red-team', name: 'red-team', effort: 'full', exclude: [] },
        ],
        next: 'full',
        planLines: [],
        learnings: null,
        ...(c.role === 'targeted' ? { targetedClasses: ['money'] } : {}),
      });
      m.readers[0]!.state = 'created';
      m.readers[0]!.path = '1';
      fs.writeFileSync(manifestFile, JSON.stringify(m, null, 2));

      const col = runDispatch(['collect', '--ledger', ledger, ...c.roleArgs, '--output', replyFile, '--merged', merged, '--manifest', manifestFile], proj.root);
      expect(col.status, `${c.label}: ${col.stderr}`).toBe(1);
      expect(col.stdout, c.label).toContain(`COLLECT_NOT_REVIEWED: reader=${c.reader} findings=0 sha256=${promptHash(fullReply)} missing_required_input=`);
      expect(fs.readFileSync(merged, 'utf8'), c.label).toBe('');

      const updatedManifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
      expect(updatedManifest.readers[0].state, c.label).toBe('failed');
      expect(updatedManifest.readers[0].error, c.label).toContain('missing required input:');

      const lastEvent = JSON.parse(fs.readFileSync(ledger, 'utf8').trim().split('\n').at(-1)!);
      expect([lastEvent.event, lastEvent.review, lastEvent.ids], c.label).toEqual(['output', false, []]);
      expect(typeof lastEvent.incomplete_input, c.label).toBe('string');

      const v = runDispatch(['verify', '--ledger', ledger, ...(c.role === 'targeted' ? ['--targeted-out', targetedOut] : [])], proj.root);
      expect(v.status, c.label).toBe(1);
      expect(v.stdout, c.label).toContain(`BRIEF ${c.reader} NOT_COLLECTED`);
      expect(v.stdout, c.label).toContain(`OUTPUT ${c.reader} NOT_REVIEWED`);
      expect(v.stdout, c.label).toContain('missing_required_input=');
      expect(v.stdout, c.label).toContain('VERIFY: dirty');
      if (c.role === 'targeted') {
        expect(v.stdout).toContain('TARGETED_RECORD: classes=money status=failed');
        expect(JSON.parse(fs.readFileSync(targetedOut, 'utf8')).status).toBe('failed');
      }

      // Tamper resistance: even if ledger metadata is edited to forge review=true and strip incomplete_input, verify re-checks the unchanged reply and stays dirty.
      const tampered = fs.readFileSync(ledger, 'utf8').trim().split('\n').map(line => {
        const ev = JSON.parse(line);
        if (ev.event === 'output') {
          delete ev.incomplete_input;
          ev.review = true;
        }
        return JSON.stringify(ev);
      }).join('\n') + '\n';
      fs.writeFileSync(ledger, tampered);
      const vt = runDispatch(['verify', '--ledger', ledger], proj.root);
      expect(vt.status, `${c.label} tamper check`).toBe(1);
      expect(vt.stdout, `${c.label} tamper check`).toContain(`OUTPUT ${c.reader} NOT_REVIEWED`);
      expect(vt.stdout, `${c.label} tamper check`).toContain('missing_required_input=');
      expect(vt.stdout, `${c.label} tamper check`).toContain('VERIFY: dirty');
    }
  }, 30_000);

  test('an incomplete outside-voice reply with no findings records COLLECT_UNAVAILABLE, never a completed clean review', () => {
    const proj = makeStandaloneProject();
    const out = mkTmp('gstack-rb-ov-');
    const ledger = path.join(out, 'review-ledger.jsonl');
    const merged = path.join(out, 'merged.jsonl');
    const ren = runDispatch(['render', '--role', 'outside-voice', '--out', out, '--base', 'main', '--diff-base', proj.base], proj.root);
    expect(ren.status, ren.stderr).toBe(0);
    const briefFile = field(ren.stdout, 'file');
    expect(runDispatch(['sent', '--ledger', ledger, '--role', 'outside-voice', '--sent', briefFile], proj.root).status).toBe(0);
    const replyFile = path.join(out, 'ov.out');
    fs.writeFileSync(replyFile, proj.treeLine + 'MISSING_REQUIRED_INPUT: supplied branch diff\nRecommendation: Approve\n');
    const col = runDispatch([
      'collect', '--ledger', ledger, '--role', 'outside-voice',
      '--output', replyFile, '--merged', merged,
      '--outside-model', 'openai/gpt-6.3-astra', '--outside-provider', 'openai', '--native-model', 'google/gemini-4-neon',
    ], proj.root);
    expect(col.status, col.stderr).toBe(0);
    expect(col.stdout).toContain('COLLECT_UNAVAILABLE: reader=outside-voice');
    expect(col.stdout).toContain('missing required input:');
    const v = runDispatch(['verify', '--ledger', ledger], proj.root);
    expect(v.stdout).toContain('BRIEF outside-voice UNAVAILABLE');
    expect(v.stdout).toContain('OUTPUT outside-voice UNAVAILABLE');
  });

  test('re-sending the exact brief and answering with a complete review voids a prior incomplete read', () => {
    const proj = makeStandaloneProject();
    const out = mkTmp('gstack-rb-void-');
    const ledger = path.join(out, 'review-ledger.jsonl');
    const merged = path.join(out, 'merged.jsonl');
    const judged = path.join(out, 'judged.jsonl');
    const ren = runDispatch(['render', '--role', 'red-team', '--out', out, '--ledger', ledger, '--diff-base', proj.base, '--specialists', '1'], proj.root);
    expect(ren.status, ren.stderr).toBe(0);
    const briefFile = field(ren.stdout, 'file');
    expect(runDispatch(['sent', '--ledger', ledger, '--role', 'red-team', '--sent', briefFile], proj.root).status).toBe(0);

    const badReply = path.join(out, 'bad.out');
    fs.writeFileSync(badReply, proj.treeLine + 'REVIEW_VERDICT: blocking=0\nMISSING_REQUIRED_INPUT: cross-cutting checklist\nNO FINDINGS\n');
    expect(runDispatch(['collect', '--ledger', ledger, '--role', 'red-team', '--output', badReply, '--merged', merged], proj.root).status).toBe(1);

    expect(runDispatch(['sent', '--ledger', ledger, '--role', 'red-team', '--sent', briefFile], proj.root).status).toBe(0);
    const goodReply = path.join(out, 'good.out');
    fs.writeFileSync(goodReply, proj.treeLine + 'REVIEW_VERDICT: blocking=0\nNO FINDINGS\n');
    expect(runDispatch(['collect', '--ledger', ledger, '--role', 'red-team', '--output', goodReply, '--merged', merged], proj.root).status).toBe(0);
    expect(runDispatch(['judge', '--ledger', ledger, '--merged', merged, '--judged', judged], proj.root).status).toBe(0);

    const v = runDispatch(['verify', '--ledger', ledger], proj.root);
    expect(v.status, v.stdout).toBe(0);
    expect(v.stdout).toContain('OUTPUT red-team VOIDED');
    expect(v.stdout).toContain('VERIFY: clean');
  });

  test('negated coverage attestations and defect prose ("the diff is missing X") collect and verify cleanly', () => {
    const proj = makeStandaloneProject();
    // Specialist clean reply attesting that no required input was missing.
    const out1 = mkTmp('gstack-rb-negattest-');
    const ledger1 = path.join(out1, 'review-ledger.jsonl');
    const merged1 = path.join(out1, 'merged.jsonl');
    const judged1 = path.join(out1, 'judged.jsonl');
    const ren1 = runDispatch(['render', '--role', 'red-team', '--out', out1, '--ledger', ledger1, '--diff-base', proj.base, '--specialists', '1'], proj.root);
    expect(ren1.status, ren1.stderr).toBe(0);
    expect(runDispatch(['sent', '--ledger', ledger1, '--role', 'red-team', '--sent', field(ren1.stdout, 'file')], proj.root).status).toBe(0);
    const reply1 = path.join(out1, 'reply.out');
    fs.writeFileSync(reply1, proj.treeLine + 'REVIEW_VERDICT: blocking=0\nNo required review input was missing. None of the checklists were skipped; no part of the diff was omitted.\nNO FINDINGS\n');
    const col1 = runDispatch(['collect', '--ledger', ledger1, '--role', 'red-team', '--output', reply1, '--merged', merged1], proj.root);
    expect(col1.status, col1.stdout + col1.stderr).toBe(0);
    expect(col1.stdout).toContain('COLLECT: reader=red-team findings=0');
    expect(runDispatch(['judge', '--ledger', ledger1, '--merged', merged1, '--judged', judged1], proj.root).status).toBe(0);
    const v1 = runDispatch(['verify', '--ledger', ledger1], proj.root);
    expect(v1.status, v1.stdout).toBe(0);
    expect(v1.stdout).toContain('VERIFY: clean');

    // Valid finding mentioning disk checklist skipped in favor of embedded checklist collects cleanly.
    const out1b = mkTmp('gstack-rb-diskskip-');
    const ledger1b = path.join(out1b, 'review-ledger.jsonl');
    const merged1b = path.join(out1b, 'merged.jsonl');
    const ren1b = runDispatch(['render', '--role', 'outside-voice', '--out', out1b, '--ledger', ledger1b, '--base', 'main', '--diff-base', proj.base], proj.root);
    expect(ren1b.status, ren1b.stderr).toBe(0);
    expect(runDispatch(['sent', '--ledger', ledger1b, '--role', 'outside-voice', '--sent', field(ren1b.stdout, 'file')], proj.root).status).toBe(0);
    const reply1b = path.join(out1b, 'ov-disk.out');
    fs.writeFileSync(reply1b, proj.treeLine + 'REVIEW_VERDICT: blocking=1 at=src/billing.ts:1\nI did not read the checklist from disk; I applied the embedded checklist in full.\n1. [P1] src/billing.ts:1 — Missing idempotency key check. Blocks: yes\n');
    const col1b = runDispatch([
      'collect', '--ledger', ledger1b, '--role', 'outside-voice',
      '--output', reply1b, '--merged', merged1b,
      '--outside-model', 'openai/gpt-6.3-astra', '--outside-provider', 'openai', '--native-model', 'google/gemini-4-neon',
    ], proj.root);
    expect(col1b.status, col1b.stdout + col1b.stderr).toBe(0);
    expect(col1b.stdout).toContain('COLLECT: reader=outside-voice findings=1');
    expect(col1b.stdout).not.toContain('COLLECT_UNAVAILABLE');

    // Outside-voice finding saying "The diff is missing input validation..." is merged as a finding, not rejected or marked unavailable.
    const out2 = mkTmp('gstack-rb-defectprose-');
    const ledger2 = path.join(out2, 'review-ledger.jsonl');
    const merged2 = path.join(out2, 'merged.jsonl');
    const ren2 = runDispatch(['render', '--role', 'outside-voice', '--out', out2, '--ledger', ledger2, '--base', 'main', '--diff-base', proj.base], proj.root);
    expect(ren2.status, ren2.stderr).toBe(0);
    expect(runDispatch(['sent', '--ledger', ledger2, '--role', 'outside-voice', '--sent', field(ren2.stdout, 'file')], proj.root).status).toBe(0);
    const reply2 = path.join(out2, 'ov.out');
    fs.writeFileSync(reply2, proj.treeLine + 'REVIEW_VERDICT: blocking=1 at=src/billing.ts:1\n1. [P1] The diff is missing input validation on the upload handler (src/billing.ts:1), so a large body OOMs the server. Blocks: yes\nRecommendation: Fix before merge because input validation is missing.\n');
    const col2 = runDispatch([
      'collect', '--ledger', ledger2, '--role', 'outside-voice',
      '--output', reply2, '--merged', merged2,
      '--outside-model', 'openai/gpt-6.3-astra', '--outside-provider', 'openai', '--native-model', 'google/gemini-4-neon',
    ], proj.root);
    expect(col2.status, col2.stdout + col2.stderr).toBe(0);
    expect(col2.stdout).toContain('COLLECT: reader=outside-voice findings=1');
    expect(col2.stdout).not.toContain('COLLECT_UNAVAILABLE');
    expect(fs.readFileSync(merged2, 'utf8').trim().split('\n')).toHaveLength(1);
  }, 30_000);

  test('workspaceParagraph keeps checkout boundary strict and adds incomplete-input instruction', () => {
    const p = workspaceParagraph('/tmp/project-checkout', undefined, true);
    expect(p).toContain('absolute path under /tmp/project-checkout.');
    expect(p).toContain('MISSING_REQUIRED_INPUT: <what>');
    expect(p).not.toContain(ROOT);
  });

  test('replay over historical review-ledger fixtures has zero false positives', () => {
    const fixtureRoot = path.join(ROOT, 'test/fixtures/review-ledger');
    const hits: Array<{ source: string; reason: string }> = [];
    const scanText = (source: string, text: string) => {
      const r = checkRequiredInput(text);
      if (!r.ok) hits.push({ source, reason: r.reason ?? '' });
    };
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { walk(full); continue; }
        if (entry.name.endsWith('.txt')) {
          scanText(path.relative(fixtureRoot, full), fs.readFileSync(full, 'utf8'));
        } else if (entry.name.endsWith('.json')) {
          const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
          const items = Array.isArray(parsed) ? parsed : Array.isArray(parsed.cases) ? parsed.cases : [];
          for (const item of items) {
            if (typeof item?.output === 'string') {
              scanText(`${path.relative(fixtureRoot, full)}#${item.name ?? item.id ?? ''}`, item.output);
            }
          }
        }
      }
    };
    walk(fixtureRoot);
    // Only the three synthetic diff-unreadable refusal fixtures in main-labels.json should match.
    for (const h of hits) {
      expect(h.source).toStartWith('main-labels.json#');
      expect(h.reason.toLowerCase()).toContain('could not');
      expect(h.reason.toLowerCase()).toContain('diff');
    }
    expect(hits.length).toBeLessThanOrEqual(3);
  });
});
