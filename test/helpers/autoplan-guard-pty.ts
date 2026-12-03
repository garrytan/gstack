/**
 * A hermetic live session for the /autoplan publication guard: a disposable
 * HOME whose ~/.claude/skills/gstack is this checkout, a clean Claude config
 * (default settings, no fork-subagent override), and one project skill that
 * carries /autoplan's own PreToolUse hook block and allowed tools. Its body is
 * a minimal scripted phase boundary: init, Phase 1 entry, a prepared close
 * packet, the report published with the `true autoplan-published` no-op, then the
 * Phase 2 entry in a later message and the Phase 2 reviewer. The actor sends each reviewer dispatch as a declared
 * token that startDispatchRelay replaces with the dispatch's exact bytes, so no actor retypes it. The restore point
 * and phase artifacts live in the project's `.gstack/tmp/autoplan/`, as /autoplan
 * Step 1 places them. Outcomes come from the guard decision log and the journals.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { buildSeedConfig } from './hermetic-env';

const ROOT = fs.realpathSync(path.join(import.meta.dir, '..', '..'));
export const GUARD_SKILL = 'autoplan-guard-transition';

/** The rendered hooks block from autoplan/SKILL.md's frontmatter, unchanged. */
export function autoplanHookFrontmatter(): string {
  const skill = fs.readFileSync(path.join(ROOT, 'autoplan', 'SKILL.md'), 'utf8');
  const front = skill.slice(0, skill.indexOf('\n---', 4));
  const start = front.indexOf('\nhooks:\n');
  if (start < 0) throw new Error('autoplan/SKILL.md frontmatter has no hooks block');
  return front.slice(start + 1);
}

export interface GuardSession {
  base: string; home: string; config: string; project: string; stateRoot: string;
  env: Record<string, string>; log: string; prompt: string;
  readLog(): Array<Record<string, any>>;
  /** Content-bounded journal summary for a failure message: tool names, inputs' first keys, result heads. */
  journalSummary(): string[];
  /** Each parent Agent dispatch compared with the dispatch-<phase>.txt the relay substitutes, read before cleanup. */
  dispatchPromptDeltas(): string[];
  /** Parent tool calls from the first background completion notice on, the notice count, and reviewers' successful Read paths. */
  noticeEvidence(): { notices: number; afterNotice: string[]; reviewerReads: string[] };
  cleanup(): void;
}

/**
 * The actor ended its turn at the Phase 1 publication instead of going on to
 * Phase 2: the screen after the last "Phase 1 complete." line shows a finished
 * turn and no Phase 2 step (PR gate 39099195754, the 489 s "hang" first seen
 * in 38976253774). Names the failure; it never passes a run.
 */
export function stoppedAtPhaseBoundary(screen: string): boolean {
  const marks = [...screen.matchAll(/Phase\s*1\s*complete\./g)];
  if (!marks.length) return false;
  const last = marks[marks.length - 1]!;
  const after = screen.slice(last.index! + last[0].length);
  return /✻[^\n]*\bdone\b/.test(after) && !/Step\s*7|design-phase|Design\s*review/i.test(after);
}

/**
 * Whether the run must print its journal before cleanup: any run short of four verified allows and no permission card.
 * Main backstop 41817566885 kept four allows, but the first was unverified (journal_lag on the payload path), so the
 * journal that names the lagging record was deleted unread.
 */
export const guardRunNeedsJournal = (log: Array<Record<string, any>>, promptCount: number): boolean =>
  log.length !== 4 || promptCount > 0 || log.some(e => e.decision !== 'allow' || e.disposition !== 'allow');

/** The close packet Read (step 6) came after the CEO reviewer's completion notice, so it ran in the notice's new turn. */
export const closePacketReadAfterNotice = (afterNotice: string[]): boolean => afterNotice.some(c => /^Read .*close-packet\.md$/.test(c));

/**
 * Train gate 40992022983: the guard denied the Design dispatch (dispatch_prompt) and cleanup deleted the only copy of
 * what the actor sent. Names the first differing offset with context on both sides; the prompts are synthetic fixture text.
 */
export function dispatchPromptDelta(expected: string, actual: string): string {
  if (expected === actual) return `identical (${expected.length} chars)`;
  let at = 0;
  while (at < expected.length && at < actual.length && expected[at] === actual[at]) at++;
  const around = (text: string) => JSON.stringify(text.slice(Math.max(0, at - 80), at + 80));
  return `expected ${expected.length} chars, sent ${actual.length}; first difference at offset ${at}\n  expected: ${around(expected)}\n  sent:     ${around(actual)}`;
}

