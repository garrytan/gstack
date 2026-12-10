import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { awaitingPhase1Publish, closePacketReadAfterNotice, dispatchEventRewriter, dispatchPromptDelta, dispatchToken, guardRunNeedsJournal, normalizePublishMessage, prepareGuardSession, rewritePublishSse, startDispatchRelay, stoppedAtPhaseBoundary } from './helpers/autoplan-guard-pty';
import { codeOf, denial, guardFixture, section } from './helpers/autoplan-guard-fixture';

const base = '/home/runner/.cache/gstack-paid-shard-x/tmp/ap-guard-pty-y';

// Main backstop 41817566885 (b244e6d1, paid-slice-1-a1, green on the in-run rerun): four allows, the first unverified
// (journal_lag, payload path), so the run failed its verified-allow assertion without printing the journal.
test('an unverified allow prints the journal before cleanup; four verified allows with no card do not', () => {
  const verified = { decision: 'allow', disposition: 'allow', code: null, path: 'payload', claude_code_version: '2.1.292' };
  const captured = [{ ...verified, disposition: 'unverified', code: 'journal_lag' }, verified, verified, verified];
  expect(guardRunNeedsJournal(captured, 0)).toBe(true);
  expect(guardRunNeedsJournal([verified, verified, verified, verified], 0)).toBe(false);
  expect(guardRunNeedsJournal([verified, verified, verified, verified], 1)).toBe(true);
  expect(guardRunNeedsJournal([verified, verified, verified], 0)).toBe(true);
  expect(guardRunNeedsJournal([verified, verified, verified, { ...verified, decision: 'deny', disposition: 'deny' }], 0)).toBe(true);
  expect(guardRunNeedsJournal([verified, verified, { ...verified, disposition: 'fallback' }, verified], 0)).toBe(true);
  const live = fs.readFileSync(path.join(import.meta.dir, 'skill-e2e-autoplan-guard-pty.test.ts'), 'utf8');
  expect(live).toContain('if (guardRunNeedsJournal(log, prompts.length))');
});

test('the close-packet check accepts a Read in the notice turn and rejects one made before the notice', () => {
  // PR gate 39069171159 (b789898, pass): the CEO reviewer's notice started the turn that read the close packet.
  expect(closePacketReadAfterNotice([
    `Read ${base}/project/.gstack/tmp/autoplan/autoplan-ceo-oMVeYz/close-packet.md`,
    'Bash true autoplan-published ceo',
    `Read ${base}/home/.claude/skills/gstack/autoplan/sections/design-phase.md`,
    'Agent Design review',
  ])).toBe(true);
  // PR gate 39070276914 (dc739be, fail): the actor read the close packet in the dispatch turn, before the notice.
  expect(closePacketReadAfterNotice([
    'Bash true autoplan-published ceo',
    `Read ${base}/home/.claude/skills/gstack/autoplan/sections/design-phase.md`,
    `Bash cat "${base}/project/.gstack/tmp/autoplan/dispatch-design.txt"`,
    'Agent Design review',
  ])).toBe(false);
});

test('the scripted actor ends its turn after a background CEO dispatch and reads the close packet only after the reviewer finishes', () => {
  const s = prepareGuardSession(undefined);
  try {
    const skill = fs.readFileSync(path.join(s.project, '.claude', 'skills', fs.readdirSync(path.join(s.project, '.claude', 'skills'))[0]!, 'SKILL.md'), 'utf8');
    const step = (n: number) => skill.slice(skill.indexOf(`\n${n}. `) + 1, skill.indexOf(`\n${n + 1}. `));
    expect(step(4)).toContain('If its result says the agent is running in the background, end your turn at once with no further tool call; the completion notification starts your next turn.');
    expect(step(4)).not.toContain('If the agent runs in the background, end your turn and wait');
    expect(step(5).startsWith('5. Only after the CEO review agent has finished (in the turn its completion notification starts, when it ran in the background), Read the file whose path step 3 printed')).toBe(true);
    expect(skill.indexOf('\n5. ')).toBeGreaterThan(skill.indexOf('\n4. '));
  } finally { s.cleanup(); }
});

// PR gate 39099195754 (ce1da4e, fail): the actor published Phase 1, printed "Phase 1 complete." and ended its
// turn, so the run idled to its 480 s deadline with 2 of 4 guarded allows (the same 489 s shape as 38976253774).
const STOP_SCREEN = fs.readFileSync(path.join(import.meta.dir, 'fixtures', 'autoplan-guard-pty-phase-boundary-stop-screen.txt'), 'utf8');

