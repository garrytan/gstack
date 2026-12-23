/**
 * The Stop hook's review-log fallback (lib/skill-contract.ts) on the command
 * shapes headless /review runs really use: two loggers chained with
 * `; echo rc=$?`, shell double-quoted `\"` JSON, a logger piped through
 * `2>&1|tail -2`, and a record that omits `completed`. Each accepted shape
 * needs positive proof that the logger exited 0; every control below is a way
 * that proof can be missing or forged.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { checkContract, parseContract, parseTranscript, type CheckResult, type Contract } from '../lib/skill-contract';
import { readFrontmatter } from '../lib/skill-route';
import { ROOT, result, say, tmpDir, tool, user } from './helpers/skill-contract-fixture';

const BIN = path.join(ROOT, 'bin', 'gstack-skill-contract');
// The contract of installed copies from before /review ran only two reviewers: the checker still reads it, and it is the one with an inline audit.
const REVIEW_SKILL = path.join(ROOT, 'test', 'fixtures', 'skill-contract', 'review-before-two-reviewers.md');
const B = '~/.claude/skills/gstack/bin';
const LOG = `${B}/gstack-review-log`;
const RV = '928f572f-4ec4-4461-974b-ba82b155a0c9';
const EC = '57a48330-862a-4c9f-8fa1-6b6e140d285d';
const EDGE = `'{"skill":"edge-case-audit","status":"clean","source":"in-host","issues_found":0,"critical":0,"informational":0}'`;
const REVIEW = `'{"skill":"review","status":"clean","issues_found":0,"critical":0,"informational":0}'`;
const END = `${B}/gstack-skill-end --skill review --outcome success --session-id 9-1-a --tel-start 1 --used-browse no`;
const NO_OUTPUT = '(Bash completed with no output)';
const NOTICE = 'review-log: sync skipped (unattended session)';

const contract = ((): Contract => {
  const parsed = parseContract(readFrontmatter(REVIEW_SKILL) ?? '');
  if (!parsed || !('contract' in parsed)) throw new Error('review/SKILL.md has no valid contract');
  return parsed.contract;
})();

/** An inline /review up to the point where the agent logs its results: both passes started, small low-risk diff selected. */
const started = (startCommand = `${LOG} --start review; ${LOG} --start edge-case-audit`, startOutput = `${RV}\n${EC}\n`) => [
  user('review my change'),
  tool('s1', 'Skill', { skill: 'review' }),
  tool('b0', 'Bash', { command: startCommand }),
  result('b0', startOutput),
  tool('b1', 'Bash', { command: `${B}/gstack-review-precision select --diff-base abc123` }),
  result('b1', JSON.stringify({ selected: [], smallLowRisk: true, reviewMode: 'single-pass-inline', edgeCaseAuditMode: 'inline', highRiskTriggers: [], prodDiffLines: 12, testDiffLines: 170, totalDiffLines: 182 })),
  tool('b2', 'Bash', { command: `P=${B}/gstack-codex-probe; if ! $P check-auth >/dev/null 2>&1; then echo "CODEX_MODE: not_authed"; else echo "CODEX_MODE: ready"; fi` }),
  result('b2', 'CODEX_MODE: not_authed\n'),
];
const bash = (id: string, command: string, output: string, isError = false) => [tool(id, 'Bash', { command }), result(id, output, isError)];
const transcript = (...steps: string[][]) => [...started(), ...steps.flat(), say('Review finished.')];
const check = (lines: string[]): CheckResult => checkContract(parseTranscript(lines.join('\n')), 'review', contract);
/** The review record alone, after an edge-case audit logged on its own call. */
const reviewOnly = (command: string, output: string) => check(transcript(bash('b3', `${LOG} ${EDGE} --finish ${EC}`, ''), bash('b4', command, output)));

// The four shapes, with the real commands' structure (paths and ids shortened).
const SHAPES: Array<[name: string, command: string, output: string]> = [
  ['two loggers chained with ; echo rc=$?, then a piped skill-end',
    `cd /work/app; B=${B}; $B/gstack-review-log ${EDGE} --finish ${EC}; echo rc=$?; $B/gstack-review-log '{"skill":"review","status":"clean","issues_found":1,"critical":0,"informational":1}' --finish ${RV}; echo rc=$?; ${END} 2>&1 | tail -2`,
    'rc=0\nrc=0\nSKILL_END: recorded outcome=success duration_s=35\n'],
  ['shell double-quoted \\" JSON with an expanded commit and ; echo "exit=$?"',
    `cd /work/app; B=${B}; C=$(git rev-parse --short HEAD); $B/gstack-review-log "{\\"skill\\":\\"edge-case-audit\\",\\"status\\":\\"clean\\",\\"source\\":\\"in-host\\",\\"findings\\":0,\\"commit\\":\\"$C\\"}" --finish ${EC}; echo "ec exit=$?"; $B/gstack-review-log "{\\"skill\\":\\"review\\",\\"status\\":\\"clean\\",\\"issues_found\\":0,\\"critical\\":0,\\"informational\\":0,\\"commit\\":\\"$C\\"}" --finish ${RV}; echo "rv exit=$?"`,
    'ec exit=0\nrv exit=0\n'],
  ['two loggers piped through 2>&1|tail -2, then a silenced skill-end and ; true',
    `cd /work/app; B=${B}; $B/gstack-review-log '{"skill":"edge-case-audit","source":"in-host","status":"clean","findings":0}' --finish ${EC} 2>&1|tail -2; $B/gstack-review-log '{"skill":"review","status":"clean","issues_found":0,"critical":0,"informational":0,"mode":"single-pass-inline"}' --finish ${RV} 2>&1|tail -2; ${END} >/dev/null 2>&1; true`,
    NO_OUTPUT],
  ['two loggers chained with ; echo rc=$? and nothing after',
    `cd /work/app; B=${B}; $B/gstack-review-log ${EDGE} --finish ${EC}; echo rc=$?; $B/gstack-review-log ${REVIEW} --finish ${RV}; echo rc=$?`,
    'rc=0\nrc=0\n'],
];