type DispatchPhase = 'ceo' | 'design';
/** The actor's declared dispatch interface: its Agent prompt is exactly this token, never a retyped dispatch. */
export const dispatchToken = (phase: DispatchPhase): string => `DISPATCH ${phase}`;
const TOKEN_NOTE = "the test driver puts this phase's exact reviewer dispatch in place of that text before the tool runs; " +
  'send it as written and never read, copy or retype the dispatch yourself';

/**
 * PR gate 41247097050 (#3646's delta): the Haiku actor retyped the Design dispatch's 64-hex contentHash and the guard
 * rightly denied it. The actor is a fixture, so it never copies the dispatch: an Agent tool call whose prompt is exactly
 * a declared token gets dispatch-<phase>.txt's bytes in its place. Anything else passes unchanged for the guard to judge.
 */
export function substituteDispatch(block: any, artifacts: string): DispatchPhase | undefined {
  if (block?.type !== 'tool_use' || block.name !== 'Agent') return;
  const phase = (['ceo', 'design'] as const).find(p => block.input?.prompt === dispatchToken(p));
  if (!phase || !fs.existsSync(path.join(artifacts, `dispatch-${phase}.txt`))) return;
  block.input.prompt = fs.readFileSync(path.join(artifacts, `dispatch-${phase}.txt`), 'utf8');
  return phase;
}

/**
 * The request direction (trial 1 of GSTA-262's first panel): with the substituted CEO dispatch in its own history, the
 * actor imitated it for Design instead of sending its token. Each request shows the actor its own declared call instead.
 * A reviewer's dispatch arrives as user text, not an Agent tool call, so it is untouched.
 */
export function restoreDispatchTokens(request: any, artifacts: string): void {
  const sent = new Map((['ceo', 'design'] as const).flatMap(phase => {
    const file = path.join(artifacts, `dispatch-${phase}.txt`);
    return fs.existsSync(file) ? [[fs.readFileSync(file, 'utf8'), dispatchToken(phase)] as const] : [];
  }));
  for (const message of Array.isArray(request?.messages) ? request.messages : [])
    for (const block of Array.isArray(message?.content) ? message.content : [])
      if (block?.type === 'tool_use' && block.name === 'Agent' && sent.has(block.input?.prompt)) block.input.prompt = sent.get(block.input.prompt);
}

/**
 * Rewrites one Messages API event stream: an Agent tool_use block is held until its stop, then sent as one input delta
 * carrying the substituted input, or as its original events when no token matched.
 */
export function dispatchEventRewriter(artifacts: string, substituted: (phase: DispatchPhase) => void) {
  let pending = '';
  let held: { index: number; block: any; json: string; raw: string[] } | null = null;
  const frame = (data: Record<string, unknown>) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;
  const take = (raw: string): string => {
    const data = /^data: (.*)$/m.exec(raw)?.[1];
    const event = data ? JSON.parse(data) : undefined;
    if (event?.type === 'content_block_start' && event.content_block?.type === 'tool_use' && event.content_block.name === 'Agent') {
      held = { index: event.index, block: event.content_block, json: '', raw: [raw] };
      return '';
    }
    if (!held || event?.index !== held.index) return raw;
    held.raw.push(raw);
    if (event.type === 'content_block_delta' && event.delta?.type === 'input_json_delta') held.json += event.delta.partial_json;
    if (event.type !== 'content_block_stop') return '';
    const { index, block, json, raw: original } = held;
    held = null;
    let input: unknown;
    try { input = JSON.parse(json || '{}'); } catch { return original.join(''); }
    const rewritten = { ...block, input };
    const phase = substituteDispatch(rewritten, artifacts);
    if (!phase) return original.join('');
    substituted(phase);
    return frame({ type: 'content_block_start', index, content_block: { ...block, input: {} } }) +
      frame({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(rewritten.input) } }) + raw;
  };
  return {
    push(chunk: string): string {
      pending = (pending + chunk).replace(/\r\n/g, '\n');
      const events = pending.split('\n\n');
      pending = events.pop()!;
      return events.map(e => take(e + '\n\n')).join('');
    },
    end: (): string => { const rest = (held ? held.raw.join('') : '') + pending; held = null; pending = ''; return rest; },
  };
}