test('the captured phase-boundary stop is named; a run still working or already in Phase 2 is not', () => {
  expect(STOP_SCREEN).toContain('Phase 1 complete.');
  expect(stoppedAtPhaseBoundary(STOP_SCREEN)).toBe(true);
  const working = STOP_SCREEN.slice(0, STOP_SCREEN.indexOf('✻ Brewed'));
  expect(stoppedAtPhaseBoundary(working)).toBe(false);
  const continued = working + '●Step7:ReadingtheDesignphasefile\n\nRead 1 file\n\n●Step8:DispatchingtheDesignreview\n\n✻ Brewed for 80s · done 5:17 AM\n❯\n';
  expect(stoppedAtPhaseBoundary(continued)).toBe(false);
  expect(stoppedAtPhaseBoundary('✻ Brewed for 10s · done 5:00 AM\n❯\n')).toBe(false);
});

test('the scripted actor keeps going through the phase boundary: nothing between step 6 and step 9 lets it end its turn there', () => {
  const s = prepareGuardSession(undefined);
  try {
    const skill = fs.readFileSync(path.join(s.project, '.claude', 'skills', fs.readdirSync(path.join(s.project, '.claude', 'skills'))[0]!, 'SKILL.md'), 'utf8');
    const step = (n: number) => skill.slice(skill.indexOf(`\n${n}. `) + 1, skill.indexOf(`\n${n + 1}. `));
    const intro = skill.slice(skill.indexOf('\n---\n', 4) + 5, skill.indexOf('\n1. '));
    expect(intro).toContain('from step 1 through step 9 in one continuous run');
    expect(intro).toContain('End your turn before step 9 only where step 4 or step 8 says to wait for a background agent.');
    expect(intro).toContain('**Phase 1 complete.** is a phase boundary, not the end of the task.');
    expect(step(6)).toContain('Do not end your turn after it: when its result arrives, go straight on to step 7.');
    expect(step(7).startsWith("7. As your next assistant message, in the same turn as step 6's result (no user input is coming), Read the file")).toBe(true);
    // The publication and the Phase 2 entry stay in separate messages: the guard's boundary is unchanged.
    expect(step(6)).toContain('make exactly one tool call in that same message: the Bash command `true autoplan-published ceo`');
    for (const n of [5, 6, 7]) expect(step(n)).not.toMatch(/end your turn(?! after it)|wait for (its|a) completion/i);
  } finally { s.cleanup(); }
});

// Train gate 40992022983 (paid-slice-1-a1, passed on the in-run rerun): the guard denied the Design dispatch with
// dispatch_prompt, and the journal summary cut every input at 160 characters, so the differing bytes were lost.
test('a dispatch_prompt deny names the bytes the actor changed, read from the journal before cleanup', () => {
  const s = prepareGuardSession(undefined);
  try {
    const design = '[DESIGN] Native phase review\nRead file: /p/native-prompt.md\nApply every criterion.\nReturn findings.\n';
    fs.writeFileSync(path.join(s.project, '.gstack', 'tmp', 'autoplan', 'dispatch-design.txt'), design);
    const journal = path.join(s.config, 'projects', 'p');
    fs.mkdirSync(journal, { recursive: true });
    const sent = design.replace('every criterion', 'all criteria');
    fs.writeFileSync(path.join(journal, 'session.jsonl'), JSON.stringify({ message: { content: [
      { type: 'tool_use', name: 'Agent', input: { description: 'Design review', prompt: sent } }] } }) + '\n');
    const [delta] = s.dispatchPromptDeltas();
    expect(delta).toContain(`Design review: expected ${design.length} chars, sent ${sent.length}; first difference at offset ${design.indexOf('every')}`);
    expect(delta).toContain('Apply every criterion.');
    expect(delta).toContain('Apply all criteria.');
    expect(dispatchPromptDelta(design, design)).toBe(`identical (${design.length} chars)`);
  } finally { s.cleanup(); }
});