describe('review-log fallback: the shapes headless /review runs use', () => {
  test.each(SHAPES)('met: %s', (_name, command, output) => {
    const r = check(transcript(bash('b3', command, output)));
    expect(r.missing).toEqual([]);
    expect(r.items.find(i => i.id === 'review-report')?.detail).toContain('gstack-review-log completion record with --finish token');
  });

  test('a record that omits completed is a completed pass; only true or absent counts', () => {
    const logged = (extra: string) => reviewOnly(`${LOG} '{"skill":"review","status":"clean","critical":0${extra}}' --finish ${RV}`, '');
    expect(logged('').met).toBe(true);
    expect(logged(',"completed":true').met).toBe(true);
    for (const extra of [',"completed":false', ',"completed":"false"', ',"completed":null', ',"completed":0']) {
      expect(logged(extra).missing, extra).toEqual(['review-report']);
    }
  });

  test('the edge-case audit record is read as the shell passes it: escaped quotes and a reused payload variable', () => {
    const audit = (command: string) => check(transcript(bash('b3', command, ''), bash('b4', `${LOG} ${REVIEW} --finish ${RV}`, '')));
    const escaped = (status: string, extra = '') => `${LOG} "{\\"skill\\":\\"edge-case-audit\\",\\"source\\":\\"in-host\\",\\"status\\":\\"${status}\\"${extra}}" --finish ${EC}`;
    expect(audit(escaped('clean')).met).toBe(true);
    expect(audit(escaped('failed')).missing).toEqual(['edge-case-audit']);
    expect(audit(escaped('clean', ',\\"completed\\":false')).missing).toEqual(['edge-case-audit']);
    expect(audit(escaped('clean').replace('in-host', 'subagent')).missing).toEqual(['edge-case-audit']);

    const payload = (skill: string, status: string) => `P='{"skill":"${skill}","source":"in-host","status":"${status}","critical":0}'`;
    // Each call reads the assignment before it, never a later one.
    const reused = (first: string, second: string) => check(transcript(bash('b3', `${first}; ${LOG} "$P" --finish ${EC}; ${second}; ${LOG} "$P" --finish ${RV}`, '')));
    expect(reused(payload('edge-case-audit', 'clean'), payload('review', 'clean')).met).toBe(true);
    expect(reused(payload('edge-case-audit', 'failed'), payload('review', 'clean')).missing).toEqual(['edge-case-audit']);
    expect(check(transcript(bash('b3', `${payload('edge-case-audit', 'failed')}; ${LOG} "$P" --finish ${EC}; ${payload('edge-case-audit', 'clean')}; echo "$P"`, ''), bash('b4', `${LOG} ${REVIEW} --finish ${RV}`, ''))).missing).toEqual(['edge-case-audit']);
    // The review record follows the same rule in both directions.
    const review = (first: string, second: string) => reviewOnly(`${payload('review', first)}; ${LOG} "$P" --finish ${RV}; echo rc=$?; ${payload('review', second)}; echo "$P"`, `rc=0\n${payload('review', second).slice(3, -1)}\n`);
    expect(review('clean', 'incomplete').met).toBe(true);
    expect(review('incomplete', 'clean').missing).toEqual(['review-report']);
    // The documented template splices a timestamp and a commit into the payload.
    expect(audit(`${LOG} '{"skill":"edge-case-audit","timestamp":"'"$(date -u +%Y-%m-%dT%H:%M:%SZ)"'","status":"clean","source":"in-host","commit":"'"$(git rev-parse --short HEAD)"'","completed":true,"converged":true}' --finish ${EC}`).met).toBe(true);
    // A number spliced from a shell variable leaves the payload unparseable; its literal fields still decide.
    const spliced = (status: string) => `N=0; ${LOG} '{"skill":"edge-case-audit","source":"in-host","status":"${status}","issues_found":'"$N"'}' --finish ${EC}`;
    expect(audit(spliced('clean')).met).toBe(true);
    expect(audit(spliced('failed')).missing).toEqual(['edge-case-audit']);
    // A comment or a heredoc body is not a logger call.
    expect(audit(`# ${LOG} ${EDGE}\ntrue`).missing).toEqual(['edge-case-audit']);
    expect(audit(`cat <<'EOF'\n${LOG} ${EDGE}\nEOF`).missing).toEqual(['edge-case-audit']);
  });

  test('a standalone final logger is proven by the Bash exit alone, whatever earlier commands printed', () => {
    for (const output of ['Error: 2 tests failed\n', 'mkdir: cannot create directory: Read-only file system\nFAIL\n', '']) {
      expect(reviewOnly(`cat test.log; ${LOG} ${REVIEW} --finish ${RV}`, output).met, output).toBe(true);
    }
    expect(check(transcript(bash('b3', `${LOG} ${EDGE} --finish ${EC}`, ''), bash('b4', `cat test.log; ${LOG} ${REVIEW} --finish ${RV}`, 'Error: boom\n', true))).missing).toEqual(['review-report']);
  });
});