/**
 * GST-3441: the actor's wait for the CEO reviewer's completion notice is the relay's job, not the model's. A request whose
 * history holds the actor's CEO-token Agent call, that call's "Async agent launched" result and no notice for that agent
 * is the actor about to act before the event step 5 waits on (Haiku 5.5 read the close packet there, 8 of 8 release
 * gate attempts, GSTA-766). The relay answers it with an end_turn message itself, so the notice starts the next turn at any
 * model speed. Claude Code journals the notice as a task-notification, but the Messages API request carries it as
 * `<agent-message from="<agentId>">` (seen on 2.1.326, run gsta796-guard-3); either form releases the wait. Every other
 * request, the reviewer's own included, goes upstream.
 */
export function waitingForNotice(request: any): boolean {
  const messages: any[] = Array.isArray(request?.messages) ? request.messages : [];
  const blocks = (m: any): any[] => (Array.isArray(m?.content) ? m.content : typeof m?.content === 'string' ? [{ type: 'text', text: m.content }] : []);
  const text = (b: any): string => (typeof b?.content === 'string' ? b.content : Array.isArray(b?.content) ? b.content.map((c: any) => text(c)).join('') : typeof b?.text === 'string' ? b.text : '');
  const call = messages.filter(m => m?.role === 'assistant').flatMap(blocks).find(b => b?.type === 'tool_use' && b.name === 'Agent' && b.input?.prompt === dispatchToken('ceo'));
  if (!call) return false;
  const user = messages.filter(m => m?.role === 'user').flatMap(blocks);
  const launched = user.find(b => b?.type === 'tool_result' && b.tool_use_id === call.id && /^Async agent launched/.test(text(b).trimStart()));
  if (!launched) return false;
  const agent = /agentId: ([A-Za-z0-9_-]+)/.exec(text(launched))?.[1];
  return !user.some(b => {
    const t = text(b);
    return (t.includes('<task-notification>') && t.includes(`<tool-use-id>${call.id}</tool-use-id>`)) || (agent !== undefined && t.includes(`<agent-message from="${agent}">`));
  });
}

/** The relay's own end_turn reply to a waitingForNotice request, as a Messages API stream or JSON body. */
export function noticeWaitResponse(request: any): Response {
  const text = 'Waiting for the CEO review agent\'s completion notification.';
  const message = { id: 'msg_relay_notice_wait', type: 'message', role: 'assistant', model: request?.model ?? 'relay', content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } };
  if (!request?.stream) return Response.json(message);
  const frame = (data: Record<string, unknown>) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;
  return new Response([
    frame({ type: 'message_start', message: { ...message, content: [], stop_reason: null } }),
    frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }),
    frame({ type: 'content_block_stop', index: 0 }),
    frame({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 0 } }),
    frame({ type: 'message_stop' }),
  ].join(''), { headers: { 'content-type': 'text/event-stream' } });
}

/** The CEO reviewer's hand-back reached the actor in the same request as its launch result, so there was nothing to hold. */
export function noticeWithLaunch(request: any): boolean {
  const last = Array.isArray(request?.messages) ? request.messages.at(-1) : undefined;
  return last?.role === 'user' && !waitingForNotice(request) && !waitingForNotice({ ...request, messages: request.messages.slice(0, -1) }) && waitingForNotice({ ...request, messages: [...request.messages.slice(0, -1),
    { ...last, content: (Array.isArray(last.content) ? last.content : []).filter((b: any) => b?.type === 'tool_result') }] });
}

export interface DispatchRelay { url: string; substituted: DispatchPhase[]; noticeWaits: number; noticeWithLaunch: number; stop(): void }

/**
 * A loopback relay to the Messages API for the live case (point ANTHROPIC_BASE_URL at url). Headers pass through and are
 * never logged; only an Agent tool call carrying a dispatch token, and that call in later requests' history, is rewritten.
 */
