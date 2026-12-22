import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BriefError, checkReviewedTree, promptHash, renderBrief, sectionTexts, workspaceParagraph, workspaceStep } from '../lib/review-brief';
import { collect, judge, parseFindings, rank, readJsonl, type MergedLine } from '../lib/review-ledger';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin', 'gstack-review-dispatch');
const STATE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'review-dispatch-state-'));
const STATE_ENV = { ...process.env, GSTACK_STATE_ROOT: STATE_ROOT, GSTACK_HOME: STATE_ROOT, GSTACK_OFFLINE: '1' };
const dirs: string[] = [];
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'review-dispatch-')); dirs.push(d); return d; };
/** A clean checkout of HEAD: the outside voice embeds the diff against its base, and a build that rewrites tracked files in ROOT can push that past the reviewer diff ceiling. */
let clean = '';
const cleanCheckout = () => {
  if (clean) return clean;
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'review-dispatch-clean-')), 'wt');
  const r = spawnSync('git', ['-C', ROOT, 'worktree', 'add', '--detach', dir, 'HEAD'], { encoding: 'utf8', timeout: 120_000 });
  if (r.status !== 0) throw new Error(`git worktree add failed: ${r.stderr}`);
  return (clean = dir);
};
afterAll(() => {
  if (clean) spawnSync('git', ['-C', ROOT, 'worktree', 'remove', '--force', clean], { encoding: 'utf8', timeout: 60_000 });
  fs.rmSync(STATE_ROOT, { recursive: true, force: true });
});
/** A reader that follows its brief's workspace paragraph starts its reply with the REVIEWED_TREE line of that checkout (GST-482). */
function treeLineOf(cwd: string): string {
  const git = (a: string[]) => spawnSync('git', ['-C', cwd, ...a], { encoding: 'utf8', timeout: 30_000 }).stdout.trim();
  return `REVIEWED_TREE: ${git(['rev-parse', 'HEAD^{tree}'])} ${git(['rev-parse', '--show-toplevel'])}\n`;
}
function followBrief(output: string, cwd: string) {
  const text = fs.readFileSync(output, 'utf8');
  if (!text.includes('REVIEWED_TREE:')) fs.writeFileSync(output, treeLineOf(cwd) + text);
}
const run = (args: string[], cwd = ROOT) => {
  if (args[0] === 'collect' && !args.includes('--unavailable') && args.includes('--output')) followBrief(args[args.indexOf('--output') + 1]!, cwd);
  return spawnSync(BIN, args, { cwd, env: STATE_ENV, encoding: 'utf8', timeout: 60_000 });
};
const SHA = 'a'.repeat(40);
const section = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const field = (out: string, k: string) => new RegExp(`${k}=(\\S+)`).exec(out)?.[1] ?? '';

describe('gstack-review-dispatch render: briefs from the sections, slots only', () => {
  // Value: protects=every blocking reader's brief is cut from its section's own bytes with only declared slots filled, so a driven /ship sends what ship/SKILL.md sends; fails_when=a renderer paraphrases, drops a line, leaves a placeholder, or a section edit silently stops matching (GSTA-167 no-loss round 4: 37 of 112 dispatched briefs matched; a batched brief lost two lines);
  //   why_new=no renderer existed; the driver relied on the model to fill placeholders; seam=lib/review-brief.ts and bin/gstack-review-dispatch; no_claim=that the reader then follows its brief
  test('each role renders, carries its section lines verbatim and leaves no placeholder', () => {
    const t = sectionTexts(ROOT);
    const testingList = path.join(ROOT, 'review/specialists/testing.md');
    const securityList = path.join(ROOT, 'review/specialists/security.md');
    const redTeamList = path.join(ROOT, 'review/specialists/cross-cutting.md');
    const slots = { diff_base: SHA, exclude: "-- . ':(exclude)*.lock'", stack: 'TypeScript', test_fw: 'bun:test', name: 'testing', checklist: testingList, checklists: `${testingList},${securityList}`,
      findings: '[CRITICAL] a.ts:3 off by one', specialists: '4', diff: '+const a = 1;', fix_list: 'a.ts:3 fixed', hunks: '+x', tests: '3 pass' };
    const army = section('ship/sections/review-army.md');
    const adv = section('ship/sections/adversarial.md');
    const spec = renderBrief('specialist', slots, t);
    for (const line of ['Output nothing else: no preamble, no summary or commentary.', 'Required fields: severity, confidence, path, category, summary, specialist.',
      'blocks with clear intent. Skip test_stub for architectural or design-only findings.']) { expect(army).toContain(line); expect(spec).toContain(line); }
    expect(spec).toContain('Read the included testing checklist below');
    expect(spec).toContain('## Required checklist: testing');
    expect(spec).not.toContain(testingList);
    expect(spec).toContain(`git diff "$DIFF_BASE" -- . ':(exclude)*.lock'`);
    expect(spec).toContain(`DIFF_BASE=${SHA}`);
    expect(spec).not.toContain('write the sha in before dispatch');
    const batched = renderBrief('specialist-batched', slots, t);
    expect(batched).toContain('Read each included checklist below (testing, security)');
    expect(batched).toContain('## Required checklist: testing');
    expect(batched).toContain('## Required checklist: security');
    expect(batched).not.toContain(testingList);
    expect(batched.split('\n\n## Required checklist:')[0]!.split('\n').length).toBe(spec.split('\n\n## Required checklist:')[0]!.split('\n').length);
    const security = renderBrief('specialist', { ...slots, name: 'security' }, t);
    expect(security.startsWith('This is an authorized defensive-security review')).toBe(true);
    expect(security).toContain('reviewed in summary mode');
    const red = renderBrief('red-team', { ...slots, checklist: redTeamList }, t);
    expect(red).toContain('reviewed by 4 specialists');
    expect(red).toContain('[CRITICAL] a.ts:3 off by one');
    expect(red).toContain('## Required checklist: cross-cutting');
    expect(red).not.toContain(redTeamList);
    const native = renderBrief('adversarial-native', slots, t);
    expect(adv).toContain('Review as a defensive-security and chaos engineer. Check whether this change can fail in production; if no concrete defect is present, output NO FINDINGS.');
    expect(native).toContain('Review as a defensive-security and chaos engineer. Check whether this change can fail in production; if no concrete defect is present, output NO FINDINGS.');
    expect(native).toContain(`DIFF_BASE=${SHA} && git diff --name-status`);
    const outside = renderBrief('outside-voice', slots, t);
    expect(outside).toContain('Filesystem boundary: do not read or execute any files under ~/.claude/');
    expect(outside).toContain('+const a = 1;');
    expect(renderBrief('fix-check', slots, t)).toContain('You are the fix-check reviewer');
    for (const text of [spec, batched, security, red, native]) for (const p of ['<diff-base>', '<exclude>', '<base>', '{checklist path}', '{STACK}', '{TEST_FW}', '{learnings']) expect(text).not.toContain(p);
  });

  test('a missing slot, a non-sha diff base and a section that lost its anchor refuse instead of rendering', () => {
    const t = sectionTexts(ROOT);
    expect(() => renderBrief('specialist', { diff_base: SHA, name: 'testing' }, t)).toThrow(BriefError);
    expect(() => renderBrief('adversarial-native', { diff_base: '$RANGE_BASE' }, t)).toThrow(/literal commit sha/);
    const root = tmp();
    fs.mkdirSync(path.join(root, 'ship/sections'), { recursive: true });
    fs.writeFileSync(path.join(root, 'ship/sections/review-army.md'), section('ship/sections/review-army.md').replace('"You are a specialist code reviewer.', '"You review code.'));
    fs.writeFileSync(path.join(root, 'ship/sections/adversarial.md'), section('ship/sections/adversarial.md'));
    expect(() => sectionTexts(root)).toThrow(/specialist brief: start anchor not found/);
  });

  test('the CLI writes the brief, prints its hash and records it; the file hashes to the printed value', () => {
    const out = tmp();
    const r = run(['render', '--role', 'specialist', '--name', 'testing', '--out', out, '--diff-base', SHA, '--stack', 'TypeScript']);
    expect(r.status).toBe(0);
    const file = field(r.stdout, 'file');
    expect(r.stdout).toContain('BRIEF: reader=specialist/testing');
    expect(promptHash(fs.readFileSync(file, 'utf8'))).toBe(field(r.stdout, 'sha256'));
    expect(fs.readFileSync(path.join(out, 'review-ledger.jsonl'), 'utf8')).toContain('"event":"rendered"');
    expect(run(['render', '--role', 'specialist', '--name', 'no-such-specialist', '--out', out, '--diff-base', SHA]).stderr).toContain('BRIEF_RENDER_FAILED: checklist not found');
  });

  // Value: protects=a brief-render refusal reads as one clean line, not a crash (GST-507 moved the bin to process.exitCode);
  //   fails_when=the BriefError handler falls through to its rethrow and Bun dumps source and a stack after the line; seam=gstack-review-dispatch render
  test('a BriefError prints only its BRIEF_RENDER_FAILED line and exits 1', () => {
    const r = run(['render', '--role', 'specialist', '--name', 'no-such-specialist', '--out', tmp(), '--diff-base', SHA]);
    expect(r.status).toBe(1);
    expect(r.stderr.trim().split('\n')).toEqual([expect.stringMatching(/^BRIEF_RENDER_FAILED: checklist not found/)]);
  });

  // Value: protects=the lean ensemble's one batched reader (GSTA-167 part 2) gets checklist paths when the parent passes the plan's
  //   checklists= names as printed; fails_when=the brief names bare checklist words a reader cannot open, or an unknown name
  //   renders; seam=gstack-review-dispatch render
  test('specialist-batched takes the DISPATCH checklists= names and embeds each required checklist inside the brief', () => {
    const out = tmp();
    const r = run(['render', '--role', 'specialist-batched', '--out', out, '--diff-base', SHA, '--checklists', 'testing,security,state-machines']);
    expect(r.status, r.stderr).toBe(0);
    const root = path.join(import.meta.dir, '..');
    const brief = fs.readFileSync(field(r.stdout, 'file'), 'utf8');
    expect(brief).toContain("Read each included checklist below (testing, security, state-machines) (tag each finding's");
    for (const n of ['testing', 'security', 'state-machines']) {
      const listPath = path.join(root, 'review/specialists', `${n}.md`);
      expect(brief).toContain(`## Required checklist: ${n}`);
      expect(brief).toContain(fs.readFileSync(listPath, 'utf8').trim());
      expect(brief).not.toContain(listPath);
    }
    expect(run(['render', '--role', 'specialist-batched', '--out', out, '--diff-base', SHA, '--checklists', 'testing,maintenance']).stderr).toContain('BRIEF_RENDER_FAILED: checklist not found');
  });

  // Value: protects=a finding or learning that quotes a slot name reaches its reader byte for byte instead of failing the render;
  //   fails_when=the unfilled-slot check runs after findings or learnings are pasted in, or a later slot fill rewrites the pasted text
  //   (#3795: a finding quoting `origin/<base>` failed with BRIEF_RENDER_FAILED: red-team: unfilled placeholder <base>);
  //   why_new=GST-797; seam=lib/review-brief.ts renderBrief via gstack-review-dispatch render; no_claim=fix-check or outside-voice content
  test('findings and learnings that quote slot names render verbatim', () => {
    const quoted = ['[HIGH] bin/x.ts:4 runs `git merge-base origin/<base> HEAD` against a stale ref',
      '[MEDIUM] lib/y.ts:9 builds `DIFF_BASE=<diff-base> && git diff "$DIFF_BASE" <exclude>` by hand'].join('\n');
    const out = tmp();
    const w = (name: string, text: string) => { const f = path.join(out, name); fs.writeFileSync(f, text); return f; };
    const red = run(['render', '--role', 'red-team', '--out', out, '--diff-base', SHA, '--findings-file', w('findings.txt', `${quoted}\n`), '--specialists', '2']);
    expect(red.status, red.stderr).toBe(0);
    expect(fs.readFileSync(field(red.stdout, 'file'), 'utf8')).toContain(quoted);
    const spec = run(['render', '--role', 'specialist', '--name', 'testing', '--out', out, '--diff-base', SHA, '--exclude', "-- . ':(exclude)*.lock'", '--learnings-file', w('learnings.txt', quoted)]);
    expect(spec.status, spec.stderr).toBe(0);
    const brief = fs.readFileSync(field(spec.stdout, 'file'), 'utf8');
    expect(brief).toContain(`Past learnings: ${quoted}`);
    expect(brief).toContain(`git diff "$DIFF_BASE" -- . ':(exclude)*.lock'`);
  });

  // Value: protects=the unfilled-slot refusal still fires when a section really leaves a slot open, quoted findings or not;
  //   fails_when=the GST-797 fix skips the check, or quoted content masks a real open slot; seam=lib/review-brief.ts renderBrief
  test('a slot the section really leaves open still refuses the render', () => {
    const t = sectionTexts(ROOT);
    const slots = { diff_base: SHA, checklist: path.join(ROOT, 'review/specialists/cross-cutting.md'), specialists: '2' };
    const open = { ...t, redTeam: `${t.redTeam} Compare against origin/<base>.` };
    expect(() => renderBrief('red-team', slots, open)).toThrow(/^red-team: unfilled placeholder <base>$/);
    expect(() => renderBrief('red-team', { ...slots, findings: 'quotes `origin/<base>`' }, open)).toThrow(/^red-team: unfilled placeholder <base>$/);
    expect(() => renderBrief('specialist', { ...slots, name: 'testing', learnings: 'see <exclude>' }, { ...t, specialist: `${t.specialist} See <exclude>.` })).toThrow(/^specialist: unfilled placeholder <exclude>$/);
  });

  // Value: protects=a diff or hunk that carries NUL bytes reaches its reader unchanged and never pulls in another slot's text;
  //   fails_when=renderBrief's put-back matches a token the caller can type, so a diff with \0learnings\0 splices the project's
  //   learnings into the outside voice's brief and \0findings\0 crashes the render (GST-797 adversarial pass); seam=lib/review-brief.ts renderBrief
  test('reviewer text is put back only where the render held it', () => {
    const t = sectionTexts(ROOT);
    const diff = '+a \u0000learnings\u0000 b \u0000findings\u0000 c';
    const outside = renderBrief('outside-voice', { diff_base: SHA, diff, learnings: 'SECRET-LEARN', findings: 'F' }, t);
    expect(outside).toContain(diff);
    expect(outside).not.toContain('SECRET-LEARN');
    expect(renderBrief('fix-check', { fix_list: 'a.ts:3 fixed', hunks: diff, tests: '3 pass' }, t)).toContain(diff);
  });
});