// PR gate 41247097050 (paid-slice-1-a1), #3646's delta: "Design review: expected 977 chars, sent 993; first difference at
// offset 875": the Haiku actor kept the dispatch's contentHash to "…1c8f8c" and invented an 80-hex tail. The actor now sends
// a declared token and the driver's relay puts the exact dispatch in its place before Claude Code sees the tool call.
test('the dispatch relay hands the guard the exact dispatch for the declared token, and passes a retyped dispatch through to its denial', async () => {
  const f = guardFixture('ceo'), retypedFixture = guardFixture('ceo');
  const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-guard-relay-'));
  const exact = f.snapshot.nativeDispatchPrompt, hash = retypedFixture.snapshot.sha256;
  const retyped = retypedFixture.snapshot.nativeDispatchPrompt.replace(`INPUT: ceo ${hash}`, `INPUT: ceo ${hash.slice(0, 46)}65b428cec49f80716ab6f3015701${'0a'.repeat(3)}`);
  fs.writeFileSync(path.join(artifacts, 'dispatch-ceo.txt'), exact);
  const agent = (id: string, prompt: string) => ({ description: 'CEO review', subagent_type: 'general-purpose', prompt, run_in_background: false, _id: id });
  const blocks = [agent('toolu_token', dispatchToken('ceo')), agent('toolu_retyped', retyped), { _id: 'toolu_bash', command: dispatchToken('ceo') }];
  const sse = (data: Record<string, unknown>) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;
  const stream = [sse({ type: 'message_start', message: { id: 'msg_1', role: 'assistant', content: [] } }),
    ...blocks.flatMap(({ _id, ...input }, index) => {
      const json = JSON.stringify(input), name = 'command' in input ? 'Bash' : 'Agent';
      return [sse({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: _id, name, input: {} } }),
        ...Array.from({ length: Math.ceil(json.length / 37) }, (_, i) => sse({ type: 'content_block_delta', index,
          delta: { type: 'input_json_delta', partial_json: json.slice(i * 37, i * 37 + 37) } })),
        sse({ type: 'content_block_stop', index })];
    }),
    sse({ type: 'message_delta', delta: { stop_reason: 'tool_use' } }), sse({ type: 'message_stop' })].join('');
  const seen: Array<{ path: string; key: string | null; host: string | null; body: string }> = [];
  const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    const body = await req.text(), url = new URL(req.url);
    seen.push({ path: url.pathname + url.search, key: req.headers.get('x-api-key'), host: req.headers.get('host'), body });
    if (!JSON.parse(body).stream) return Response.json({ id: 'msg_2', content: [{ type: 'tool_use', id: 'toolu_json', name: 'Agent', input: agent('toolu_json', dispatchToken('ceo')) }] });
    const bytes = new TextEncoder().encode(stream);
    return new Response(new ReadableStream({ start(sink) { for (let i = 0; i < bytes.length; i += 7) sink.enqueue(bytes.slice(i, i + 7)); sink.close(); } }),
      { headers: { 'content-type': 'text/event-stream' } });
  } });
  const relay = startDispatchRelay(artifacts, `http://127.0.0.1:${upstream.port}/`);
  try {
    const send = (stream: boolean) => fetch(`${relay.url}/v1/messages?beta=true`, { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'fixture-key' }, body: JSON.stringify({ model: 'm', stream, messages: history }) });
    // The actor's history after its CEO dispatch, and a reviewer's first turn, whose dispatch is user text.
    const history = [{ role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_ceo', name: 'Agent', input: { description: 'CEO review', prompt: exact } },
      { type: 'tool_use', id: 'toolu_other', name: 'Agent', input: { description: 'CEO review', prompt: retyped } }] },
      { role: 'user', content: [{ type: 'text', text: exact }] }];
    const text = await (await send(true)).text();
    const events = text.split('\n\n').filter(Boolean).map(e => JSON.parse(/^data: (.*)$/m.exec(e)![1]!));
    const inputs = blocks.map((_, index) => JSON.parse(events.filter(e => e.index === index && e.delta?.type === 'input_json_delta').map(e => e.delta.partial_json).join('')));
    expect(events.map(e => e.type).at(-1)).toBe('message_stop');
    expect(inputs[0]).toEqual({ description: 'CEO review', subagent_type: 'general-purpose', prompt: exact, run_in_background: false });
    expect(inputs[1].prompt).toBe(retyped);
    expect(inputs[2]).toEqual({ command: dispatchToken('ceo') });
    expect((await (await send(false)).json() as any).content[0].input.prompt).toBe(exact);
    expect(relay.substituted).toEqual(['ceo', 'ceo']);
    expect(seen.map(s => [s.path, s.key, s.host === new URL(relay.url).host])).toEqual(Array(2).fill(['/v1/messages?beta=true', 'fixture-key', false]));
    // Trial 1 of the first relay panel: shown the substituted CEO dispatch as its own past call, the actor imitated it for
    // Design. Upstream sees the actor's own token in its history; any other prompt and the reviewer's dispatch are kept.
    const upstreamHistory = JSON.parse(seen[0]!.body).messages;
    expect(upstreamHistory[0].content.map((b: any) => b.input.prompt)).toEqual([dispatchToken('ceo'), retyped]);
    expect(upstreamHistory[1].content[0].text).toBe(exact);

    // The real guard on each relayed dispatch: the token's substitute is allowed; the retyped one is still denied.
    const { run_in_background: _drop, ...payload } = inputs[0];
    f.use('review', 'Agent', inputs[0]); f.journal();
    expect(await f.hook(f.input('review', 'Agent', payload))).toEqual({});
    expect(f.log().at(-1)).toMatchObject({ decision: 'allow', disposition: 'allow' });
    const { run_in_background: _keep, ...retypedPayload } = inputs[1];
    retypedFixture.use('review', 'Agent', inputs[1]); retypedFixture.journal();
    expect(codeOf(await retypedFixture.hook(retypedFixture.input('review', 'Agent', retypedPayload)))).toBe('dispatch_prompt');
    expect(dispatchPromptDelta(retypedFixture.snapshot.nativeDispatchPrompt, retyped)).toContain(`first difference at offset ${retyped.indexOf(`INPUT: ceo ${hash.slice(0, 46)}`) + 'INPUT: ceo '.length + 46}`);
  } finally {
    relay.stop(); upstream.stop(true);
    f.cleanup(); retypedFixture.cleanup(); fs.rmSync(artifacts, { recursive: true, force: true });
  }
});