describe('review-log fallback: an exit status print is proof only when it is the logger\'s own', () => {
  const chained = (tail: string, output: string, head = '') => reviewOnly(`${head}${LOG} ${REVIEW} --finish ${RV}${tail}`, output);

  test('rc=0 right after the logger passes, with or without set +e, quoted or bare', () => {
    expect(chained('; echo rc=$?', 'rc=0\n').met).toBe(true);
    expect(chained('; echo rc=$?', 'rc=0\n', 'set +e; ').met).toBe(true);
    expect(chained('\necho "review exit=$?"\necho done', 'review exit=0\ndone\n').met).toBe(true);
    expect(chained('; echo $?; echo ok', '0\nok\n').met).toBe(true);
    expect(chained(' 2>/dev/null; echo rc=$?', 'rc=0\n').met).toBe(true);
    expect(chained('; echo rc=$?', `${NOTICE}\nrc=0\n`).met).toBe(true);
  });

  const forged: Array<[why: string, tail: string, output: string, head?: string]> = [
    ['a non-zero status', '; echo rc=$?', 'rc=1\n'],
    ['a non-zero status under set +e', '; echo rc=$?', 'rc=1\n', 'set +e; '],
    ['no status line in the output', '; echo rc=$?', ''],
    ['a status line with another label', '; echo "exit=$?"', 'rc=0\n'],
    ['a status print that is redirected away', '; echo rc=$? >/dev/null', 'rc=0\n', 'echo rc=0; '],
    ['a status print that is piped away', '; echo rc=$? | true', 'rc=0\n', 'echo rc=0; '],
    ['an earlier literal rc=0 beside the real status', '; echo rc=$?', 'rc=0\nrc=1\n', 'echo rc=0; '],
    ['an earlier literal rc=0 and one line too many', '; echo rc=$?', 'rc=0\nrc=0\n', 'echo rc=0; '],
    ['a status saved in a variable and overwritten', '; RC=$?; RC=0; echo "rc=$RC"', 'rc=0\n'],
    ['a status saved in a variable', '; RC=$?; echo "rc=$RC"', 'rc=0\n'],
    ['a status print that is not the next statement', '; true; echo rc=$?', 'rc=0\n'],
    ['a status print inside an untaken branch', '; if false; then echo rc=$?; fi', 'rc=0\n', 'echo rc=0; '],
    ['a status print after exit 0', '; exit 0; echo rc=$?', 'rc=0\n', 'echo rc=0; '],
    ['a later print of the same label in an untaken branch', '; echo rc=$?; if false; then echo rc=$?; fi', 'rc=0\nrc=1\n', 'echo rc=0; '],
    ['a later print of the same label on its own line in an untaken branch', '; echo rc=$?; if false; then\necho rc=$?\nfi', 'rc=0\nrc=1\n', 'echo rc=0; '],
    ['a later print of the same label in an unmatched case arm', '; echo rc=$?; case x in y)\necho rc=$?\n;; esac', 'rc=0\nrc=1\n', 'echo rc=0; '],
    ['a later print of the same label skipped by &&', '; echo rc=$?; false && echo rc=$?', 'rc=0\nrc=1\n', 'echo rc=0; '],
    ['a later print of the same label piped away', '; echo rc=$?; echo rc=$? | true', 'rc=0\nrc=1\n', 'echo rc=0; '],
    ['a later print of the same label after exit', '; echo rc=$?; exit 0; echo rc=$?', 'rc=0\nrc=1\n', 'echo rc=0; '],
    ['an earlier print of the same label in an untaken branch', '; echo rc=$?; echo rc=0', 'rc=1\nrc=0\n', 'if false; then echo rc=$?; fi; '],
    ['a single-quoted literal $?', "; echo 'rc=$?'", 'rc=$?\n'],
    ['a single-quoted literal $? beside an earlier rc=0', "; echo 'rc=$?'", 'rc=0\nrc=$?\n', 'echo rc=0; '],
    ['printf instead of echo', "; printf 'rc=%s\\n' $?", 'rc=0\n'],
    ['a negated logger', '; echo rc=$?', 'rc=0\n', '! '],
    ['a backgrounded logger', ' &\necho rc=$?', 'rc=0\n'],
    ['a logger masked by || true', ' || true; echo rc=$?', 'rc=0\n'],
    ['a logger skipped by a failed &&', '; echo rc=$?', 'rc=0\n', 'false && '],
    ['a logger skipped by ||', '; echo rc=$?', 'rc=0\n', 'true || '],
    ['a logger in an untaken branch', '; echo rc=$?; fi', 'rc=0\n', 'echo rc=0; if false; then '],
    ['a subshell on the same line', '; echo rc=$? ) >/dev/null', 'rc=0\n', 'echo rc=0; ( '],
    ['a subshell whose output is discarded', '; echo rc=$?\n) >/dev/null', 'rc=0\n', 'echo rc=0; (\n'],
    ['a brace group whose output is discarded', '; echo rc=$?\n} >/dev/null', 'rc=0\n', 'echo rc=0; {\n'],
    ['stdout closed by exec', '; echo rc=$?', 'rc=0\n', 'echo rc=0; exec >/dev/null; '],
    ['an ERR trap that exits 0 before the status print', '; echo rc=$?', 'rc=0\n', "echo rc=0; trap 'exit 0' ERR; "],
    ['a loop that never runs', '; echo rc=$?\ndone', 'rc=0\n', 'echo rc=0; while false; do\n'],
    ['a function that is never called', '; echo rc=$?\n}', 'rc=0\n', 'echo rc=0; f() {\n'],
    ['a logger skipped by || before a line break', '; echo rc=$?', 'rc=0\n', 'true ||\n'],
    ['a logger behind && before a line break', '; echo rc=$?', 'rc=0\n', 'true &&\n'],
  ];
  test.each(forged)('blocked: %s', (_why, tail, output, head = '') => {
    expect(chained(tail, output, head).missing).toEqual(['review-report']);
  });

  test('the logger is judged by its own status line, not another command\'s', () => {
    const two = (output: string) => reviewOnly(`grep -q TODO README.md; echo rc=$?; ${LOG} ${REVIEW} --finish ${RV}; echo rc=$?`, output);
    expect(two('rc=1\nrc=0\n').met).toBe(true);
    expect(two('rc=0\nrc=0\n').met).toBe(true);
    expect(two('rc=0\nrc=1\n').missing).toEqual(['review-report']);
    expect(two('rc=0\n').missing).toEqual(['review-report']);
    expect(two('rc=0\nrc=0\nrc=0\n').missing).toEqual(['review-report']);
  });
});

describe('review-log fallback: a piped logger is proven only by a fully accounted-for output', () => {
  const piped = (pipe: string, output: string, head = '') => reviewOnly(`${head}${LOG} ${REVIEW} --finish ${RV}${pipe}`, output);

  test('merged stderr through a bare tail, head or cat with nothing but success notices passes', () => {
    for (const pipe of [' 2>&1|tail -2', ' 2>&1 | tail -n 2; true', ' 2>&1 | tail -n5 || true', ' 2>&1 | head -3', ' 2>&1 | head -n 2', ' 2>&1 | cat']) {
      for (const output of ['', '\n', NO_OUTPUT, `${NOTICE}\n`, `review-log: settled budget reservations r-1,r-2\n${NOTICE}\n`]) {
        expect(piped(pipe, output).met, `${pipe} -> ${JSON.stringify(output)}`).toBe(true);
      }
    }
  });

  test('a filter that keeps one line could cut off a warning, so it proves nothing', () => {
    for (const pipe of [' 2>&1 | tail -1', ' 2>&1|tail -n 1', ' 2>&1 | head -1', ' 2>&1 | head -n1; true']) {
      for (const output of ['', `${NOTICE}\n`]) expect(piped(pipe, output).missing, pipe).toEqual(['review-report']);
    }
  });

  test.each([
    ['a read-only state root', 'mkdir: cannot create directory \'/root/.gstack/projects/app\': Read-only file system'],
    ['a full disk', '/root/.claude/skills/gstack/bin/gstack-review-log: line 157: echo: write error: No space left on device'],
    ['a truncated runtime crash trailer', '      at bindReview (/root/.claude/skills/gstack/lib/review-evidence.ts:412:11)\n\nBun v1.4.4 (Linux x64)'],
    ['a refused record', 'REVIEW_STATUS_MISMATCH: claimed clean, findings say issues_found'],
    ['a missing logger', 'bash: line 1: /root/.claude/skills/gstack/bin/gstack-review-log: No such file or directory'],
    ['a budget warning', 'review-log: budget reservation not settled: ledger locked'],
    ['a success notice with trailing text', `${NOTICE} (and more)`],
    ['any other line', 'ok'],
  ])('blocked: output the logger does not print on success (%s)', (_why, line) => {
    for (const pipe of [' 2>&1 | cat', ' 2>&1 | tail -2; true', ' 2>&1|tail -2']) {
      expect(piped(pipe, `${line}\n`).missing, pipe).toEqual(['review-report']);
      expect(piped(pipe, `${NOTICE}\n${line}\n`).missing, pipe).toEqual(['review-report']);
    }
  });

  test.each([
    ['stderr discarded', ' 2>/dev/null | tail -2'],
    ['stderr not merged', ' | tail -2'],
    ['stdout and stderr discarded before the pipe', ' >/dev/null 2>&1 | tail -2'],
    ['stderr sent to a file', ' 2>err.log 2>&1 | tail -2'],
    ['the filter redirected away', ' 2>&1 | tail -2 >/dev/null'],
    ['the filter reading another stdin', ' 2>&1 | cat < /dev/null'],
    ['a second filter', ' 2>&1 | tail -2 | grep -v review-log'],
    ['a filter that drops lines', ' 2>&1 | grep -v Error'],
    ['tail that skips the first line', ' 2>&1 | tail -n +2'],
    ['head that drops the last line', ' 2>&1 | head -n -1'],
    ['a zero-line tail', ' 2>&1 | tail -0'],
    ['a zero-line head', ' 2>&1 | head -n 0'],
    ['a byte-count tail', ' 2>&1 | tail -c 1'],
    ['cat with options', ' 2>&1 | cat -n'],
    ['a pipe into true', ' 2>&1 | true'],
  ])('blocked on silent output: %s', (_why, pipe) => {
    for (const output of ['', NO_OUTPUT]) expect(piped(pipe, output).missing, output).toEqual(['review-report']);
  });

  test.each([
    ['skipped by a silent failed &&', 'cd /nowhere 2>/dev/null && '],
    ['skipped by ||', 'true || '],
    ['negated', '! '],
    ['in an untaken branch', 'if false; then '],
    ['after exit', 'exit 0; '],
    ['after stdout is closed', 'exec >/dev/null 2>&1; '],
    ['in a subshell', '( '],
    ['skipped by || before a line break', 'true ||\n'],
    ['skipped by a silent failed && before a line break', 'cd /nowhere 2>/dev/null &&\n'],
  ])('blocked on silent output: a logger %s', (_why, head) => {
    expect(piped(' 2>&1 | tail -2; true', '', head).missing).toEqual(['review-report']);
  });
});