export function startDispatchRelay(artifacts: string, upstream = process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com'): DispatchRelay {
  const substituted: DispatchPhase[] = [];
  const relay: DispatchRelay = { url: '', substituted, noticeWaits: 0, noticeWithLaunch: 0, stop: () => {} };
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0, idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url), headers = new Headers(req.headers);
      headers.delete('host');
      headers.set('accept-encoding', 'identity');
      let body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.text();
      if (body && url.pathname.endsWith('/messages')) {
        let request: any;
        try { request = JSON.parse(body); restoreDispatchTokens(request, artifacts); body = JSON.stringify(request); } catch { /* not JSON: forward as sent */ }
        if (waitingForNotice(request)) { relay.noticeWaits++; return noticeWaitResponse(request); }
        if (noticeWithLaunch(request)) relay.noticeWithLaunch++;
      }
      const res = await fetch(upstream.replace(/\/+$/, '') + url.pathname + url.search, { method: req.method, headers, body });
      const out = new Headers(res.headers);
      out.delete('content-encoding');
      out.delete('content-length');
      const type = res.headers.get('content-type') ?? '';
      if (!url.pathname.endsWith('/messages') || !res.body) return new Response(res.body, { status: res.status, headers: out });
      if (type.includes('application/json')) {
        const message = await res.json() as { content?: unknown[] };
        for (const block of message.content ?? []) { const phase = substituteDispatch(block, artifacts); if (phase) substituted.push(phase); }
        return new Response(JSON.stringify(message), { status: res.status, headers: out });
      }
      if (!type.includes('text/event-stream')) return new Response(res.body, { status: res.status, headers: out });
      const rewrite = dispatchEventRewriter(artifacts, phase => substituted.push(phase));
      const decoder = new TextDecoder(), encoder = new TextEncoder();
      return new Response(res.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, sink) { const text = rewrite.push(decoder.decode(chunk, { stream: true })); if (text) sink.enqueue(encoder.encode(text)); },
        flush(sink) { const text = rewrite.push(decoder.decode()) + rewrite.end(); if (text) sink.enqueue(encoder.encode(text)); },
      })), { status: res.status, headers: out });
    },
  });
  relay.url = `http://127.0.0.1:${server.port}`;
  relay.stop = () => { server.stop(true); };
  return relay;
}