// GST-3441: on Haiku 5.5 the actor read the close packet in its dispatch turn, before the CEO reviewer's notice (8 of 8 release
// gate attempts, GSTA-766). The relay now ends that turn itself, so the notice starts the next one at any model speed.
test('the relay ends the actor\'s turn after the background CEO dispatch until that call\'s notice arrives, at any model speed', async () => {
  const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-guard-wait-'));
  const exact = 'the exact CEO dispatch';
  fs.writeFileSync(path.join(artifacts, 'dispatch-ceo.txt'), exact);
  const seen: string[] = [];
  const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    seen.push(await req.text());
    return Response.json({ id: 'msg_up', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'upstream' }], stop_reason: 'end_turn' });
  } });
  const relay = startDispatchRelay(artifacts, `http://127.0.0.1:${upstream.port}`);
  const call = { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_ceo', name: 'Agent', input: { description: 'CEO review', prompt: exact } }] };
  const launched = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_ceo', content: [{ type: 'text', text: 'Async agent launched successfully.\nagentId: a1 The agent is working in the background.' }] }] };
  const notice = (id: string) => ({ role: 'user', content: [{ type: 'text', text: `<task-notification>\n<tool-use-id>${id}</tool-use-id>\n<status>completed</status>\n</task-notification>` }] });
  const send = (messages: unknown[], stream = false) => fetch(`${relay.url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude-haiku-5-5', stream, messages }) });
  try {
    const held = await (await send([{ role: 'user', content: '/autoplan-guard-transition' }, call, launched])).json() as any;
    expect(held).toMatchObject({ role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text' }] });
    const events = (await (await send([call, launched], true)).text()).split('\n\n').filter(Boolean).map(e => JSON.parse(/^data: (.*)$/m.exec(e)![1]!));
    expect(events.map(e => e.type)).toEqual(['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop']);
    expect(events[4].delta.stop_reason).toBe('end_turn');
    expect(relay.noticeWaits).toBe(2);
    expect(seen).toEqual([]);
    // Another call's notice does not release it; this call's notice does, and so does a result that finished in the foreground.
    expect((await (await send([call, launched, notice('toolu_other')])).json() as any).id).toBe('msg_relay_notice_wait');
    expect((await (await send([call, launched, { role: 'assistant', content: [{ type: 'text', text: 'Waiting.' }] }, notice('toolu_ceo')])).json() as any).content[0].text).toBe('upstream');
    expect((await (await send([call, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_ceo', content: 'Review done.' }] }])).json() as any).content[0].text).toBe('upstream');
    // The Messages API carries the notice as the reviewer's hand-back (seen on Claude Code 2.1.326, run gsta796-guard-3);
    // another agent's hand-back does not release the wait, this agent's does.
    const handBack = (agent: string) => ({ role: 'user', content: [{ type: 'text', text: `Another Claude session sent a message:\n<agent-message from="${agent}">\n[Subagent hand-back] The report follows:\n  Findings` }] });
    const waiting = { role: 'assistant', content: [{ type: 'text', text: 'Waiting.' }] };
    expect((await (await send([call, launched, waiting, handBack('a2')])).json() as any).id).toBe('msg_relay_notice_wait');
    expect((await (await send([call, launched, waiting, handBack('a1')])).json() as any).content[0].text).toBe('upstream');
    // A hand-back batched into the launch result's own request releases at once and is counted, not held.
    expect(relay.noticeWithLaunch).toBe(0);
    const batched = { role: 'user', content: [...launched.content, ...handBack('a1').content] };
    expect((await (await send([call, batched])).json() as any).content[0].text).toBe('upstream');
    expect(relay.noticeWithLaunch).toBe(1);
    // The reviewer's own requests, whose dispatch is user text, and the Design dispatch's turn always go upstream.
    expect((await (await send([{ role: 'user', content: exact }])).json() as any).content[0].text).toBe('upstream');
    const design = { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_design', name: 'Agent', input: { prompt: dispatchToken('design') } }] };
    expect((await (await send([design, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_design', content: 'Async agent launched successfully.' }] }])).json() as any).content[0].text).toBe('upstream');
    expect(seen).toHaveLength(6);
    expect(relay.noticeWaits).toBe(4);
  } finally { relay.stop(); upstream.stop(true); fs.rmSync(artifacts, { recursive: true, force: true }); }
});

// /ship second-model review on PR #4846: the journal stores the hand-back as text blocks, so the reader must not regex the JSON.
test('the journal reader starts the notice turn at a hand-back stored as text blocks, ahead of a later task-notification record', () => {
  const s = prepareGuardSession(undefined);
  try {
    const dir = path.join(s.home, '.claude', 'projects', 'p');
    fs.mkdirSync(dir, { recursive: true });
    const row = (message: unknown, origin?: string) => JSON.stringify({ message, ...(origin ? { origin: { kind: origin } } : {}) });
    fs.writeFileSync(path.join(dir, 's.jsonl'), [
      row({ role: 'user', content: [{ type: 'text', text: 'Another Claude session sent a message:\n<agent-message from="a1">\n[Subagent hand-back] The report follows:' }] }),
      row({ role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/x/close-packet.md' } }] }),
      row({ role: 'user', content: '<task-notification>\n<tool-use-id>toolu_ceo</tool-use-id>\n</task-notification>' }, 'task-notification'),
    ].join('\n') + '\n');
    expect(s.noticeEvidence().afterNotice).toEqual(['Read /x/close-packet.md']);
    expect(s.noticeEvidence().notices).toBe(1);
  } finally { s.cleanup(); }
});

// GSTA-1019: Claude Code 2.1.326 delivers each reviewer hand-back as <agent-message from="..."> and may emit only
// one task-notification record across both reviewers (runs 46927758021 and 47069684506 sat idle for 454 s at notices: 1).
test('the journal reader counts distinct reviewer hand-backs alongside task-notifications without double-counting one agent', () => {
  const s = prepareGuardSession(undefined);
  try {
    const dir = path.join(s.home, '.claude', 'projects', 'p');
    fs.mkdirSync(dir, { recursive: true });
    const row = (message: unknown, origin?: string) => JSON.stringify({ message, ...(origin ? { origin: { kind: origin } } : {}) });
    const handBack = (agent: string) => row({ role: 'user', content: [{ type: 'text', text: `Another Claude session sent a message:\n<agent-message from="${agent}">\n[Subagent hand-back] Report` }] });
    const taskNote = (id: string) => row({ role: 'user', content: `<task-notification>\n<tool-use-id>${id}</tool-use-id>\n</task-notification>` }, 'task-notification');

    // Duplicate hand-back rows plus one task-notification for the same reviewer count as 1, never exiting early.
    fs.writeFileSync(path.join(dir, 's.jsonl'), [handBack('a1'), handBack('a1'), taskNote('toolu_ceo')].join('\n') + '\n');
    expect(s.noticeEvidence().notices).toBe(1);

    // Two distinct reviewer hand-backs with only one task-notification count as 2.
    fs.writeFileSync(path.join(dir, 's.jsonl'), [handBack('a1'), taskNote('toolu_ceo'), handBack('a2')].join('\n') + '\n');
    expect(s.noticeEvidence().notices).toBe(2);

    // Two task-notifications with no hand-back messages keep counting as 2.
    fs.writeFileSync(path.join(dir, 's.jsonl'), [taskNote('toolu_ceo'), taskNote('toolu_design')].join('\n') + '\n');
    expect(s.noticeEvidence().notices).toBe(2);

    // With real launch tool_results, hand-backs and task-notifications correlate by tool_use_id:
    // mixed CEO hand-back + Design task-notification counts as 2, duplicate same-agent counts as 1,
    // and an unlaunched sender is ignored.
    const launched = (toolId: string, agent: string) => row({ role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: `Async agent launched successfully.\nagentId: ${agent}` }] });
    fs.writeFileSync(path.join(dir, 's.jsonl'), [launched('toolu_ceo', 'a1'), launched('toolu_design', 'a2'), handBack('a1'), taskNote('toolu_design')].join('\n') + '\n');
    expect(s.noticeEvidence().notices).toBe(2);

    fs.writeFileSync(path.join(dir, 's.jsonl'), [launched('toolu_ceo', 'a1'), launched('toolu_design', 'a2'), handBack('a1'), taskNote('toolu_ceo'), handBack('stray')].join('\n') + '\n');
    expect(s.noticeEvidence().notices).toBe(1);
  } finally { s.cleanup(); }
});

// /ship outside voice on PR #3953: a CRLF stream whose \r and \n land in separate chunks kept the token unsubstituted.
test('the event rewriter substitutes the token however LF or CRLF delimiters are split across chunks', () => {
  const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-guard-crlf-'));
  try {
    fs.writeFileSync(path.join(artifacts, 'dispatch-ceo.txt'), 'exact dispatch');
    const json = JSON.stringify({ description: 'CEO review', prompt: dispatchToken('ceo') });
    const lf = [{ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't', name: 'Agent', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: json } },
      { type: 'content_block_stop', index: 0 }].map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
    for (const stream of [lf, lf.replace(/\n/g, '\r\n')]) for (const size of [1, 2, 3, 7, stream.length]) {
      const substituted: string[] = [];
      const rewrite = dispatchEventRewriter(artifacts, phase => substituted.push(phase));
      let out = '';
      for (let i = 0; i < stream.length; i += size) out += rewrite.push(stream.slice(i, i + size));
      out += rewrite.end();
      expect({ crlf: stream !== lf, size, substituted }).toEqual({ crlf: stream !== lf, size, substituted: ['ceo'] });
      expect(out).toContain(JSON.stringify(JSON.stringify({ description: 'CEO review', prompt: 'exact dispatch' })).slice(1, -1));
    }
  } finally { fs.rmSync(artifacts, { recursive: true, force: true }); }
});

// Release gates 46208625461 (x2), 46927758021, 47069684506, and 48352218061: after reading close-packet.md, Haiku 5.5
// (with extended thinking locked on in Claude Code 2.1.326) emitted thinking + Bash(true autoplan-published ceo) +
// Read(design-phase.md) with no visible text block. The guard rightly denied it with publication_not_visible.
test('the relay normalizes a text-less or Read-batched step-6 publish message and passes the real guard, while leaving other turns untouched', async () => {
  const f = guardFixture('ceo'), rawFixture = guardFixture('ceo');
  const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-guard-pub-'));
  const exact = 'the exact CEO dispatch';
  fs.writeFileSync(path.join(artifacts, 'dispatch-ceo.txt'), exact);
  const designSection = section('design-phase.md');
  const closePath = `${base}/project/.gstack/tmp/autoplan/autoplan-ceo-BGrZhe/close-packet.md`;
  const sse = (data: Record<string, unknown>) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;

  const ceoCall = { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_ceo', name: 'Agent', input: { description: 'CEO review', prompt: exact } }] };
  const launched = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_ceo', content: 'Async agent launched successfully.\nagentId: a5c821f7266034009' }] };
  const waiting = { role: 'assistant', content: [{ type: 'text', text: "Waiting for the CEO review agent's completion notification." }] };
  const handBack = { role: 'user', content: [{ type: 'text', text: 'Another Claude session sent a message:\n<agent-message from="a5c821f7266034009">\n[Subagent hand-back] Report' }] };
  const closeRead = { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_close', name: 'Read', input: { file_path: closePath } }] };
  const closeResult = { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'toolu_close', content: '1\t# Current phase close packet' },
    { type: 'text', text: '<tools-used-before-summary>SubagentHandback</tools-used-before-summary>\n[SYSTEM NOTIFICATION - NOT USER INPUT]' },
  ] };
  const step6History = [ceoCall, launched, waiting, handBack, closeRead, closeResult];

  // Captured attempt-1 failure shape (48352218061): signed thinking, Bash publish, and batched Read design-phase.md, no text.
  const bashJson = JSON.stringify({ command: 'true autoplan-published ceo', description: 'Record CEO phase publication' });
  const readJson = JSON.stringify({ file_path: designSection, offset: 1, limit: 20 });
  const makeBrokenSse = (readPath: string) => [
    sse({ type: 'message_start', message: { id: 'msg_step6', type: 'message', role: 'assistant', content: [] } }),
    sse({ type: 'ping' }),
    sse({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Publishing phase 1.' } }),
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'SIG_REAL_123' } }),
    sse({ type: 'content_block_stop', index: 0 }),
    sse({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_pub', name: 'Bash', input: {} } }),
    sse({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: bashJson } }),
    sse({ type: 'content_block_stop', index: 1 }),
    sse({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_design_read', name: 'Read', input: {} } }),
    sse({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: readPath, offset: 1, limit: 20 }) } }),
    sse({ type: 'content_block_stop', index: 2 }),
    sse({ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 42 } }),
    sse({ type: 'message_stop' }),
  ].join('');
  const brokenSse = makeBrokenSse(designSection);
  const validSse = [
    sse({ type: 'message_start', message: { id: 'msg_valid', type: 'message', role: 'assistant', content: [] } }),
    sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '**Phase 1 complete.**' } }),
    sse({ type: 'content_block_stop', index: 0 }),
    sse({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_pub2', name: 'Bash', input: {} } }),
    sse({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: bashJson } }),
    sse({ type: 'content_block_stop', index: 1 }),
    sse({ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 18 } }),
    sse({ type: 'message_stop' }),
  ].join('');
  const skippedPublishSse = [
    sse({ type: 'message_start', message: { id: 'msg_skip', type: 'message', role: 'assistant', content: [] } }),
    sse({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_jump', name: 'Read', input: {} } }),
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: readJson } }),
    sse({ type: 'content_block_stop', index: 0 }),
    sse({ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 12 } }),
    sse({ type: 'message_stop' }),
  ].join('');

  let mode: 'broken-sse' | 'valid-sse' | 'skip-sse' | 'broken-json' = 'broken-sse';
  const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch() {
    if (mode === 'broken-json') {
      return Response.json({ id: 'msg_json', type: 'message', role: 'assistant', stop_reason: 'tool_use', content: [
        { type: 'thinking', thinking: 'Publishing.', signature: 'SIG_JSON' },
        { type: 'tool_use', id: 'toolu_pub_j', name: 'Bash', input: { command: 'true autoplan-published ceo' } },
        { type: 'tool_use', id: 'toolu_read_j', name: 'Read', input: { file_path: designSection, offset: 1, limit: 20 } },
      ] });
    }
    const payload = mode === 'broken-sse' ? brokenSse : mode === 'valid-sse' ? validSse : skippedPublishSse;
    return new Response(payload, { headers: { 'content-type': 'text/event-stream' } });
  } });
  const relay = startDispatchRelay(artifacts, `http://127.0.0.1:${upstream.port}`, designSection);
  const send = (messages: unknown[], stream = true) => fetch(`${relay.url}/v1/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-haiku-5-5', stream, messages }),
  });

  try {
    // 1. Reproduce the unnormalized failure on the real guard: no visible text + Bash publish -> publication_not_visible.
    const rawMsg = rawFixture.nextMessage();
    rawFixture.use('toolu_pub', 'Bash', { command: 'true autoplan-published ceo' }, rawMsg);
    rawFixture.result('toolu_pub', { content: '' });
    rawFixture.journal();
    expect(codeOf(await rawFixture.hook(rawFixture.input('toolu_design_read', 'Read', { file_path: designSection })))).toBe('publication_not_visible');

    // 2. Relayed SSE response fixes the broken step-6 turn: signed thinking kept at 0, visible text inserted at 1,
    //    Bash kept at 2, and batched Read(design-phase.md) deferred out of the message.
    const text = await (await send(step6History, true)).text();
    const events = text.split('\n\n').filter(Boolean).map(e => JSON.parse(/^data: (.*)$/m.exec(e)![1]!));
    const starts = events.filter(e => e.type === 'content_block_start');
    expect(starts.map(e => [e.index, e.content_block.type, e.content_block.name ?? null])).toEqual([
      [0, 'thinking', null], [1, 'text', null], [2, 'tool_use', 'Bash'],
    ]);
    expect(events.find(e => e.delta?.type === 'signature_delta')?.delta.signature).toBe('SIG_REAL_123');
    expect(events.filter(e => e.index === 1 && e.delta?.type === 'text_delta').map(e => e.delta.text).join('')).toBe('**Phase 1 complete.**');
    expect(events.filter(e => e.index === 2 && e.delta?.type === 'input_json_delta').map(e => e.delta.partial_json).join('')).toBe(bashJson);
    expect(events.at(-1)?.type).toBe('message_stop');
    expect([relay.publishTextAdded, relay.publishReadDeferred]).toEqual([1, 1]);

    // Feed the normalized step-6 message + its Bash result into the real guard, then step 7 Read -> verified allow.
    const fixedMsg = f.nextMessage();
    f.say('**Phase 1 complete.**', fixedMsg);
    f.use('toolu_pub', 'Bash', { command: 'true autoplan-published ceo' }, fixedMsg);
    f.result('toolu_pub', { content: '' });
    f.journal();
    const allowOut = await f.hook(f.input('toolu_design_read', 'Read', { file_path: designSection }));
    expect(denial(allowOut)).toBeUndefined();
    expect(allowOut.hookSpecificOutput?.permissionDecision).toBe('allow');
    expect(f.log().at(-1)).toMatchObject({ decision: 'allow', disposition: 'allow' });

    // 3. JSON mode normalizes identically.
    mode = 'broken-json';
    const jsonRes = await (await send(step6History, false)).json() as any;
    expect(jsonRes.content.map((b: any) => [b.type, b.name ?? b.text ?? b.signature])).toEqual([
      ['thinking', 'SIG_JSON'], ['text', '**Phase 1 complete.**'], ['tool_use', 'Bash'],
    ]);
    expect([relay.publishTextAdded, relay.publishReadDeferred]).toEqual([2, 2]);

    // 4. Negative controls: an already-valid step 6 and a skipped-publish step 6 pass through untouched.
    mode = 'valid-sse';
    expect(await (await send(step6History, true)).text()).toBe(validSse);
    mode = 'skip-sse';
    expect(await (await send(step6History, true)).text()).toBe(skippedPublishSse);
    expect([relay.publishTextAdded, relay.publishReadDeferred]).toEqual([2, 2]);

    // 5. Request-gating controls: awaitingPhase1Publish is false before close-packet Read, on Read error,
    //    after step 6 succeeded, and on reviewer/auxiliary requests; broken-json passes untouched once published.
    const restored = (msgs: any[]) => ({ messages: msgs.map(m => m === ceoCall ? { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_ceo', name: 'Agent', input: { description: 'CEO review', prompt: dispatchToken('ceo') } }] } : m) });
    expect(awaitingPhase1Publish(restored(step6History))).toBe(true);
    expect(awaitingPhase1Publish(restored([ceoCall, launched, waiting, handBack]))).toBe(false);
    expect(awaitingPhase1Publish(restored([ceoCall, launched, waiting, handBack, closeRead, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_close', is_error: true, content: 'ENOENT' }] }]))).toBe(false);
    expect(awaitingPhase1Publish({ messages: [{ role: 'user', content: exact }] })).toBe(false);
    const afterStep6 = [
      ...step6History,
      { role: 'assistant', content: [{ type: 'text', text: '**Phase 1 complete.**' }, { type: 'tool_use', id: 'toolu_pub', name: 'Bash', input: { command: 'true autoplan-published ceo' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_pub', content: '' }] },
    ];
    expect(awaitingPhase1Publish(restored(afterStep6))).toBe(false);
    mode = 'broken-json';
    const postPub = await (await send(afterStep6, false)).json() as any;
    expect(postPub.content).toHaveLength(3);
    expect([relay.publishTextAdded, relay.publishReadDeferred]).toEqual([2, 2]);

    // 6. Edge cases & negative controls: non-declaration text gets **Phase 1 complete.**, unrelated or foreign-install
    //    Reads stay for the real guard (foreign_install), near-miss commands like `true autoplan-published ceo-draft` do
    //    not match, CRLF works, and truncated or error SSE streams pass through unmodified.
    const otherFile = path.join(os.tmpdir(), 'other.md');
    const foreignDesign = path.join(os.tmpdir(), 'other-install', 'autoplan', 'sections', 'design-phase.md');
    const nonDecl = normalizePublishMessage({ content: [
      { type: 'text', text: 'Done with phase 1.' },
      { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'true autoplan-published ceo' } },
      { type: 'tool_use', id: 't2', name: 'Read', input: { file_path: otherFile } },
      { type: 'tool_use', id: 't3', name: 'Read', input: { file_path: foreignDesign } },
    ] }, designSection);
    expect([nonDecl.textAdded, nonDecl.readDeferred]).toEqual([1, 0]);
    expect(nonDecl.message.content?.map(b => b.type === 'text' ? b.text : b.input?.file_path ?? b.name)).toEqual([
      '**Phase 1 complete.**', 'Done with phase 1.', 'Bash', otherFile, foreignDesign,
    ]);
    // Without designSection bound, even the exact path is not deferred (fail closed).
    expect(normalizePublishMessage({ content: [
      { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'true autoplan-published ceo' } },
      { type: 'tool_use', id: 't2', name: 'Read', input: { file_path: designSection } },
    ] })).toMatchObject({ textAdded: 1, readDeferred: 0 });
    // Near-miss publish commands (`ceo-draft`, chained shell) never trigger normalization or close step 6.
    for (const nearMiss of ['true autoplan-published ceo-draft', 'true autoplan-published ceo; echo hi']) {
      const untouched = normalizePublishMessage({ content: [
        { type: 'tool_use', id: 't1', name: 'Bash', input: { command: nearMiss } },
        { type: 'tool_use', id: 't2', name: 'Read', input: { file_path: designSection } },
      ] }, designSection);
      expect([untouched.textAdded, untouched.readDeferred]).toEqual([0, 0]);
      expect(awaitingPhase1Publish(restored([
        ...step6History,
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_nm', name: 'Bash', input: { command: nearMiss } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_nm', content: '' }] },
      ]))).toBe(true);
    }
    expect(rewritePublishSse(brokenSse.replace(/\n/g, '\r\n'), designSection)).toMatchObject({ textAdded: 1, readDeferred: 1 });
    const foreignSse = makeBrokenSse(foreignDesign);
    expect(rewritePublishSse(foreignSse, designSection)).toMatchObject({ textAdded: 1, readDeferred: 0 });
    // Explicit Windows backslash path check: exact match defers, foreign path stays even after double JSON escaping.
    const winOwn = 'C:\\Users\\ci\\home\\.claude\\skills\\gstack\\autoplan\\sections\\design-phase.md';
    const winForeign = 'C:\\other-install\\autoplan\\sections\\design-phase.md';
    expect(rewritePublishSse(makeBrokenSse(winOwn), winOwn)).toMatchObject({ textAdded: 1, readDeferred: 1 });
    expect(rewritePublishSse(makeBrokenSse(winForeign), winOwn)).toMatchObject({ textAdded: 1, readDeferred: 0 });
    const truncated = brokenSse.slice(0, brokenSse.lastIndexOf('event: message_stop'));
    expect(rewritePublishSse(truncated, designSection)).toEqual({ body: truncated, textAdded: 0, readDeferred: 0 });
    const errored = brokenSse.replace('event: ping\ndata: {"type":"ping"}\n\n', 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error"}}\n\n');
    expect(rewritePublishSse(errored, designSection)).toEqual({ body: errored, textAdded: 0, readDeferred: 0 });
  } finally {
    relay.stop(); upstream.stop(true);
    f.cleanup(); rawFixture.cleanup(); fs.rmSync(artifacts, { recursive: true, force: true });
  }
});