describe('review-log fallback: start tokens and edits around the pass on the new shapes', () => {
  const finish = (token: string, output = 'rc=0\n') => bash(`f-${token}`, `${LOG} ${REVIEW} --finish ${token}; echo rc=$?`, output);
  const audited = bash('b3', `${LOG} ${EDGE} --finish ${EC}`, '');

  test('the review finish must carry the review start token, not another id the run printed', () => {
    const run = (...steps: string[][]) => check([...started(`JOB_ID=$(uuidgen); echo "JOB_ID=$JOB_ID"; ${LOG} --start review; ${LOG} --start edge-case-audit`, `JOB_ID=0b0e6c1c-52b7-4f0e-9f0b-3c1a1f4f8a11\n${RV}\n${EC}\n`), ...steps.flat(), say('Review finished.')]);
    expect(run(audited, finish(RV)).met).toBe(true);
    expect(run(audited, finish(EC)).missing).toEqual(['review-report']);
    expect(run(audited, finish('0b0e6c1c-52b7-4f0e-9f0b-3c1a1f4f8a11')).missing).toEqual(['review-report']);
    expect(run(audited, bash('b4', `${LOG} ${REVIEW}; echo rc=$?`, 'rc=0\n')).missing).toEqual(['review-report']);
  });

  test('a mistyped finish token leaves the open start usable; a finished token cannot be reused', () => {
    const typo = finish(`${RV.slice(0, -1)}0`);
    expect(check(transcript(audited, typo)).missing).toEqual(['review-report']);
    expect(check(transcript(audited, typo, finish(RV))).met).toBe(true);
    expect(check(transcript(audited, finish(RV), bash('b0b', `${LOG} --start review >/dev/null`, ''), finish(RV))).missing).toEqual(['review-report']);
  });

  test('an edit between start and finish belongs to the pass when its record reports an issue; an edit after the finish never does', () => {
    const fixed = bash('b4', `${LOG} '{"skill":"review","status":"clean","issues_found":1,"critical":0,"informational":1,"auto_fixed":1}' --finish ${RV}; echo rc=$?`, 'rc=0\n');
    const clean = bash('b4', `${LOG} ${REVIEW} --finish ${RV}; echo rc=$?`, 'rc=0\n');
    const sed = bash('m1', 'sed -i s/a/b/ internal/retry/retry_test.go', '');
    for (const file_path of ['internal/retry/retry_test.go', 'internal/retry/retry.go']) {
      const edit = [tool('e1', 'Edit', { file_path, old_string: '// first', new_string: '// second' }), result('e1', 'edited')];
      expect(check(transcript(audited, edit, fixed)).met, `${file_path} fixed inside the pass`).toBe(true);
      expect(check(transcript(audited, edit, clean)).missing, `${file_path} edited inside a pass that reports nothing`).toEqual(['review-report']);
      expect(check(transcript(audited, fixed, edit)).missing, `${file_path} edited after the finish`).toEqual(['review-report']);
    }
    expect(check(transcript(audited, sed, fixed)).met).toBe(true);
    expect(check(transcript(audited, sed, clean)).missing).toEqual(['review-report']);
    expect(check(transcript(audited, fixed, sed)).missing).toEqual(['review-report']);
    expect(check(transcript(audited, fixed)).met).toBe(true);
  });

  test('a second record after the pass closed cannot cover an edit made in between', () => {
    const fixed = (id: string, token: string) => bash(id, `${LOG} '{"skill":"review","status":"clean","issues_found":1,"critical":0,"auto_fixed":1}' --finish ${token}; echo rc=$?`, 'rc=0\n');
    const edit = [tool('e1', 'Edit', { file_path: 'internal/retry/retry.go', old_string: '// first', new_string: '// second' }), result('e1', 'edited')];
    expect(check(transcript(audited, fixed('f1', RV), edit, fixed('f2', 'a1b2c3d4-0000-4000-8000-000000000001'))).missing).toEqual(['review-report']);
    expect(check(transcript(audited, fixed('f1', RV), edit, fixed('f2', RV))).missing).toEqual(['review-report']);
    const restart = bash('b0b', `${LOG} --start review`, '0b0e6c1c-52b7-4f0e-9f0b-3c1a1f4f8a11\n');
    expect(check(transcript(audited, fixed('f1', RV), edit, restart, fixed('f2', '0b0e6c1c-52b7-4f0e-9f0b-3c1a1f4f8a11'))).met).toBe(true);
  });
});