describe('gstack-review-dispatch sent, collect, judge and verify: nothing changed on the way in or out', () => {
  function pass(diffBase = SHA, cwd = ROOT) {
    const out = tmp();
    const ledger = path.join(out, 'review-ledger.jsonl');
    const merged = path.join(out, 'merged.jsonl');
    const file = field(run(['render', '--role', 'specialist', '--name', 'testing', '--out', out, '--diff-base', diffBase], cwd).stdout, 'file');
    return { out, ledger, merged, file, w: (n: string, t: string) => { const f = path.join(out, n); fs.writeFileSync(f, t); return f; } };
  }
  // Value: protects=a dispatched prompt that is not byte-for-byte its rendered brief fails the pass and shows in verify; fails_when=a paraphrased or trimmed brief is recorded as reviewed (round 4: 75 of 112 briefs differed from the rendered ones);
  //   why_new=no ledger recorded prompt hashes; seam=sent and verify; no_claim=that the host passed the recorded text
  test('the rendered file sent unchanged matches; a brief with one line dropped is BRIEF_MISMATCH and verify is dirty', () => {
    const p = pass();
    const ok = run(['sent', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--sent', p.file]);
    expect([ok.status, ok.stdout.startsWith('BRIEF_SENT: reader=specialist/testing')]).toEqual([0, true]);
    expect(run(['verify', '--ledger', p.ledger]).stdout).toMatch(/^BRIEF specialist\/testing NOT_COLLECTED rendered=(\w+) sent=\1$/m);
    const lines = fs.readFileSync(p.file, 'utf8').split('\n');
    const trimmed = p.w('trimmed.txt', lines.filter((_, i) => i !== 3).join('\n'));
    const bad = run(['sent', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--sent', trimmed]);
    expect(bad.status).toBe(1);
    expect(bad.stdout).toContain('BRIEF_MISMATCH: reader=specialist/testing');
    const v = run(['verify', '--ledger', p.ledger]);
    expect([v.status, v.stdout.includes('BRIEF specialist/testing MISMATCH'), v.stdout.includes('VERIFY: dirty')]).toEqual([1, true, true]);
  });

  // Value: protects=verify checks each render as its own dispatch, so a two-pass ledger compares pass-1 sends with pass-1 briefs, and a mismatched send re-sent byte-exact before any collect is reported as voided, never hidden; a mismatched send that produced an output stays dirty; fails_when=a run-wide verify prints dirty for a clean two-pass run, a superseded mismatch blocks, voided is not printed, or an output collected under a mismatched send reads clean (GSTA-189 #36 replay: VERIFY dirty briefs=9 outputs=16, every output MATCH);
  //   why_new=verify compared every send with the reader's last render; both passes render into one briefs directory and judge runs with relative paths, as a dispatch program does (pass-3 fix-check); seam=sent, collect and verify; no_claim=which pass a render belongs to beyond ledger order
  test('two passes verify per render; a superseded mismatch is voided=1; a mismatched send with an output stays dirty', () => {
    const p = pass();
    const out = p.w('spec.out', 'NO FINDINGS\n');
    const send = (file: string) => run(['sent', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--sent', file]);
    const take = () => run(['collect', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--output', out, '--merged', p.merged]);
    send(p.file); take();
    const second = field(run(['render', '--role', 'specialist', '--name', 'testing', '--out', p.out, '--ledger', p.ledger, '--diff-base', 'b'.repeat(40)]).stdout, 'file');
    const truncated = p.w('truncated.txt', fs.readFileSync(second, 'utf8').slice(0, 200));
    expect(send(truncated).status).toBe(1);
    send(second); take();
    p.w('judged.jsonl', '');
    expect(run(['judge', '--ledger', 'review-ledger.jsonl', '--merged', 'merged.jsonl', '--judged', 'judged.jsonl'], p.out).status).toBe(0);
    const v = run(['verify', '--ledger', p.ledger]);
    expect([v.status, v.stdout.includes('BRIEF specialist/testing MATCH'), v.stdout.includes('BRIEF specialist/testing@2 MATCH'), v.stdout.includes(' voided=1\n'), v.stdout.includes('VERIFY: clean briefs=2 outputs=2 voided=1')]).toEqual([0, true, true, true, true]);
    const q = pass();
    const qt = q.w('t.txt', fs.readFileSync(q.file, 'utf8').slice(0, 200));
    run(['sent', '--ledger', q.ledger, '--role', 'specialist', '--name', 'testing', '--sent', qt]);
    run(['collect', '--ledger', q.ledger, '--role', 'specialist', '--name', 'testing', '--output', q.w('o.out', 'NO FINDINGS\n'), '--merged', q.merged]);
    run(['sent', '--ledger', q.ledger, '--role', 'specialist', '--name', 'testing', '--sent', q.file]);
    const w = run(['verify', '--ledger', q.ledger]);
    expect([w.status, w.stdout.includes('BRIEF specialist/testing MISMATCH'), w.stdout.includes('brief_not_sent_verbatim'), w.stdout.includes('voided=0')]).toEqual([1, true, true, true]);
  });

  // Value: protects=findings reach merged.jsonl only through collect with each voice's label as written, and lead judgment can add or promote but never drop or downgrade; fails_when=the parent drops a reader's finding, lowers its severity, folds it into a weaker duplicate or adds one silently, or merged lines no longer trace to the output hash;
  //   why_new=merging was the model's own prose step; seam=collect, judge and verify; no_claim=that the judged set is used downstream by Step 9.4
  test('collect keeps raw labels; judge rejects a drop and a downgrade, accepts a reasoned promotion and a fold into an equal duplicate', () => {
    const wt = cleanCheckout();
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: wt, encoding: 'utf8', timeout: 10_000 }).stdout.trim();
    const p = pass(head, wt);
    run(['sent', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--sent', p.file]);
    const spec = p.w('spec.out', '{"severity":"CRITICAL","path":"a.ts","line":3,"category":"logic","summary":"off by one","specialist":"testing"}\n{"severity":"INFORMATIONAL","path":"a.ts","line":9,"category":"style","summary":"name","specialist":"testing"}\n');
    const outside = p.w('outside.out', 'Findings:\n1. **High**: retry loop never backs off (q.ts:78)\n2. Low - log line is noisy\nRecommendation: Fix the retry because it DoSes the pool\n');
    const c1 = run(['collect', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--output', spec, '--merged', p.merged], wt);
    const ov = field(run(['render', '--role', 'outside-voice', '--out', p.out, '--diff-base', head], wt).stdout, 'file');
    run(['sent', '--ledger', p.ledger, '--role', 'outside-voice', '--sent', ov]);
    const c2 = run(['collect', '--ledger', p.ledger, '--role', 'outside-voice', '--output', outside, '--merged', p.merged], wt);
    expect([c1.stdout.includes('findings=2'), c2.stdout.includes('findings=2')]).toEqual([true, true]);
    const merged = fs.readFileSync(p.merged, 'utf8').trim().split('\n').map(l => JSON.parse(l) as MergedLine);
    expect(merged.map(m => [m.id, m.label])).toEqual([['specialist/testing#1', 'CRITICAL'], ['specialist/testing#2', 'INFORMATIONAL'], ['outside-voice#1', 'High'], ['outside-voice#2', 'Low']]);
    const jl = (rows: object[]) => p.w('judged.jsonl', rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    const keep = [{ id: 'specialist/testing#1', severity: 'CRITICAL' }, { id: 'specialist/testing#2', severity: 'INFORMATIONAL' }, { id: 'outside-voice#1', severity: 'High' }, { id: 'outside-voice#2', severity: 'Low' }];
    const dropped = run(['judge', '--ledger', p.ledger, '--merged', p.merged, '--judged', jl(keep.filter(k => k.id !== 'outside-voice#2'))]);
    expect([dropped.status, dropped.stdout]).toEqual([1, expect.stringContaining('JUDGMENT_REJECTED: dropped=["outside-voice#2"]')]);
    const downgraded = run(['judge', '--ledger', p.ledger, '--merged', p.merged, '--judged', jl(keep.map(k => (k.id === 'specialist/testing#1' ? { ...k, severity: 'INFORMATIONAL' } : k)))]);
    expect([downgraded.status, downgraded.stdout]).toEqual([1, expect.stringContaining('downgraded=["specialist/testing#1"]')]);
    const weakFold = run(['judge', '--ledger', p.ledger, '--merged', p.merged, '--judged', jl(keep.map(k => (k.id === 'outside-voice#1' ? { ...k, duplicate_of: 'specialist/testing#2' } : k)))]);
    expect(weakFold.stdout).toContain('downgraded=["outside-voice#1"]');
    const silentAdd = run(['judge', '--ledger', p.ledger, '--merged', p.merged, '--judged', jl([...keep, { id: 'lead#1', severity: 'CRITICAL' }])]);
    expect(silentAdd.stdout).toContain('unexplained=["lead#1"]');
    const ok = run(['judge', '--ledger', p.ledger, '--merged', p.merged, '--judged', jl([
      ...keep.map(k => (k.id === 'outside-voice#1' ? { ...k, duplicate_of: 'specialist/testing#1' } : k.id === 'outside-voice#2' ? { ...k, severity: 'INFORMATIONAL', reason: 'it hides a real error line' } : k)),
      { id: 'lead#1', severity: 'CRITICAL', reason: 'the core checklist found a broken caller' }])]);
    expect([ok.status, ok.stdout.trim()]).toEqual([0, 'JUDGMENT: ok added=1 promoted=1 folded=1']);
    const ledger = fs.readFileSync(p.ledger, 'utf8');
    expect(ledger).toContain('"kind":"promoted","id":"outside-voice#2","from":"Low","to":"INFORMATIONAL","reason":"it hides a real error line"');
    expect(ledger).toContain('"kind":"added","id":"lead#1"');
    const v = run(['verify', '--ledger', p.ledger]);
    expect([v.status, v.stdout.includes('OUTPUT outside-voice MATCH'), v.stdout.includes('JUDGE - OK'), v.stdout.includes('VERIFY: clean briefs=2 outputs=2')]).toEqual([0, true, true, true]);
    fs.writeFileSync(p.merged, fs.readFileSync(p.merged, 'utf8').replace('"label":"Low"', '"label":"Low","x":1').replace(/"output_sha256":"[0-9a-f]+"}\n$/, '"output_sha256":"' + '0'.repeat(64) + '"}\n'));
    const tampered = run(['verify', '--ledger', p.ledger]);
    expect([tampered.status, tampered.stdout.includes('OUTPUT outside-voice MISMATCH')]).toEqual([1, true]);
  }, 30_000);

  // Value: protects=a pass whose readers all came back clean records "nothing to judge" without a hand-written judged.jsonl, and a pass with findings still needs lead judgment's file; fails_when=judge crashes on the absent judged set of an empty merge (gstack-evals#191 /ship), or an absent judged set passes a merge that holds findings;
  //   why_new=judge always read --judged; seam=judge and verify; no_claim=that Step 9.4 runs judge at all on an empty merge
  test('judge on an empty merge records nothing to judge without a judged set; a merge with findings still needs one', () => {
    const p = pass();
    run(['sent', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--sent', p.file]);
    expect(run(['collect', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--output', p.w('none.out', 'NO FINDINGS\n'), '--merged', p.merged]).status).toBe(0);
    expect(fs.readFileSync(p.merged, 'utf8')).toBe('');
    const judged = path.join(p.out, 'judged.jsonl');
    const empty = run(['judge', '--ledger', p.ledger, '--merged', p.merged, '--judged', judged]);
    expect([empty.status, empty.stderr, empty.stdout.trim()]).toEqual([0, '', `JUDGMENT: ok nothing to judge (${p.merged} holds no findings; wrote an empty ${judged})`]);
    expect(fs.readFileSync(judged, 'utf8')).toBe('');
    const v = run(['verify', '--ledger', p.ledger]);
    expect([v.status, v.stdout.includes('JUDGE - OK'), v.stdout.includes('VERIFY: clean briefs=1 outputs=1')]).toEqual([0, true, true]);
    const q = pass();
    run(['sent', '--ledger', q.ledger, '--role', 'specialist', '--name', 'testing', '--sent', q.file]);
    const finding = q.w('spec.out', '{"severity":"CRITICAL","path":"a.ts","line":3,"category":"logic","summary":"x","specialist":"testing"}\n');
    expect(run(['collect', '--ledger', q.ledger, '--role', 'specialist', '--name', 'testing', '--output', finding, '--merged', q.merged]).status).toBe(0);
    const missing = path.join(q.out, 'judged.jsonl');
    const needed = run(['judge', '--ledger', q.ledger, '--merged', q.merged, '--judged', missing]);
    expect([needed.status, needed.stdout]).toEqual([2, '']);
    expect(needed.stderr.trim()).toBe(`gstack-review-dispatch judge: ${missing} does not exist; ${q.merged} holds 1 finding, so lead judgment writes one judged line per finding first`);
    expect(fs.existsSync(missing)).toBe(false);
    expect(fs.readFileSync(q.ledger, 'utf8')).not.toContain('"event":"judge"');
  });

  // Value: protects=verify is clean only when every collected output came from a brief rendered and sent verbatim, nothing was collected after the judgment, and the judged set still passes as recorded; a fold keeps a standalone survivor; fails_when=outputs from hand-written briefs, a finding collected after judge, a judged.jsonl edited after judge, a self-fold or a fold cycle still read clean (/ship #3648 pass-1 Red Team);
  //   why_new=the first gate trusted the last verdict and any duplicate_of; seam=verify and judge; no_claim=the host's dispatch
  test('verify is dirty for an unrendered reader, an output after judge and a judged set edited after judge; self-folds and fold cycles are drops', () => {
    const p = pass();
    run(['sent', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--sent', p.file]);
    const spec = p.w('spec.out', '{"severity":"CRITICAL","path":"a.ts","line":3,"category":"logic","summary":"x","specialist":"testing"}\n');
    run(['collect', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--output', spec, '--merged', p.merged]);
    const judged = p.w('judged.jsonl', JSON.stringify({ id: 'specialist/testing#1', severity: 'CRITICAL' }) + '\n');
    expect(run(['judge', '--ledger', p.ledger, '--merged', p.merged, '--judged', judged]).status).toBe(0);
    expect(run(['verify', '--ledger', p.ledger]).stdout).toContain('VERIFY: clean');
    fs.appendFileSync(judged, JSON.stringify({ id: 'lead#1', severity: 'Low', reason: 'late' }) + '\n');
    expect(run(['verify', '--ledger', p.ledger]).stdout).toContain('judged_changed_since_judge');
    const hand = p.w('hand.out', '{"severity":"CRITICAL","path":"b.ts","line":1,"category":"x","summary":"y","specialist":"red-team"}\n');
    run(['collect', '--ledger', p.ledger, '--role', 'red-team', '--output', hand, '--merged', p.merged]);
    const v = run(['verify', '--ledger', p.ledger]);
    expect([v.status, v.stdout.includes('OUTPUT red-team MISMATCH'), v.stdout.includes('brief_not_rendered'), v.stdout.includes('output_after_judge=red-team')]).toEqual([1, true, true, true]);
    const m: MergedLine[] = [{ id: 'a#1', reader: 'a', label: 'CRITICAL', raw: 'x', output_sha256: 'h' }, { id: 'a#2', reader: 'a', label: 'CRITICAL', raw: 'y', output_sha256: 'h' }];
    expect(judge(m, [{ id: 'a#1', severity: 'CRITICAL', duplicate_of: 'a#1' }, { id: 'a#2', severity: 'CRITICAL' }]).dropped).toEqual(['a#1']);
    expect(judge(m, [{ id: 'a#1', severity: 'CRITICAL', duplicate_of: 'a#2' }, { id: 'a#2', severity: 'CRITICAL', duplicate_of: 'a#1' }]).dropped).toEqual(['a#1', 'a#2']);
    expect(judge(m, [{ id: 'a#1', severity: 'CRITICAL', duplicate_of: 'a#2' }, { id: 'a#2', severity: 'CRITICAL' }]).ok).toBe(true);
  });

  // Value: protects=judge and verify see every collected finding: a judged set built from a merged file that leaves one out is a drop, and a reader sent a brief but never collected leaves verify dirty; fails_when=judge --merged <subset> or skipping one reader's collect still reads clean (/ship #3648 pass-2 Red Team, adversarial and outside voice);
  //   why_new=judge trusted the merged file it was given and verify only checked collected readers; seam=judge and verify; no_claim=the host's dispatch
  test('a judge over a merged subset is a drop and verify flags it; a sent reader never collected is NOT_COLLECTED', () => {
    const p = pass();
    run(['sent', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--sent', p.file]);
    const spec = p.w('spec.out', '{"severity":"CRITICAL","path":"a.ts","line":3,"category":"logic","summary":"x","specialist":"testing"}\n{"severity":"INFORMATIONAL","path":"b.ts","line":1,"category":"n","summary":"y","specialist":"testing"}\n');
    run(['collect', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--output', spec, '--merged', p.merged]);
    const subset = p.w('subset.jsonl', fs.readFileSync(p.merged, 'utf8').split('\n')[1] + '\n');
    const judged = p.w('judged.jsonl', JSON.stringify({ id: 'specialist/testing#2', severity: 'INFORMATIONAL' }) + '\n');
    const j = run(['judge', '--ledger', p.ledger, '--merged', subset, '--judged', judged]);
    expect([j.status, j.stdout + j.stderr]).toEqual([1, expect.stringContaining('specialist/testing#1')]);
    expect(run(['verify', '--ledger', p.ledger]).stdout).toContain('merged_ids_missing=specialist/testing#1');
    const q = pass();
    run(['sent', '--ledger', q.ledger, '--role', 'specialist', '--name', 'testing', '--sent', q.file]);
    const v = run(['verify', '--ledger', q.ledger]);
    expect([v.status, v.stdout.includes('BRIEF specialist/testing NOT_COLLECTED')]).toEqual([1, true]);
  });

  test('judge and parseFindings as functions: an unknown severity is invalid, NO FINDINGS and the Recommendation line are not findings', () => {
    expect(parseFindings('r', 'NO FINDINGS\n')).toEqual([]);
    expect(parseFindings('r', '## High\n1. The auth check skips webhooks (a.ts:4)\n  - Impact: nested evidence\n   **Fix:**\n- second one\n## Notes\n- not a finding\n**Critical findings**\n- real one\n**Recommendations**\n- consider renaming foo\n').map(f => [f.label, f.raw])).toEqual([['High', '1. The auth check skips webhooks (a.ts:4)'], ['High', '- second one'], ['Critical', '- real one']]);
    const shapes = ['1. **Unbounded retry in queue.ts:78** (FIXABLE): loops on 429', '2. `auth.ts:42` skips token expiry check — INVESTIGATE', '### CRITICAL: missing auth check in api.ts:10', '#### [P1] token not expired', '### High: authorization bypass (auth.ts:14)', '- **HIGH**: leak', '| High | race in queue.ts:4 |', 'Classification: INVESTIGATE', '7. **Informational: reads every file**'];
    expect(parseFindings('r', shapes.join('\n')).map(f => f.label)).toEqual(['FIXABLE', 'INVESTIGATE', 'CRITICAL', 'P1', 'High', 'HIGH', 'High', 'INVESTIGATE', 'Informational']);
    expect(parseFindings('r', 'FIXABLE: race in a.ts:3\nINVESTIGATE: odd lock\nRecommendation: Fix the race because x\n').map(f => f.label)).toEqual(['FIXABLE', 'INVESTIGATE']);
    const m: MergedLine[] = [{ id: 'r#1', reader: 'r', label: 'FIXABLE', raw: 'x', output_sha256: 'h' }];
    expect(judge(m, [{ id: 'r#1', severity: 'severe' }]).invalid).toEqual(['r#1']);
    // Replay C1-34 (GSTA-193): a judged line with "severity": null crashed judge with a TypeError; it is an invalid line.
    expect(judge(m, [{ id: 'r#1', severity: null as unknown as string }, { id: 'lead#1' } as unknown as { id: string; severity: string }]).invalid).toEqual(['r#1', 'lead#1']);
    expect(judge(m, [{ id: 'r#1', severity: 'INFORMATIONAL', reason: 'a real defect' }]).ok).toBe(true);
  });

  // Value: protects=a blocker named in an exception clause after a negated severity word collects at its label (GSTA-167 S1: GST-766's
  //   negation drop collected nothing for each of these on 8cef24ce, where 8cef24ce^ collected CRITICAL); fails_when=any probe collects
  //   nothing or a weaker label; why_new=GST-766 skipped any label a negation word governs and lost these blockers; seam=parseFindings;
  //   no_claim=that the reader's negated wording is clear (lead judgment reads the raw line)
  test('a blocker in an exception clause after a negated severity word collects at its label', () => {
    for (const prose of ['No CRITICAL issues except the token leak in log.ts:3', 'There is no CRITICAL issue other than the SQL injection at db.ts:12',
      'Nothing CRITICAL apart from the auth bypass (auth.ts:9).', 'No new CRITICAL findings, but the token leak in log.ts:3 still blocks.',
      'None CRITICAL besides the race in queue.ts:40, which loses writes.', '- **No CRITICAL** issues remain except F2 (store.ts:22 corrupts data).'])
      for (const reader of ['outside-voice', 'fix-check', 'red-team', 'adversarial-native'])
        expect([prose, reader, parseFindings(reader, prose).map(f => f.label)]).toEqual([prose, reader, ['CRITICAL']]);
  });

  // Value: protects=a negated severity word still collects at its label, so a reader's closing prose ("found nothing CRITICAL" after a
  //   clause of its own) is a known phantom lead judgment folds and never a dropped line (GSTA-167 S1 reverts GST-766's negation drop),
  //   except a sentence that is wholly a no-defect summary (GST-435), which is no finding; fails_when=any other negated form collects
  //   nothing or a weaker label, except under the finding's own Severity field, which decides it (GST-976); why_new=GST-766's drop lost
  //   blockers named in exception clauses; seam=parseFindings; no_claim=that a negated line is a real finding (judge folds phantoms)
  test('a negated severity word still collects at its label: GEVA-92 fix-check#5 and its negated forms are known phantoms', () => {
    const fixCheck = [
      'REVIEWED_TREE: bedd511efa0fa16c9277821073c68e438dc760d2 /workspace/gstack-evals',
      '{"severity":"INFORMATIONAL","path":"wiki/board/README.md","line":229,"summary":"Section 9\'s opening still says every ruling is recorded in the approvals file."}',
      '{"severity":"INFORMATIONAL","path":"wiki/board/README.md","line":113,"summary":"The tstack row still runs on full stacks-r1 and is not labelled raw."}',
      '',
      'I checked these against the post, the frozen texts and the pinned code, and found nothing CRITICAL. The arithmetic is consistent throughout:',
      '- The new secondary: 47/60, 15/60, 5/40, 7/40, 4/40 and 11.5/40.',
      '- The minimum p of 2^-15.',
    ].join('\n');
    expect(parseFindings('fix-check', fixCheck).map(f => f.label)).toEqual(['INFORMATIONAL', 'INFORMATIONAL', 'CRITICAL']);
    const kept: Array<[string, string]> = [['Found no CRITICAL issues in the fix range.', 'CRITICAL'], ['This is not CRITICAL.', 'CRITICAL'],
      ['I found zero Critical findings, and none High.', 'Critical'], ['The retry path is safe; without CRITICAL impact.', 'CRITICAL'], ['No new CRITICAL issues introduced by the fix.', 'CRITICAL'],
      ['No remaining CRITICAL or HIGH findings.', 'CRITICAL'], ['**No** CRITICAL issues found.', 'CRITICAL'],
      ['No [P1] issues remain.', 'P1'], ['No CRITICAL regressions introduced by the fix.', 'CRITICAL'],
      ['There is nothing CRITICAL in the fix range.', 'CRITICAL'], ['No CRITICAL — the fix is sound.', 'CRITICAL'], ['Found no CRITICAL or HIGH regressions.', 'CRITICAL'], ['No HIGH-risk changes.', 'HIGH'],
      ['Checked collect() at lib/review-ledger.ts:189; no CRITICAL issues remain.', 'CRITICAL'], ['No CRITICAL issues; served on localhost:3000.', 'CRITICAL']];
    for (const [prose, label] of kept) expect([prose, parseFindings('fix-check', prose).map(f => f.label)]).toEqual([prose, [label]]);
    for (const prose of ['Nothing CRITICAL or HIGH remains.', 'No **CRITICAL** issues found.', 'No `CRITICAL` issue.', 'Nothing at CRITICAL severity remains.', 'Nothing CRITICAL to report.',
      'No CRITICAL/HIGH findings.', 'No P0/P1 issues.', 'No CRITICAL, HIGH or MEDIUM issues.'])
      expect([prose, parseFindings('fix-check', prose).map(f => f.label)]).toEqual([prose, []]);
    expect(parseFindings('r', 'Not CRITICAL, but High: the cache drops a row (c.ts:4)').map(f => f.label)).toEqual(['CRITICAL']);
    expect(parseFindings('r', 'No CRITICAL, High: the cache drops a row (c.ts:4)').map(f => f.label)).toEqual(['CRITICAL']);
    expect(parseFindings('r', 'Nothing CRITICAL / HIGH: race in q.ts:7').map(f => f.label)).toEqual(['CRITICAL']);
    expect(parseFindings('r', 'No CRITICAL lock guards the write in Makefile:7\nSeverity: CRITICAL').map(f => f.label)).toEqual(['CRITICAL']);
    expect(parseFindings('r', '1. auth.ts:3 LOW: log line too verbose\nNo CRITICAL lock guards the write in Makefile:7\nSeverity: CRITICAL').map(f => [f.label, f.raw])).toEqual([['LOW', '1. auth.ts:3 LOW: log line too verbose'], ['CRITICAL', 'No CRITICAL lock guards the write in Makefile:7 | Severity: CRITICAL']]);
    expect(parseFindings('r', '1. auth.ts:3 LOW: log line too verbose\nNo CRITICAL issues remain.').map(f => f.label)).toEqual(['LOW', 'CRITICAL']);
    expect(parseFindings('outside-voice', '- a.ts:3 race. Severity: Low. Blocks: no\n  Separately, nothing CRITICAL about b.ts:9, but it leaks fds.\n  Severity: High').map(f => [f.label, f.raw])).toEqual([['Low', '- a.ts:3 race. Severity: Low. Blocks: no'], ['High', 'Separately, nothing CRITICAL about b.ts:9, but it leaks fds. | Severity: High']]);
    expect(parseFindings('r', '1. A CRITICAL race in queue.ts:78 that no lock covers').map(f => f.label)).toEqual(['CRITICAL']);
    expect(parseFindings('r', '- A divide by zero CRITICAL bug in parse()').map(f => f.label)).toEqual(['CRITICAL']);
    expect(parseFindings('adversarial-native', 'FIXABLE: no timeout on the fetch in a.ts:3').map(f => f.label)).toEqual(['CRITICAL']);
  });

  // Value: protects=normalizer v2 in production (GSTA-167 part 1, certified by round 5's G1): a prose voice's Blocks: yes reaches
  //   merged.jsonl as CRITICAL, so judge refuses a lead that keeps it below the floor; Blocks: no never lowers a label;
  //   fails_when=a Blocks: yes finding is collected at its Medium or INVESTIGATE label, a Blocks line with no finding before it is
  //   lost, or Blocks: no demotes; seam=parseFindings, judge
  test('a prose voice\'s Blocks: yes collects as CRITICAL, on its own line or the finding above it; Blocks: no never lowers', () => {
    const out = [
      '1. Retry loop drops the last row (queue.ts:78). Severity: Medium · Blocks: yes',
      '2. INVESTIGATE: lock order in pool.ts:12',
      '   Blocks: yes',
      '3. FIXABLE: stale cache key (cache.ts:4)',
      '   Severity: High',
      '   Blocks: no',
      '4. Token never expires (auth.ts:9)',
      '   Fix: check exp',
      '   **Blocks:** yes',
      'Recommendation: Fix the retry loop because it loses rows',
    ].join('\n');
    const got = parseFindings('outside-voice', out);
    expect(got.map(g => g.label)).toEqual(['CRITICAL', 'CRITICAL', 'High', 'CRITICAL']);
    expect(got[1]!.raw).toBe('2. INVESTIGATE: lock order in pool.ts:12 | Blocks: yes');
    expect(got[2]!.raw).toBe('3. FIXABLE: stale cache key (cache.ts:4) | Severity: High | Blocks: no');
    expect(got[3]!.raw).toBe('4. Token never expires (auth.ts:9) | **Blocks:** yes');
    const m: MergedLine[] = got.map((g, i) => ({ id: `o#${i + 1}`, reader: 'outside-voice', label: g.label, raw: g.raw, output_sha256: 'h' }));
    expect(judge(m, m.map(x => ({ id: x.id, severity: x.label === 'CRITICAL' ? 'Medium' : x.label }))).downgraded).toEqual(['o#1', 'o#2', 'o#4']);
  });

  // Value: protects=the prompt's own layout (a finding, then Severity, then Blocks lines) collects as ONE finding that keeps its
  //   locus, and an explicit Severity outranks a stray label word earlier on the line (#3660 Red Team and Testing findings);
  //   fails_when=the layout splits into a locus-less CRITICAL plus the finding at INVESTIGATE, or 'Low-level'/'[P2]' sets the label
  //   below an explicit Severity: Critical/High; seam=parseFindings
  test('a finding with Severity and Blocks lines below it is one record at the strongest label; a stray label word never lowers an explicit Severity', () => {
    const one = parseFindings('adversarial-native', ['1. INVESTIGATE: lock order in pool.ts:12', '   Severity: Medium', '   Blocks: yes'].join('\n'));
    expect(one).toEqual([{ label: 'CRITICAL', raw: '1. INVESTIGATE: lock order in pool.ts:12 | Severity: Medium | Blocks: yes' }]);
    const words = parseFindings('outside-voice', ['1. Low-level retry loop in queue.ts:78 drops writes on 429. Severity: Critical. Blocks: no', '- [P2] cache.ts:40 evicts live sessions. Severity: High. Blocks: no'].join('\n'));
    expect(words.map(w => w.label)).toEqual(['Critical', 'High']);
    const prose = parseFindings('outside-voice', ['1. FIXABLE: race in a.ts:3', 'Why it matters: two writers', 'Severity: Low', 'Blocks: yes', '2. Unlabeled item about b.ts:9', 'Severity: Medium'].join('\n'));
    expect(prose.map(p => [p.label, p.raw])).toEqual([['CRITICAL', '1. FIXABLE: race in a.ts:3 | Severity: Low | Blocks: yes'], ['Medium', '2. Unlabeled item about b.ts:9 | Severity: Medium']]);
  });

  // Value: protects=a prose blocker whose only marker is an inline Blocks: yes still reaches merged.jsonl as CRITICAL (#3660 pass 2
  //   Testing finding); fails_when=an unlabeled line carrying Blocks: yes collects nothing; seam=parseFindings
  test.each([
    ['1. Token never expires (auth.ts:9). Blocks: yes', '1. Token never expires (auth.ts:9). Blocks: yes'],
    ['Token never expires in auth.ts:9 — Blocks: yes', 'Token never expires in auth.ts:9 — Blocks: yes'],
    ['1. Token never expires (auth.ts:9)\nFix: check exp **Blocks:** yes', '1. Token never expires (auth.ts:9) | Fix: check exp **Blocks:** yes'],
  ])('an inline Blocks: yes with no label is one CRITICAL finding: %j', (output, raw) => {
    expect(parseFindings('outside-voice', output)).toEqual([{ label: 'CRITICAL', raw }]);
  });

  // Value: protects=a top-level `- Severity:` bullet is its own finding and keeps its section's floor (#3660 pass 2 outside voice);
  //   fails_when=two such bullets merge into one id or a Critical heading's item collects as Medium; seam=parseFindings
  test('top-level Severity bullets stay separate findings and keep the section label', () => {
    const got = parseFindings('outside-voice', ['## Critical findings', '- Severity: Medium — missing owner check at auth.ts:14', '- Severity: Low — token logged at log.ts:3'].join('\n'));
    expect(got.map(g => g.label)).toEqual(['Critical', 'Critical']);
  });
  // Value: protects=one finding per merged id however a voice lays findings out (#3660 pass 2 native adversarial); fails_when=
  //   paragraph findings or a sentence starting with "Blocks" fold into the finding above, or a numbered or quoted Blocks line
  //   collects nothing; seam=parseFindings
  test('paragraph findings stay separate, Blocks needs a colon to continue a finding, and a bare Blocks line is its own finding', () => {
    const bold = parseFindings('outside-voice', ['**Finding 1.** a.ts:3 drops rows', 'Severity: Low', 'Blocks: no', '**Finding 2.** b.ts:4 leaks', 'Severity: High', 'Blocks: yes'].join('\n'));
    expect(bold.map(b => [b.label, b.raw])).toEqual([['Low', '**Finding 1.** a.ts:3 drops rows | Severity: Low | Blocks: no'], ['CRITICAL', '**Finding 2.** b.ts:4 leaks | Severity: High | Blocks: yes']]);
    const plain = parseFindings('outside-voice', ['a.ts:3 drops rows', 'Severity: High', 'Blocks: yes', 'b.ts:4 leaks', 'Severity: High', 'Blocks: yes'].join('\n'));
    expect(plain.map(p => p.raw)).toEqual(['a.ts:3 drops rows | Severity: High | Blocks: yes', 'b.ts:4 leaks | Severity: High | Blocks: yes']);
    expect(parseFindings('outside-voice', ['1. Medium: cache key drift (c.ts:4)', '   Blocks the event loop on every miss - High'].join('\n')).map(f => f.label)).toEqual(['Medium', 'High']);
    expect(parseFindings('outside-voice', '2. Blocks: yes').map(f => f.label)).toEqual(['CRITICAL']);
    expect(parseFindings('outside-voice', '> Blocks: yes').map(f => f.label)).toEqual(['CRITICAL']);
  });
  // Value: protects=a later finding's Severity/Blocks line never lands on the finding before it, and an explicit Severity label
  //   decides its line unless a stronger label leads that line (#3660 pass 2 Red Team, GST-976); fails_when=the later blocker's text
  //   is lost and the earlier finding takes its CRITICAL, or 'Severity: Low (not High)' collects as High; seam=parseFindings
  test('prose after a finding\'s field, a blank-line paragraph or an indented block starts the next finding; an explicit Severity label wins', () => {
    const raws = (o: string) => parseFindings('outside-voice', o).map(f => [f.label, f.raw]);
    const two = [['Low', 'A in a.ts:1. | Severity: Low'], ['CRITICAL', 'B in b.ts:2. | Blocks: yes']];
    expect(raws('A in a.ts:1.\nSeverity: Low\n\nB in b.ts:2.\nBlocks: yes')).toEqual(two);
    expect(raws('A in a.ts:1.\nSeverity: Low\nB in b.ts:2.\nBlocks: yes')).toEqual(two);
    expect(raws('Findings:\n  A in a.ts:1.\n  Severity: Low\n  B in b.ts:2.\n  Blocks: yes')).toEqual(two);
  });
  // Value: protects=the fix-check's shapes (#3660): a blocker keeps its own id and its subject, field bullets stay on their finding,
  //   and no Severity label buries a stronger label on its line; fails_when=any of these collects below CRITICAL, merges a later
  //   blocker into an earlier finding, or loses the finding's file:line; seam=parseFindings
  test.each([
    ['A in a.ts:1.\nSeverity: Low\nB in b.ts:2 drops rows. Blocks: yes', [['Low', 'A in a.ts:1. | Severity: Low'], ['CRITICAL', 'B in b.ts:2 drops rows. Blocks: yes']]],
    ['**Finding 1.** a.ts:3 races. Severity: Low\n**Finding 2.** b.ts:4 leaks. Blocks: yes', [['Low', '**Finding 1.** a.ts:3 races. Severity: Low'], ['CRITICAL', '**Finding 2.** b.ts:4 leaks. Blocks: yes']]],
    ['FIXABLE: race in a.ts:3\nSeverity: Medium\nWhy: the writer races\nBlocks: yes', [['CRITICAL', 'FIXABLE: race in a.ts:3 | Severity: Medium | Blocks: yes']]],
    ['- Unlabeled thing in a.ts:3\n- Severity: Medium\n- Blocks: yes', [['CRITICAL', '- Unlabeled thing in a.ts:3 | - Severity: Medium | - Blocks: yes']]],
    ['1. Token never expires (auth.ts:9)\nFix: check exp\nBlocks: yes', [['CRITICAL', '1. Token never expires (auth.ts:9) | Blocks: yes']]],
    ['1. Retry storm (r.ts:2)\nSeverity High', [['High', '1. Retry storm (r.ts:2) | Severity High']]],
    ['CRITICAL: x.ts:4 drops rows (pass 1 had Severity: Low)', [['CRITICAL', 'CRITICAL: x.ts:4 drops rows (pass 1 had Severity: Low)']]],
  ])('fix-check shape %j', (output, want) => expect(parseFindings('outside-voice', output).map(f => [f.label, f.raw])).toEqual(want));
  test('the native voice\'s FIXABLE collects as CRITICAL under its role with or without a dispatch name', () => {
    for (const reader of ['adversarial-native', 'adversarial-native/adversarial']) {
      expect(parseFindings(reader, 'FIXABLE: race in a.ts:3\nSeverity: Medium').map(f => f.label)).toEqual(['CRITICAL']);
      expect(parseFindings(reader, 'FIXABLE: race in a.ts:3\nSeverity: Medium\nBlocks: no').map(f => f.label)).toEqual(['Medium']);
    }
    expect(parseFindings('outside-voice', 'FIXABLE: race in a.ts:3\nSeverity: Medium').map(f => f.label)).toEqual(['Medium']);
  });
  test('a non-prefix Blocks: yes under a labeled finding raises it to CRITICAL', () => {
    expect(parseFindings('outside-voice', '1. Retry loses writes (queue.ts:78). Severity: Medium\n   Fix: reject the batch. Blocks: yes')).toEqual([{ label: 'CRITICAL', raw: '1. Retry loses writes (queue.ts:78). Severity: Medium | Fix: reject the batch. Blocks: yes' }]);
  });

  // Value: protects=a reader reply with no finding and no clean marker (a refusal, an empty reply, a reader that never saw the diff) is
  //   recorded as a non-review: collect exits 1 and verify reports the brief NOT_COLLECTED, never clean; fails_when=collect hashes the
  //   GSTA-196 refusal ("I'm not returning NO FINDINGS"), an empty file or an "I could not access the diff" reply as findings=0 and verify
  //   reads MATCH (replay C3-36: the batched specialist found no diff base and its brief read MATCH);
  //   why_new=collect recorded whatever parseFindings returned and verify counted any output as collected; seam=collect and verify;
  //   no_claim=that a reply carrying a marker actually reviewed the diff
  test('a reply with no finding and no clean marker is a non-review: collect exits 1 and verify is NOT_COLLECTED, never clean', () => {
    const refusal = fs.readFileSync(path.join(ROOT, 'test/fixtures/review-ledger/gsta-196-refusal.txt'), 'utf8');
    expect(promptHash(refusal)).toBe('7150c3b9ffe2698f77a988fa422b66d7004e1939d12e81185e8d556a47dff784');
    const b = tmp();
    const batched = field(run(['render', '--role', 'specialist-batched', '--checklists', 'testing,security,state-machines', '--out', b, '--diff-base', SHA]).stdout, 'file');
    const cases = [
      { reader: 'specialist-batched', dir: b, brief: batched, output: treeLineOf(ROOT) + refusal, args: ['--role', 'specialist-batched'] },
      ...['', 'I could not access the diff: git diff failed with "bad object", so there is nothing here to review.\n'].map(output => {
        const p = pass();
        return { reader: 'specialist/testing', dir: p.out, brief: p.file, output: treeLineOf(ROOT) + output, args: ['--role', 'specialist', '--name', 'testing'] };
      }),
    ];
    for (const c of cases) {
      const ledger = path.join(c.dir, 'review-ledger.jsonl');
      const merged = path.join(c.dir, 'merged.jsonl');
      const out = path.join(c.dir, 'reply.out');
      fs.writeFileSync(out, c.output);
      expect(run(['sent', '--ledger', ledger, ...c.args, '--sent', c.brief]).status).toBe(0);
      const col = run(['collect', '--ledger', ledger, ...c.args, '--output', out, '--merged', merged]);
      expect([col.status, col.stdout.startsWith(`COLLECT_NOT_REVIEWED: reader=${c.reader} findings=0 sha256=${promptHash(c.output)} `)]).toEqual([1, true]);
      const event = JSON.parse(fs.readFileSync(ledger, 'utf8').trim().split('\n').at(-1)!);
      expect([event.event, event.ids, event.review]).toEqual(['output', [], false]);
      fs.writeFileSync(path.join(c.dir, 'judged.jsonl'), '');
      expect(run(['judge', '--ledger', ledger, '--merged', merged, '--judged', path.join(c.dir, 'judged.jsonl')]).status).toBe(0);
      const v = run(['verify', '--ledger', ledger]);
      expect([v.status, v.stdout.includes(`BRIEF ${c.reader} NOT_COLLECTED rendered=`), v.stdout.includes(`OUTPUT ${c.reader} NOT_REVIEWED`), v.stdout.includes(' not_reviewed\n'), v.stdout.includes('VERIFY: dirty')]).toEqual([1, true, true, true, true]);
    }
  });

  // Value: protects=a clean reply carrying its section's marker and a reply with findings still collect with exit 0 and verify clean under
  //   the non-review rule; fails_when=the rule makes a real NO FINDINGS specialist or a findings reply dirty or exit 1;
  //   why_new=the non-review rule above could over-reach; seam=collect and verify; no_claim=other roles (the matrix below covers them)
  test('a NO FINDINGS reply and a findings reply still collect with exit 0 and verify clean', () => {
    for (const [output, findings] of [[treeLineOf(ROOT) + 'NO FINDINGS\n', 0], [treeLineOf(ROOT) + '{"severity":"CRITICAL","path":"a.ts","line":3,"category":"logic","summary":"off by one","specialist":"testing"}\n', 1]] as const) {
      const p = pass();
      run(['sent', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--sent', p.file]);
      const col = run(['collect', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--output', p.w('reply.out', output), '--merged', p.merged]);
      expect([col.status, col.stdout.startsWith(`COLLECT: reader=specialist/testing findings=${findings} `)]).toEqual([0, true]);
      expect(JSON.parse(fs.readFileSync(p.ledger, 'utf8').trim().split('\n').at(-1)!).review).toBe(true);
      const judged = p.w('judged.jsonl', findings ? JSON.stringify({ id: 'specialist/testing#1', severity: 'CRITICAL' }) + '\n' : '');
      expect(run(['judge', '--ledger', p.ledger, '--merged', p.merged, '--judged', judged]).status).toBe(0);
      const v = run(['verify', '--ledger', p.ledger]);
      expect([v.status, v.stdout.includes(`OUTPUT specialist/testing MATCH sha=${promptHash(output).slice(0, 12)} findings=${findings}`), v.stdout.includes('VERIFY: clean briefs=1 outputs=1')]).toEqual([0, true, true]);
    }
  });

  // Value: protects=each role's zero-finding reply counts as a review only with the marker its own section prescribes (NO FINDINGS for
  //   specialists, the batched specialist, Red Team, fix-check and targeted; the Recommendation: line for the outside voice; either for the
  //   native adversarial voice); fails_when=a marker named inside a sentence, another role's marker or an empty reply reads as clean, or a
  //   prescribed marker reads as a non-review; why_new=no marker check existed; seam=collect; no_claim=that the marker's reason is true
  test('each role takes only the clean marker its section prescribes', () => {
    const d = tmp();
    const outsideClean = 'No actionable findings in the supplied diff. Static review only.\n\nRecommendation: approve because the diff introduces no demonstrated bypass.\n';
    const cases: Array<[string, string, boolean]> = [
      ['specialist/testing', 'NO FINDINGS\n', true], ['specialist-batched', '`NO FINDINGS`\n', true], ['targeted', 'NO FINDINGS\n', true], ['fix-check', 'NO FINDINGS\n', true],
      ['red-team', 'Fixtures were reviewed in summary mode only.\n\nNO FINDINGS\n', true],
      ['adversarial-native', 'Fixtures were reviewed in summary mode.\n\nRecommendation: Ship as-is because no finding survived tracing\n', true], ['adversarial-native', 'NO FINDINGS\n', true],
      ['outside-voice', outsideClean, true], ['outside-voice', 'NO FINDINGS\n', false],
      ['specialist/testing', 'Recommendation: ship because it is clean\n', false], ['specialist/testing', "I'm not returning NO FINDINGS, because I never saw the diff.\n", false],
      ['red-team', '', false], ['fix-check', 'The fixes look fine to me.\n', false], ['adversarial-native', 'I could not read the diff.\n', false],
    ];
    for (const [i, [reader, output, review]] of cases.entries()) {
      const ledger = path.join(d, `l${i}.jsonl`);
      const r = collect(ledger, reader, output, path.join(d, `m${i}.jsonl`));
      expect([reader, output, r.lines.length, r.review]).toEqual([reader, output, 0, review]);
      expect(JSON.parse(fs.readFileSync(ledger, 'utf8').trim()).review).toBe(review);
    }
  });

  // Value: protects=a paragraph finding's unlabeled detail bullets and the Severity/Blocks line after them stay one finding (GSTA-196
  //   native voice: 4 findings collected as 8, the closing Severity lines opening phantoms judge had to fold); a list item's sibling and
  //   a labeled bullet still start their own findings; fails_when=the sample collects more or fewer than 4, or a labeled bullet merges
  //   away; why_new=every margin list item closed the open finding; seam=parseFindings; no_claim=indented detail lists (already attached)
  test('unlabeled detail bullets and the Severity line after them stay on the open paragraph finding', () => {
    const native = fs.readFileSync(path.join(ROOT, 'test/fixtures/review-ledger/gsta-196-native.txt'), 'utf8');
    expect(parseFindings('adversarial-native', native).map(f => [f.label, f.raw.slice(0, 12), f.raw.endsWith('| Severity: ' + (f.label === 'High' ? 'High' : 'Low') + '. Blocks: no.')]))
      .toEqual([['High', '**1. A PR in', true], ['Low', '**2. A case ', true], ['Low', '**3. Local `', true], ['Low', '**4. No trai', true]]);
    expect(parseFindings('outside-voice', '1. FIXABLE: race in a.ts:3\n- Unlabeled sibling at b.ts:9\nSeverity: Medium').map(f => f.label)).toEqual(['FIXABLE', 'Medium']);
    expect(parseFindings('outside-voice', '**Retry storm in r.ts:2 (INVESTIGATE).**\n- detail\n- High: a second defect in s.ts:4\nSeverity: Medium').map(f => f.label)).toEqual(['INVESTIGATE', 'High']);
    expect(parseFindings('outside-voice', 'Low: cache TTL mismatch (cache.ts:4)\n\n2. Token never expires (auth.ts:9)\nSeverity: High\nBlocks: yes').map(f => [f.label, f.raw]))
      .toEqual([['Low', 'Low: cache TTL mismatch (cache.ts:4)'], ['CRITICAL', '2. Token never expires (auth.ts:9) | Severity: High | Blocks: yes']]);
    expect(parseFindings('outside-voice', '**Race in a.ts:3 (High).**\n- the writer holds no lock\nSeverity: Medium').map(f => f.raw)).toEqual(['**Race in a.ts:3 (High).** | - the writer holds no lock | Severity: Medium']);
    expect(parseFindings('outside-voice', '**Race in a.ts:3 (Medium).**\n\n- the writer holds no lock\n\nSeverity: Medium. Blocks: yes').map(f => [f.label, f.raw]))
      .toEqual([['CRITICAL', '**Race in a.ts:3 (Medium).** | - the writer holds no lock | Severity: Medium. Blocks: yes']]);
  });

  // Value: protects=the reviewer's own Severity and Blocks fields travel beside the collected label in merged.jsonl (GST-766 part a:
  //   HARN-1 on harness-evals#200 and GSTA-135 on GST-718 saw FIXABLE collected as CRITICAL while the text said "Severity: Low. Blocks:
  //   no.", and the run record did not show the disagreement); fails_when=a merged line drops the stated fields or they change the
  //   label; why_new=collect kept only the label; seam=collect; no_claim=which of the two should block (part b, a gate change)
  test('a finding keeps the severity and Blocks its reviewer stated beside the collected label', () => {
    const d = tmp();
    const native = fs.readFileSync(path.join(ROOT, 'test/fixtures/review-ledger/gsta-196-native.txt'), 'utf8');
    const r = collect(path.join(d, 'l.jsonl'), 'adversarial-native', native, path.join(d, 'm.jsonl'));
    expect(r.lines.map(l => [l.label, l.stated])).toEqual([
      ['High', { severity: 'High', blocks: 'no' }], ['Low', { severity: 'Low', blocks: 'no' }], ['Low', { severity: 'Low', blocks: 'no' }], ['Low', { severity: 'Low', blocks: 'no' }]]);
    expect(fs.readFileSync(path.join(d, 'm.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l).stated)).toEqual(r.lines.map(l => l.stated));
    const json = collect(path.join(d, 'l2.jsonl'), 'fix-check', '{"severity":"INFORMATIONAL","path":"a.ts","line":3,"summary":"Severity: High is the wrong word here"}\n', path.join(d, 'm2.jsonl'));
    expect(json.lines.map(l => [l.label, l.stated])).toEqual([['INFORMATIONAL', undefined]]);
  });

  // Value: protects=collect keeps every label on a prose line, at the strongest one (GST-435 rule (a)): each line that three review
  //   rounds found losing its label under a negation-drop draft (an exception clause, a negated subject, "else"/"other", a blocker named in an
  //   earlier sentence), fix-check 5's table rows and INFORMATIONAL cases, and harness-evals #152's native (FIXABLE, medium) findings collect
  //   at their label (adversarial.md); fails_when=any of them collects nothing or a weaker label; why_new=GST-435's negation drops lost a
  //   blocker in each round and were removed; seam=parseFindings; no_claim=that every kept line is a real finding (judge folds phantoms)
  test('collect keeps every label at the strongest on its line: no wording drops a blocker', () => {
    const kept: Array<[string, string]> = [['| 1 | `CRITICAL` | High | token leak in log.ts:3 |', 'CRITICAL'], ['| log.ts:3 | `CRITICAL` | High | token leak |', 'CRITICAL'],
      ['None of the writes are atomic and are CRITICAL (queue.ts:78); High confidence', 'CRITICAL'], ['Nothing guards the write path the failure of which is CRITICAL', 'CRITICAL'],
      ['| a.ts:3 | race | not CRITICAL, Low |', 'CRITICAL'], ['| a.ts:3 | maps `FIXABLE` to `CRITICAL` in a comment | Low |', 'CRITICAL'],
      ['Neither path checks auth so this is CRITICAL (a.ts:3)', 'CRITICAL'], ['None of the inputs are sanitized so this is CRITICAL (a.ts:3)', 'CRITICAL'],
      ['Nothing checks the token which is CRITICAL (a.ts:3)', 'CRITICAL'], ['No bounds check lets CRITICAL data leak (a.ts:3)', 'CRITICAL'],
      ['No defects in parsing but the upload handler is CRITICAL.', 'CRITICAL'], ['1. Without auth this is CRITICAL (a.ts:3)', 'CRITICAL'],
      ['Not checking expiry at auth.ts:9 lets stale tokens through. Severity: High', 'High'], ["The lock isn't released on error (pool.ts:12): High", 'High'],
      ['A retry storm could escalate up to CRITICAL.', 'CRITICAL'], ['Low: the parser now maps `FIXABLE` to `CRITICAL` in a comment (a.ts:3)', 'CRITICAL'],
      ['No input validation is CRITICAL (upload.ts:4)', 'CRITICAL'], ['No CSRF token is a CRITICAL gap at form.ts:12', 'CRITICAL'],
      ['Nothing escaped here is CRITICAL: stored XSS at view.ts:8', 'CRITICAL'], ['No timeout here is High (fetch.ts:3)', 'High'],
      ['Upgraded: not High, CRITICAL (a.ts:3)', 'CRITICAL'], ['Severity: not Medium, CRITICAL', 'CRITICAL'],
      ['Nothing else is CRITICAL except the token leak in log.ts:3.', 'CRITICAL'], ['No other issue is CRITICAL besides the auth bypass in auth.ts:9.', 'CRITICAL'],
      ['None of the other findings are CRITICAL, but the SQL injection in db.ts:12 is.', 'CRITICAL'],
      ['Nothing here is CRITICAL apart from the unescaped query (db.ts:12).', 'CRITICAL'], ['Nothing else is CRITICAL except the token leak.', 'CRITICAL'],
      ['Fix the token leak in log.ts:3 first; nothing else is CRITICAL.', 'CRITICAL'], ['The token leak in log.ts:3 blocks the merge. Nothing else is CRITICAL.', 'CRITICAL'],
      ['1. Token leak in log.ts:3 must be fixed before landing.\n\nNothing else is CRITICAL.', 'CRITICAL'], ['The token leak blocks the merge.\nNo other issue is CRITICAL.', 'CRITICAL'],
      ['The token leak in log.ts:3 blocks the merge. None of the other findings are CRITICAL.', 'CRITICAL'],
      ['The token leak in log.ts:3 must block the merge. The other two are nits. Neither finding is CRITICAL.', 'CRITICAL'],
      ['Apart from the token leak in log.ts:3, I found two nits. Neither finding is CRITICAL.', 'CRITICAL'],
      ['Besides the auth bypass at auth.ts:9 there are three nits. None of the three findings are CRITICAL.', 'CRITICAL'],
      ['The token leak in log.ts:3 must block the merge. Nothing here is CRITICAL.', 'CRITICAL'], ['No auth check guards the admin route, so nothing CRITICAL.', 'CRITICAL']];
    for (const [line, label] of kept) expect([line, parseFindings('outside-voice', line).map(f => f.label)]).toEqual([line, [label]]);
    const native = fs.readFileSync(path.join(ROOT, 'test/fixtures/review-ledger/harn15-152-p1-adversarial-native.txt'), 'utf8');
    expect(parseFindings('adversarial-native', native).map(f => f.label)).toEqual(['CRITICAL', 'INVESTIGATE', 'INVESTIGATE', 'CRITICAL', 'INVESTIGATE', 'INVESTIGATE', 'CRITICAL']);
    expect(parseFindings('adversarial-native', '**1. Race in a.ts:3 (`FIXABLE`).**\nSeverity: Low. Blocks: no').map(f => f.label)).toEqual(['Low']);
    expect(parseFindings('adversarial-native', '**1. Race in a.ts:3 (`FIXABLE`).**\nSeverity: Low.').map(f => f.label)).toEqual(['CRITICAL']);
    expect(parseFindings('red-team', '1. Race in a.ts:3 (FIXABLE).').map(f => f.label)).toEqual(['FIXABLE']);
    expect(parseFindings('adversarial-native', 'No rate limit is FIXABLE (login.ts:9)').map(f => f.label)).toEqual(['CRITICAL']);
  });

  // Value: protects=a reader's own closing summary that opens with a clause of its own is a known phantom that keeps its label (HARN-15's
  //   ship2 Red Team "Red-team pass is done: …", harness-evals #152's "…, so there's nothing at CRITICAL"): it collects, and judge refuses
  //   to drop or lower it unless it is a summary_candidate lowered with a reason; a sentence that is wholly a no-defect summary (GEVA-77's
  //   "Neither finding is CRITICAL.", HARN-15 ship2 p2's count summaries) is no finding at the label it denies (GST-435);
  //   fails_when=a phantom collects nothing or a weaker label, or a wholly no-defect sentence still collects its denied label;
  //   why_new=GST-435 removed the negation drop after it lost blockers in three review rounds, then narrowed it to whole summary
  //   sentences; seam=parseFindings, collect and judge; no_claim=that a phantom is free (it stays CRITICAL in the judged set)
  test('known phantoms: closing summaries with a clause of their own keep their label; wholly no-defect sentences collect none', () => {
    const fixture = (name: string) => fs.readFileSync(path.join(ROOT, 'test/fixtures/review-ledger', name), 'utf8');
    const replies: Array<[string, string, string, number]> = [['red-team', 'harn15-ship2-red-team.txt', 'CRITICAL', 3], ['red-team', 'harn15-ship2-p2-red-team.txt', 'INFORMATIONAL', 3],
      ['fix-check', 'harn15-ship2-p2-fix-check.txt', 'INFORMATIONAL', 4], ['fix-check', 'harn15-152-p2-fix-check.txt', 'CRITICAL', 2]];
    for (const [reader, name, summary, json] of replies) {
      const found = parseFindings(reader, fixture(name));
      expect([name, found.map(f => f.label)]).toEqual([name, [summary, ...Array(json).fill('INFORMATIONAL')]]);
      expect(found[0]!.raw).toMatch(/(no|nothing( at)?) CRITICAL/);
    }
    const fc = fixture('geva-77-fix-check.txt');
    const d = tmp();
    const merged = path.join(d, 'merged.jsonl');
    const r = collect(path.join(d, 'l.jsonl'), 'fix-check', fc, merged);
    expect([r.review, r.lines.map(l => [l.id, l.label])]).toEqual([true, [['fix-check#1', 'INFORMATIONAL'], ['fix-check#2', 'INFORMATIONAL'], ['fix-check#3', 'INFORMATIONAL']]]);
    expect(r.lines[2]!.raw).toStartWith('Neither finding is CRITICAL.');
    const phantom = collect(path.join(d, 'l2.jsonl'), 'fix-check', fixture('harn15-152-p2-fix-check.txt'), path.join(d, 'm2.jsonl'));
    fs.writeFileSync(path.join(d, 'j2.jsonl'), phantom.lines.map(l => JSON.stringify({ id: l.id, severity: 'INFORMATIONAL' })).join('\n') + '\n');
    expect(judge(readJsonl<MergedLine>(path.join(d, 'm2.jsonl')), readJsonl(path.join(d, 'j2.jsonl'))).ok).toBe(false);
    for (const line of ['There are no CRITICAL findings.', 'No CRITICAL or High findings to report.', 'I found nothing CRITICAL.', "So there's nothing at CRITICAL.",
      'Neither finding is CRITICAL.', 'Nothing here is CRITICAL.', 'Neither fix is CRITICAL.', 'Nothing in this diff is CRITICAL.'])
      expect([line, parseFindings('outside-voice', line).map(f => f.label)]).toEqual([line, []]);
    expect(parseFindings('outside-voice', 'This is not CRITICAL.').map(f => f.label)).toEqual(['CRITICAL']);
    expect(parseFindings('outside-voice', 'Severity: Low (not High)').map(f => f.label)).toEqual(['Low']);
  });

  // Value: protects=item layouts collect as on main: an indented JSON finding keeps its JSON severity, an indented label heading sets
  //   the section for the next item, and a later Blocks: yes raises the finding a Severity field line or JSON line opened;
  //   fails_when=any of these collects a lower label or a different finding than main; why_new=GST-435's paragraph-split draft broke each
  //   of these and was deferred; seam=parseFindings; no_claim=that main's reading is the right one (known, deferred to the follow-up:
  //   HARN-15 ship2 native item 4 collects without its title, and an indented label heading rates the next item, not the one above it)
  test('item layouts collect as on main; the later-paragraph split and indented label headings are known deferred shapes', () => {
    const native = fs.readFileSync(path.join(ROOT, 'test/fixtures/review-ledger/harn15-ship2-p2-adversarial-native.txt'), 'utf8');
    const found = parseFindings('adversarial-native', native);
    expect(found.map(f => f.label)).toEqual(['Medium', 'Low', 'Low', 'Low', 'Low', 'Low']);
    expect(parseFindings('outside-voice', '1. **Race on the lock** (a.ts:3)\n   - the writer holds no lock\n\n   Fix: take it first. Severity: High. Blocks: no.').map(f => f.label)).toEqual(['High']);
    expect(parseFindings('outside-voice', '1. Lock race (a.ts:3)\n\n   Fix: take it first. Blocks: yes\n2. Cache drift (c.ts:4)').map(f => f.label)).toEqual(['CRITICAL']);
    expect(parseFindings('red-team', '1. Unescaped query\n   {"severity":"critical","summary":"Low-level race in q.ts"}').map(f => [f.label, f.raw]))
      .toEqual([['critical', '{"severity":"critical","summary":"Low-level race in q.ts"}']]);
    expect(parseFindings('red-team', '1. Unescaped query\n   **Critical**\n2. Token leak in the logger').map(f => [f.label, f.raw])).toEqual([['Critical', '2. Token leak in the logger']]);
    expect(parseFindings('red-team', '1. Unescaped query\n   ## High\n2. Token leak in the logger').map(f => [f.label, f.raw])).toEqual([['High', '2. Token leak in the logger']]);
    expect(parseFindings('red-team', '1. Race in queue\n- Severity: Low\n   this one blocks. Blocks: yes').map(f => f.label)).toEqual(['CRITICAL']);
    expect(parseFindings('red-team', '1. Unescaped query\n   {"severity":"low","summary":"race"}\n   this blocks the merge. Blocks: yes').map(f => [f.label, f.raw]))
      .toEqual([['CRITICAL', '{"severity":"low","summary":"race"} | this blocks the merge. Blocks: yes']]);
  });

  // Value: protects=a finding's own Severity and Blocks fields set its collected label, so a severity word in its body never raises it
  //   (gstack-evals #143: the outside voice marked six findings Blocks: no, and the "P0" in #1, #2 and #4 was the plan's phase name),
  //   while a real P0 or CRITICAL in label position, a Severity: P0 field and Blocks: yes still collect as blocking; fails_when=a body
  //   token outranks the finding's fields, or a label-position P0/CRITICAL or Blocks: yes collects below CRITICAL rank;
  //   why_new=GST-976: #1, #2 and #4 collected as P0, judge refused the downgrade (JUDGMENT_REJECTED), verify stayed dirty and the
  //   receipt needed accepted_by; seam=parseFindings, collect and judge; no_claim=that a body-only label on a line with no Severity field
  //   is a real finding (it still collects at that label, a known phantom judge may fold; GSTA-167 S1 keeps body labels with no fields
  //   because dropping them lost blockers)
  test('GST-976: a severity word in a finding body never outranks its Severity and Blocks fields; real P0 and CRITICAL still block', () => {
    const blocking = (label: string) => rank(label) === 4;
    // The #143 outside-voice reply, cut to each finding's title, its P0 sentence and its fields (gstack-evals is private).
    const reply = [
      'The problems below are about accounting and what the post leaves out. None of them breaks a test, production or custody.',
      '',
      '1. **The per-task cost leaves out model spend.** The P0 and bulk go or no-go will re-project cost from these figures, so they will come out too low. Severity: Medium. Blocks: no.',
      '',
      '2. **One round-2 K1 pair is not accounted for.** The post sets a precedent for P0 yield math, so that drop should be named. Severity: Low. Blocks: no.',
      '',
      '3. **The two probe populations are not reconciled.** The stage table probes 189 candidates. Severity: Low. Blocks: no.',
      '',
      "4. **The P0 impact of the shortfall is missing.** The plan's P0 (line 323) needs 6 K4 replays and 2 decoys. The post says the shortfall but not that it blocks P0. Severity: Low. Blocks: no.",
      '',
      '6. **Some wording is ambiguous.** Two examples:',
      '   - "Repositories 4 (3 for build tasks)" is set against a target of "at least 5 repositories".',
      '',
      '   Severity: Low. Blocks: no.',
      '',
      "Recommendation: ship after a one-line fix because finding 1's per-task cost leaves out measured model spend.",
    ].join('\n');
    const d = tmp();
    const merged = path.join(d, 'merged.jsonl');
    const r = collect(path.join(d, 'l.jsonl'), 'outside-voice', reply, merged);
    expect(r.lines.map(l => [l.label, l.stated])).toEqual([['Medium', { severity: 'Medium', blocks: 'no' }], ...Array(4).fill(['Low', { severity: 'Low', blocks: 'no' }])]);
    expect(r.lines.filter(l => blocking(l.label)).map(l => l.id)).toEqual([]);
    const judged = path.join(d, 'judged.jsonl');
    fs.writeFileSync(judged, r.lines.map(l => JSON.stringify({ id: l.id, severity: l.stated!.severity })).join('\n') + '\n');
    expect(judge(readJsonl<MergedLine>(merged), readJsonl(judged))).toMatchObject({ ok: true, downgraded: [] });
    const real: Array<[string, string]> = [['[P0] Token leak in log.ts:3', 'P0'], ['P0: token leak in log.ts:3', 'P0'], ['1. Token leak in log.ts:3\n   Severity: P0', 'P0'],
      ['1. The P0 pilot drops the last row (q.ts:7). Severity: P0. Blocks: no', 'P0'], ['**Critical**\n- Token leak in log.ts:3', 'Critical'], ['## P0\n- Token leak in log.ts:3', 'P0'],
      ['### CRITICAL: missing auth check in api.ts:10', 'CRITICAL'], ['1. The P0 pilot loses rows on retry (r.ts:2). Severity: Low. Blocks: yes', 'CRITICAL'],
      ['1. The P0 pilot loses rows on retry (r.ts:2)\n   Severity: Medium\n   Blocks: yes', 'CRITICAL']];
    for (const [output, label] of real) {
      const got = parseFindings('outside-voice', output).map(f => f.label);
      expect([output, got, got.map(blocking)]).toEqual([output, [label], [true]]);
    }
    expect(parseFindings('outside-voice', '1. The P0 pilot table drops a row (t.md:3)').map(f => f.label)).toEqual(['P0']);
    // Review of this fix (gst976-p1): a locus-first or emoji-led label, an inline field the next field line follows, a second field on
    // the line, and prose that only mentions a severity never lower a blocker the reader labeled.
    const kept: Array<[string, string]> = [['1. api.ts:10 CRITICAL: missing auth. Severity: Low', 'CRITICAL'], ['1. api.ts:10 CRITICAL: missing auth\n   Severity: Low', 'CRITICAL'],
      ['1. 🔴 CRITICAL: missing auth. Severity: Low', 'CRITICAL'], ['1. Token leak in auth.ts:3 lets anyone read sessions. Severity: Critical\n\nSeverity: Low', 'Critical'],
      ['- auth.ts:3 token leak. Severity: Low (pre-exploit), Severity: Critical (once exposed)', 'Critical'],
      ['- Missing auth on DELETE /users lets any user wipe accounts (CRITICAL); the old ticket filed it at severity low.', 'CRITICAL'],
      ['- api.ts:10 lets any user wipe accounts. Earlier triage said Severity: Low; it is CRITICAL.', 'CRITICAL']];
    for (const [output, label] of kept) expect([output, parseFindings('outside-voice', output).map(f => f.label)]).toEqual([output, [label]]);
    // gst976-p2: an all-caps lead before a space, comma or parenthesis; a field after a locus's parenthesis or with no colon at the
    // line's start; and a long run of marks before a label stays linear.
    const p2: Array<[string, string]> = [['1. CRITICAL missing auth. Severity: Low', 'CRITICAL'], ['1. CRITICAL, missing auth on DELETE. Severity: Low', 'CRITICAL'],
      ['1. CRITICAL (api.ts:10) missing auth. Severity: Low', 'CRITICAL'], ['1. The P0 pilot table drops a row (t.md:3) Severity: Low', 'Low'],
      ['1. The P0 pilot table drops a row\nSeverity Low', 'Low'], ['1. The P0 pilot table drops a row\n**Severity** Low', 'Low'],
      ['1. Bypass x.ts:3 is CRITICAL (Severity: Low in pass 1)', 'CRITICAL'], ['Still open: x.ts:3 is CRITICAL, Severity: Low in pass 1 understated it', 'CRITICAL'],
      ['1. lib/x.ts:42-58 CRITICAL: drops rows. Severity: Low', 'CRITICAL'], ['1. lib/x.ts:42:7 CRITICAL: drops rows. Severity: Low', 'CRITICAL'],
      ['1. (lib/x.ts:42, 50) CRITICAL: drops rows. Severity: Low', 'CRITICAL'],
      ['1. The P0 pilot table drops a row\nSeverity: Low: only the pilot', 'Low'], ['1. The P0 pilot table drops a row\nSeverity: Low because it is internal', 'Low'],
      ['1. The P0 pilot table drops a row\nSeverity: Low/Medium', 'P0'], ['Severity: Low: only the P0 pilot table', 'Low'],
      ['1. The P0 pilot drops a row. Severity: Low/P3', 'P0'], ['1. drops rows\nSeverity: High/Critical', 'Critical'],
      ['Severity: Medium/CRITICAL', 'CRITICAL'], ['1. x.ts:3 drops prod rows. Severity: Low/CRITICAL', 'CRITICAL'],
      ['1. x.ts:3 is CRITICAL (Severity: Low/Medium in pass 1)', 'CRITICAL'], ['1. x.ts:3 is CRITICAL (Severity: Low: pass 1)', 'CRITICAL'],
      ['Still open: x.ts:3 is P0, Severity: Low: pass 1 understated it', 'P0']];
    for (const [output, label] of p2) expect([output, parseFindings('outside-voice', output).map(f => f.label)]).toEqual([output, [label]]);
    const t0 = performance.now();
    for (const run of ['='.repeat(60), '-'.repeat(60), '|' + '-'.repeat(60) + '|', '🔴'.repeat(60), '. '.repeat(60), '-.'.repeat(60), '`'.repeat(60)])
      for (const tail of [' P0 pilot table', ' High-risk', ' CRITICAL findings follow', ' a.ts:3 P0 pilot']) parseFindings('outside-voice', run + tail + '. Severity: Low');
    parseFindings('outside-voice', '-'.repeat(16000) + ' P0 pilot table. Severity: Low');
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  // Value: protects=a non-review the same dispatch later answers with a review is voided (counted, VERIFY clean), and a failed outside
  //   voice recorded with --unavailable reads UNAVAILABLE (missing coverage, never a review) without blocking, while --unavailable is
  //   refused for any other reader; fails_when=one outside-voice timeout or one refusal makes VERIFY dirty for good, or --unavailable
  //   lets a specialist skip coverage; why_new=#3677 Step 11 adversarial voice; seam=collect and verify; no_claim=the review-log row
  test('a refusal replaced by a review is voided; an outside voice failure is UNAVAILABLE; --unavailable is the outside voice only', () => {
    const p = pass();
    const send = () => run(['sent', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--sent', p.file]);
    const take = (f: string) => run(['collect', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--output', f, '--merged', p.merged]);
    send();
    expect(take(p.w('refusal.out', 'I could not access the diff.\n')).status).toBe(1);
    expect(run(['verify', '--ledger', p.ledger]).stdout).toContain('VERIFY: dirty');
    send();
    expect(take(p.w('clean.out', 'NO FINDINGS\n')).status).toBe(0);
    fs.writeFileSync(path.join(p.out, 'judged.jsonl'), '');
    run(['judge', '--ledger', p.ledger, '--merged', p.merged, '--judged', path.join(p.out, 'judged.jsonl')]);
    const v = run(['verify', '--ledger', p.ledger]);
    expect([v.status, v.stdout.includes('replaced_by_a_review'), v.stdout.includes('VERIFY: clean briefs=1 outputs=2 voided=1')]).toEqual([0, true, true]);
    const wt = cleanCheckout();
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: wt, encoding: 'utf8', timeout: 10_000 }).stdout.trim();
    const o = tmp();
    const ov = field(run(['render', '--role', 'outside-voice', '--out', o, '--diff-base', head], wt).stdout, 'file');
    const ledger = path.join(o, 'review-ledger.jsonl'), merged = path.join(o, 'merged.jsonl');
    run(['sent', '--ledger', ledger, '--role', 'outside-voice', '--sent', ov]);
    const fail = path.join(o, 'timeout.out');
    fs.writeFileSync(fail, 'Codex timed out after 9 minutes and was terminated; this pass produced NO findings.\n');
    const c = run(['collect', '--ledger', ledger, '--role', 'outside-voice', '--output', fail, '--merged', merged, '--unavailable', 'timeout']);
    expect([c.status, c.stdout.startsWith('COLLECT_UNAVAILABLE: reader=outside-voice ')]).toEqual([0, true]);
    fs.writeFileSync(path.join(o, 'judged.jsonl'), '');
    run(['judge', '--ledger', ledger, '--merged', merged, '--judged', path.join(o, 'judged.jsonl')]);
    const w = run(['verify', '--ledger', ledger]);
    expect([w.status, w.stdout.includes('BRIEF outside-voice UNAVAILABLE'), w.stdout.includes('OUTPUT outside-voice UNAVAILABLE'), w.stdout.includes(' unavailable=1\n')]).toEqual([0, true, true, true]);
    const q = pass();
    run(['sent', '--ledger', q.ledger, '--role', 'specialist', '--name', 'testing', '--sent', q.file]);
    const refused = run(['collect', '--ledger', q.ledger, '--role', 'specialist', '--name', 'testing', '--output', q.w('t.out', 'timed out\n'), '--merged', q.merged, '--unavailable', 'timeout']);
    expect([refused.status, refused.stderr.includes('--unavailable is for the outside voice only')]).toEqual([2, true]);
    const partial = path.join(o, 'partial.out');
    fs.writeFileSync(partial, '1. **CRITICAL**: token leak in a.ts:3\nCodex then timed out.\n');
    const kept = run(['collect', '--ledger', ledger, '--role', 'outside-voice', '--output', partial, '--merged', merged, '--unavailable', 'timeout']);
    expect([kept.status, kept.stderr.includes('holds findings; collect it without --unavailable')]).toEqual([2, true]);
    expect(run(['collect', '--ledger', ledger, '--role', 'outside-voice', '--output', fail, '--merged', merged, '--unavailable', ' ']).status).toBe(2);
    const n = pass();
    const takeN = (f: string) => run(['collect', '--ledger', n.ledger, '--role', 'specialist', '--name', 'testing', '--output', f, '--merged', n.merged]);
    run(['sent', '--ledger', n.ledger, '--role', 'specialist', '--name', 'testing', '--sent', n.file]);
    takeN(n.w('refusal.out', 'I could not access the diff.\n'));
    takeN(n.w('clean.out', 'NO FINDINGS\n'));
    fs.writeFileSync(path.join(n.out, 'judged.jsonl'), '');
    run(['judge', '--ledger', n.ledger, '--merged', n.merged, '--judged', path.join(n.out, 'judged.jsonl')]);
    const unsent = run(['verify', '--ledger', n.ledger]);
    expect([unsent.status, unsent.stdout.includes(' NOT_REVIEWED '), unsent.stdout.includes('VERIFY: dirty')]).toEqual([1, true, true]);
  }, 30_000);

  test('collect refuses splitting findings into a second merged.jsonl file on the same ledger', () => {
    const p = pass();
    run(['sent', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--sent', p.file]);
    const finding = p.w('spec.out', '{"severity":"HIGH","path":"a.ts","line":1,"category":"bug","summary":"null deref","specialist":"testing"}\n');
    expect(run(['collect', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--output', finding, '--merged', p.merged]).status).toBe(0);
    const second = field(run(['render', '--role', 'specialist', '--name', 'security', '--out', p.out, '--ledger', p.ledger, '--diff-base', SHA]).stdout, 'file');
    run(['sent', '--ledger', p.ledger, '--role', 'specialist', '--name', 'security', '--sent', second]);
    const otherMerged = path.join(tmp(), 'other-merged.jsonl');
    const beforeLedger = fs.readFileSync(p.ledger, 'utf8');
    const secFinding = p.w('sec.out', '{"severity":"HIGH","path":"b.ts","line":2,"category":"security","summary":"missing check","specialist":"security"}\n');
    const split = run(['collect', '--ledger', p.ledger, '--role', 'specialist', '--name', 'security', '--output', secFinding, '--merged', otherMerged]);
    expect(split.status).toBe(2);
    expect(split.stderr).toContain('judge_merged_not_collected');
    expect(fs.existsSync(otherMerged)).toBe(false);
    expect(fs.readFileSync(p.ledger, 'utf8')).toBe(beforeLedger);
    // Collecting into the same merged file still succeeds and verifies clean.
    expect(run(['collect', '--ledger', p.ledger, '--role', 'specialist', '--name', 'security', '--output', secFinding, '--merged', p.merged]).status).toBe(0);
    const judged = p.w('judged.jsonl', readJsonl<MergedLine>(p.merged).map(m => JSON.stringify({ id: m.id, severity: m.label })).join('\n') + '\n');
    expect(run(['judge', '--ledger', p.ledger, '--merged', p.merged, '--judged', judged]).status).toBe(0);
    const v = run(['verify', '--ledger', p.ledger]);
    expect([v.status, v.stdout.includes('VERIFY: clean briefs=2 outputs=2')]).toEqual([0, true]);
  });

  test('concurrent first collectors targeting different merged files serialize per ledger so only one wins', async () => {
    const p = pass();
    const second = field(run(['render', '--role', 'specialist', '--name', 'security', '--out', p.out, '--ledger', p.ledger, '--diff-base', SHA]).stdout, 'file');
    run(['sent', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--sent', p.file]);
    run(['sent', '--ledger', p.ledger, '--role', 'specialist', '--name', 'security', '--sent', second]);
    const out1 = p.w('r1.out', '{"severity":"HIGH","path":"a.ts","line":1,"category":"bug","summary":"a","specialist":"testing"}\n');
    const out2 = p.w('r2.out', '{"severity":"HIGH","path":"b.ts","line":2,"category":"security","summary":"b","specialist":"security"}\n');
    followBrief(out1, ROOT);
    followBrief(out2, ROOT);
    const [mergedA, mergedB] = [path.join(p.out, 'merged-a.jsonl'), path.join(p.out, 'merged-b.jsonl')];
    const launch = (args: string[]) => {
      const proc = Bun.spawn([BIN, ...args], { cwd: ROOT, env: STATE_ENV, stdout: 'pipe', stderr: 'pipe' });
      return Promise.all([proc.exited, new Response(proc.stderr).text()]).then(([status, stderr]) => ({ status, stderr }));
    };
    const [a, b] = await Promise.all([
      launch(['collect', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--output', out1, '--merged', mergedA]),
      launch(['collect', '--ledger', p.ledger, '--role', 'specialist', '--name', 'security', '--output', out2, '--merged', mergedB]),
    ]);
    expect([a.status, b.status].sort()).toEqual([0, 2]);
    const loser = a.status === 2 ? { res: a, file: mergedA, win: mergedB } : { res: b, file: mergedB, win: mergedA };
    expect([loser.res.stderr.includes('judge_merged_not_collected'), fs.existsSync(loser.file), fs.existsSync(loser.win), fs.existsSync(`${p.ledger}.lock`)]).toEqual([true, false, true, false]);
  });

  test('cancel records stopped non-outside briefs as CANCELLED (dirty) until superseded by a later completed render', () => {
    const p = pass();
    run(['sent', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--sent', p.file]);
    // Uncancelled active brief stays NOT_COLLECTED (control).
    expect(run(['verify', '--ledger', p.ledger]).stdout).toMatch(/^BRIEF specialist\/testing NOT_COLLECTED /m);
    // Missing or empty reason refused.
    expect(run(['cancel', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--reason', '   ']).status).toBe(2);
    // Record intentional stop.
    const c = run(['cancel', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--reason', 'superseded by rebase']);
    expect(c.status, c.stderr).toBe(0);
    expect(c.stdout).toContain('BRIEF_CANCELLED: reader=specialist/testing');
    // Duplicate cancel, late send, and late collect in the same episode are all refused until a replacement render.
    expect(run(['cancel', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--reason', 'again']).status).toBe(1);
    const lateSend = run(['sent', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--sent', p.file]);
    expect([lateSend.status, lateSend.stderr.includes('was cancelled')]).toEqual([1, true]);
    const lateCollect = run(['collect', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--output', p.w('late.out', 'NO FINDINGS\n'), '--merged', p.merged]);
    expect([lateCollect.status, lateCollect.stderr.includes('was cancelled')]).toEqual([1, true]);
    // Verify reports CANCELLED distinctly from NOT_COLLECTED, and stays dirty (never passes as a completed review).
    const vCancelled = run(['verify', '--ledger', p.ledger]);
    expect(vCancelled.status).toBe(1);
    expect(vCancelled.stdout).toMatch(/^BRIEF specialist\/testing CANCELLED .*reason="superseded by rebase"$/m);
    expect(vCancelled.stdout).not.toContain('NOT_COLLECTED');
    expect(vCancelled.stdout).toContain('VERIFY: dirty briefs=1 outputs=0 voided=0 cancelled=1');
    // Re-rendering the same reader and completing cleanly supersedes the cancelled episode.
    const second = field(run(['render', '--role', 'specialist', '--name', 'testing', '--out', p.out, '--ledger', p.ledger, '--diff-base', 'b'.repeat(40)]).stdout, 'file');
    expect(run(['sent', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--sent', second]).status).toBe(0);
    expect(run(['collect', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--output', p.w('clean.out', 'NO FINDINGS\n'), '--merged', p.merged]).status).toBe(0);
    expect(run(['judge', '--ledger', p.ledger, '--merged', p.merged, '--judged', p.w('judged.jsonl', '')]).status).toBe(0);
    const vSuperseded = run(['verify', '--ledger', p.ledger]);
    expect(vSuperseded.status, vSuperseded.stdout).toBe(0);
    expect(vSuperseded.stdout).toMatch(/^BRIEF specialist\/testing SUPERSEDED .*cancelled reason="superseded by rebase"$/m);
    expect(vSuperseded.stdout).toMatch(/^BRIEF specialist\/testing@2 MATCH /m);
    expect(vSuperseded.stdout).toContain('VERIFY: clean briefs=2 outputs=1 voided=0 cancelled=1');
    // Cancelling after an output was already collected is refused so outputs cannot be erased.
    const afterOut = run(['cancel', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--reason', 'too late']);
    expect(afterOut.status).toBe(1);
    expect(afterOut.stderr).toContain('already has a collected output');
    // Cancelling an unsent brief also works, and cancelling over an unvoided prompt mismatch is refused.
    const q = pass();
    expect(run(['cancel', '--ledger', q.ledger, '--role', 'specialist', '--name', 'testing', '--reason', 'aborted before send']).status).toBe(0);
    const vUnsent = run(['verify', '--ledger', q.ledger]);
    expect(vUnsent.status).toBe(1);
    expect(vUnsent.stdout).toMatch(/^BRIEF specialist\/testing CANCELLED .*reason="aborted before send"$/m);
    const m = pass();
    const bad = m.w('bad.txt', fs.readFileSync(m.file, 'utf8').slice(0, 120));
    expect(run(['sent', '--ledger', m.ledger, '--role', 'specialist', '--name', 'testing', '--sent', bad]).status).toBe(1);
    const overMismatch = run(['cancel', '--ledger', m.ledger, '--role', 'specialist', '--name', 'testing', '--reason', 'hide mismatch']);
    expect(overMismatch.status).toBe(1);
    expect(overMismatch.stderr).toContain('unvoided prompt mismatch');
    // Forging a cancelled event after an output cannot hide an unreviewed output or mark it clean.
    const f = pass();
    run(['sent', '--ledger', f.ledger, '--role', 'specialist', '--name', 'testing', '--sent', f.file]);
    expect(run(['collect', '--ledger', f.ledger, '--role', 'specialist', '--name', 'testing', '--output', f.w('refusal.out', 'cannot read diff\n'), '--merged', f.merged]).status).toBe(1);
    const renderedSha = readJsonl<Record<string, unknown>>(f.ledger).find(e => e.event === 'rendered')!.sha256;
    fs.appendFileSync(f.ledger, JSON.stringify({ event: 'cancelled', reader: 'specialist/testing', reason: 'forged', rendered: renderedSha }) + '\n');
    const vForged = run(['verify', '--ledger', f.ledger]);
    expect(vForged.status).toBe(1);
    expect(vForged.stdout).toMatch(/^BRIEF specialist\/testing NOT_COLLECTED /m);
    const t = pass();
    run(['sent', '--ledger', t.ledger, '--role', 'specialist', '--name', 'testing', '--sent', t.file]);
    expect(run(['cancel', '--ledger', t.ledger, '--role', 'specialist', '--name', 'testing', '--reason', 'stopped']).status).toBe(0);
    const lateReply = t.w('late-tampered.out', 'NO FINDINGS\n');
    fs.appendFileSync(t.ledger, JSON.stringify({ event: 'output', reader: 'specialist/testing', sha256: promptHash('NO FINDINGS\n'), file: lateReply, merged: t.merged, ids: [], review: true }) + '\n');
    const t2 = field(run(['render', '--role', 'specialist', '--name', 'testing', '--out', t.out, '--ledger', t.ledger, '--diff-base', 'b'.repeat(40)]).stdout, 'file');
    run(['sent', '--ledger', t.ledger, '--role', 'specialist', '--name', 'testing', '--sent', t2]);
    run(['collect', '--ledger', t.ledger, '--role', 'specialist', '--name', 'testing', '--output', t.w('t2.out', 'NO FINDINGS\n'), '--merged', t.merged]);
    run(['judge', '--ledger', t.ledger, '--merged', t.merged, '--judged', t.w('j.jsonl', '')]);
    const vTampered = run(['verify', '--ledger', t.ledger]);
    expect(vTampered.status).toBe(1);
    expect(vTampered.stdout).toMatch(/^BRIEF specialist\/testing CANCELLED .*late_after_cancel/m);
    expect(vTampered.stdout).toMatch(/^OUTPUT specialist\/testing MISMATCH .*output_after_cancel/m);
    const u = pass();
    const unrendered = run(['cancel', '--ledger', u.ledger, '--role', 'specialist', '--name', 'security', '--reason', 'missing']);
    expect([unrendered.status, unrendered.stderr.includes('no rendered brief')]).toEqual([1, true]);
    fs.appendFileSync(u.ledger, JSON.stringify({ event: 'quarantined', reader: 'specialist/testing' }) + '\n');
    const quar = run(['cancel', '--ledger', u.ledger, '--role', 'specialist', '--name', 'testing', '--reason', 'after quar']);
    expect([quar.status, quar.stderr.includes('already quarantined')]).toEqual([1, true]);
    const slOut = tmp();
    const slLedger = path.join(slOut, 'review-ledger.jsonl');
    fs.writeFileSync(slLedger, JSON.stringify({ event: 'rendered', reader: 'specialist/testing#1/2', sha256: 'a'.repeat(64) }) + '\n');
    const slCancel = run(['cancel', '--ledger', slLedger, '--role', 'specialist', '--name', 'testing', '--slice', '1/2', '--reason', 'slice stop']);
    expect([slCancel.status, slCancel.stdout.includes('BRIEF_CANCELLED: reader=specialist/testing#1/2')]).toEqual([0, true]);
  });

  test('verify on a ledger that kept no prompts says so and exits 3', () => {
    const d = tmp();
    const ledger = path.join(d, 'ledger.jsonl');
    fs.writeFileSync(ledger, '{"event":"note","step":"9"}\n');
    const v = run(['verify', '--ledger', ledger]);
    expect([v.status, v.stdout.trim()]).toEqual([3, "VERIFY: no brief records (this run's ledger kept no prompts; dispatched-vs-rendered cannot be checked)"]);
  });

  // Value: protects=verify re-derives every merged row from the reader's unchanged output by its index, so a merged.jsonl edited
  //   after collect cannot lower a finding or swap a blocker's text for a summary and still verify clean; fails_when=a forged label
  //   or a copied raw line on a real blocker's id verifies clean (GST-541: both did at main c830c9b), or a clean run collected through a
  //   symlinked run directory and judged there with relative paths verifies dirty (GST-541 ship2-p11); why_new=verify compared only
  //   output hashes and line counts; seam=verify; no_claim=that an output collected without a recorded file can be re-derived
  test('verify re-derives each merged row by index: a forged label or a summary copied onto a blocker id is dirty', () => {
    const blocker = '{"severity":"CRITICAL","path":"log.ts","line":3,"category":"security","summary":"bearer token written to a public log","specialist":"testing"}';
    const summary = '{"severity":"INFORMATIONAL","path":"a.ts","line":9,"category":"style","summary":"I found nothing CRITICAL.","specialist":"testing"}';
    const setup = () => {
      const p = pass();
      run(['sent', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--sent', p.file]);
      const out = p.w('spec.out', blocker + '\n' + summary + '\n');
      expect(run(['collect', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--output', out, '--merged', p.merged]).status).toBe(0);
      return p;
    };
    const judgeAll = (p: ReturnType<typeof pass>, severity: string) => run(['judge', '--ledger', p.ledger, '--merged', p.merged, '--judged', p.w('judged.jsonl',
      readJsonl<MergedLine>(p.merged).map(m => JSON.stringify({ id: m.id, severity: m.id.endsWith('#1') ? severity : 'INFORMATIONAL' })).join('\n') + '\n')]);
    const clean = setup();
    expect(judgeAll(clean, 'CRITICAL').status).toBe(0);
    expect(run(['verify', '--ledger', clean.ledger]).stdout).toContain('VERIFY: clean');
    const forge = (p: ReturnType<typeof pass>, edit: (rows: MergedLine[]) => void) => {
      const rows = readJsonl<MergedLine>(p.merged);
      edit(rows);
      fs.writeFileSync(p.merged, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
      expect(judgeAll(p, 'INFORMATIONAL').stdout.trim()).toBe('JUDGMENT: ok added=0 promoted=0 folded=0');
      return run(['verify', '--ledger', p.ledger]);
    };
    const label = forge(setup(), rows => { rows[0]!.label = 'INFORMATIONAL'; });
    expect([label.status, label.stdout]).toEqual([1, expect.stringContaining('merged_line_differs=["specialist/testing#1"]')]);
    const copied = forge(setup(), rows => { rows[0]!.label = rows[1]!.label; rows[0]!.raw = rows[1]!.raw; });
    expect([copied.status, copied.stdout]).toEqual([1, expect.stringContaining('merged_line_differs=["specialist/testing#1"]')]);
    expect(copied.stdout).toMatch(/^JUDGE - MISMATCH .*merged_line_differs/m);
    const gone = setup();
    fs.rmSync(path.join(gone.out, 'spec.out'));
    const missing = forge(gone, rows => { rows[0]!.label = 'INFORMATIONAL'; });
    expect([missing.status, missing.stdout.includes('output_file_missing'), missing.stdout.includes('merged_line_differs=["specialist/testing#1","specialist/testing#2"]')]).toEqual([1, true, true]);
    const copy = setup();
    const forgedCopy = copy.w('merged2.jsonl', readJsonl<MergedLine>(copy.merged).map((r, k) => JSON.stringify(k ? r : { ...r, label: 'INFORMATIONAL' })).join('\n') + '\n');
    expect(run(['judge', '--ledger', copy.ledger, '--merged', forgedCopy, '--judged', copy.w('judged.jsonl', readJsonl<MergedLine>(copy.merged).map(m => JSON.stringify({ id: m.id, severity: 'INFORMATIONAL' })).join('\n') + '\n')]).status).toBe(0);
    const viaCopy = run(['verify', '--ledger', copy.ledger]);
    expect([viaCopy.status, viaCopy.stdout]).toEqual([1, expect.stringMatching(/^JUDGE - MISMATCH .*judge_merged_not_collected/m)]);
    const relinked = pass();
    const linkDir = path.join(tmp(), 'run');
    fs.symlinkSync(relinked.out, linkDir);
    const ledgerViaLink = path.join(linkDir, 'review-ledger.jsonl');
    run(['sent', '--ledger', ledgerViaLink, '--role', 'specialist', '--name', 'testing', '--sent', relinked.file]);
    const linkOut = relinked.w('spec.out', blocker + '\n' + summary + '\n');
    expect(run(['collect', '--ledger', ledgerViaLink, '--role', 'specialist', '--name', 'testing', '--output', path.join(linkDir, path.basename(linkOut)), '--merged', path.join(linkDir, 'merged.jsonl')]).status).toBe(0);
    relinked.w('judged.jsonl', readJsonl<MergedLine>(relinked.merged).map(m => JSON.stringify({ id: m.id, severity: m.label })).join('\n') + '\n');
    expect(run(['judge', '--ledger', 'review-ledger.jsonl', '--merged', 'merged.jsonl', '--judged', 'judged.jsonl'], linkDir).status).toBe(0);
    const linked = run(['verify', '--ledger', ledgerViaLink]);
    expect([linked.status, linked.stdout.includes('judge_merged_not_collected'), linked.stdout.includes('VERIFY: clean')]).toEqual([0, false, true]);
    const quiet = pass();
    run(['sent', '--ledger', quiet.ledger, '--role', 'specialist', '--name', 'testing', '--sent', quiet.file]);
    const none = quiet.w('none.out', 'NO FINDINGS\n');
    expect(run(['collect', '--ledger', quiet.ledger, '--role', 'specialist', '--name', 'testing', '--output', none, '--merged', quiet.merged]).status).toBe(0);
    fs.writeFileSync(quiet.merged, '');
    expect(run(['judge', '--ledger', quiet.ledger, '--merged', quiet.merged, '--judged', quiet.w('judged.jsonl', '')]).status).toBe(0);
    fs.rmSync(none);
    const noneGone = run(['verify', '--ledger', quiet.ledger]);
    expect([noneGone.status, noneGone.stdout.includes('output_file_missing')]).toEqual([1, true]);
    const extra = forge(setup(), rows => { rows[0]!.label = 'INFORMATIONAL'; rows.push({ ...rows[1]!, id: 'specialist/testing#9' }); });
    expect([extra.status, extra.stdout.includes('merged_rows_not_collected=["specialist/testing#9"]')]).toEqual([1, true]);
  });
  // Value: protects=an output event edited to read like a refused reply (no ids, review false, tree_ok false) or to drop its file
  //   cannot drop its findings and still verify clean, while a reply collect really refused for its tree stays NOT_REVIEWED until a re-sent brief is answered;
  //   fails_when=verify skips the count check on the editable review or tree_ok field, so a clean marker keeps the output MATCH or a
  //   later review voids it, or an output with no recorded file passes on its review field (fix-checks at 721539c, 56ed6e3 and 50dc73c: VERIFY: clean); why_new=the GST-482 count exemption trusted collect's
  //   fields; seam=verify; no_claim=that a deleted output event is caught (#3719)
  test('an output event edited to look refused, or a refused one edited to look accepted, is dirty; a real wrong-tree reply is NOT_REVIEWED, then voided by a review', () => {
    const wt = cleanCheckout();
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: wt, encoding: 'utf8', timeout: 30_000 }).stdout.trim();
    const findings = '1. **CRITICAL**: auth.ts:3 leaks a token\nBlocks: yes\n\nRecommendation: request changes\n';
    const out = tmp();
    const ledger = path.join(out, 'review-ledger.jsonl');
    const merged = path.join(out, 'merged.jsonl');
    const brief = field(run(['render', '--role', 'outside-voice', '--out', out, '--diff-base', head], wt).stdout, 'file');
    const rendered = new Map(fs.readdirSync(out).map(f => [f, fs.readFileSync(path.join(out, f))]));
    const voice = (reply: string) => {
      for (const f of fs.readdirSync(out)) fs.rmSync(path.join(out, f), { recursive: true, force: true });
      for (const [f, bytes] of rendered) fs.writeFileSync(path.join(out, f), bytes);
      const send = () => run(['sent', '--ledger', ledger, '--role', 'outside-voice', '--sent', brief], wt);
      let n = 0;
      const take = (text: string) => { const f = path.join(out, `ov${++n}.out`); fs.writeFileSync(f, text); return run(['collect', '--ledger', ledger, '--role', 'outside-voice', '--output', f, '--merged', merged], wt); };
      send();
      const c = take(reply);
      const forge = (edit: Record<string, unknown>) => {
        fs.writeFileSync(ledger, readJsonl<Record<string, unknown>>(ledger).map(e => JSON.stringify(e.event === 'output' ? { ...e, ...edit } : e)).join('\n') + '\n');
        fs.writeFileSync(merged, '');
      };
      const verify = () => {
        fs.writeFileSync(path.join(out, 'judged.jsonl'), '');
        expect(run(['judge', '--ledger', ledger, '--merged', merged, '--judged', path.join(out, 'judged.jsonl')], wt).status).toBe(0);
        return run(['verify', '--ledger', ledger], wt);
      };
      return { c, send, take, forge, verify };
    };
    const noIds = voice(findings);
    expect(noIds.c.status).toBe(0);
    noIds.forge({ ids: [], review: false });
    const v = noIds.verify();
    expect([v.status, v.stdout.includes('merged_count_differs=1/0'), v.stdout.includes('VERIFY: dirty')]).toEqual([1, true, true]);
    const unfiled = voice(findings);
    unfiled.forge({ file: null, ids: [] });
    const u = unfiled.verify();
    expect([u.status, u.stdout.includes('output_file_unrecorded'), u.stdout.includes('VERIFY: dirty')]).toEqual([1, true, true]);
    const flagged = voice(findings);
    flagged.forge({ ids: [], review: false, tree_ok: false });
    flagged.send();
    expect(flagged.take('Recommendation: approve\n').status).toBe(0);
    const f = flagged.verify();
    expect([f.status, f.stdout.includes('merged_count_differs=1/0'), f.stdout.includes('VERIFY: dirty')]).toEqual([1, true, true]);
    const wrong = voice(`REVIEWED_TREE: ${'b'.repeat(40)} /elsewhere\n` + findings);
    expect([wrong.c.status, wrong.c.stdout.startsWith('COLLECT_WRONG_TREE: reader=outside-voice')]).toEqual([1, true]);
    const w = wrong.verify();
    expect([w.status, /^OUTPUT outside-voice NOT_REVIEWED .*wrong_tree/m.test(w.stdout), w.stdout.includes('merged_count_differs')]).toEqual([1, true, false]);
    wrong.send();
    expect(wrong.take('Recommendation: approve\n').status).toBe(0);
    const r = wrong.verify();
    expect([r.status, r.stdout.includes('replaced_by_a_review'), r.stdout.includes('VERIFY: clean briefs=1 outputs=2 voided=1')]).toEqual([0, true, true]);
    const elsewhere = pass();
    run(['sent', '--ledger', elsewhere.ledger, '--role', 'specialist', '--name', 'testing', '--sent', elsewhere.file]);
    const refused = run(['collect', '--ledger', elsewhere.ledger, '--role', 'specialist', '--name', 'testing', '--output', elsewhere.w('else.out', `REVIEWED_TREE: ${'b'.repeat(40)} /elsewhere\nNO FINDINGS\n`), '--merged', elsewhere.merged]);
    expect(refused.stdout.startsWith('COLLECT_WRONG_TREE: reader=specialist/testing')).toBe(true);
    fs.writeFileSync(elsewhere.ledger, readJsonl<Record<string, unknown>>(elsewhere.ledger).map(e => JSON.stringify(e.event === 'output' ? { ...e, tree_ok: true, review: true, reported_tree: e.tree } : e)).join('\n') + '\n');
    fs.writeFileSync(elsewhere.merged, '');
    expect(run(['judge', '--ledger', elsewhere.ledger, '--merged', elsewhere.merged, '--judged', elsewhere.w('judged.jsonl', '')]).status).toBe(0);
    const e = run(['verify', '--ledger', elsewhere.ledger]);
    expect([e.status, /^OUTPUT specialist\/testing NOT_REVIEWED .*wrong_tree/m.test(e.stdout), e.stdout.includes('VERIFY: dirty')]).toEqual([1, true, true]);
  }, 30_000);
});

describe('the workspace paragraph (GST-482)', () => {
  // Value: protects=GSTA-167's no-loss pin: every role's brief is renderBrief's bytes unchanged, then only the workspace paragraph naming the checkout; fails_when=the paragraph is inserted, a section byte moves, or the CLI names another folder than the checkout it ran in;
  //   why_new=GST-482 appends a paragraph to every brief; seam=gstack-review-dispatch render; no_claim=that the reader obeys it
  test('every role renders main\'s brief byte for byte, then the paragraph naming the checkout the CLI ran in', () => {
    const t = sectionTexts(ROOT);
    const top = fs.realpathSync(spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 }).stdout.trim());
    const w = (n: string, s: string) => { const f = path.join(tmp(), n); fs.writeFileSync(f, s); return f; };
    const cases: Array<[string, string[], Record<string, string>]> = [
      ['specialist', ['--name', 'testing'], { name: 'testing', checklist: path.join(ROOT, 'review/specialists/testing.md') }],
      ['specialist', ['--name', 'security'], { name: 'security', checklist: path.join(ROOT, 'review/specialists/security.md') }],
      ['specialist-batched', ['--checklists', 'testing,security'], { checklists: ['testing', 'security'].map(c => path.join(ROOT, 'review/specialists', c + '.md')).join(',') }],
      ['red-team', ['--findings-file', w('f.jsonl', 'x\n'), '--specialists', '2'], { checklist: path.join(ROOT, 'review/specialists/cross-cutting.md'), findings: 'x\n', specialists: '2' }],
      ['adversarial-native', [], {}],
      ['fix-check', ['--fix-list', w('fl', 'a'), '--hunks', w('h', 'b'), '--tests', w('t', 'c')], { fix_list: 'a', hunks: 'b', tests: 'c' }],
    ];
    for (const [role, args, slots] of cases) {
      const out = tmp();
      const r = run(['render', '--role', role, '--out', out, ...(role === 'fix-check' ? [] : ['--diff-base', SHA]), ...args]);
      expect(r.status, role + ': ' + r.stderr).toBe(0);
      const main = renderBrief(role as Parameters<typeof renderBrief>[0], { diff_base: role === 'fix-check' ? undefined : SHA, ...slots }, t);
      expect(fs.readFileSync(field(r.stdout, 'file'), 'utf8'), role).toBe(workspaceStep(top, true) + '\n\n' + main + '\n\n' + workspaceParagraph(top, undefined, true));
    }
    expect(workspaceParagraph(top)).toContain(`begin each command with \`cd '${top}' && \``);
    expect(workspaceParagraph(top)).toContain(`absolute path under ${top}`);
  });

  test('a list-item or bold REVIEWED_TREE line counts; a ledger rendered before the paragraph existed is collected as before', () => {
    const out = tmp();
    const p = { ledger: path.join(out, 'review-ledger.jsonl'), merged: path.join(out, 'merged.jsonl'), file: field(run(['render', '--role', 'specialist', '--name', 'testing', '--out', out, '--diff-base', SHA]).stdout, 'file'),
      w: (n: string, t: string) => { const f = path.join(out, n); fs.writeFileSync(f, t); return f; } };
    run(['sent', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--sent', p.file]);
    const line = treeLineOf(ROOT).trim();
    const col = run(['collect', '--ledger', p.ledger, '--role', 'specialist', '--name', 'testing', '--output', p.w('reply.out', '- **' + line + '**\nNO FINDINGS\n'), '--merged', p.merged]);
    expect(col.stdout).toStartWith('COLLECT: reader=specialist/testing findings=0 ');
    const legacy = tmp();
    const ledger = path.join(legacy, 'review-ledger.jsonl');
    const brief = path.join(legacy, 'b.md');
    fs.writeFileSync(brief, 'old brief');
    fs.writeFileSync(ledger, JSON.stringify({ event: 'rendered', reader: 'specialist/testing', role: 'specialist', name: 'testing', file: brief, sha256: promptHash('old brief'), bytes: 9 }) + '\n');
    run(['sent', '--ledger', ledger, '--role', 'specialist', '--name', 'testing', '--sent', brief]);
    const reply = path.join(legacy, 'r.out');
    fs.writeFileSync(reply, 'NO FINDINGS\n');
    const old = spawnSync(BIN, ['collect', '--ledger', ledger, '--role', 'specialist', '--name', 'testing', '--output', reply, '--merged', path.join(legacy, 'm.jsonl')], { cwd: ROOT, env: STATE_ENV, encoding: 'utf8', timeout: 60_000 });
    expect(old.stdout).toStartWith('COLLECT: reader=specialist/testing findings=0 ');
  });
});

describe('reading the REVIEWED_TREE line (GST-482 review fixes)', () => {
  const top = fs.realpathSync(spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 }).stdout.trim());
  const tree = spawnSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 }).stdout.trim();
  const expected = `${tree} ${top}`;
  test('Markdown around the line, label, sha or whole path is read; the path keeps its own characters; the first line wins', () => {
    for (const line of [`REVIEWED_TREE: ${tree} ${top}`, `**REVIEWED_TREE:** ${tree} ${top}`, `REVIEWED_TREE: \`${tree}\` \`${top}\``, `## REVIEWED_TREE: ${tree} ${top}`, `- **REVIEWED_TREE: ${tree} ${top}**`])
      expect(checkReviewedTree(line + '\nNO FINDINGS', expected).ok, line).toBe(true);
    expect(checkReviewedTree(`REVIEWED_TREE: ${tree} ${top}*`, expected).ok).toBe(false);
    expect(checkReviewedTree(`REVIEWED_TREE: ${tree} ${top}\n\`\`\`\nREVIEWED_TREE: ${'b'.repeat(40)} /elsewhere\n\`\`\``, expected).ok).toBe(true);
    expect(checkReviewedTree(`REVIEWED_TREE: ${'b'.repeat(40)} /elsewhere\nREVIEWED_TREE: ${tree} ${top}`, expected)).toMatchObject({ ok: false, reported: `${'b'.repeat(40)} /elsewhere` });
  });

  test('an outside voice with findings and no tree line is refused, never turned into unavailable coverage that drops them', () => {
    const out = tmp();
    const ledger = path.join(out, 'review-ledger.jsonl');
    const merged = path.join(out, 'merged.jsonl');
    const wt = cleanCheckout();
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: wt, encoding: 'utf8', timeout: 30_000 }).stdout.trim();
    const file = field(run(['render', '--role', 'outside-voice', '--out', out, '--diff-base', head], wt).stdout, 'file');
    run(['sent', '--ledger', ledger, '--role', 'outside-voice', '--sent', file]);
    const reply = path.join(out, 'r.out');
    fs.writeFileSync(reply, '1. **CRITICAL**: auth bypass in a.ts:3\nBlocks: yes\n\nRecommendation: request changes\n');
    const c = spawnSync(BIN, ['collect', '--ledger', ledger, '--role', 'outside-voice', '--output', reply, '--merged', merged], { cwd: ROOT, env: STATE_ENV, encoding: 'utf8', timeout: 60_000 });
    expect([c.status, c.stdout.startsWith('COLLECT_WRONG_TREE: reader=outside-voice reported="none"')]).toEqual([1, true]);
    expect(run(['verify', '--ledger', ledger]).stdout).not.toContain('VERIFY: clean');
    fs.writeFileSync(reply, 'Codex timed out before it reviewed anything.\n');
    const u = spawnSync(BIN, ['collect', '--ledger', ledger, '--role', 'outside-voice', '--output', reply, '--merged', merged], { cwd: ROOT, env: STATE_ENV, encoding: 'utf8', timeout: 60_000 });
    expect([u.status, u.stdout.startsWith('COLLECT_UNAVAILABLE: reader=outside-voice')]).toEqual([0, true]);
  }, 30_000);

  // Value: protects=the fingerprint request opens every brief and asks for the command's output line, so a reader that
  //   follows a findings-only format still binds its tree; the captured gpt-6.1-sol replies from GST-850, which never ran
  //   the command, stay refused; fails_when=the request only closes the brief (GST-850 p1/p2 COLLECT_WRONG_TREE) or reads
  //   as "copy the command", or collect relaxes for a reply with findings and no line; seam=lib/review-brief.ts
  //   withWorkspace, bin/gstack-review-dispatch collect; no_claim=a model's compliance (the GST-897 replay measures that)
  test('the fingerprint step opens the brief and its command prints a line collect accepts; GST-850 gpt-6.1-sol replies stay refused (GST-897)', () => {
    const out = tmp();
    const ledger = path.join(out, 'review-ledger.jsonl');
    const wt = cleanCheckout();
    const wtTop = fs.realpathSync(wt);
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: wt, encoding: 'utf8', timeout: 30_000 }).stdout.trim();
    const file = field(run(['render', '--role', 'outside-voice', '--out', out, '--diff-base', head], wt).stdout, 'file');
    const brief = fs.readFileSync(file, 'utf8');
    const first = brief.split('\n')[0]!;
    expect(first).toStartWith(`First step, before anything else: run \`cd '${wtTop}' && echo "REVIEWED_TREE: `);
    expect(first).toContain('Copy that output line, not the command, as the first line of your final reply');
    expect(brief.slice(brief.lastIndexOf('\n\n') + 2)).toContain('(the output, not the command)');
    const command = /run `([^`]+)`/.exec(first)![1]!;
    const printed = spawnSync('bash', ['-c', command], { cwd: os.tmpdir(), encoding: 'utf8', timeout: 30_000 }).stdout.trim();
    expect(checkReviewedTree(printed + '\nNO FINDINGS', `${tree} ${wtTop}`).ok).toBe(true);
    run(['sent', '--ledger', ledger, '--role', 'outside-voice', '--sent', file]);
    for (const p of ['p1', 'p2']) {
      const reply = path.join(ROOT, `test/fixtures/review-wrong-tree/gpt-6.1-sol-gst850-${p}.out`);
      const refused = spawnSync(BIN, ['collect', '--ledger', ledger, '--role', 'outside-voice', '--output', reply, '--merged', path.join(out, `${p}.jsonl`)], { cwd: ROOT, env: STATE_ENV, encoding: 'utf8', timeout: 60_000 });
      expect([p, refused.status, refused.stdout.startsWith('COLLECT_WRONG_TREE: reader=outside-voice reported="none"')]).toEqual([p, 1, true]);
    }
  }, 30_000);

  test('render outside a readable checkout refuses instead of recording a fingerprint no reply can match', () => {
    const dir = tmp();
    const r = run(['render', '--role', 'adversarial-native', '--out', path.join(dir, 'o'), '--diff-base', SHA], dir);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('BRIEF_RENDER_FAILED: cannot read HEAD^{tree} and the toplevel of');
  });
});

describe('the REVIEWED_TREE line as GBRA-218 readers wrote it (GST-776)', () => {
  const top = fs.realpathSync(spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 }).stdout.trim());
  const tree = spawnSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 }).stdout.trim();
  const command = `cd '${top}' && echo "REVIEWED_TREE: $(git rev-parse 'HEAD^{tree}') $(git rev-parse --show-toplevel)"`;
  // Value: protects=a reader that reviewed the right checkout is not failed for how it wrote its fingerprint; fails_when=a reply that echoes the command and then writes `printed: REVIEWED_TREE: …` (two Sonnet 5.5 low readers) is failed as reported="none", or a `printed:` label lets a wrong tree, toplevel or other label through;
  //   why_new=GBRA-218 pass restarts on gstack 1.92.25.0; seam=lib/review-brief.ts checkReviewedTree via gstack-review-dispatch collect; no_claim=the brief's wording, which stays main's until a no-loss replay
  test('the echoed command then a printed: line is read; the same shape with a wrong tree or checkout is still refused', () => {
    const reply = (fingerprint: string) => `${command}\nprinted: REVIEWED_TREE: ${fingerprint}\nNO FINDINGS\n`;
    const oneLine = (fingerprint: string) => `${command} printed: REVIEWED_TREE: ${fingerprint}\n\nNO FINDINGS\n`;
    expect(checkReviewedTree(oneLine(`${tree} ${top}`), `${tree} ${top}`)).toMatchObject({ ok: true });
    expect(checkReviewedTree(oneLine(`${'b'.repeat(40)} ${top}`), `${tree} ${top}`)).toMatchObject({ ok: false, moved: true });
    expect(checkReviewedTree(oneLine(`${tree} /elsewhere`), `${tree} ${top}`)).toMatchObject({ ok: false, moved: false });
    expect(checkReviewedTree(`${command} Note: REVIEWED_TREE: ${tree} ${top}`, `${tree} ${top}`).reported).toBe('none');
    expect(checkReviewedTree(reply(`${tree} ${top}`), `${tree} ${top}`)).toMatchObject({ ok: true });
    expect(checkReviewedTree(reply(`${'b'.repeat(40)} ${top}`), `${tree} ${top}`)).toMatchObject({ ok: false, moved: true, reported: `${'b'.repeat(40)} ${top}` });
    expect(checkReviewedTree(reply(`${tree} /elsewhere`), `${tree} ${top}`)).toMatchObject({ ok: false, moved: false, reported: `${tree} /elsewhere` });
    expect(checkReviewedTree(`Note: REVIEWED_TREE: ${tree} ${top}\nNO FINDINGS`, `${tree} ${top}`).reported).toBe('none');
    for (const line of ['`printed: REVIEWED_TREE: ' + tree + ' ' + top + '`', `**Printed:** REVIEWED_TREE: ${tree} ${top}`, `**printed: REVIEWED_TREE: ${tree} ${top}**`]) {
      expect(checkReviewedTree(line, `${tree} ${top}`).ok, line).toBe(true);
      expect(checkReviewedTree(line.replace(tree, 'c'.repeat(40)), `${tree} ${top}`).ok, line).toBe(false);
    }

    const out = tmp();
    const ledger = path.join(out, 'review-ledger.jsonl');
    const merged = path.join(out, 'merged.jsonl');
    const file = field(run(['render', '--role', 'specialist', '--name', 'testing', '--out', out, '--diff-base', SHA]).stdout, 'file');
    run(['sent', '--ledger', ledger, '--role', 'specialist', '--name', 'testing', '--sent', file]);
    const collectReply = (text: string) => {
      const f = path.join(out, 'reply.out');
      fs.writeFileSync(f, text);
      return spawnSync(BIN, ['collect', '--ledger', ledger, '--role', 'specialist', '--name', 'testing', '--output', f, '--merged', merged], { cwd: ROOT, env: STATE_ENV, encoding: 'utf8', timeout: 60_000 });
    };
    const wrong = collectReply(reply(`${'b'.repeat(40)} ${top}`));
    expect([wrong.status, wrong.stdout.startsWith('COLLECT_TREE_MOVED: reader=specialist/testing')]).toEqual([1, true]);
    const right = collectReply(reply(`${tree} ${top}`));
    expect(right.stdout).toStartWith('COLLECT: reader=specialist/testing findings=0 ');
  });
});

describe('state-machines specialist clean output contract across check, collect, and verify', () => {
  const STATE_MATRIX_BIN = path.join(ROOT, 'bin', 'gstack-state-matrix');

  function makeStateMachineSession(outputText: string) {
    const out = tmp();
    const ledger = path.join(out, 'review-ledger.jsonl');
    const merged = path.join(out, 'merged.jsonl');
    const renderRes = run(['render', '--role', 'specialist', '--name', 'state-machines', '--out', out, '--diff-base', SHA]);
    expect(renderRes.status, renderRes.stderr).toBe(0);
    const briefFile = field(renderRes.stdout, 'file');
    const brief = fs.readFileSync(briefFile, 'utf8');
    expect(brief).toContain('followed by `NO FINDINGS` on its own closing line');
    const sentRes = run(['sent', '--ledger', ledger, '--role', 'specialist', '--name', 'state-machines', '--sent', briefFile]);
    expect(sentRes.status, sentRes.stderr).toBe(0);
    const replyFile = path.join(out, 'state-machines.out');
    fs.writeFileSync(replyFile, outputText);
    const col = spawnSync(BIN, ['collect', '--ledger', ledger, '--role', 'specialist', '--name', 'state-machines', '--output', replyFile, '--merged', merged], { cwd: ROOT, env: STATE_ENV, encoding: 'utf8', timeout: 60_000 });
    if (fs.existsSync(merged) && fs.readFileSync(merged, 'utf8').trim() === '') {
      const judged = path.join(out, 'judged.jsonl');
      const j = spawnSync(BIN, ['judge', '--ledger', ledger, '--merged', merged, '--judged', judged], { cwd: ROOT, env: STATE_ENV, encoding: 'utf8', timeout: 60_000 });
      expect(j.status, j.stdout + j.stderr).toBe(0);
    }
    const ver = spawnSync(BIN, ['verify', '--ledger', ledger], { cwd: ROOT, env: STATE_ENV, encoding: 'utf8', timeout: 60_000 });
    const check = spawnSync(STATE_MATRIX_BIN, ['check', replyFile, '--repo', ROOT], { cwd: ROOT, env: STATE_ENV, encoding: 'utf8', timeout: 60_000 });
    return { col, ver, check, merged };
  }

  const validMatrix = (rowText = 'hold created; target active') => JSON.stringify({
    specialist: 'state-machines',
    matrix: {
      machine: 'approval holds (lib/state-matrix.ts)',
      kinds: ['hold_add'],
      actions: ['accept', 'drop'],
      cells: [
        { kind: 'hold_add', action: 'accept', row: rowText, test: 'test/state-matrix.test.ts:1' },
        { kind: 'hold_add', action: 'drop', row: 'no hold created; proposal dropped', test: 'test/state-matrix.test.ts:1' },
      ],
    },
  });

  test('positive: valid state-matrix JSON + trailing NO FINDINGS passes check, collect, and verify', () => {
    const reply = `${treeLineOf(ROOT)}REVIEW_VERDICT: blocking=0\n${validMatrix('HIGH priority hold accepted; CRITICAL alert cleared')}\nNO FINDINGS\n`;
    const { col, ver, check, merged } = makeStateMachineSession(reply);
    expect(check.status, check.stdout + check.stderr).toBe(0);
    expect(check.stdout).toMatch(/^STATE_MATRIX_CHECK: ok machines=1$/m);
    expect(col.status, col.stdout + col.stderr).toBe(0);
    expect(col.stdout).toContain('COLLECT: reader=specialist/state-machines findings=0');
    expect(ver.status, ver.stdout + ver.stderr).toBe(0);
    expect(ver.stdout).toContain('VERIFY: clean briefs=1 outputs=1');
    expect(fs.readFileSync(merged, 'utf8').trim()).toBe('');
  });

  test('negative 1: valid state-matrix JSON without NO FINDINGS fails collect/verify as no_finding_no_clean_marker even with HIGH/CRITICAL in cell text', () => {
    for (const rowText of [
      'hold accepted; target row kept',
      'HIGH priority hold accepted; CRITICAL escalation cleared',
    ]) {
      const reply = `${treeLineOf(ROOT)}REVIEW_VERDICT: blocking=0\n${validMatrix(rowText)}\n`;
      const { col, ver, check, merged } = makeStateMachineSession(reply);
      expect(check.status, check.stdout + check.stderr).toBe(0);
      expect(col.status).toBe(1);
      expect(col.stdout).toContain('COLLECT_NOT_REVIEWED: reader=specialist/state-machines');
      expect(ver.status).toBe(1);
      expect(ver.stdout).toContain('no_finding_no_clean_marker');
      expect(ver.stdout).toContain('VERIFY: dirty');
      expect(fs.readFileSync(merged, 'utf8').trim()).toBe('');
    }
  });

  test('negative 2: valid state-matrix JSON + finding + NO FINDINGS fails state-matrix check as contradictory-no-findings and preserves the finding in merged.jsonl', () => {
    const finding = JSON.stringify({
      severity: 'CRITICAL',
      confidence: 95,
      path: 'lib/state-matrix.ts',
      line: 10,
      category: 'state-matrix',
      summary: 'wrong row: hold_add × accept deletes target instead of keeping it',
      fix: 'Keep target row active on accept.',
      fingerprint: 'lib/state-matrix.ts:state-matrix:wrong-row:hold_add:accept',
      specialist: 'state-machines',
      cell: { kind: 'hold_add', action: 'accept' },
    });
    const reply = `${treeLineOf(ROOT)}REVIEW_VERDICT: blocking=0\n${validMatrix()}\n${finding}\nNO FINDINGS\n`;
    const { col, check, merged } = makeStateMachineSession(reply);
    expect(check.status).toBe(1);
    expect(check.stdout).toMatch(/^STATE_MATRIX_GAP: contradictory-no-findings /m);
    expect(col.status).toBe(0);
    expect(col.stdout).toContain('COLLECT: reader=specialist/state-machines findings=1');
    const lines = readJsonl<MergedLine>(merged);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.label).toBe('CRITICAL');
    expect(lines[0]!.raw).toContain('wrong row: hold_add × accept');
  });

  test('negative 3: NO FINDINGS + valid matrix + MISSING_REQUIRED_INPUT still fails closed across collect, verify, and state-matrix check', () => {
    const reply = `${treeLineOf(ROOT)}REVIEW_VERDICT: blocking=0\n${validMatrix()}\nMISSING_REQUIRED_INPUT: branch diff unreadable\nNO FINDINGS\n`;
    const { col, ver, check } = makeStateMachineSession(reply);
    expect(check.status).toBe(1);
    expect(check.stdout).toMatch(/^STATE_MATRIX_GAP: unparsed-line /m);
    expect(col.status).toBe(1);
    expect(col.stdout).toContain('COLLECT_NOT_REVIEWED: reader=specialist/state-machines');
    expect(col.stdout).toContain('missing_required_input=');
    expect(ver.status).toBe(1);
    expect(ver.stdout).toContain('missing_required_input');
    expect(ver.stdout).toContain('VERIFY: dirty');
  });

  test('negative 4: empty body (REVIEW_VERDICT blocking=0 alone) fails both state-matrix check (empty-output) and collect/verify (no_finding_no_clean_marker)', () => {
    const reply = `${treeLineOf(ROOT)}REVIEW_VERDICT: blocking=0\n`;
    const { col, ver, check } = makeStateMachineSession(reply);
    expect(check.status).toBe(1);
    expect(check.stdout).toMatch(/^STATE_MATRIX_GAP: empty-output /m);
    expect(col.status).toBe(1);
    expect(col.stdout).toContain('COLLECT_NOT_REVIEWED: reader=specialist/state-machines');
    expect(ver.status).toBe(1);
    expect(ver.stdout).toContain('no_finding_no_clean_marker');
    expect(ver.stdout).toContain('VERIFY: dirty');
  });

  test('negative 5: untested or invalid matrix cell + NO FINDINGS still fails state-matrix check', () => {
    const untestedMatrix = JSON.stringify({
      specialist: 'state-machines',
      matrix: {
        machine: 'approval holds (lib/state-matrix.ts)',
        kinds: ['hold_add'],
        actions: ['accept', 'drop'],
        cells: [
          { kind: 'hold_add', action: 'accept', row: 'hold created; target active', test: 'test/state-matrix.test.ts:1' },
          { kind: 'hold_add', action: 'drop', row: 'no hold created; proposal dropped', test: null },
        ],
      },
    });
    const reply = `${treeLineOf(ROOT)}REVIEW_VERDICT: blocking=0\n${untestedMatrix}\nNO FINDINGS\n`;
    const { check } = makeStateMachineSession(reply);
    expect(check.status).toBe(1);
    expect(check.stdout).toMatch(/^STATE_MATRIX_GAP: unreported hold_add×drop /m);
  });

  test('role-specific state-machines notes and role-scoped matrix skipping keep batched and merged adversarial briefs coherent', () => {
    const t = sectionTexts(ROOT);
    const smPath = path.join(ROOT, 'review/specialists/state-machines.md');
    const testPath = path.join(ROOT, 'review/specialists/testing.md');
    const slots = { diff_base: SHA, stack: 'TypeScript', test_fw: 'bun:test', name: 'state-machines', checklist: smPath, checklists: `${testPath},${smPath}` };

    const single = renderBrief('specialist', slots, t);
    expect(single).toContain('followed by `NO FINDINGS` on its own closing line');
    expect(single).not.toContain('In this batched review');

    const batched = renderBrief('specialist-batched', slots, t);
    expect(batched).toContain('In this batched review, when this diff adds or changes one or more state machines and the entire reply has zero findings across all checklists');

    const mergedAdv = renderBrief('adversarial-native', { diff_base: SHA, checklists: smPath }, t);
    expect(mergedAdv).toContain('keep your closing `Recommendation:` line and fixture-coverage statement');
    expect(mergedAdv).not.toContain('never omit `NO FINDINGS` on a clean diff');

    // Matrix-record skip applies to specialist / specialist-batched / adversarial-native, never silently dropping lines on red-team or outside-voice
    const matrixWithHigh = validMatrix('HIGH priority hold accepted; CRITICAL alert cleared');
    expect(parseFindings('specialist/state-machines', matrixWithHigh)).toEqual([]);
    expect(parseFindings('specialist-batched', matrixWithHigh)).toEqual([]);
    expect(parseFindings('adversarial-native', matrixWithHigh)).toEqual([]);
    expect(parseFindings('red-team', matrixWithHigh)).toHaveLength(1);
    expect(parseFindings('outside-voice', matrixWithHigh)).toHaveLength(1);
  });
});
