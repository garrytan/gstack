/**
 * The three plan-skill runners driven through the fake PTY session driver
 * (scripted frames, injectable clock, no CLI or model). Each runner is run
 * for success, deadline timeout, a permission prompt and plan-ready, and its
 * launch request is checked for the model pin and skill seeding.
 *
 * Value: protects=runner outcomes across the runPtySession extraction; fails_when=the session loop reorders poll, permission, deadline or terminal handling; why_new=the runner loops had no deterministic driver; seam=PtyDriver
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readEngTestPlans, runPlanSkillObservation, runPlanSkillCounting, runPlanSkillFloorCheck, prepareJudgeSnapshot, buildJudgePrompt, judgePtyState, clearPtyJudgeCacheForTests } from './claude-pty-runner';
import { createFakePtyDriver, type FakeFrame, type FakeSessionContext } from './pty/fake-session';
import { FORCING_FLOOR_DEVEX } from '../fixtures/forcing-finding-seeds';

const IDLE = 'Claude Code\n> ';
const PLAN_READY = 'Here is the plan.\nReady to execute?\n❯ 1. Yes, and auto-accept edits\n  2. Yes, and manually approve edits\n  3. No, keep planning';
const PERMISSION = 'Create file\n/tmp/unowned-report.md\n────────────────\n 1 # Report\n────────────────\n' +
  'Do you want to create unowned-report.md?\n❯ 1. Yes\n  2. Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session\n  3. No\nEsc to cancel · Tab to amend';
const QUESTION = { header: 'Architecture', question: 'The plan repeats a custom generator in each service. Should we use the built-in generator?',
  multiSelect: false, options: [{ label: 'Use built-in', description: 'Remove the custom generator.' }, { label: 'Keep custom', description: 'Keep the maintenance burden.' }] };
const TTHW = { header: 'TTHW target', question: 'D2 — Which TTHW target should this journey be measured against?\nThe SDK quickstart has eight steps and an unbounded wait for an emailed API key.',
  multiSelect: false, options: [{ label: 'A) Champion (< 2 min)', description: 'Puts key and database questions on the table; not reachable via docs alone.' },
    { label: 'B) Competitive (2-5 min) (recommended)', description: 'Shows which gaps docs polish closes; still blocked by emailed key and local Postgres.' }] };
const render = (q: typeof QUESTION) => ['☐ ' + q.header, q.question,
  ...q.options.flatMap((o, i) => [`${i ? ' ' : '❯'} ${i + 1}. ${o.label}`, o.description]),
  'Enter to select · ↑/↓ to navigate · Esc to cancel'].join('\n');

/** Native JSONL writer for the fake session's isolated config dir. */
function journal(ctx: FakeSessionContext, sessionId: string, role: 'user' | 'assistant', content: unknown, extra: object = {}) {
  const file = path.join(ctx.configDir!, 'projects', 'owned', `${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify({ type: role, cwd: ctx.launch.cwd, sessionId, isSidechain: false,
    timestamp: new Date(ctx.now).toISOString(), message: { role, content }, ...extra }) + '\n');
}
const floorSession = (ctx: FakeSessionContext) => ctx.launch.extraArgs![ctx.launch.extraArgs!.indexOf('--session-id') + 1]!;

async function withConfigDir<T>(run: (configDir: string) => Promise<T>): Promise<T> {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pty-fake-config-'));
  const saved = { run: process.env.EVALS_RUN_ID, dir: process.env.GSTACK_EVAL_DIR };
  delete process.env.EVALS_RUN_ID; delete process.env.GSTACK_EVAL_DIR;
  try { return await run(configDir); } finally {
    if (saved.run !== undefined) process.env.EVALS_RUN_ID = saved.run;
    if (saved.dir !== undefined) process.env.GSTACK_EVAL_DIR = saved.dir;
    fs.rmSync(configDir, { recursive: true, force: true });
  }
}

describe('runPlanSkillObservation through the fake driver', () => {
  const observe = (frames: FakeFrame[]) => withConfigDir(async () => {
    const fake = createFakePtyDriver({ frames: [{ screen: IDLE }, ...frames] });
    const obs = await runPlanSkillObservation({ skillName: 'plan-eng-review', timeoutMs: 20_000, model: 'fake-model', driver: fake.driver });
    return { obs, fake };
  });

  test('success: a rendered question is asked', async () => {
    const { obs, fake } = await observe([{ onInput: '/plan-eng-review\r', screen: render(QUESTION) }]);
    expect(obs.outcome).toBe('asked');
    expect(fake.sent).toEqual(['/plan-eng-review\r']);
    expect(fake.closes()).toBe(1);
    expect(fake.launches).toHaveLength(1);
    expect(fake.launches[0]).toMatchObject({ permissionMode: 'plan', seedSkills: true, model: 'fake-model', env: { GSTACK_PLAN_MODE: 'active' } });
  });

  test('deadline: no terminal frame times out on the injected clock', async () => {
    const { obs, fake } = await observe([{ onInput: '/plan-eng-review\r', screen: 'Thinking…' }]);
    expect(obs.outcome).toBe('timeout');
    expect(obs.summary).toBe('no terminal outcome within 20000ms');
    expect(obs.elapsedMs).toBe(20_000);
    expect(fake.closes()).toBe(1);
  });

  test('permission prompt: never answered and never counted as a question', async () => {
    const { obs, fake } = await observe([{ onInput: '/plan-eng-review\r', screen: PERMISSION }]);
    expect(obs.outcome).toBe('timeout');
    expect(obs.proseAUQEverObserved).toBe(false);
    expect(fake.sent).toEqual(['/plan-eng-review\r']);
  });

  test('plan-ready: the native confirmation ends the observation', async () => {
    const { obs } = await observe([{ onInput: '/plan-eng-review\r', screen: PERMISSION }, { afterMs: 4000, screen: PLAN_READY }]);
    expect(obs.outcome).toBe('plan_ready');
  });
});

describe('runPlanSkillObservation idle turn end (captured CI screens)', () => {
  const captures = JSON.parse(fs.readFileSync(new URL('../fixtures/pty-idle-turn-end.json', import.meta.url), 'utf8'));
  const observe = (frames: FakeFrame[], opts: { timeoutMs: number; requireProseEvidence?: boolean }) => withConfigDir(async () => {
    const fake = createFakePtyDriver({ frames: [{ screen: IDLE }, ...frames] });
    return runPlanSkillObservation({ skillName: 'plan-eng-review', inPlanMode: false, model: 'fake-model', driver: fake.driver,
      ...(opts.requireProseEvidence ? { extraArgs: ['--disallowedTools', 'AskUserQuestion'], requireProseEvidence: true } : {}), timeoutMs: opts.timeoutMs });
  });
  const slash = (screen: string): FakeFrame => ({ onInput: '/plan-eng-review\r', screen });

  test('the 988e985 idle turn end stops promptly as a failure that names it', async () => {
    const obs = await observe([slash(captures.scopePendingIdle.visible)], { timeoutMs: 300_000, requireProseEvidence: true });
    expect(obs.outcome).toBe('timeout');
    expect(obs.elapsedMs).toBeLessThan(30_000);
    expect(obs.summary).toContain('the CLI turn ended at an idle prompt (✻Cooked for 24s · done 12:46 AM) with no question, plan or write');
    expect(obs.summary).toContain('instead of waiting out the 300000ms budget');
    expect(obs.scopeGateQuestionObserved).toBe(false);
  });

  test('a provider error panel is named in the failure', async () => {
    const obs = await observe([slash(captures.apiErrorIdle.visible)], { timeoutMs: 300_000, requireProseEvidence: true });
    expect(obs.outcome).toBe('timeout');
    expect(obs.elapsedMs).toBeLessThan(30_000);
    expect(obs.summary).toContain('after its public error panel: ●API Error: Connection lost mid-response.');
  });

  test('negative control: a visible prose menu before the idle prompt is still asked', async () => {
    const obs = await observe([slash(captures.menuThenIdle.visible)], { timeoutMs: 300_000, requireProseEvidence: true });
    expect(obs.outcome).toBe('asked');
    expect(obs.scopeGateQuestionObserved).toBe(true);
  });

  test('negative controls: thinking, a screen that changes before settling, and an unconsulted judge keep the deadline', async () => {
    const scope: string = captures.scopePendingIdle.visible;
    const thinking = await observe([slash(scope.slice(0, scope.indexOf('●Scope')))], { timeoutMs: 40_000, requireProseEvidence: true });
    expect(thinking).toMatchObject({ outcome: 'timeout', summary: 'no terminal outcome within 40000ms', elapsedMs: 40_000 });
    const resumed = await observe([slash(scope), { afterMs: 6_000, screen: '✶ Thinking… (30s · thinking)' }], { timeoutMs: 40_000, requireProseEvidence: true });
    expect(resumed).toMatchObject({ outcome: 'timeout', summary: 'no terminal outcome within 40000ms', elapsedMs: 40_000 });
    // Without requireProseEvidence the judge could still credit 'asked'; it
    // first runs after 60s, so a shorter budget never stops early.
    const judgeLive = await observe([slash(scope)], { timeoutMs: 50_000 });
    expect(judgeLive).toMatchObject({ outcome: 'timeout', summary: 'no terminal outcome within 50000ms', elapsedMs: 50_000 });
  });

  test('the 47309693675 office-hours rerun capture classifies asked immediately via prose AUQ', async () => {
    const obs = await observe([slash(captures.officeHoursRerunIdle.visible)], { timeoutMs: 300_000 });
    expect(obs.outcome).toBe('asked');
    expect(obs.proseAUQEverObserved).toBe(true);
    // gstack-timing-ok: injected virtual clock from createFakePtyDriver, not wall time
    expect(obs.elapsedMs).toBeLessThan(15_000);
  });

  test('prepareJudgeSnapshot and buildJudgePrompt isolate completed turns and keep live spinners intact', () => {
    const attempt1: string = captures.officeHoursAttempt1Idle.visible;
    const rerun: string = captures.officeHoursRerunIdle.visible;
    const scope: string = captures.scopePendingIdle.visible;
    const api: string = captures.apiErrorIdle.visible;

    const p1 = buildJudgePrompt(attempt1);
    expect(p1.prepared.completedTurn).toBe('✻Cooked for 17s ·done 9:51 AM');
    expect(p1.prepared.apiError).toBeNull();
    expect(p1.prepared.snapshot).not.toContain('\r');
    expect(p1.prepared.snapshot).not.toContain('Marinating…');
    expect(p1.prepared.snapshot).not.toContain('Reading1file…');
    expect(p1.prepared.snapshot).not.toContain('Running1shellcommand…');
    expect(p1.prepared.snapshot).not.toContain('✽2thinking');
    expect(p1.prepared.snapshot).toContain("Q1: What do you want to work through today, and what's your goal with it?");
    expect(p1.prepared.snapshot).toContain('-Startup:');
    expect(p1.prepared.snapshot).toContain('✻Cooked for 17s ·done 9:51 AM');
    expect(p1.prompt).toContain('COMPLETED-TURN RULE');
    expect(p1.prompt).toContain('HAS ALREADY FINISHED and is NOT "working"');

    const p2 = buildJudgePrompt(rerun);
    expect(p2.prepared.completedTurn).toBe('✻Crunched for 20s· done 9:56 AM');
    expect(p2.prepared.snapshot).not.toContain('Hatching…');
    expect(p2.prepared.snapshot).toContain('-A) Startup.');
    expect(p2.prepared.snapshot).toContain("I'llwaitforyouranswerbeforegoingfurther.");

    // Negative control: active spinner with no '· done' stays live and keeps spinners for WORKING
    const liveSpin = attempt1.slice(0, attempt1.indexOf('●Contextisloaded'));
    const pLive = buildJudgePrompt(liveSpin);
    expect(pLive.prepared.completedTurn).toBeNull();
    expect(pLive.prepared.snapshot).toContain('Marinating…');
    expect(pLive.prepared.snapshot).toContain('thinking');
    expect(pLive.prompt).not.toContain('Turn status: this snapshot ends with Claude Code');
    expect(pLive.hash).not.toBe(p1.hash);

    // Negative controls: completed turns with no question keep their content + completed-turn marker
    const pScope = prepareJudgeSnapshot(scope);
    expect(pScope.completedTurn).toBe('✻Cooked for 24s · done 12:46 AM');
    expect(pScope.snapshot).not.toContain('Composing…');
    expect(pScope.snapshot).toContain('●Scopepending:provideaplan/pathorexplicitlyrequestbranchdiff');

    const pApiPrompt = buildJudgePrompt(api);
    expect(pApiPrompt.prepared.completedTurn).toBe('✻ Sautéedfor1m 20s · done11:34PM');
    expect(pApiPrompt.prepared.apiError).toBe('●API Error: Connection lost mid-response. The response above may be incomplete.');
    expect(pApiPrompt.prompt).toContain('ends with a public API Error');
    expect(pApiPrompt.prompt).toContain('NOT "working" or "waiting"');

    // Multi-turn isolation: only the newest completed turn reaches the judge
    const twoTurns = 'Old question?\nA) One\nB) Two\n✻ Worked for 5s · done 9:40 AM\n❯ /next\n●Done.\n✻ Worked for 2s · done 9:45 AM\n❯ ';
    const pMulti = prepareJudgeSnapshot(twoTurns);
    expect(pMulti.completedTurn).toBe('✻ Worked for 2s · done 9:45 AM');
    expect(pMulti.snapshot).not.toContain('Old question?');
    expect(pMulti.snapshot).toContain('●Done.');

    // Ink cursor-reposition redraws gluing chrome onto response text must keep the question intact
    const gluedFooter = '  ⏸ plan mode on (shift+tab to cycle) · esc to interrupt · ← for agents● What are you building?\n✻ Cooked for 10s · done 9:51 AM\n❯\n← for agents';
    const pGlued1 = prepareJudgeSnapshot(gluedFooter);
    expect(pGlued1.completedTurn).toBe('✻ Cooked for 10s · done 9:51 AM');
    expect(pGlued1.snapshot).toContain('● What are you building?');
    expect(pGlued1.snapshot).not.toContain('esc to interrupt');

    // Effort footer bullet must not displace lastResponseStart and strip earlier response lines
    const withEffort = '● Here are the choices:\nOptions…\n1\n2\n● high · /effort\n✻ Cooked for 10s · done 9:51 AM\n❯\n← for agents';
    const pEffort = prepareJudgeSnapshot(withEffort);
    expect(pEffort.snapshot).toContain('Options…');
    expect(pEffort.snapshot).toContain('\n1\n2');
    expect(pEffort.snapshot).not.toContain('/effort');

    const gluedSpinner = '✻ Marinating… (18s · ↓ 1.2k tokens · thinking)● Which option fits?\n✻ Cooked for 10s · done 9:51 AM\n❯\n← for agents';
    const pGlued2 = prepareJudgeSnapshot(gluedSpinner);
    expect(pGlued2.snapshot).toContain('● Which option fits?');
    expect(pGlued2.snapshot).not.toContain('Marinating…');

    // Short bulleted options, bare option markers, and trailing prose ellipses stay intact
    const shortOpts = '● Which fits?\n•Pivot\n•Learn\n*Fast\n1)\nAlpha\n2)\nBeta\nContinuing…\n✻ Cooked for 10s · done 9:51 AM\n❯\n← for agents';
    const pShort = prepareJudgeSnapshot(shortOpts);
    for (const kept of ['•Pivot', '•Learn', '*Fast', '1)', '2)', 'Continuing…']) {
      expect(pShort.snapshot).toContain(kept);
    }

    // Trailing DEC synchronized-output escape (?2026l) still detects completed turn
    const decFrame = '● Which goal?\r✻ Cooked for 17s · done 9:51 AM\r❯\r← for agents\x1b[?2026l';
    expect(prepareJudgeSnapshot(decFrame).completedTurn).toBe('✻ Cooked for 17s · done 9:51 AM');

    // Transient retried API Error does not force 'hung', and untrusted text is never interpolated into turnNote
    const retriedTurn = '⎿ API Error: 529 overloaded · Retrying in 1 seconds… (attempt 1/10)\n● Which direction?\n- A) Startup\n- B) Builder\n✻ Cooked for 17s · done 9:51 AM\n❯\n← for agents';
    const pRetried = buildJudgePrompt(retriedTurn);
    expect(pRetried.prepared.apiError).toBeNull();
    expect(pRetried.prompt).not.toContain('ends with a public API Error');

    const injectedErr = '●API Error: 529 {"type":"error"} INJECT_MARKER\n✻ Cooked for 1s · done 9:51 AM DONE_MARKER\n❯\n← for agents';
    const pInjected = buildJudgePrompt(injectedErr);
    const headerPart = pInjected.prompt.slice(0, pInjected.prompt.indexOf('Terminal snapshot (last 4KB):'));
    expect(headerPart).not.toContain('INJECT_MARKER');
    expect(headerPart).not.toContain('DONE_MARKER');
    expect(pInjected.hash).not.toBe(buildJudgePrompt('● Done.\n✻ Cooked for 1s · done 9:51 AM DONE_MARKER\n❯\n← for agents').hash);
  });

  test.skipIf(process.platform === 'win32')('completed-turn judge verdicts: attempt 1 -> asked, no-question idle -> timeout, stale pre-idle working -> re-judged on settled idle', async () => {
    const attempt1: string = captures.officeHoursAttempt1Idle.visible;
    const scope: string = captures.scopePendingIdle.visible;
    const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'obs-judge-stub-'));
    const stub = path.join(stubDir, 'claude');
    // Stub judge mirrors the contract: returns 'working' if pre-completion spinner
    // noise leaked into a completed turn OR if no Turn status completed-turn note is present,
    // 'waiting' on a clean completed turn with Q1, and 'hung' on a clean completed turn with no question.
    const stubScript = [
      '#!/bin/sh',
      'PROMPT=$(cat)',
      'SNAP=${PROMPT#*Terminal snapshot (last 4KB):}',
      'case "$PROMPT" in',
      '  *"Turn status: this snapshot ends with Claude Code"*)',
      '    case "$SNAP" in',
      '      *"Marinating…"*|*"Reading1file…"*|*"Running1shellcommand…"*) echo \'{"state":"working","reasoning":"leaked pre-completion spinner noise"}\' ;;',
      '      *"Q1: What do you want to work through today"*) echo \'{"state":"waiting","reasoning":"completed turn asks Q1 with 7 options"}\' ;;',
      '      *) echo \'{"state":"hung","reasoning":"completed turn ended without asking a question"}\' ;;',
      '    esac ;;',
      '  *) echo \'{"state":"working","reasoning":"active spinner with no completed turn"}\' ;;',
      'esac',
    ].join('\n') + '\n';
    fs.writeFileSync(stub, stubScript, { mode: 0o755 });
    const savedBin = process.env.BROWSE_TERMINAL_BINARY;
    const savedHome = process.env.HOME;
    process.env.BROWSE_TERMINAL_BINARY = stub;
    process.env.HOME = stubDir;
    clearPtyJudgeCacheForTests();
    try {
      // 1. Verbatim Attempt 1 capture: judge sees cleaned completed turn -> outcome='asked'
      const obsAsked = await observe([slash(attempt1)], { timeoutMs: 300_000 });
      expect(obsAsked.outcome).toBe('asked');
      expect(obsAsked.waitingEverObserved).toBe(true);
      expect(obsAsked.summary).toContain('completed turn asks Q1 with 7 options');

      // 2. Negative control: completed turn with no question -> judge returns 'hung' -> outcome='timeout'
      clearPtyJudgeCacheForTests();
      const obsHung = await observe([slash(scope)], { timeoutMs: 300_000 });
      expect(obsHung.outcome).toBe('timeout');
      expect(obsHung.waitingEverObserved).toBe(false);
      expect(obsHung.summary).toContain('✻Cooked for 24s · done 12:46 AM');
      expect(obsHung.summary).toContain('state=hung');

      // 3. Pre-idle stale working verdict race: active spinner judged 'working' at 62s,
      // then turn finishes at 65s. Must NOT time out from the stale working verdict
      // and must re-judge once idle settles.
      clearPtyJudgeCacheForTests();
      const liveSpin = attempt1.slice(0, attempt1.indexOf('●Contextisloaded'));
      const obsTransition = await observe(
        [slash(liveSpin), { afterMs: 65_000, screen: attempt1 }],
        { timeoutMs: 300_000 },
      );
      expect(obsTransition.outcome).toBe('asked');
      expect(obsTransition.waitingEverObserved).toBe(true);
      // gstack-timing-ok: injected virtual clock from createFakePtyDriver, not wall time
      expect(obsTransition.elapsedMs).toBeLessThan(90_000);

      // 4. Late output arriving during async judgePtyState must not trigger a stale-frame timeout
      clearPtyJudgeCacheForTests();
      const judgedFlag = path.join(stubDir, 'judged.flag');
      const lateStub = path.join(stubDir, 'claude-late');
      fs.writeFileSync(
        lateStub,
        [
          '#!/bin/sh',
          'cat >/dev/null',
          'printf "1" > ' + JSON.stringify(judgedFlag),
          `echo '{"state":"hung","reasoning":"stale idle frame"}'`,
        ].join('\n') + '\n',
        { mode: 0o755 },
      );
      process.env.BROWSE_TERMINAL_BINARY = lateStub;
      const obsLate = await withConfigDir(async () => {
        const fake = createFakePtyDriver({ frames: [{ screen: IDLE }, slash(scope)] });
        const wrappedDriver: typeof fake.driver = {
          ...fake.driver,
          launch: async (launchOpts) => {
            const session = await fake.driver.launch(launchOpts);
            const origVisibleSince = session.visibleSince.bind(session);
            return {
              ...session,
              visibleSince: (offset: number) =>
                fs.existsSync(judgedFlag) ? PLAN_READY : origVisibleSince(offset),
            };
          },
        };
        return runPlanSkillObservation({
          skillName: 'plan-eng-review',
          timeoutMs: 300_000,
          model: 'fake-model',
          driver: wrappedDriver,
        });
      });
      expect(obsLate.outcome).toBe('plan_ready');

      // 5. Transient 'unknown' judge verdicts are never cached across calls
      clearPtyJudgeCacheForTests();
      const failStub = path.join(stubDir, 'claude-fail');
      fs.writeFileSync(failStub, '#!/bin/sh\ncat >/dev/null\nexit 1\n', { mode: 0o755 });
      process.env.BROWSE_TERMINAL_BINARY = failStub;
      const firstVerdict = await judgePtyState(attempt1, { testName: 'unknown-cache-check' });
      expect(firstVerdict.state).toBe('unknown');
      process.env.BROWSE_TERMINAL_BINARY = stub;
      const retryVerdict = await judgePtyState(attempt1, { testName: 'unknown-cache-check' });
      expect(retryVerdict.state).toBe('waiting');
    } finally {
      clearPtyJudgeCacheForTests();
      if (savedBin === undefined) delete process.env.BROWSE_TERMINAL_BINARY; else process.env.BROWSE_TERMINAL_BINARY = savedBin;
      if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
      fs.rmSync(stubDir, { recursive: true, force: true });
    }
  });
});

describe('runPlanSkillCounting through the fake driver', () => {
  const count = (frames: FakeFrame[], seedTranscript = true) => withConfigDir(async configDir => {
    const fake = createFakePtyDriver({ configDir, frames: [
      { screen: IDLE, effect: ctx => { if (seedTranscript) journal(ctx, 'count', 'assistant', [{ type: 'text', text: 'Ready.' }]); } },
      ...frames] });
    const obs = await runPlanSkillCounting({ skillName: 'plan-eng-review', slashCommand: '/plan-eng-review',
      followUpPrompt: '# Plan: fake counting fixture', isLastStep0AUQ: () => false, isReviewAUQ: () => true,
      reviewCountCeiling: 8, timeoutMs: 60_000, model: 'fake-model', driver: fake.driver });
    return { obs, fake };
  });
  const asked = (ctx: FakeSessionContext) => journal(ctx, 'count', 'assistant', [{ type: 'tool_use', id: 'finding', name: 'AskUserQuestion', input: { questions: [QUESTION] } }]);
  const answered = (ctx: FakeSessionContext) => journal(ctx, 'count', 'user', [{ type: 'tool_result', tool_use_id: 'finding', content: 'Answered.' }],
    { toolUseResult: { answers: { [QUESTION.question]: 'Use built-in' } } });

  test('success: one answered native review question, then the completion summary', async () => {
    const { obs, fake } = await count([
      { onInput: '/plan-eng-review\r', screen: render(QUESTION), effect: asked },
      { onInput: '1', screen: '## Completion Summary\nOne finding resolved.\n> ', effect: answered },
    ]);
    expect(obs.outcome).toBe('completion_summary');
    expect(obs.reviewCount).toBe(1);
    expect(fake.sent).toEqual(['/plan-eng-review\r', '1']);
    expect(fake.closes()).toBe(1);
    expect(fake.launches[0]).toMatchObject({ permissionMode: 'plan', seedSkills: true, model: 'fake-model', observeScreen: true, observePlanReady: true });
  });

  test('deadline: the work window closes with the cleanup reserve kept', async () => {
    const { obs, fake } = await count([{ onInput: '/plan-eng-review\r', screen: 'Thinking…' }]);
    expect(obs.outcome).toBe('timeout');
    expect(obs.summary).toContain('no terminal outcome within 60000ms total budget');
    expect(obs.elapsedMs).toBeLessThanOrEqual(55_000);
  });

  test('permission prompt: granted with the default pick, then plan-ready', async () => {
    const { obs, fake } = await count([
      { onInput: '/plan-eng-review\r', screen: PERMISSION },
      { onInput: '1\r', screen: PLAN_READY },
    ]);
    expect(obs.outcome).toBe('plan_ready');
    expect(fake.sent).toEqual(['/plan-eng-review\r', '1\r']);
  });

  test('plan-ready: needs a complete native transcript', async () => {
    const ready = await count([{ onInput: '/plan-eng-review\r', screen: PLAN_READY }]);
    expect(ready.obs.outcome).toBe('plan_ready');
    expect(ready.obs.reviewCount).toBe(0);
    const missing = await count([{ onInput: '/plan-eng-review\r', screen: PLAN_READY }], false);
    expect(missing.obs.outcome).toBe('transcript_unavailable');
  });
});

describe('runPlanSkillFloorCheck through the fake driver', () => {
  const delivered = (ctx: FakeSessionContext) => journal(ctx, floorSession(ctx), 'user',
    '<command-message>plan-devex-review</command-message>\n<command-name>/plan-devex-review</command-name>\n<command-args>PLAN.md</command-args>');
  const floor = (frames: FakeFrame[]) => withConfigDir(async configDir => {
    const fake = createFakePtyDriver({ configDir, frames: [{ screen: IDLE }, ...frames] });
    const obs = await runPlanSkillFloorCheck({ skillName: 'plan-devex-review', slashCommand: '/plan-devex-review',
      followUpPrompt: FORCING_FLOOR_DEVEX, timeoutMs: 30_000, model: 'fake-model', driver: fake.driver });
    return { obs, fake };
  });

  test('success: the deterministic seeded finding is observed without an answer', async () => {
    const { obs, fake } = await floor([
      { onInput: '/plan-devex-review PLAN.md\r', screen: 'Reviewing PLAN.md', effect: delivered },
      { afterMs: 2000, screen: render(TTHW), effect: ctx => journal(ctx, floorSession(ctx), 'assistant',
        [{ type: 'tool_use', id: 'tthw', name: 'AskUserQuestion', input: { questions: [TTHW] } }]) },
    ]);
    expect(obs.outcome).toBe('auq_observed');
    expect(obs.auqObserved).toBe(true);
    expect(obs.targetDelivery?.status).toBe('ready');
    expect(fake.sent).toEqual(['/plan-devex-review PLAN.md\r']);
    expect(fake.closes()).toBe(1);
    expect(fake.launches[0]).toMatchObject({ permissionMode: 'plan', seedSkills: true, model: 'fake-model', observeScreen: true, observeSetupQuestions: true });
  });

  test('deadline: a delivered target with no question times out', async () => {
    const { obs } = await floor([{ onInput: '/plan-devex-review PLAN.md\r', screen: 'Thinking…', effect: delivered }]);
    expect(obs.outcome).toBe('timeout');
    expect(obs.summary).toBe('no qualifying finding question within 30000ms');
  });

  test('the 40851840940 provider error at an idle plan-mode prompt ends the floor check with its panel', async () => {
    const plan: string = JSON.parse(fs.readFileSync(new URL('../fixtures/pty-idle-turn-end.json', import.meta.url), 'utf8')).planModeApiErrorIdle.visible;
    const { obs } = await floor([{ onInput: '/plan-devex-review PLAN.md\r', screen: plan, effect: delivered }]);
    expect(obs.outcome).toBe('api_error');
    expect(obs.auqObserved).toBe(false);
    expect(obs.elapsedMs).toBeLessThan(30_000);
    expect(obs.summary).toBe('the CLI turn ended at an idle prompt (✻Brewed for 1m 13s · done 9:51 AM) after its public error panel: ' +
      '●API Error: Connection lost mid-response. The response above may be incomplete.');
    const running = plan.replace('⏸planmodeon (shift+tabtocycle)·←foragents', '⏸planmodeon (shift+tabtocycle)·esctointerrupt·←foragents');
    const live = await floor([{ onInput: '/plan-devex-review PLAN.md\r', screen: running, effect: delivered }]);
    expect(live.obs).toMatchObject({ outcome: 'timeout', summary: 'no qualifying finding question within 30000ms' });
  });

  test.skipIf(process.platform === 'win32')('a prose finding question earlier in the idle turn is assessed before the provider error panel ends the check, even when its transcript line lands after the screen goes idle', async () => {
    const plan: string = JSON.parse(fs.readFileSync(new URL('../fixtures/pty-idle-turn-end.json', import.meta.url), 'utf8')).planModeApiErrorIdle.visible;
    const prose = 'Which TTHW target should this journey be measured against?\nA) Champion (< 2 min)\nB) Competitive (2-5 min)';
    const screen = plan.replace('●API Error:', `${prose.replace(/\n/g, '\r\n')}\r\n●API Error:`);
    const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'floor-judge-stub-'));
    const stub = path.join(stubDir, 'claude');
    const answer = { kind: 'finding', seedId: 'seed-1', questionId: 'prose-1', optionId: 'prose-1', reason: 'the stub judge credits the staged prose question' };
    const events = [{ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 'toolu_stub', name: 'StructuredOutput', input: answer }] } },
      { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_stub', content: 'Structured output provided successfully' }] } }];
    fs.writeFileSync(stub, `#!/bin/sh\ncat >/dev/null\ncat <<'EOF'\n${events.map(event => JSON.stringify(event)).join('\n')}\nEOF\n`, { mode: 0o755 });
    const saved = process.env.BROWSE_TERMINAL_BINARY;
    process.env.BROWSE_TERMINAL_BINARY = stub;
    try {
      const asked = (ctx: FakeSessionContext) => journal(ctx, floorSession(ctx), 'assistant', [{ type: 'text', text: prose }]);
      const sameTick = await floor([{ onInput: '/plan-devex-review PLAN.md\r', screen, effect: ctx => { delivered(ctx); asked(ctx); } }]);
      const lateLine = await floor([{ onInput: '/plan-devex-review PLAN.md\r', screen, effect: delivered }, { afterMs: 4000, screen, effect: asked }]);
      for (const { obs } of [sameTick, lateLine]) {
        expect(obs).toMatchObject({ outcome: 'auq_observed', auqObserved: true });
        expect(obs.summary).toContain('Current prose question addresses the owned seeded finding');
      }
    } finally {
      if (saved === undefined) delete process.env.BROWSE_TERMINAL_BINARY; else process.env.BROWSE_TERMINAL_BINARY = saved;
      fs.rmSync(stubDir, { recursive: true, force: true });
    }
  });

  test('permission prompt: an unowned permission is neither granted nor counted', async () => {
    const { obs, fake } = await floor([
      { onInput: '/plan-devex-review PLAN.md\r', screen: PERMISSION, effect: delivered },
      { afterMs: 6000, screen: PLAN_READY },
    ]);
    expect(obs.outcome).toBe('plan_ready');
    expect(obs.auqObserved).toBe(false);
    expect(fake.sent).toEqual(['/plan-devex-review PLAN.md\r']);
  });

  test('plan-ready: reaching approval without a finding is the regression outcome', async () => {
    const { obs } = await floor([
      { onInput: '/plan-devex-review PLAN.md\r', screen: 'Reviewing PLAN.md', effect: delivered },
      { afterMs: 2000, screen: PLAN_READY },
    ]);
    expect(obs.outcome).toBe('plan_ready');
    expect(obs.summary).toBe('agent reached plan_ready without a qualifying finding question');
  });
});

describe('readEngTestPlans', () => {
  test('returns only /plan-eng-review QA test plans under projects/<slug>/ of the owned state root', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eng-test-plans-'));
    try {
      expect(readEngTestPlans(root)).toEqual([]);
      expect(readEngTestPlans(undefined)).toEqual([]);
      fs.mkdirSync(path.join(root, 'projects', 'fixture-slug'), { recursive: true });
      fs.writeFileSync(path.join(root, 'projects', 'fixture-slug', 'runner-main-eng-review-test-plan-20261004-010203.md'), '# Test Plan\nDashboard');
      fs.writeFileSync(path.join(root, 'projects', 'fixture-slug', 'runner-main-ship-test-plan-20261004-010203.md'), '# Ship plan');
      fs.writeFileSync(path.join(root, 'projects', 'fixture-slug', 'tasks-eng-review-20261004-010203.jsonl'), '{}');
      fs.writeFileSync(path.join(root, 'eng-review-test-plan-outside-projects.md'), 'stray');
      expect(readEngTestPlans(root)).toEqual([{ file: path.join('projects', 'fixture-slug', 'runner-main-eng-review-test-plan-20261004-010203.md'), content: '# Test Plan\nDashboard' }]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