describe('review-log fallback: unstaging and in-place sed on scratch or state files are not repository edits', () => {
  const audited = bash('b3', `${LOG} ${EDGE} --finish ${EC}`, '');
  const finished = bash('b4', `${LOG} ${REVIEW} --finish ${RV}; echo rc=$?`, 'rc=0\n');
  /** What the pass misses when these commands run after the finish, in order. */
  const after = (...commands: string[]) => check(transcript(audited, finished, ...commands.map((c, i) => bash(`p${i}`, c, '')))).missing;
  const ADD = 'git add -N src/new.ts docs/new.md';
  const MEMORY = '/root/.claude/projects/-work-app/memory/MEMORY.md';

  test.each<[name: string, commands: string[]]>([
    ['a path this run passed to git add -N', [ADD, 'git reset -q src/new.ts']],
    ['both paths of one git add -N', [ADD, 'git reset -q src/new.ts docs/new.md']],
    ['add, diff and reset in one call', ['git add -N src/new.ts && git diff HEAD --stat && git reset -q src/new.ts']],
    ['git add --intent-to-add, then reset HEAD and the path', ['git add --intent-to-add src/new.ts', 'git reset HEAD src/new.ts']],
    ['a bare reset', ['git reset']],
    ['a quiet bare reset', ['git reset -q --mixed']],
    ['reset HEAD', ['git reset HEAD']],
    ['paths after --', ['git reset -q -- src/new.ts']],
    ['HEAD, then paths after --', ['git reset HEAD -- src/a.ts "src/b c.ts"']],
  ])('git reset that can only unstage: %s', (_name, commands) => {
    expect(after(...commands)).toEqual([]);
  });

  test.each<[name: string, commands: string[]]>([
    ['a path no git add -N named', ['git reset -q src/new.ts']],
    ['a path only a failed git add -N named', ['git reset -q src/gone.ts']],
    ['--hard', ['git reset --hard']],
    ['--soft to an earlier commit', ['git reset --soft HEAD~1']],
    ['--merge', ['git reset --merge']],
    ['--keep', ['git reset --keep HEAD']],
    ['an earlier commit', ['git reset HEAD~1']],
    ['a branch', ['git reset -q origin/main']],
    ['a path taken from another commit', ['git reset main -- src/a.ts']],
    ['interactive', ['git reset -p']],
    ['paths read from a file', ['git reset --pathspec-from-file=paths.txt']],
    ['another checkout', [ADD, 'git -C /work/other reset -q src/new.ts']],
    ['another git folder named in the environment', ['GIT_DIR=/work/other/.git git reset -q']],
    ['a variable that named the added path and now names a commit', ['X=src/new.ts; git add -N $X; X=HEAD~3; git reset -q $X']],
    ['a quoted variable', [ADD, 'git reset -q "$TARGET"']],
    ['an added path deleted before the reset, so git reads the word as a branch', ['git add -N main', 'rm main', 'git reset -q main']],
  ])('git reset that could move HEAD or rewrite files stays an edit: %s', (_name, commands) => {
    expect(after(...commands)).toEqual(['review-report']);
  });

  test('a git add -N that failed names no path', () => {
    const failed = bash('a1', 'git add -N src/gone.ts', "fatal: pathspec 'src/gone.ts' did not match any files", true);
    expect(check(transcript(audited, finished, failed, bash('p1', 'git reset -q src/gone.ts', ''))).missing).toEqual(['review-report']);
  });

  test.each<[name: string, command: string]>([
    ['an agent memory file', `sed -i 's/old note/new note/' ${MEMORY}`],
    ['two scripts and a state file under ~', "sed -i -e 's/a/b/g' -e 's|c|d|' ~/.gstack/notes.md"],
    ['the BSD empty backup suffix', "sed -i '' 's/a/b/' /tmp/notes.md"],
    ['-E joined with -i', "sed -Ei 's/a+/b/' /tmp/notes.md"],
    ['--in-place', "sed --in-place 's/a/b/2' /tmp/notes.md"],
    ['a plain backup suffix, which lands beside the scratch file', "sed -i.bak 's/a/b/' /tmp/notes.md"],
    ['an end-of-line anchor', "sed -i 's/foo$/bar/' /tmp/notes.md"],
    ['an escaped delimiter', "sed -i 's/a\\/b/c/' /tmp/notes.md"],
    ['a relative file after cd && into scratch', "cd /tmp/work && sed -i 's/a/b/' notes.md"],
    ['a mktemp file', `F=$(mktemp); sed -i 's/a/b/' "$F"`],
  ])('sed -i that can only rewrite scratch or state files: %s', (_name, command) => {
    expect(after(command)).toEqual([]);
  });

  test.each<[name: string, command: string]>([
    ['a repository file', "sed -i 's/a/b/' src/app.ts"],
    ['a repository file after a scratch file', "sed -i 's/a/b/' /tmp/notes.md src/app.ts"],
    ['a path that climbs out of scratch', "sed -i 's/a/b/' /tmp/../work/app/src/app.ts"],
    ['an unknown variable', `sed -i 's/a/b/' "$F"`],
    ['no file named', "sed -i 's/a/b/'"],
    ['a repository file with a backup suffix', "sed -i.bak 's/a/b/' src/app.ts"],
    ['a repository file with a suffix spelled as a joined flag', "sed -in 's/a/b/' src/app.ts"],
    ['a repository file with --in-place=.bak', "sed --in-place=.bak 's/a/b/' src/app.ts"],
    ['a backup suffix that names another folder', "sed -i'/work/app/*' 's/a/b/' /tmp/notes.md"],
    ['--follow-symlinks', "sed -i --follow-symlinks 's/a/b/' /tmp/link"],
    ['a script file', 'sed -i -f fix.sed /tmp/notes.md'],
    ['the w flag, which writes a second file', "sed -i 's/a/b/w src/out.ts' /tmp/notes.md"],
    ['the e flag, which runs a command', "sed -i 's/a/id/e' /tmp/notes.md"],
    ['a second command after ;', "sed -i 's/a/b/;w src/out.ts' /tmp/notes.md"],
    ['a script the shell expands', `sed -i "s/a/$X/" /tmp/notes.md`],
    ['a command that is not a substitution', "sed -i '1d' /tmp/notes.md"],
    ['perl -i, which is not read this way', "perl -pi -e 's/a/b/' /tmp/notes.md"],
  ])('sed -i that could write somewhere else stays an edit: %s', (_name, command) => {
    expect(after(command)).toEqual(['review-report']);
  });
});

