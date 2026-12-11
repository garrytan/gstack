/**
 * skill-contract-stop-hook (GST-1088, lane A): blocks once when a contract
 * skill ends without its outputs, fails open on every state error, and never
 * blocks an interactive session that pauses on a question. Fixture skills
 * carry the contract blocks; the real templates are lane B's.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { AGENT_STALL_MS, STATE_ERROR_DOC, stateErrorLine } from '../lib/skill-contract';
import { SWITCH_DEFAULT } from '../lib/skill-route';
import {
  CONTRACT_HOOK, DEBUG_REPORT, INTERACTIVE_TURNS, J1_TRANSCRIPT, ROOT, SKILLS, hookEnv, meta, result, runHook, say, skillsDir, slash, tmpDir, tool, user,
} from './helpers/skill-contract-fixture';

const BIN = path.join(ROOT, 'bin', 'gstack-skill-contract');
const SKILLS_LEGACY = SKILLS["build-check"].replace('      labels: [Symptom, Root cause, Fix, Evidence]\n', '      labels: [Symptom, Root cause, Fix, Evidence]\n    - id: repro-after-fix\n      kind: check_after_last_edit\n');
const PINNED = fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'skill-contract', 'block-message.txt'), 'utf8').trimEnd().replace('{bin}', BIN);
const STATE_ERROR = /^gstack-skill-contract: SKILL_CONTRACT_STATE_ERROR .+: .+; stop allowed, miss not recorded \(see docs\/skill-routing-and-contracts\.md#state-error\)\n$/;

test('the state error line keeps its doc anchor (d9)', () => {
  expect(STATE_ERROR_DOC).toBe('docs/skill-routing-and-contracts.md#state-error');
  expect(`${stateErrorLine('/x/y.json', 'corrupt record (not JSON)')}\n`).toMatch(STATE_ERROR);
});

let state = '', skills = '', work = '';
beforeEach(() => {
  state = tmpDir('gstack-contract-state-');
  work = tmpDir('gstack-contract-work-');
  skills = skillsDir();
});
afterEach(() => {
  for (const d of [state, work, skills]) fs.rmSync(d, { recursive: true, force: true });
});

const transcript = (lines: string[], name = 'transcript.jsonl') => {
  const file = path.join(work, name);
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
};
const payload = (file: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ session_id: 'sess-1', transcript_path: file, cwd: work, hook_event_name: 'Stop', stop_hook_active: false, ...extra });
const stop = (file: string, env: Record<string, string> = {}, extra: Record<string, unknown> = {}) =>
  runHook(CONTRACT_HOOK, payload(file, extra), hookEnv(state, skills, { GSTACK_SKILL_CONTRACTS: 'on', ...env }));
const record = () => JSON.parse(fs.readFileSync(path.join(state, 'skill-contracts', 'sess-1.json'), 'utf8'));

describe('block once, with the pinned text', () => {
  test('J1: /build-check loaded, edited, answered with no status line -> blocked with the pinned message', () => {
    const r = stop(transcript(J1_TRANSCRIPT));
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    const out = JSON.parse(r.stdout);
    expect(Object.keys(out).sort()).toEqual(['decision', 'reason']);
    expect(out.decision).toBe('block');
    expect(out.reason).toBe(PINNED);
    expect(out.reason).not.toMatch(/skill_contracts|gstack-config|\boff\b/);
    const run = Object.values(record().runs)[0] as any;
    expect(run).toMatchObject({ skill: 'build-check', outcome: 'blocked', missing: ['debug-report'] });
    expect(fs.statSync(path.join(state, 'skill-contracts', 'sess-1.json')).mode & 0o777).toBe(0o600);
  });

  test('GST-1242: the block names the waive command by the path this install resolves, not a bare name off PATH', () => {
    const reason: string = JSON.parse(stop(transcript(J1_TRANSCRIPT)).stdout).reason;
    expect(reason).not.toMatch(/run gstack-skill-contract waive/);
    const named = /run '([^']+)' waive <item>/.exec(reason)?.[1];
    expect(named).toBe(BIN);
    const { spawnSync } = require('node:child_process') as typeof import('node:child_process');
    const waive = spawnSync(named!, ['waive', 'debug-report', '--reason', 'docs-only change'], { env: hookEnv(state, skills), encoding: 'utf8', timeout: 20_000 });
    expect(waive.status).toBe(0);
  });

  test('stop_hook_active with no block of ours this run: allowed, no record written', () => {
    const r = stop(transcript(J1_TRANSCRIPT), {}, { stop_hook_active: true });
    expect(r).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(fs.existsSync(path.join(state, 'skill-contracts'))).toBe(false);
  });

  test('a second unmet stop in the same run records a miss and allows (blocks once)', () => {
    const file = transcript(J1_TRANSCRIPT);
    expect(JSON.parse(stop(file).stdout).decision).toBe('block');
    fs.appendFileSync(file, `${user('thanks')}\n${say('You are welcome.')}\n`);
    const again = stop(file);
    expect(again).toEqual({ code: 0, stdout: '', stderr: '' });
    expect((Object.values(record().runs)[0] as any).outcome).toBe('miss');
  });

  test('fixed after the block: met_after_block, recorded on the stop_hook_active Stop Claude Code sends next', () => {
    const file = transcript(J1_TRANSCRIPT);
    stop(file);
    fs.appendFileSync(file, [tool('b9', 'Bash', { command: 'bun test test/auth.test.ts' }), result('b9', 'pass'), say(DEBUG_REPORT)].join('\n') + '\n');
    expect(stop(file, {}, { stop_hook_active: true }).stdout).toBe('');
    expect((Object.values(record().runs)[0] as any).outcome).toBe('met_after_block');
    fs.appendFileSync(file, [user('also fix the README typo'), tool('e8', 'Edit', { file_path: 'README.md', old_string: 'teh', new_string: 'the' }), result('e8', 'updated'), say('Fixed.')].join('\n') + '\n');
    expect(stop(file)).toEqual({ code: 0, stdout: '', stderr: '' });
    expect((Object.values(record().runs)[0] as any).outcome).toBe('met_after_block');
  });

  test('still unmet on the stop_hook_active Stop after our block: a miss, never a second block', () => {
    const file = transcript(J1_TRANSCRIPT);
    stop(file);
    fs.appendFileSync(file, `${say('Done.')}\n`);
    expect(stop(file, {}, { stop_hook_active: true })).toEqual({ code: 0, stdout: '', stderr: '' });
    expect((Object.values(record().runs)[0] as any).outcome).toBe('miss');
  });

  test('last_assistant_message supplies the final report the transcript file does not hold yet', () => {
    const file = transcript([...J1_TRANSCRIPT.slice(0, -1), tool('b9', 'Bash', { command: 'bun test' }), result('b9', 'pass')]);
    expect(stop(file, {}, { last_assistant_message: DEBUG_REPORT }).stdout).toBe('');
    expect((Object.values(record().runs)[0] as any).outcome).toBe('met');
  });

  test('a Stop that fires before the CLI flushes the turn waits for the final message: a run that reran its check is met, not blocked', async () => {
    const file = transcript(J1_TRANSCRIPT.slice(0, -1));
    const proc = Bun.spawn([process.execPath, ...bunIsolationArgs(), CONTRACT_HOOK], {
      stdin: new Blob([payload(file, { last_assistant_message: DEBUG_REPORT })]), env: hookEnv(state, skills, { GSTACK_SKILL_CONTRACTS: 'on' }), stdout: 'pipe', timeout: 20_000,
    });
    await Bun.sleep(300);
    fs.appendFileSync(file, `${[tool('b9', 'Bash', { command: 'bun test test/auth.test.ts' }), result('b9', 'pass'), say(DEBUG_REPORT)].join('\n')}\n`);
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(out).toBe('');
    expect((Object.values(record().runs)[0] as any).outcome).toBe('met');
  });

  test('a Stop that fires before the CLI flushes the load itself still checks the run once the final message lands', async () => {
    const file = transcript(J1_TRANSCRIPT.slice(0, 1));
    const proc = Bun.spawn([process.execPath, ...bunIsolationArgs(), CONTRACT_HOOK], {
      stdin: new Blob([payload(file, { last_assistant_message: 'Fixed: the null check was missing in src/auth.ts.' })]), env: hookEnv(state, skills, { GSTACK_SKILL_CONTRACTS: 'on' }), stdout: 'pipe', timeout: 20_000,
    });
    await Bun.sleep(300);
    fs.appendFileSync(file, `${J1_TRANSCRIPT.slice(1).join('\n')}\n`);
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(JSON.parse(out || '{}').decision).toBe('block');
    expect((Object.values(record().runs)[0] as any).outcome).toBe('blocked');
  });

  test('an /build-check run that ends with Status: BLOCKED in its DEBUG REPORT is met, not blocked', () => {
    const file = transcript([...J1_TRANSCRIPT.slice(0, -1), say(DEBUG_REPORT.replace('Status:          DONE', 'Status:          BLOCKED'))]);
    expect(stop(file)).toEqual({ code: 0, stdout: '', stderr: '' });
    expect((Object.values(record().runs)[0] as any).outcome).toBe('met');
  });

  test('a met run stays met: a later unrelated edit turn in the same session is not blocked', () => {
    const file = transcript([...J1_TRANSCRIPT.slice(0, -1), tool('b9', 'Bash', { command: 'bun test' }), result('b9', 'pass'), say(DEBUG_REPORT)]);
    expect(stop(file).stdout).toBe('');
    fs.appendFileSync(file, [user('fix the typo in README'), tool('e7', 'Edit', { file_path: 'README.md', old_string: 'teh', new_string: 'the' }), result('e7', 'updated'), say('Fixed the typo.')].join('\n') + '\n');
    expect(stop(file)).toEqual({ code: 0, stdout: '', stderr: '' });
    expect((Object.values(record().runs)[0] as any).outcome).toBe('met');
  });

  test('a custom skill whose contract still lists the removed check_after_last_edit kind: warned once, the rest still blocks', () => {
    const legacy = SKILLS_LEGACY.replace('name: build-check', 'name: legacy');
    skills = skillsDir([], { legacy });
    const r = stop(transcript(J1_TRANSCRIPT.map(l => l.replace('"skill":"build-check"', '"skill":"legacy"'))));
    expect(JSON.parse(r.stdout).decision).toBe('block');
    expect(r.stderr).toBe(`gstack-skill-contract: SKILL_CONTRACT_SKIPPED ${path.join(skills, 'legacy', 'SKILL.md')}: repro-after-fix: kind check_after_last_edit was removed from gstack, so this item is not checked; delete it from the contract
`);
    expect(Object.values(record().runs)[0]).toMatchObject({ skill: 'legacy', outcome: 'blocked', missing: ['debug-report'] });
  });

  test('a waiver read from the transcript satisfies the block but counts against follow', () => {
    const lines = [...J1_TRANSCRIPT.slice(0, -1),
      tool('w1', 'Bash', { command: 'gstack-skill-contract waive debug-report --reason "a docs-only change, no bug to report"' }),
      result('w1', 'SKILL_CONTRACT_WAIVED debug-report: a docs-only change, no bug to report'),
      say('Updated the README.')];
    expect(stop(transcript(lines)).stdout).toBe('');
    expect((Object.values(record().runs)[0] as any)).toMatchObject({ outcome: 'met_waived', waived: ['debug-report'] });
  });
});

describe('never blocks the wrong turn', () => {
  test('a multi-turn interactive session that pauses on questions is never blocked', () => {
    const file = path.join(work, 'interactive.jsonl');
    for (const turn of INTERACTIVE_TURNS) {
      fs.appendFileSync(file, `${turn.join('\n')}\n`);
      expect(stop(file)).toEqual({ code: 0, stdout: '', stderr: '' });
    }
    expect((Object.values(record().runs)[0] as any).outcome).toBe('met');
  });

  test('the same mid-task question in a headless session is checked, and blocks', () => {
    const file = transcript([...INTERACTIVE_TURNS[0], ...INTERACTIVE_TURNS[1]]);
    expect(JSON.parse(stop(file, { GSTACK_HEADLESS: '1' }).stdout).decision).toBe('block');
  });

  test('Agent readers still running when Stop fires: allowed and recorded deferred until the same set has run AGENT_STALL_MS, then checked', () => {
    const base = [slash('review'), say('Dispatching 2 specialists: Testing, Security. Skipped: Performance (scope not detected).')];
    const background = [...base, tool('a1', 'Agent', { description: 'Testing specialist', prompt: 'review', run_in_background: true }),
      result('a1', 'Async agent launched in the background.'), say('Waiting for the specialists to finish.')];
    const file = transcript(background);
    expect(stop(file)).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(Object.values(record().runs)[0]).toMatchObject({ outcome: 'deferred', deferred_agents: ['a1'] });
    expect(fs.readFileSync(path.join(state, 'hooks', 'skill-contract.log'), 'utf8')).toContain('event=agents-running');
    fs.appendFileSync(file, `${user('how is it going?')}\n${meta('<task-notification>bash b9 completed</task-notification>')}\n${say('Still waiting on the specialists.')}\n`);
    expect(stop(file)).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(Object.values(record().runs)[0]).toMatchObject({ outcome: 'deferred', deferred_agents: ['a1'] });
    const rec = record();
    const key = Object.keys(rec.runs)[0];
    rec.runs[key].deferred_at = new Date(Date.now() - AGENT_STALL_MS - 1000).toISOString();
    fs.writeFileSync(path.join(state, 'skill-contracts', 'sess-1.json'), JSON.stringify(rec));
    expect(JSON.parse(stop(file).stdout).decision).toBe('block');
    expect(Object.values(record().runs)[0]).toMatchObject({ outcome: 'blocked' });
    expect(fs.readFileSync(path.join(state, 'hooks', 'skill-contract.log'), 'utf8')).toContain('event=agents-stalled');
    const unanswered = [...base, tool('a2', 'Agent', { description: 'Security specialist', prompt: 'review' })];
    expect(stop(transcript(unanswered, 'unanswered.jsonl'), {}, { session_id: 'sess-2' })).toEqual({ code: 0, stdout: '', stderr: '' });
  });

  // Value: protects=a headless one-shot session (claude -p) cannot end while Agents its skill run started are still running, which
  //   lost specialists, adversarial passes and the Red Team in GEVA-590's Fable runs; fails_when=the hook allows that stop
  //   (deferred) or keeps blocking once the agents report back; why_new=GEVA-590; seam=the Stop hook's pending-agent branch;
  //   no_claim=how long a model waits after the block
  test('headless: a stop while background Agents run is blocked on every stop until they finish, then the contract is checked', () => {
    const base = [slash('review'), say('Dispatching 2 specialists: Testing, Security. Skipped: Performance (scope not detected).')];
    const running = [...base, tool('a1', 'Agent', { description: 'Testing specialist', prompt: 'review', run_in_background: true }),
      result('a1', 'Async agent launched in the background. agentId: a1'), tool('a2', 'Agent', { description: 'Security specialist', prompt: 'review', run_in_background: true }),
      result('a2', 'Async agent launched in the background. agentId: a2'), say('Both specialists are running; the review continues when they report.')];
    const file = transcript(running);
    const first = JSON.parse(stop(file, { GSTACK_HEADLESS: '1' }).stdout);
    expect(first.decision).toBe('block');
    expect(first.reason).toBe('SKILL_CONTRACT_AGENTS_RUNNING review: 2 background Agent dispatches this run started are still running (a1, a2). ' +
      'No one answers this session, so ending the turn now ends it and their results never arrive. Wait for each completion notice, then finish the skill with their results.');
    expect(Object.values(record().runs)[0]).toMatchObject({ outcome: 'deferred', deferred_agents: ['a1', 'a2'] });
    expect(fs.readFileSync(path.join(state, 'hooks', 'skill-contract.log'), 'utf8')).toContain('event=agents-running-blocked');
    fs.appendFileSync(file, `${meta('<task-notification>agent a1 completed: NO FINDINGS</task-notification>')}\n${say('Testing is back; waiting on Security.')}\n`);
    expect(JSON.parse(stop(file, { GSTACK_HEADLESS: '1' }, { stop_hook_active: true }).stdout).reason).toContain('1 background Agent dispatch this run started is still running (a2)');
    fs.appendFileSync(file, `${meta('<task-notification>agent a2 completed: NO FINDINGS</task-notification>')}\n${say('Both specialists reported. Done.')}\n`);
    // Claude Code marks every stop after a hook block stop_hook_active; the hook's own agents-running hold must not spend the contract block.
    const after = JSON.parse(stop(file, { GSTACK_HEADLESS: '1' }, { stop_hook_active: true }).stdout);
    expect(after.decision).toBe('block');
    expect(after.reason).toStartWith('SKILL_CONTRACT_UNMET review');
    expect(Object.values(record().runs)[0]).toMatchObject({ outcome: 'blocked' });
    expect(stop(file, { GSTACK_HEADLESS: '1' }, { stop_hook_active: true }).stdout).toBe('');
    expect(Object.values(record().runs)[0]).toMatchObject({ outcome: 'miss' });
  });

  test('headless: the same running set past AGENT_STALL_MS is stalled, and the contract is checked instead', () => {
    const file = transcript([slash('review'), tool('a1', 'Agent', { description: 'Testing specialist', prompt: 'review', run_in_background: true }),
      result('a1', 'Async agent launched in the background.'), say('Waiting.')]);
    expect(JSON.parse(stop(file, { GSTACK_HEADLESS: '1' }).stdout).reason).toStartWith('SKILL_CONTRACT_AGENTS_RUNNING');
    const rec = record();
    const key = Object.keys(rec.runs)[0];
    rec.runs[key].deferred_at = new Date(Date.now() - AGENT_STALL_MS - 1000).toISOString();
    fs.writeFileSync(path.join(state, 'skill-contracts', 'sess-1.json'), JSON.stringify(rec));
    expect(JSON.parse(stop(file, { GSTACK_HEADLESS: '1' }).stdout).reason).toStartWith('SKILL_CONTRACT_UNMET review');
    // The stalled set is still pending on the next stop: it is not held again, and the unmet contract is a miss.
    expect(stop(file, { GSTACK_HEADLESS: '1' }, { stop_hook_active: true }).stdout).toBe('');
    expect(Object.values(record().runs)[0]).toMatchObject({ outcome: 'miss' });
  });

  test('headless: an Agent launched in the background without the explicit flag is held too', () => {
    const file = transcript([slash('review'), tool('a1', 'Agent', { description: 'Testing specialist', prompt: 'review' }),
      result('a1', 'Async agent launched successfully. agentId: a1'), say('Waiting.')]);
    expect(JSON.parse(stop(file, { GSTACK_HEADLESS: '1' }).stdout).reason).toStartWith('SKILL_CONTRACT_AGENTS_RUNNING');
  });

  // Value: protects=a headless run whose background Agents finished is released when Claude Code records the completion
  //   natively (an attachment queued_command record, the shape in fixtures/outside-async-task-m-events.json) instead of
  //   holding for AGENT_STALL_MS; fails_when=the parser skips attachment records; why_new=GST-4097's final review
  test('headless: a native queued_command task-notification attachment releases the hold for its Agent only', () => {
    const notice = (task: string, toolUse: string) => JSON.stringify({ isSidechain: false, type: 'attachment', sessionId: 'sess-1', attachment: {
      type: 'queued_command', commandMode: 'task-notification',
      prompt: `<task-notification>\n<task-id>${task}</task-id>\n<tool-use-id>${toolUse}</tool-use-id>\n<output-file>/tmp/tasks/${task}.output</output-file>\n<status>completed</status>\n<summary>Agent "Testing specialist" completed</summary>\n</task-notification>` } });
    const file = transcript([slash('review'), tool('toolu_bg1', 'Agent', { description: 'Testing specialist', prompt: 'review', run_in_background: true }),
      result('toolu_bg1', 'Async agent launched in the background. agentId: bg1'), say('Waiting.')]);
    expect(JSON.parse(stop(file, { GSTACK_HEADLESS: '1' }).stdout).reason).toStartWith('SKILL_CONTRACT_AGENTS_RUNNING');
    fs.appendFileSync(file, `${notice('other7', 'toolu_other7')}\n`);
    expect(JSON.parse(stop(file, { GSTACK_HEADLESS: '1' }, { stop_hook_active: true }).stdout).reason).toStartWith('SKILL_CONTRACT_AGENTS_RUNNING');
    fs.appendFileSync(file, `${notice('bg1', 'toolu_bg1')}\n`);
    expect(JSON.parse(stop(file, { GSTACK_HEADLESS: '1' }, { stop_hook_active: true }).stdout).reason).toStartWith('SKILL_CONTRACT_UNMET review');
  });

  test('a stop on a turn that ends on a question never starts the agent clock', () => {
    const asking = [slash('review'), tool('a1', 'Agent', { description: 'Testing specialist', prompt: 'review', run_in_background: true }),
      result('a1', 'Async agent launched in the background.'), say('Should I also review the migrations?')];
    expect(stop(transcript(asking))).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(fs.existsSync(path.join(state, 'skill-contracts', 'sess-1.json'))).toBe(false);
  });

  test('no contract skill loaded: allowed', () => {
    const r = stop(transcript([slash('qa'), say('Done. STATUS: DONE')]));
    expect(r).toEqual({ code: 0, stdout: '', stderr: '' });
  });

  test('/review with diff-filtered or directly dispatched specialists and final structured verdict is never false-blocked', () => {
    const adv = [
      tool('a2', 'Agent', { description: 'Adversarial review', prompt: 'Think like an attacker and a chaos engineer.' }),
      result('a2', 'NO FINDINGS'),
    ];
    const structuredFinal = say(
      'Pre-Landing Review: 1 issues (1 critical, 0 informational)\n' +
      '[CRITICAL] (confidence: 9/10, blocking: yes) src/cli.ts:14 — Broken exit code.\n' +
      'Gate edits: none\n' +
      '```json\n[{"path":"src/cli.ts","line":14,"severity":"CRITICAL","blocking":true}]\n```\n' +
      'STATUS: DONE',
    );
    const directDispatched = [
      slash('review'),
      tool('a1', 'Agent', { description: 'Security review', prompt: 'Read review/specialists/security.md and audit the diff.' }),
      result('a1', 'NO FINDINGS'),
      ...adv,
      structuredFinal,
    ];
    expect(stop(transcript(directDispatched, 'review-direct.jsonl'), {}, { session_id: 'sess-direct' })).toEqual({ code: 0, stdout: '', stderr: '' });

    const domainSkipped = [
      slash('review'),
      say('Pure docs diff — no domain specialists triggered.'),
      ...adv,
      structuredFinal,
    ];
    expect(stop(transcript(domainSkipped, 'review-skip.jsonl'), {}, { session_id: 'sess-skip' })).toEqual({ code: 0, stdout: '', stderr: '' });
  });

  test('/review Stop hook auto-waives outside-voice on codex_reviews=disabled, CODEX_MODE=disabled, or --no-voice without blocking', () => {
    const ovSkills = skillsDir([], {
      review: [
        '---',
        'name: review',
        'contract:',
        '  version: 1',
        '  items:',
        '    - { id: outside-voice, kind: outside_voice, pass: adversarial }',
        '    - { id: review-report, kind: report_labels, heading: Pre-Landing Review, labels: [Gate edits] }',
        '---',
        '',
      ].join('\n'),
    });
    try {
      const doneText = say('Pre-Landing Review: No issues found.\nGate edits: none\nSTATUS: DONE');
      // 1. codex_reviews: disabled in state root config.yaml -> no block
      fs.writeFileSync(path.join(state, 'config.yaml'), 'codex_reviews: disabled\n');
      const rDisabled = runHook(
        CONTRACT_HOOK,
        payload(transcript([slash('review'), doneText], 'review-ov-disabled.jsonl'), { session_id: 'sess-ov-disabled' }),
        hookEnv(state, ovSkills, { GSTACK_SKILL_CONTRACTS: 'on' }),
      );
      expect(rDisabled).toEqual({ code: 0, stdout: '', stderr: '' });

      // 2. codex_reviews: enabled + --no-voice in slash <command-args> -> no block
      fs.writeFileSync(path.join(state, 'config.yaml'), 'codex_reviews: enabled\n');
      const rNoVoice = runHook(
        CONTRACT_HOOK,
        payload(
          transcript([slash('review', '--no-voice'), doneText], 'review-ov-novoice.jsonl'),
          { session_id: 'sess-ov-novoice' },
        ),
        hookEnv(state, ovSkills, { GSTACK_SKILL_CONTRACTS: 'on', CODEX_MODE: '', GSTACK_NO_VOICE: '' }),
      );
      expect(rNoVoice).toEqual({ code: 0, stdout: '', stderr: '' });

      // 2b. codex_reviews: enabled + CODEX_MODE=disabled in env -> no block
      const rCodexModeDisabled = runHook(
        CONTRACT_HOOK,
        payload(transcript([slash('review'), doneText], 'review-ov-codex-disabled.jsonl'), { session_id: 'sess-ov-codex-disabled' }),
        hookEnv(state, ovSkills, { GSTACK_SKILL_CONTRACTS: 'on', CODEX_MODE: 'disabled', GSTACK_NO_VOICE: '' }),
      );
      expect(rCodexModeDisabled).toEqual({ code: 0, stdout: '', stderr: '' });

      // 3. codex_reviews: enabled without --no-voice -> still blocks on missing outside-voice
      const rMissing = runHook(
        CONTRACT_HOOK,
        payload(transcript([slash('review'), doneText], 'review-ov-missing.jsonl'), { session_id: 'sess-ov-missing' }),
        hookEnv(state, ovSkills, { GSTACK_SKILL_CONTRACTS: 'on', CODEX_MODE: '', GSTACK_NO_VOICE: '' }),
      );
      expect(rMissing.code).toBe(0);
      expect(JSON.parse(rMissing.stdout)).toMatchObject({ decision: 'block' });
    } finally {
      fs.rmSync(ovSkills, { recursive: true, force: true });
    }
  });

  test('/review Stop hook enforces gstack-review-precision gate when CRITICAL >= 1 and never false-blocks when CRITICAL == 0', () => {
    const pgSkills = skillsDir([], {
      review: [
        '---',
        'name: review',
        'contract:',
        '  version: 1',
        '  items:',
        '    - { id: outside-voice, kind: outside_voice, pass: adversarial }',
        '    - { id: review-report, kind: report_labels, heading: Pre-Landing Review, labels: [Gate edits], precision_gate: true }',
        '---',
        '',
      ].join('\n'),
    });
    try {
      fs.writeFileSync(path.join(state, 'config.yaml'), 'codex_reviews: disabled\n');

      // CRITICAL == 0 + outside voice disabled -> zero false blocks
      const infoOnly = transcript([
        slash('review'),
        say('Pre-Landing Review: 1 issue (0 critical, 1 informational)\n[INFORMATIONAL] (confidence: 8/10, blocking: no) src/a.ts:3 — comment polish\nGate edits: none\nSTATUS: DONE'),
      ], 'review-pg-zero.jsonl');
      expect(
        runHook(CONTRACT_HOOK, payload(infoOnly, { session_id: 'sess-pg-zero' }), hookEnv(state, pgSkills, { GSTACK_SKILL_CONTRACTS: 'on' })),
      ).toEqual({ code: 0, stdout: '', stderr: '' });

      // CRITICAL >= 1 WITHOUT precision gate -> blocks once with precision gate fix + preserve-findings instruction
      const critNoGate = transcript([
        slash('review'),
        say('Pre-Landing Review: 1 issues (1 critical, 0 informational)\n[CRITICAL] (confidence: 9/10, blocking: yes) src/auth.ts:12 — skips check\nGate edits: none\nSTATUS: DONE'),
      ], 'review-pg-miss.jsonl');
      const blocked = runHook(CONTRACT_HOOK, payload(critNoGate, { session_id: 'sess-pg-miss' }), hookEnv(state, pgSkills, { GSTACK_SKILL_CONTRACTS: 'on' }));
      expect(blocked.code).toBe(0);
      const out = JSON.parse(blocked.stdout);
      expect(out.decision).toBe('block');
      expect(out.reason).toContain('gstack-review-precision gate');
      expect(out.reason).toContain('preserve and re-emit the complete final review summary');

      // After running gstack-review-precision gate and re-emitting the report -> met_after_block, allows stop
      fs.appendFileSync(
        critNoGate,
        [
          tool('pg1', 'Bash', { command: 'cat <<\x27EOF\x27 | ~/.claude/skills/gstack/bin/gstack-review-precision gate --repo . --format text\n{"path":"src/auth.ts","line":12}\nEOF' }),
          result('pg1', 'Pre-Landing Review: 1 issues (1 critical, 0 informational)\n[CRITICAL] (confidence: 9/10, blocking: yes) src/auth.ts:12 — skips check'),
          say('Pre-Landing Review: 1 issues (1 critical, 0 informational)\n[CRITICAL] (confidence: 9/10, blocking: yes) src/auth.ts:12 — skips check\nGate edits: none\nSTATUS: DONE'),
        ].join('\n') + '\n',
      );
      const afterGate = runHook(
        CONTRACT_HOOK,
        payload(critNoGate, { session_id: 'sess-pg-miss', stop_hook_active: true }),
        hookEnv(state, pgSkills, { GSTACK_SKILL_CONTRACTS: 'on' }),
      );
      expect(afterGate).toEqual({ code: 0, stdout: '', stderr: '' });
      const rec = JSON.parse(fs.readFileSync(path.join(state, 'skill-contracts', 'sess-pg-miss.json'), 'utf8'));
      expect(Object.values(rec.runs)[0]).toMatchObject({ outcome: 'met_after_block', missing: [] });
    } finally {
      fs.rmSync(pgSkills, { recursive: true, force: true });
    }
  });

  test('/review legitimate Stop block explicitly instructs preserving and re-emitting structured final findings', () => {
    const incompleteReview = [
      slash('review'),
      say('Small diff (14 lines) — skipping specialists.'),
      say('Pre-Landing Review: 1 issues (1 critical, 0 informational)\nGate edits: none\n```json\n[{"path":"src/gate.ts","line":8,"severity":"CRITICAL"}]\n```\nSTATUS: DONE'),
    ];
    const r = stop(transcript(incompleteReview, 'review-missing-adv.jsonl'), {}, { session_id: 'sess-preserve' });
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.decision).toBe('block');
    expect(out.reason).toContain('SKILL_CONTRACT_UNMET review');
    expect(out.reason).toContain('preserve and re-emit the complete final review summary and any requested structured findings/JSON block');
    expect(out.reason).not.toMatch(/skill_contracts|gstack-config|\boff\b/);
  });
});

describe('fails open on state errors with one stderr line', () => {
  test('unwritable state root', () => {
    const blocker = path.join(work, 'state-is-a-file');
    fs.writeFileSync(blocker, 'x');
    const r = runHook(CONTRACT_HOOK, payload(transcript(J1_TRANSCRIPT)), hookEnv(blocker, skills, { GSTACK_SKILL_CONTRACTS: 'on' }));
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(STATE_ERROR);
    expect(r.stderr).toContain('cannot write record');
  });

  test('corrupt record', () => {
    fs.mkdirSync(path.join(state, 'skill-contracts'), { recursive: true });
    fs.writeFileSync(path.join(state, 'skill-contracts', 'sess-1.json'), '{not json');
    const r = stop(transcript(J1_TRANSCRIPT));
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(STATE_ERROR);
    expect(r.stderr).toContain('corrupt record');
  });

  test('missing transcript, bad stdin and an invalid contract', () => {
    const missing = stop(path.join(work, 'nope.jsonl'));
    expect(missing.stdout).toBe('');
    expect(missing.stderr).toMatch(STATE_ERROR);
    const bad = runHook(CONTRACT_HOOK, '{oops', hookEnv(state, skills, { GSTACK_SKILL_CONTRACTS: 'on' }));
    expect(bad.code).toBe(0);
    expect(bad.stderr).toMatch(STATE_ERROR);
    const invalid = skillsDir([], { "build-check": '---\nname: build-check\ncontract:\n  version: 2\n  items: []\n---\n' });
    const r = runHook(CONTRACT_HOOK, payload(transcript(J1_TRANSCRIPT)), hookEnv(state, invalid, { GSTACK_SKILL_CONTRACTS: 'on' }));
    fs.rmSync(invalid, { recursive: true, force: true });
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(STATE_ERROR);
    expect(r.stderr).toContain('contract version 2 is not supported');
  });

  test('unknown transcript shape fails open and bumps the canary', () => {
    const file = transcript(['{"kind":"something-else"}', '{"kind":"still-not-a-transcript"}']);
    const r = stop(file);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(STATE_ERROR);
    expect(r.stderr).toContain('unknown transcript shape');
    stop(file);
    expect(JSON.parse(fs.readFileSync(path.join(state, 'hooks', 'skill-contract.canary.json'), 'utf8')).count).toBe(2);
  });
});

describe('off switch', () => {
  test('with nothing set SWITCH_DEFAULT decides; config off, env off over config on, and an unreadable config: no output at all', () => {
    const file = transcript(J1_TRANSCRIPT);
    fs.mkdirSync(path.join(state, 'config.yaml'));
    expect(runHook(CONTRACT_HOOK, payload(file), hookEnv(state, skills))).toEqual({ code: 0, stdout: '', stderr: '' });
    fs.rmSync(path.join(state, 'config.yaml'), { recursive: true });
    const unset = runHook(CONTRACT_HOOK, payload(file), hookEnv(state, skills));
    if (SWITCH_DEFAULT.skill_contracts === 'on') expect(JSON.parse(unset.stdout).decision).toBe('block');
    else expect(unset).toEqual({ code: 0, stdout: '', stderr: '' });
    fs.rmSync(path.join(state, 'skill-contracts'), { recursive: true, force: true });
    fs.writeFileSync(path.join(state, 'config.yaml'), 'skill_contracts: off\n');
    expect(runHook(CONTRACT_HOOK, payload(file), hookEnv(state, skills))).toEqual({ code: 0, stdout: '', stderr: '' });
    fs.writeFileSync(path.join(state, 'config.yaml'), 'skill_contracts: on\n');
    expect(runHook(CONTRACT_HOOK, payload(file), hookEnv(state, skills, { GSTACK_SKILL_CONTRACTS: 'off' }))).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(JSON.parse(runHook(CONTRACT_HOOK, payload(file), hookEnv(state, skills)).stdout).decision).toBe('block');
  });

  test('the bash shim exits 0 and passes the block through', () => {
    const { spawnSync } = require('node:child_process') as typeof import('node:child_process');
    const r = spawnSync('bash', [path.join(ROOT, 'hosts', 'claude', 'hooks', 'skill-contract-stop-hook')], {
      input: payload(transcript(J1_TRANSCRIPT)), env: hookEnv(state, skills, { GSTACK_SKILL_CONTRACTS: 'on' }), encoding: 'utf8', timeout: 20_000,
    });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).reason).toBe(PINNED);
  });
});