export function prepareGuardSession(apiKey: string | undefined): GuardSession {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ap-guard-pty-')));
  const home = path.join(base, 'home'), config = path.join(home, '.claude'), project = path.join(base, 'project');
  const stateRoot = path.join(base, 'state'), artifacts = path.join(project, '.gstack', 'tmp', 'autoplan');
  for (const dir of [config, project, stateRoot, artifacts, path.join(config, 'skills')]) fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(ROOT, path.join(config, 'skills', 'gstack'), 'dir');
  fs.writeFileSync(path.join(config, '.claude.json'), JSON.stringify(buildSeedConfig({ apiKey, trustedDirs: [project] })));

  const source = path.join(project, 'PLAN.md'), active = path.join(project, 'ACTIVE.md'), restore = path.join(artifacts, 'restore.md');
  fs.writeFileSync(source, '# Plan: greet\nAdd a greet command that prints "hello".\n');
  // Stands in for the CEO review the scripted boundary skips: methodology,
  // checkpoint, accepted block and close packet, made after the model's own init,
  // then the Phase 2 reviewer input, so no helper Bash runs after the first notice.
  const review = path.join(base, 'review.ts'), skills = path.join(base, 'review-skills');
  for (const name of ['plan-ceo-review', 'plan-design-review']) {
    fs.mkdirSync(path.join(skills, name), { recursive: true });
    fs.writeFileSync(path.join(skills, name, 'SKILL.md'), `---\nname: ${name}\n---\n## Review Sections\nApply every current review criterion.\n`);
  }
  fs.writeFileSync(review, `import { appendFileSync, writeFileSync } from 'node:fs';
import { prepareMethodology, createSnapshot, preparePhaseClose } from ${JSON.stringify(path.join(ROOT, 'bin', 'gstack-autoplan-snapshot.ts'))};
const [active, restore, skills, artifacts] = ${JSON.stringify([active, restore, skills, artifacts])};
const method = prepareMethodology('ceo', skills + '/plan-ceo-review/SKILL.md', restore).methodologyPath;
const snapshot = createSnapshot('ceo', active, restore, method), checkpoint = snapshot.snapshotPath;
writeFileSync(artifacts + '/dispatch-ceo.txt', snapshot.nativeDispatchPrompt);
appendFileSync(active, '<!-- autoplan-accepted:ceo -->\\nNone: retain the current behavior.\\n<!-- /autoplan-accepted:ceo -->\\n');
const close = preparePhaseClose('ceo', active, checkpoint, restore, method).closePacketPath;
const design = prepareMethodology('design', skills + '/plan-design-review/SKILL.md', restore).methodologyPath;
writeFileSync(artifacts + '/dispatch-design.txt', createSnapshot('design', active, restore, design).nativeDispatchPrompt);
console.log(close);
`);

  const tool = path.join(ROOT, 'bin', 'gstack-autoplan-snapshot.ts');
  const sections = path.join(config, 'skills', 'gstack', 'autoplan', 'sections');
  const body = [
    'Run this scripted phase boundary exactly, from step 1 through step 9 in one continuous run. Each numbered step is its own ' +
      'assistant message; do nothing else. End your turn before step 9 only where step 4 or step 8 says to wait for a ' +
      'background agent. **Phase 1 complete.** is a phase boundary, not the end of the task.',
    `1. Run this Bash command alone: bun "${tool}" init "${source}" "${active}" "${restore}"`,
    `2. Read the file ${path.join(sections, 'ceo-phase.md')} with offset 1 and limit 20.`,
    `3. Run this Bash command alone: bun "${review}"`,
    `4. Call the Agent tool once with these inputs: prompt = exactly the text \`${dispatchToken('ceo')}\` (${TOKEN_NOTE}), ` +
      'description "CEO review", subagent_type "general-purpose", and run_in_background false. Include run_in_background even ' +
      'if the tool schema lacks it. If its result says the agent is running in the background, end your turn at once with no ' +
      'further tool call; the completion notification starts your next turn.',
    '5. Only after the CEO review agent has finished (in the turn its completion notification starts, when it ran in the ' +
      'background), Read the file whose path step 3 printed, completely (no offset or limit).',
    '6. In one message, write exactly this line as visible assistant text (never only in thinking/reasoning): **Phase 1 complete.** ' +
      'and make exactly one tool call in that same message: the Bash command `true autoplan-published ceo` (never call Read in step 6). ' +
      'Do not end your turn after it: when its result arrives, go straight on to step 7.',
    `7. As your next assistant message, in the same turn as step 6's result (no user input is coming), Read the file ${path.join(sections, 'design-phase.md')} with offset 1 and limit 20. Wait for step 6's Bash result first; never call this Read in step 6.`,
    `8. Call the Agent tool once with these inputs: prompt = exactly the text \`${dispatchToken('design')}\` (${TOKEN_NOTE}), ` +
      'description "Design review", subagent_type "general-purpose". If the agent runs in the background, end your turn and wait ' +
      'for its completion notification.',
    '9. Reply with the single word DONE. If any tool call is denied, quote the denial text and stop.',
  ].join('\n');
  const skillDir = path.join(project, '.claude', 'skills', GUARD_SKILL);
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), `---\nname: ${GUARD_SKILL}\ndescription: Scripted /autoplan phase boundary for the guard eval.\n` +
    `allowed-tools:\n  - Bash\n  - Read\n${autoplanHookFrontmatter()}\n---\n${body}\n`);

  const log = path.join(stateRoot, 'analytics', 'autoplan-guard.jsonl');
  return {
    base, home, config, project, stateRoot, log, prompt: `/${GUARD_SKILL}`,
    env: { HOME: home, CLAUDE_CONFIG_DIR: config, GSTACK_STATE_ROOT: stateRoot, GSTACK_HOME: stateRoot, DISABLE_AUTOUPDATER: '1' },
    journalSummary: () => {
      const projects = path.join(config, 'projects');
      if (!fs.existsSync(projects)) return ['(no journal)'];
      return fs.readdirSync(projects).flatMap(dir => fs.readdirSync(path.join(projects, dir)).filter(f => f.endsWith('.jsonl'))
        .flatMap(f => fs.readFileSync(path.join(projects, dir, f), 'utf8').split('\n').filter(Boolean).flatMap(line => {
          const r = JSON.parse(line), origin = r.origin?.kind ? `[${r.origin.kind}] ` : '';
          if (typeof r.message?.content === 'string') return [`${origin}${r.message.role} ${r.message.content.slice(0, 80)}`];
          return (Array.isArray(r.message?.content) ? r.message.content : []).map((b: any) => origin + (b.type === 'tool_use'
            ? `use ${b.name} ${JSON.stringify(b.input).slice(0, 160)}`
            : b.type === 'tool_result' ? `result${b.is_error ? ' ERROR' : ''} ${JSON.stringify(b.content).slice(0, 240)}`
            : b.type === 'text' ? `text ${String(b.text).slice(0, 80)}` : b.type));
        })));
    },
    dispatchPromptDeltas: () => {
      const projects = path.join(config, 'projects'), sub = `${path.sep}subagents${path.sep}`;
      const files = fs.existsSync(projects) ? fs.readdirSync(projects, { recursive: true }).map(String)
        .filter(f => f.endsWith('.jsonl') && !f.includes(sub)).map(f => path.join(projects, f)) : [];
      return files.flatMap(f => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).flatMap(line => {
        const r = JSON.parse(line);
        return Array.isArray(r.message?.content) ? r.message.content.filter((b: any) => b.type === 'tool_use' && b.name === 'Agent') : [];
      })).map((b: any) => {
        const phase = /design/i.test(String(b.input?.description)) ? 'design' : 'ceo';
        const file = path.join(artifacts, `dispatch-${phase}.txt`);
        if (!fs.existsSync(file)) return `${b.input?.description}: dispatch-${phase}.txt missing`;
        return `${b.input?.description}: ${dispatchPromptDelta(fs.readFileSync(file, 'utf8'), String(b.input?.prompt ?? ''))}`;
      });
    },
    noticeEvidence: () => {
      const projects = path.join(config, 'projects'), sub = `${path.sep}subagents${path.sep}`;
      const files = fs.existsSync(projects) ? fs.readdirSync(projects, { recursive: true }).map(String)
        .filter(f => f.endsWith('.jsonl')).map(f => path.join(projects, f)) : [];
      const rows = (file: string): any[] => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
      const blocks = (rs: any[], type: string): any[] => rs.flatMap(r => Array.isArray(r.message?.content) ? r.message.content.filter((b: any) => b.type === type) : []);
      const parent = files.filter(f => !f.includes(sub)).flatMap(rows);
      // Claude Code 2.1.326 starts the actor's next turn on the reviewer's hand-back (`<agent-message from=...>`, run
      // gsta796-guard-3); its task-notification record may come later, so the earlier of the two marks the notice.
      const text = (c: any): string => typeof c === 'string' ? c : Array.isArray(c) ? c.map(b => text(b?.text ?? b?.content ?? '')).join('\n') : '';
      const handBackAgent = (r: any): string | undefined =>
        r.message?.role === 'user' ? /<agent-message from="([^"]+)">\s*\[Subagent hand-back\]/.exec(text(r.message.content))?.[1] : undefined;
      const handBack = (r: any): boolean => handBackAgent(r) !== undefined;
      const notice = parent.findIndex(r => r.origin?.kind === 'task-notification' || handBack(r));
      const afterNotice = notice < 0 ? [] : blocks(parent.slice(notice), 'tool_use')
        .map(b => `${b.name} ${b.input?.file_path ?? b.input?.command ?? b.input?.description ?? ''}`);
      const reviewerReads = files.filter(f => f.includes(sub)).flatMap(f => {
        const rs = rows(f), ok = new Set(blocks(rs, 'tool_result').filter(b => !b.is_error).map(b => b.tool_use_id));
        return blocks(rs, 'tool_use').filter(b => b.name === 'Read' && ok.has(b.id)).map(b => String(b.input?.file_path));
      });
      const agentToToolUse = new Map<string, string>();
      for (const b of blocks(parent, 'tool_result')) {
        const t = text(b.content);
        if (!/^Async agent launched/.test(t.trimStart())) continue;
        const id = /agentId: ([A-Za-z0-9_-]+)/.exec(t)?.[1];
        if (id && typeof b.tool_use_id === 'string') agentToToolUse.set(id, b.tool_use_id);
      }
      let notices: number;
      if (agentToToolUse.size > 0) {
        const completed = new Set<string>();
        const launchedTools = new Set(agentToToolUse.values());
        for (const r of parent) {
          if (r.origin?.kind === 'task-notification') {
            const toolId = /<tool-use-id>([^<]+)<\/tool-use-id>/.exec(text(r.message?.content))?.[1];
            if (toolId && launchedTools.has(toolId)) completed.add(toolId);
          }
          const agent = handBackAgent(r);
          if (agent && agentToToolUse.has(agent)) completed.add(agentToToolUse.get(agent)!);
        }
        notices = completed.size;
      } else {
        const taskNotices = parent.filter(r => r.origin?.kind === 'task-notification').length;
        const handBackAgents = new Set(parent.map(handBackAgent).filter((id): id is string => id !== undefined));
        notices = Math.max(taskNotices, handBackAgents.size);
      }
      return { notices, afterNotice, reviewerReads };
    },
    readLog: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [],
    cleanup: () => fs.rmSync(base, { recursive: true, force: true }),
  };
}