describe('review-log fallback: a relative write after cd into a scratch or state directory is not a repository edit', () => {
  const audited = bash('b3', `${LOG} ${EDGE} --finish ${EC}`, '');
  const finished = bash('b4', `${LOG} ${REVIEW} --finish ${RV}; echo rc=$?`, 'rc=0\n');
  type Result = [output: string, isError?: boolean];
  /** What the pass misses with the call between start and finish, and with the same call after the finish. */
  const around = (command: string, [output, isError]: Result = ['']) => {
    const call = bash('w1', command, output, isError);
    return [check(transcript(audited, call, finished)).missing, check(transcript(audited, finished, call)).missing];
  };
  const GO = "<<'EOF'\npackage main\n\nfunc main() { println(\"hi\") }\nEOF";
  const CD_FAILED = 'bash: line 1: cd: /tmp/x: No such file or directory\n';

  test.each<[name: string, command: string, result?: Result]>([
    ['a note written into the agent memory directory after cd and ;', "cd /root/.claude/projects/-work-caddy/memory; cat > reverseproxy-1xx-headers.md <<'EOF'\n# 1xx headers\nEOF"],
    ['a scratch program created with mkdir && cd && cat >', `mkdir -p /tmp/fcgiecho && cd /tmp/fcgiecho && cat > main.go ${GO}`],
    ['a scratch binary that fails while logging next to itself', 'cd /tmp/e2e && ./$bin --port 8080 >log2 2>&1', ['Exit code 1', true]],
    ['a build piped through tee, then a run', 'cd /tmp/x && go build -o app . 2>&1 | tee build.log && ./app > out.txt', ['ok\n']],
    ['cd -- and a quoted absolute directory', 'cd -- /tmp/foo && cat > a.go && cd "/var/tmp/bar" && cat > b.go'],
    ['cd to the scratch root itself', 'cd /tmp && echo x > a.go'],
    ['a state directory named in full', 'cd /home/user/.gstack/projects/demo && echo note >> learnings.md'],
    ['a quoted command, then a write on the next line of a silent call', 'cd /tmp/x && "./run"\ncat > a.go'],
    ['a safe cd after work in the repository', 'cd /work/repo && go vet ./... && cd /tmp/e2e && ./run > log.txt', ['ok\n']],
    ['cp, mv, rm and tee on relative names', 'cd /tmp/x && cp /work/repo/main.go main.go && mv main.go old.go && rm -f old.go && echo x | tee notes.txt', ['x\n']],
    ['a silent call keeps the directory across ; and a line break', 'cd /tmp/x; cat > a.go <<EOF\nx\nEOF\ncat > ./sub/b.go <<EOF\ny\nEOF', ['(Bash completed with no output)']],
    ['only the host footer printed after cd and ;', "cd /root/.claude/projects/-work-caddy/memory; cat > note.md <<'EOF'\n# note\nEOF", ['Shell cwd was reset to /work/caddy']],
    ['an && chain continued across lines', "mkdir -p /tmp/x && cd /tmp/x &&\ncat > a.go <<'EOF' &&\npackage main\nEOF\n  go vet ./... && \\\n  cat > b.go <<'EOF'\npackage main\nEOF", ['ok\n']],
    ['a scratch server started in the background', 'cd /tmp/e2e && ./$bin run >log2 2>&1 &'],
  ])('met: %s', (_name, command, result = ['']) => {
    expect(around(command, result)).toEqual([[], []]);
  });

  test.each<[name: string, command: string, result?: Result]>([
    ['a path that climbs out of the directory', 'cd /tmp/x && cat > ../repo/a.go'],
    ['an absolute repository path', 'cd /tmp/x && cat > /work/repo/a.go'],
    ['cd inside a subshell', '(cd /tmp/x) && cat > a.go'],
    ['a second cd back into the repository', 'cd /tmp/x && cd /work/repo && cat > a.go'],
    ['cd -', 'cd /tmp/x && cd - && cat > a.go'],
    ['a bare cd', 'cd /tmp/x; cd && cat > a.go'],
    ['a relative cd', 'cd /tmp/x && cd .. && cat > a.go'],
    ['a cd that never ran', 'false && cd /tmp/x; cat > a.go'],
    ['a cd whose failure is swallowed', 'cd /tmp/x || true; cat > a.go'],
    ['a cd skipped by ||', 'true || cd /tmp/x && cat > a.go'],
    ['a write that runs when the cd fails', 'cd /tmp/x && true || cat > a.go'],
    ['a cd target that climbs out of /tmp', 'cd /tmp/../work && cat > a.go'],
    ['a link made in the same call', 'cd /tmp/x && ln -s /work/repo/a.go b && cat > b'],
    ['a link made before the cd', 'ln -s /work/repo /tmp/x/r; cd /tmp/x && cat > r/a.go'],
    ['a hard link made with cp -l', 'cd /tmp/x && cp -l /work/repo/a.go b && cat > b'],
    ['a symbolic link made with cp -s', 'cd /tmp/x && cp -s /work/repo/a.go b && cat > b'],
    ['a link made with cp -al', 'cd /tmp/x && cp -al /work/repo r && cat > r/a.go'],
    ['a link made with cp --link', 'cd /tmp/x && cp --link /work/repo/a.go b && cat > b'],
    ['a link made with cp --symbolic-link', 'cd /tmp/x && cp --symbolic-link /work/repo/a.go b && cat > b'],
    ['a link made with link', 'cd /tmp/x && link /work/repo/a.go b && cat > b'],
    ['a write on the next line after a quoted command, when the cd failed', 'cd /tmp/x && "./run"\ncat > a.go', [CD_FAILED]],
    ['a write on the next line after a single-quoted command, when the cd failed', "cd /tmp/x && './run'\ncat > a.go", [CD_FAILED]],
    ['a write on the next line after a quoted pipeline, when the cd failed', 'cd /tmp/x && "a" | "b"\ncat > a.go', [CD_FAILED]],
    ['a write on the next line after a quoted command that printed something', 'cd /tmp/x && "./run"\ncat > a.go', ['ok\n']],
    ['a state directory named with ~', 'cd ~/.gstack/projects/demo && echo note >> learnings.md'],
    ['an agent memory directory named with ~', "cd ~/.claude/projects/-work-caddy/memory; cat > note.md <<'EOF'\n# note\nEOF"],
    ["a cd hidden inside $'...' quoting", "echo $'\\'' ';cd /tmp/x&&true \\' && cat > a.go"],
    ['cd in a pipeline', 'cd /tmp/x | cat && cat > a.go'],
    ['cd in the background', 'cd /tmp/x & cat > a.go'],
    ['a backgrounded list before the write', 'cd /tmp/x && sleep 1 & cat > a.go'],
    ['a failed cd before ;', 'cd /tmp/x; cat > a.go', [CD_FAILED]],
    ['a failed call after cd and ;', 'cd /tmp/x; cat > a.go', ['Exit code 1', true]],
    ['any other output after cd and ;', 'cd /tmp/x; cat > a.go; echo saved', ['saved\n']],
    ['a call sent to the background after cd and ;', 'cd /tmp/x; cat > a.go', ['Command running in background with ID: bash_1']],
    ['a cd with its errors hidden', 'cd /tmp/x 2>/dev/null; cat > a.go'],
    ['errors hidden for the whole call', 'exec 2>/dev/null; cd /tmp/x; cat > a.go'],
    ['a cd that only ran if mkdir worked', 'mkdir -p /tmp/x && cd /tmp/x; cat > a.go'],
    ['a write on the || side after the cd', 'cd /tmp/x && cat > a.go || cat > b.go'],
    ['a directory held in a variable', 'cd $SCRATCH && cat > a.go'],
    ['a mktemp directory that may be empty', 'T=$(mktemp -d); cd "$T" && cat > a.go'],
    ['pushd back into the repository', 'cd /tmp/x && pushd /work/repo && cat > a.go'],
    ['popd', 'cd /tmp/x && popd && cat > a.go'],
    ['eval', 'cd /tmp/x && eval "cd /work/repo" && cat > a.go'],
    ['a sourced file', 'cd /tmp/x && . ./env.sh && cat > a.go'],
    ['command cd', 'cd /tmp/x && command cd /work/repo && cat > a.go'],
    ['builtin cd', 'cd /tmp/x && builtin cd /work/repo && cat > a.go'],
    ['time cd', 'cd /tmp/x && time cd /work/repo && cat > a.go'],
    ['an escaped cd', 'cd /tmp/x && \\cd /work/repo && cat > a.go'],
    ['a quoted cd', "cd /tmp/x && 'c'd /work/repo && cat > a.go"],
    ['a command held in a variable', 'cd /tmp/x && $GO_BACK && cat > a.go'],
    ['a function named cd', 'cd() { :; }; cd /tmp/x && cat > a.go'],
    ['an alias named cd', 'alias cd=true; cd /tmp/x && cat > a.go'],
    ['a loop that comes back after leaving', 'cd /tmp/x && while cat > a.go && cd /work/repo; do :; done'],
    ['a target under ~ that is not a state directory', 'cd /tmp/x && cat > ~/project/a.go'],
    ['a target built from a variable', 'cd /tmp/x && cat > $OUT/a.go'],
    ['a brace list naming a repository path', 'cd /tmp/x && cat > {a,/work/repo/b}.go'],
    ['installed skills under a state directory', 'cd /root/.claude && cat > skills/gstack/SKILL.md'],
    ['installed skills through ./', 'cd /root/.claude && cat > ./skills/gstack/SKILL.md'],
    ['a cd into installed skills', 'cd /root/.claude/skills && cat > notes.md'],
    ['the home directory', 'cd /home/user && cat > a.go'],
    ['a cd skipped by || before a line break', 'true ||\ncd /tmp/x && cat > a.go'],
    ['a cd back into the repository on a continued line', 'cd /tmp/x && \\\n  go build && \\\n  cd /work/repo && \\\n  cat > a.go'],
    ['a cd inside a command substitution', 'x=$(mkdir -p /tmp/x && cd /tmp/x && pwd) && cat > a.go'],
    ['a cd inside backticks', 'x=`true && cd /tmp/x && pwd` && cat > a.go'],
    ['a write inside a command substitution that left', 'cd /tmp/x && echo $(cd /work/repo && cat > a.go)'],
    ['a write after a backgrounded list', 'cd /tmp/e2e && ./$bin run >log2 2>&1 &\ncurl -s localhost:2019 > resp.json'],
    ['a write after a job backgrounded mid-list', 'cd /tmp/e2e && ./$bin run >log2 2>&1 & cat > a.go'],
    ['a command word built from a glob', 'cd /tmp/x && c[d] /work/repo && cat > a.go'],
    ['a cd error above the host footer', 'cd /tmp/x; cat > a.go', [CD_FAILED + 'Shell cwd was reset to /work/caddy']],
    ['a footer line that is not the last line', 'cd /tmp/x; cat > a.go', ['Shell cwd was reset to /work/caddy\nsaved\n']],
  ])('still a repository edit: %s', (_name, command, result = ['']) => {
    expect(around(command, result)).toEqual([['review-report'], ['review-report']]);
  });

  describe('the directory the session ran in', () => {
    const inDir = (cwd: string | undefined, lines: string[]) => lines.map(l => JSON.stringify({ ...JSON.parse(l), cwd }));
    const missingIn = (cwd: string | undefined, command: string) =>
      check(inDir(cwd, transcript(audited, bash('w1', command, ''), finished))).missing;

    test.each<[name: string, cwd: string, command: string]>([
      ['a cd into the checkout itself', '/tmp/fixture/repo', 'cd /tmp/fixture/repo && cat > a.go'],
      ['a cd into a folder inside the checkout', '/tmp/fixture/repo', 'cd /tmp/fixture/repo/pkg && cat > a.go'],
      ['a cd into the folder that holds the checkout', '/tmp/fixture/repo', 'cd /tmp/fixture && cat > repo/a.go'],
      ['a cd into /tmp when the checkout is under it', '/tmp/fixture/repo', 'cd /tmp && cat > fixture/repo/a.go'],
      ['a checkout path with a trailing slash', '/tmp/fixture/repo/', 'cd /tmp/fixture/repo && cat > a.go'],
      ['a checkout under a state directory, named with ~', '/home/user/.gstack/projects/demo', 'cd ~/.gstack/projects/demo && cat > a.go'],
      ['a checkout under a state directory, named in full', '/home/user/.gstack/projects/demo', 'cd /home/user/.gstack/projects && cat > demo/a.go'],
      ['a sibling folder of a session started inside a checkout under /tmp', '/tmp/project/src', 'cd /tmp/project/tests && cat > a.go'],
      ['a checkout under /tmp that macOS records as /private/tmp', '/private/tmp/fixture/repo', 'cd /tmp/fixture/repo && cat > a.go'],
      ['a scratch directory beside a checkout under /tmp', '/tmp/fixture/repo', 'cd /tmp/e2e && cat > a.go'],
      ['any scratch directory when the session ran under /var/tmp', '/var/tmp/fixture', 'cd /tmp/e2e && cat > a.go'],
      ['any scratch directory when the session ran under /private/var/folders', '/private/var/folders/ab/T/fixture', 'cd /tmp/e2e && cat > a.go'],
      ['any scratch directory when the session ran under /var/folders', '/var/folders/ab/T/fixture', 'cd /tmp/e2e && cat > a.go'],
      ['any scratch directory when the session ran under /dev/shm', '/dev/shm/fixture', 'cd /tmp/e2e && cat > a.go'],
      ['any scratch directory when the session ran under a state directory in a home outside /home', '/var/lib/ci/.gstack/projects/demo', 'cd /tmp/e2e && cat > a.go'],
      ['a state directory inside the home directory the session ran in', '/home/user', 'cd /home/user/.claude/projects/x/memory && cat > note.md'],
    ])('still a repository edit: %s', (_name, cwd, command) => {
      expect(missingIn(cwd, command)).toEqual(['review-report']);
    });

    test('a session outside every scratch and state directory keeps the relaxation', () => {
      expect(missingIn('/work/tmp/repo', 'cd /tmp/e2e && cat > a.go')).toEqual([]);
      expect(missingIn('/home/user/src/repo', 'cd /home/user/.claude/projects/x/memory && cat > note.md')).toEqual([]);
    });

    test('a transcript that records no directory proves no cd', () => {
      expect(missingIn(undefined, 'cd /tmp/x && cat > a.go')).toEqual(['review-report']);
      expect(missingIn(undefined, 'cat > /tmp/x/a.go')).toEqual([]);
    });

    test('every directory the session ran in counts, not only the last', () => {
      const lines = transcript(audited, bash('w1', 'cd /tmp/e2e && cat > a.go', ''), finished);
      const moved = lines.map((l, i) => JSON.stringify({ ...JSON.parse(l), cwd: i < 3 ? '/tmp/fixture/repo' : '/work/other' }));
      expect(check(moved).missing).toEqual(['review-report']);
    });
  });

  test('a cd in one Bash call proves nothing about the next call', () => {
    const split = [...bash('w1', 'cd /tmp/x', ''), ...bash('w2', 'cat > a.go', '')];
    expect(check(transcript(audited, split, finished)).missing).toEqual(['review-report']);
  });
});

describe('gstack-skill-contract check --json replays the same transcripts offline', () => {
  const dir = tmpDir('gstack-review-log-proof-');
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const replay = (name: string, lines: string[]) => {
    const file = path.join(dir, `${name}.jsonl`);
    fs.writeFileSync(file, lines.join('\n') + '\n');
    const res = spawnSync(process.execPath, [BIN, 'check', '--transcript', file, '--skill', 'review', '--skill-file', REVIEW_SKILL, '--json'], { encoding: 'utf8', timeout: 30_000 });
    return { status: res.status, json: JSON.parse(res.stdout) as { met: boolean; missing: string[] } };
  };

  test('all four shapes exit 0 with every item met', () => {
    SHAPES.forEach(([name, command, output], i) => {
      const r = replay(`shape-${i + 1}`, transcript(bash('b3', command, output)));
      expect([r.status, r.json.met, r.json.missing], name).toEqual([0, true, []]);
    });
  });

  test('one control per way the proof can fail exits 1 naming the unmet item', () => {
    const audited = bash('b3', `${LOG} ${EDGE} --finish ${EC}`, '');
    const review = (command: string, output: string) => transcript(audited, bash('b4', command, output));
    const edit = [tool('e1', 'Edit', { file_path: 'internal/retry/retry_test.go', old_string: 'assert total == 2', new_string: '' }), result('e1', 'edited')];
    const controls: Array<[name: string, lines: string[], missing: string[]]> = [
      ['masked exit, read-only state root', review(`${LOG} ${REVIEW} --finish ${RV} 2>&1 | cat`, 'mkdir: cannot create directory: Read-only file system\n'), ['review-report']],
      ['masked exit, disk full', review(`${LOG} ${REVIEW} --finish ${RV} 2>&1 | tail -2; true`, 'echo: write error: No space left on device\n'), ['review-report']],
      ['an unrelated id as the finish token', review(`${LOG} ${REVIEW} --finish ${EC}; echo rc=$?`, 'rc=0\n'), ['review-report']],
      ['a test edit inside a pass that reports nothing', transcript(audited, edit, bash('b4', `${LOG} '{"skill":"review","status":"clean","critical":0}' --finish ${RV}; echo rc=$?`, 'rc=0\n')), ['review-report']],
      ['a test edit after the finish', transcript(audited, bash('b4', `${LOG} '{"skill":"review","status":"clean","critical":0,"auto_fixed":1}' --finish ${RV}; echo rc=$?`, 'rc=0\n'), edit), ['review-report']],
      ['a mistyped finish token', review(`${LOG} ${REVIEW} --finish ${RV.slice(0, -1)}0; echo rc=$?`, 'rc=0\n'), ['review-report']],
      ['set +e with a failed logger', review(`set +e; ${LOG} ${REVIEW} --finish ${RV}; echo rc=$?`, 'rc=1\n'), ['review-report']],
      ['an explicit completed:false', review(`${LOG} '{"skill":"review","status":"clean","critical":0,"completed":false}' --finish ${RV}`, ''), ['review-report']],
      ['an escaped failed audit', transcript(bash('b3', `${LOG} "{\\"skill\\":\\"edge-case-audit\\",\\"source\\":\\"in-host\\",\\"status\\":\\"failed\\"}" --finish ${EC}`, ''), bash('b4', `${LOG} ${REVIEW} --finish ${RV}`, '')), ['edge-case-audit']],
    ];
    for (const [name, lines, missing] of controls) {
      const r = replay(name.replace(/[^a-z]+/g, '-'), lines);
      expect([r.status, r.json.met, r.json.missing], name).toEqual([1, false, missing]);
    }
    const standalone = replay('standalone', review(`cat test.log; ${LOG} ${REVIEW} --finish ${RV}`, 'Error: 2 tests failed\n'));
    expect([standalone.status, standalone.json.met], 'a standalone final logger after an earlier Error: line').toEqual([0, true]);
    const typoThenReal = replay('typo-then-real', transcript(audited, bash('b4', `${LOG} ${REVIEW} --finish ${RV.slice(0, -1)}0; echo rc=$?`, 'rc=0\n'), bash('b5', `${LOG} ${REVIEW} --finish ${RV}; echo rc=$?`, 'rc=0\n')));
    expect([typoThenReal.status, typoThenReal.json.met], 'the real token still finishes after a typo').toEqual([0, true]);
  });

  test('in-pass edits pass when only informational or critical count is >= 1, and stay blocked at 0', () => {
    const audited = bash('b3', `${LOG} ${EDGE} --finish ${EC}`, '');
    const edit = [tool('e1', 'Edit', { file_path: 'internal/retry/retry_test.go', old_string: 'a', new_string: 'b' }), result('e1', 'edited')];
    const gate = bash('g1', `${B}/gstack-review-precision gate --repo . --format text`, '{"acceptedBlockers":[{"path":"internal/retry/retry.go","line":10}]}\n');

    const infoOnly = replay('info-only-in-pass-edit', transcript(
      audited,
      edit,
      bash('b4', `${LOG} '{"skill":"review","status":"clean","mode":"single-pass-inline","critical":0,"informational":1}' --finish ${RV}; echo rc=$?`, 'rc=0\n'),
    ));
    expect([infoOnly.status, infoOnly.json.met, infoOnly.json.missing]).toEqual([0, true, []]);

    const critOnly = replay('crit-only-in-pass-edit', transcript(
      audited,
      edit,
      gate,
      bash('b4', `${LOG} '{"skill":"review","status":"issues_found","critical":1,"informational":0}' --finish ${RV}; echo rc=$?`, 'rc=0\n'),
    ));
    expect([critOnly.status, critOnly.json.met, critOnly.json.missing]).toEqual([0, true, []]);

    const zeroClean = replay('zero-clean-in-pass-edit', transcript(
      audited,
      edit,
      bash('b4', `${LOG} '{"skill":"review","status":"clean","critical":0,"informational":0}' --finish ${RV}; echo rc=$?`, 'rc=0\n'),
    ));
    expect([zeroClean.status, zeroClean.json.met, zeroClean.json.missing]).toEqual([1, false, ['review-report']]);
  });
});
