/** The next telemetry fields (docs/privacy.md, migration 009) as the client
 * writes them: fixed lists, a random per-agent-session id, and a source label
 * an explicit setting always wins. Network is stubbed; nothing leaves the box. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin');
let tmp: string;

function env(extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...process.env as Record<string, string>,
    HOME: path.join(tmp, 'home'), GSTACK_HOME: tmp, GSTACK_STATE_ROOT: tmp, GSTACK_STATE_DIR: tmp,
    GSTACK_DIR: ROOT, GSTACK_SUPABASE_URL: 'https://telemetry.fixture.invalid', GSTACK_SUPABASE_ANON_KEY: 'fixture',
    GSTACK_TEST_BLOCK_LIVE_TELEMETRY: '1', GSTACK_SESSION_KIND: 'interactive',
    CI: '', GSTACK_TELEMETRY_SOURCE: '', EVALS_RUN_ID: '', GSTACK_EVAL_DIR: '',
    GSTACK_ACTIVE_HOST: '', CLAUDECODE: '', CODEX_THREAD_ID: '', CODEX_SANDBOX: '', GSTACK_MODEL: '', ANTHROPIC_MODEL: '',
    PATH: `${path.join(tmp, 'bin')}:${process.env.PATH}`,
    ...extra,
  };
}
function run(bin: string, args: string[], extra: Record<string, string> = {}) {
  const r = spawnSync(path.join(BIN, bin), args, { cwd: tmp, env: env(extra), encoding: 'utf-8', timeout: 20_000 });
  expect(r.status).toBe(0);
  return r.stdout;
}
function events(): any[] {
  const f = path.join(tmp, 'analytics', 'skill-usage.jsonl');
  const lines = fs.existsSync(f) ? fs.readFileSync(f, 'utf-8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
  return lines.filter(e => e.v === 1);
}
async function eventually(n: number): Promise<any[]> {
  for (let i = 0; i < 50 && events().length < n; i++) await Bun.sleep(100);
  return events();
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-nexttel-'));
  fs.mkdirSync(path.join(tmp, 'home'));
  fs.mkdirSync(path.join(tmp, 'bin'));
  fs.writeFileSync(path.join(tmp, 'bin', 'curl'), '#!/bin/sh\nprintf 200\n', { mode: 0o755 });
  run('gstack-config', ['set', 'telemetry', 'anonymous']);
});
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

describe.skipIf(process.platform === 'win32')('gstack-telemetry-log next fields', () => {
  test('fixed-list fields pass through, off-list values become unknown, absent ones null', () => {
    run('gstack-telemetry-log', ['--skill', 'qa', '--outcome', 'success', '--host', 'codex', '--model-family', 'gpt',
      '--invoked', 'model', '--exit-reason', 'rm -rf /', '--checks', 'passed', '--routing', 'block']);
    const [e] = events();
    expect([e.host, e.model_family, e.invoked, e.exit_reason, e.checks, e.routing]).toEqual(['codex', 'gpt', 'model', 'unknown', 'passed', 'block']);
    expect([e.harness_session_id, e.from_version, e.upgrade_error]).toEqual([null, null, null]);
  });

  test('the session id must be 16 hex and from_version a version, or they are dropped', () => {
    run('gstack-telemetry-log', ['--event-type', 'upgrade_completed', '--outcome', 'error', '--harness-session', '0123456789abcdef',
      '--from-version', '1.2.3.4', '--upgrade-error', 'busy']);
    run('gstack-telemetry-log', ['--outcome', 'success', '--harness-session', 'not-a-session-id', '--from-version', '1.2; DROP']);
    const [a, b] = events();
    expect([a.harness_session_id, a.from_version, a.upgrade_error]).toEqual(['0123456789abcdef', '1.2.3.4', 'busy']);
    expect([b.harness_session_id, b.from_version]).toEqual([null, null]);
  });

  test('source: flag > GSTACK_TELEMETRY_SOURCE > eval run > CI > Capy > live, so CI never relabels a test row', () => {
    run('gstack-telemetry-log', ['--outcome', 'success', '--source', 'test'], { CI: 'true', EVALS_RUN_ID: 'r1' });
    run('gstack-telemetry-log', ['--outcome', 'success'], { CI: 'true', GSTACK_TELEMETRY_SOURCE: 'test' });
    run('gstack-telemetry-log', ['--outcome', 'success'], { CI: 'true', EVALS_RUN_ID: 'r1', GSTACK_CAPY: '1' });
    run('gstack-telemetry-log', ['--outcome', 'success'], { CI: 'true', GSTACK_CAPY: '1' });
    run('gstack-telemetry-log', ['--outcome', 'success'], { GSTACK_CAPY: '1' });
    run('gstack-telemetry-log', ['--outcome', 'success']);
    expect(events().map(e => e.source)).toEqual(['test', 'test', 'eval', 'ci', 'capy', 'live']);
  });
});

describe.skipIf(process.platform === 'win32')('gstack-skill-end next fields', () => {
  test('one random id per harness process, kept in its sessions marker without adding a session', async () => {
    fs.mkdirSync(path.join(tmp, 'sessions'));
    const marker = path.join(tmp, 'sessions', '4242');
    fs.writeFileSync(marker, '');
    const args = ['--skill', 'qa', '--outcome', 'success', '--session-id', '4242-1700000000-1', '--tel-start', '1700000000',
      '--exit-reason', 'completed', '--invoked', 'user', '--model-family', 'claude_opus', '--checks', 'not_run'];
    run('gstack-skill-end', args, { CLAUDECODE: '1' });
    run('gstack-skill-end', args, { CLAUDECODE: '1' });
    const [a, b] = await eventually(2);
    expect(a.harness_session_id).toMatch(/^[0-9a-f]{16}$/);
    expect(b.harness_session_id).toBe(a.harness_session_id);
    expect(fs.readFileSync(marker, 'utf-8')).toBe(a.harness_session_id);
    expect(fs.readdirSync(path.join(tmp, 'sessions'))).toEqual(['4242']);
    expect([a.host, a.exit_reason, a.invoked, a.model_family, a.checks, a.routing]).toEqual(['claude_code', 'completed', 'user', 'claude_opus', 'not_run', 'none']);
  });

  test('under a shared harness (capy-server) every session has one pid, so no session id is sent', async () => {
    fs.copyFileSync('/bin/sleep', path.join(tmp, 'capy-server'));
    fs.chmodSync(path.join(tmp, 'capy-server'), 0o755);
    const harness = spawn(path.join(tmp, 'capy-server'), ['30'], { stdio: 'ignore' });
    try {
      fs.mkdirSync(path.join(tmp, 'sessions'));
      fs.writeFileSync(path.join(tmp, 'sessions', String(harness.pid)), '');
      run('gstack-skill-end', ['--skill', 'qa', '--outcome', 'success', '--session-id', `${harness.pid}-1700000000-1`, '--tel-start', '1700000000']);
      const [e] = await eventually(1);
      expect(e.harness_session_id).toBeNull();
      expect(fs.readFileSync(path.join(tmp, 'sessions', String(harness.pid)), 'utf-8')).toBe('');
    } finally { harness.kill('SIGKILL'); }
  });

  test('a recycled pid with a stale marker gets a new session id, never the old one', async () => {
    fs.appendFileSync(path.join(tmp, 'config.yaml'), 'update_check: false\n');
    fs.mkdirSync(path.join(tmp, 'sessions'));
    const marker = path.join(tmp, 'sessions', '4343');
    fs.writeFileSync(marker, 'aaaaaaaaaaaaaaaa');
    const threeHoursAgo = new Date(Date.now() - 3 * 3600_000);
    fs.utimesSync(marker, threeHoursAgo, threeHoursAgo);
    run('gstack-skill-start', ['--skill', 'qa', '--parent-pid', '4343']);
    expect(fs.readFileSync(marker, 'utf-8')).toBe('');
    run('gstack-skill-end', ['--skill', 'qa', '--outcome', 'success', '--session-id', '4343-1700000000-1', '--tel-start', '1700000000'], { CLAUDECODE: '1' });
    const [e] = await eventually(1);
    expect(e.harness_session_id).toMatch(/^[0-9a-f]{16}$/);
    expect(e.harness_session_id).not.toBe('aaaaaaaaaaaaaaaa');
  }, 30_000);

  test('an error run sends its exit reason as error_class, from the same fixed list; other runs and reasons send none', async () => {
    const end = (outcome: string, reason: string) => run('gstack-skill-end', ['--skill', 'qa', '--outcome', outcome, '--session-id', '99-1', '--exit-reason', reason]);
    end('error', 'test_failed'); end('error', 'made_up'); end('error', 'completed'); end('success', 'tool_error');
    const rows = await eventually(4);
    expect(rows.map(e => e.error_class)).toEqual(['test_failed', null, null, null]);
  });

  test('an unknown start time sends a null duration, not 0', async () => {
    const out = run('gstack-skill-end', ['--skill', 'qa', '--outcome', 'success', '--session-id', '99-1']);
    expect(out).toContain('duration_s=unknown');
    const [e] = await eventually(1);
    expect(e.duration_s).toBeNull();
  });

  test('omitted --exit-reason defaults to completed only for outcome=success and never guesses on error or abort', async () => {
    run('gstack-skill-end', ['--skill', 'qa', '--outcome', 'success', '--session-id', '99-1']);
    run('gstack-skill-end', ['--skill', 'qa', '--outcome', 'error', '--session-id', '99-2']);
    run('gstack-skill-end', ['--skill', 'qa', '--outcome', 'abort', '--session-id', '99-3']);
    run('gstack-skill-end', ['--skill', 'qa', '--outcome', 'success', '--session-id', '99-4', '--exit-reason', 'user_stopped']);
    const byId = new Map((await eventually(4)).map(e => [e.session_id, e]));
    expect(['99-1', '99-2', '99-3', '99-4'].map(id => byId.get(id)?.exit_reason)).toEqual(['completed', null, null, 'user_stopped']);
  });

  test('model_family falls back to GSTACK_MODEL/ANTHROPIC_MODEL when omitted and normalizes model ids without accepting arbitrary text', async () => {
    run('gstack-skill-end', ['--skill', 'qa', '--outcome', 'success', '--session-id', '99-10']);
    run('gstack-skill-end', ['--skill', 'qa', '--outcome', 'success', '--session-id', '99-11'], { GSTACK_MODEL: 'anthropic/claude-opus-5-5' });
    run('gstack-skill-end', ['--skill', 'qa', '--outcome', 'success', '--session-id', '99-12'], { CLAUDECODE: '1', ANTHROPIC_MODEL: 'claude-sonnet-5-5[1m]' });
    run('gstack-skill-end', ['--skill', 'qa', '--outcome', 'success', '--session-id', '99-13', '--model-family', 'google/gemini-4-neon']);
    run('gstack-skill-end', ['--skill', 'qa', '--outcome', 'success', '--session-id', '99-14', '--model-family', 'openai/gpt-6.2-astra']);
    run('gstack-skill-end', ['--skill', 'qa', '--outcome', 'success', '--session-id', '99-15', '--model-family', 'claude-fable-5-2']);
    run('gstack-skill-end', ['--skill', 'qa', '--outcome', 'success', '--session-id', '99-16', '--model-family', 'rm -rf /claude-opus']);
    run('gstack-skill-end', ['--skill', 'qa', '--outcome', 'success', '--session-id', '99-17', '--checks', 'none']);
    const byId = new Map((await eventually(8)).map(e => [e.session_id, e]));
    expect(['99-10', '99-11', '99-12', '99-13', '99-14', '99-15', '99-16'].map(id => byId.get(id)?.model_family))
      .toEqual([null, 'claude_opus', 'claude_sonnet', 'gemini', 'gpt', 'claude_other', 'unknown']);
    expect(byId.get('99-17')?.checks).toBe('not_run');
  });

  test('Bedrock and version-first Claude IDs normalize accurately, ANTHROPIC_MODEL only applies on Claude host, and unexpanded placeholders normalize across both sinks', async () => {
    run('gstack-skill-end', ['--skill', 'qa', '--outcome', 'success', '--session-id', '99-20'], { CLAUDECODE: '1', ANTHROPIC_MODEL: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0' });
    run('gstack-skill-end', ['--skill', 'qa', '--outcome', 'success', '--session-id', '99-21'], { CLAUDECODE: '1', ANTHROPIC_MODEL: 'anthropic.claude-opus-5-5-v1:0' });
    run('gstack-skill-end', ['--skill', 'qa', '--outcome', 'success', '--session-id', '99-22'], { CLAUDECODE: '1', ANTHROPIC_MODEL: 'claude-3-5-sonnet-20241022' });
    run('gstack-skill-end', ['--skill', 'qa', '--outcome', 'success', '--session-id', '99-23'], { CLAUDECODE: '1', ANTHROPIC_MODEL: 'claude-3-opus-20240229' });
    run('gstack-skill-end', ['--skill', 'qa', '--outcome', 'success', '--session-id', '99-24'], { CLAUDECODE: '1', ANTHROPIC_MODEL: 'claude-3-5-haiku-20241022' });
    run('gstack-skill-end', ['--skill', 'qa', '--outcome', 'success', '--session-id', '99-25', '--error-message', 'E', '--failed-step', 'S', '--exit-reason', 'R', '--invoked', 'I', '--model-family', 'F', '--checks', 'C', '--used-browse', 'YN'], { GSTACK_MODEL: 'openrouter/anthropic/claude-opus-5-5' });
    run('gstack-skill-end', ['--skill', 'qa', '--outcome', 'success', '--session-id', '99-26'], { CODEX_THREAD_ID: 't1', ANTHROPIC_MODEL: 'claude-opus-5-5' });
    run('gstack-skill-end', ['--skill', 'qa', '--outcome', 'success', '--session-id', '99-27'], { CLAUDECODE: '1', CODEX_THREAD_ID: 't1', ANTHROPIC_MODEL: 'claude-opus-5-5' });
    run('gstack-skill-end', ['--skill', 'qa', '--outcome', 'success', '--session-id', '99-28', '--error-message', 'ERROR_MESSAGE', '--failed-step', 'FAILED_STEP'], { CLAUDECODE: '1', ANTHROPIC_MODEL: 'claude-3-5-sonnet@20240620' });
    const byId = new Map((await eventually(9)).map(e => [e.session_id, e]));
    expect(['99-20', '99-21', '99-22', '99-23', '99-24', '99-28'].map(id => byId.get(id)?.model_family))
      .toEqual(['claude_sonnet', 'claude_opus', 'claude_sonnet', 'claude_opus', 'claude_haiku', 'claude_sonnet']);
    expect(byId.get('99-25')).toMatchObject({ error_message: null, failed_step: null, exit_reason: 'completed', invoked: null, model_family: 'claude_opus', checks: null, used_browse: false });
    expect(byId.get('99-26')?.model_family).toBeNull();
    expect(byId.get('99-27')?.model_family).toBeNull();
    expect(byId.get('99-28')).toMatchObject({ error_message: null, failed_step: null });
    const rawLines = fs.readFileSync(path.join(tmp, 'analytics', 'skill-usage.jsonl'), 'utf-8').trim().split('\n').map(l => JSON.parse(l));
    const local25 = rawLines.find(l => !l.v && l.session === '99-25');
    expect(local25?.browse).toBe('no');
  });

  test('missing flag values at end-of-command or before another flag neither hang nor swallow the next flag', async () => {
    const recentStart = String(Math.floor(Date.now() / 1000) - 42);
    const out1 = run('gstack-skill-end', ['--skill', 'qa', '--outcome', 'success', '--session-id', '99-30', '--tel-start', recentStart, '--used-browse', 'no', '--checks']);
    expect(out1).toContain('SKILL_END: recorded outcome=success');
    const out2 = run('gstack-skill-end', ['--skill', 'qa', '--outcome', 'success', '--session-id', '--tel-start', recentStart]);
    expect(out2).toContain('SKILL_END: recorded outcome=success');
    expect(out2).not.toContain('duration_s=unknown');
    const rows = await eventually(2);
    const r30 = rows.find(e => e.session_id === '99-30');
    const rBlank = rows.find(e => e.session_id === '');
    expect(r30?.checks).toBeNull();
    expect(rBlank?.duration_s).toBeGreaterThanOrEqual(40);
    expect(rBlank?.duration_s).toBeLessThan(120);
  });
});

describe.skipIf(process.platform === 'win32')('gstack-telemetry-sync batch size', () => {
  test('a backlog of full-size events is sent in bodies under ingest\'s 50,000-byte limit', () => {
    fs.writeFileSync(path.join(tmp, 'bin', 'curl'),
      '#!/bin/sh\nfor a in "$@"; do case "$a" in @*) wc -c < "${a#@}" >> "$SIZES" ;; esac; done\nprintf 500\n', { mode: 0o755 });
    const event = JSON.stringify({ v: 1, ts: '2026-11-19T21:00:00Z', event_type: 'skill_run', skill: 'plan-design-review', session_id: '12345-1763600000-abc',
      gstack_version: '1.102.0.0', os: 'darwin', arch: 'arm64', duration_s: 1234, outcome: 'success', error_class: null, error_message: null, failed_step: null,
      used_browse: false, sessions: 1, installation_id: null, source: 'live', security_url_domain: null, security_payload_hash: null, security_confidence: null,
      security_layer: null, security_verdict: null, host: 'claude_code', model_family: 'claude_opus', invoked: 'user', exit_reason: 'completed', checks: 'passed',
      routing: 'both', harness_session_id: '0123456789abcdef', from_version: null, upgrade_error: null, _repo_slug: 'owner/repo', _branch: 'main' });
    fs.mkdirSync(path.join(tmp, 'analytics'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'analytics', 'skill-usage.jsonl'), `${event}\n`.repeat(120));
    const sizes = path.join(tmp, 'sizes');
    run('gstack-telemetry-sync', [], { SIZES: sizes });
    const sent = fs.readFileSync(sizes, 'utf-8').trim().split('\n').map(Number);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toBeGreaterThan(40_000);
    expect(sent[0]).toBeLessThanOrEqual(45_000);
  });

  test('multi-byte events are measured in bytes, so the body stays under the limit', () => {
    fs.writeFileSync(path.join(tmp, 'bin', 'curl'),
      '#!/bin/sh\nfor a in "$@"; do case "$a" in @*) wc -c < "${a#@}" >> "$SIZES" ;; esac; done\nprintf 500\n', { mode: 0o755 });
    const event = JSON.stringify({ v: 1, ts: '2026-11-19T21:00:00Z', event_type: 'skill_run', skill: 'qa', session_id: '12345-1763600000-abc',
      outcome: 'error', error_message: '\u20ac'.repeat(300), source: 'live', host: 'claude_code' });
    fs.mkdirSync(path.join(tmp, 'analytics'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'analytics', 'skill-usage.jsonl'), `${event}\n`.repeat(100));
    const sizes = path.join(tmp, 'sizes');
    run('gstack-telemetry-sync', [], { SIZES: sizes, LC_ALL: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8' });
    const sent = fs.readFileSync(sizes, 'utf-8').trim().split('\n').map(Number);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toBeGreaterThan(40_000);
    expect(sent[0]).toBeLessThanOrEqual(45_000);
  });
});

describe.skipIf(process.platform === 'win32')('gstack-telemetry-sync cursor advancement', () => {
  const hasJq = Boolean(Bun.which('jq'));

  function installRecordingCurl() {
    const stub = [
      '#!/bin/sh',
      'out=""',
      'body=""',
      'prev=""',
      'for a in "$@"; do',
      '  if [ "$prev" = "-o" ]; then out="$a"; fi',
      '  case "$a" in @*) body="${a#@}" ;; esac',
      '  prev="$a"',
      'done',
      'if [ -n "$body" ]; then',
      '  cat "$body" >> "$STUB_SENT"',
      '  printf "\n" >> "$STUB_SENT"',
      '  if [ -n "${STUB_SIZES:-}" ]; then wc -c < "$body" >> "$STUB_SIZES"; fi',
      'fi',
      'if [ -n "$out" ]; then',
      '  if [ -n "${STUB_INSERTED:-}" ]; then',
      '    inserted="$STUB_INSERTED"',
      '  else',
      '    inserted="$(grep -o \'"session_id"\' "$body" | wc -l | tr -d \' \')"',
      '  fi',
      '  printf \'{"inserted":%s}\' "$inserted" > "$out"',
      'fi',
      'printf \'%s\' "${STUB_CODE:-200}"',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(tmp, 'bin', 'curl'), stub, { mode: 0o755 });
  }

  function makeEvent(id: string, pad = ''): string {
    return JSON.stringify({
      v: 1,
      ts: '2026-12-07T00:00:00Z',
      event_type: 'skill_run',
      skill: 'qa',
      session_id: id,
      outcome: 'success',
      source: 'live',
      error_message: pad || null,
    });
  }

  function cursorPath(): string {
    return path.join(tmp, 'analytics', '.last-sync-line');
  }

  function readCursor(): number | null {
    return fs.existsSync(cursorPath()) ? Number(fs.readFileSync(cursorPath(), 'utf-8').trim()) : null;
  }

  function syncOnce(extra: Record<string, string> = {}) {
    fs.rmSync(path.join(tmp, 'analytics', '.last-sync-time'), { force: true });
    run('gstack-telemetry-sync', [], extra);
  }

  function readBatches(sentLog: string): string[][] {
    if (!fs.existsSync(sentLog)) return [];
    const raw = fs.readFileSync(sentLog, 'utf-8').trim();
    if (!raw) return [];
    return raw.split('\n').map(line => (JSON.parse(line) as Array<{ session_id: string }>).map(e => e.session_id));
  }

  test('blank and malformed lines before, between, and after valid events advance the cursor past every consumed line', () => {
    installRecordingCurl();
    const sentLog = path.join(tmp, 'sent.jsonl');
    const jsonlPath = path.join(tmp, 'analytics', 'skill-usage.jsonl');
    fs.mkdirSync(path.join(tmp, 'analytics'), { recursive: true });

    const lines = [
      '',
      'not-json',
      ...(hasJq ? ['{"v":1,"session_id":"truncated'] : []),
      makeEvent('ev-a'),
      '',
      'corrupt-mid-line',
      makeEvent('ev-b'),
      'trailing-malformed',
      '',
    ];
    fs.writeFileSync(jsonlPath, lines.join('\n') + '\n');

    syncOnce({ STUB_SENT: sentLog });
    expect(readBatches(sentLog)).toEqual([['ev-a', 'ev-b']]);
    expect(readCursor()).toBe(lines.length);

    // Second run must send nothing (no duplicate of ev-b).
    syncOnce({ STUB_SENT: sentLog });
    expect(readBatches(sentLog)).toEqual([['ev-a', 'ev-b']]);
    expect(readCursor()).toBe(lines.length);

    // Appending a new event sends only the new event and advances by 1.
    fs.appendFileSync(jsonlPath, makeEvent('ev-c') + '\n');
    syncOnce({ STUB_SENT: sentLog });
    expect(readBatches(sentLog)).toEqual([['ev-a', 'ev-b'], ['ev-c']]);
    expect(readCursor()).toBe(lines.length + 1);
  });

  test('45,000-byte cutoff with malformed lines resumes at the exact first unsent event with zero duplicates or drops', () => {
    installRecordingCurl();
    const sentLog = path.join(tmp, 'sent.jsonl');
    const sizesLog = path.join(tmp, 'sizes.txt');
    const jsonlPath = path.join(tmp, 'analytics', 'skill-usage.jsonl');
    fs.mkdirSync(path.join(tmp, 'analytics'), { recursive: true });

    const ids = Array.from({ length: 120 }, (_, i) => `size-${i}`);
    const lines: string[] = [
      '',
      'leading-garbage',
      ...(hasJq ? ['{"v":1,"broken_head'] : []),
    ];
    const pad = 'p'.repeat(900);
    for (let i = 0; i < ids.length; i++) {
      if (i === 10) lines.push('', 'mid-garbage-10');
      if (i === 42) lines.push('boundary-garbage-42');
      if (i === 55) lines.push('mid-garbage-55');
      if (i === 95) lines.push('');
      lines.push(makeEvent(ids[i], pad));
    }
    fs.writeFileSync(jsonlPath, lines.join('\n') + '\n');

    let firstCursor: number | null = null;
    for (let r = 0; r < 6; r++) {
      syncOnce({ STUB_SENT: sentLog, STUB_SIZES: sizesLog });
      if (r === 0) firstCursor = readCursor();
    }

    const batches = readBatches(sentLog);
    const sizes = fs.readFileSync(sizesLog, 'utf-8').trim().split('\n').map(Number);
    expect(batches.length).toBeGreaterThan(1);
    for (const s of sizes) expect(s).toBeLessThanOrEqual(45_000);
    // Batch 1 must consume every skipped line up to (and excluding) the first event of batch 2.
    const nextEventIdx = lines.indexOf(makeEvent(batches[1][0], pad));
    expect(nextEventIdx).toBeGreaterThan(batches[0].length);
    expect(firstCursor).toBe(nextEventIdx);
    expect(batches.flat()).toEqual(ids);
    expect(readCursor()).toBe(lines.length);
  });

  test('100-event batch cap with preceding and intervening malformed lines counts the 100th event and advances cleanly', () => {
    installRecordingCurl();
    const sentLog = path.join(tmp, 'sent.jsonl');
    const jsonlPath = path.join(tmp, 'analytics', 'skill-usage.jsonl');
    fs.mkdirSync(path.join(tmp, 'analytics'), { recursive: true });

    const ids = Array.from({ length: 135 }, (_, i) => `cap-${i}`);
    const lines: string[] = [
      'bad-1',
      '',
      ...(hasJq ? ['{"v":1,"bad-json'] : []),
    ];
    const skippedBefore100 = lines.length + 2;
    for (let i = 0; i < ids.length; i++) {
      if (i === 40) lines.push('bad-mid', '');
      if (i === 100) lines.push('bad-after-100');
      lines.push(makeEvent(ids[i]));
    }
    fs.writeFileSync(jsonlPath, lines.join('\n') + '\n');

    syncOnce({ STUB_SENT: sentLog });
    expect(readBatches(sentLog)).toEqual([ids.slice(0, 100)]);
    expect(readCursor()).toBe(skippedBefore100 + 100);

    syncOnce({ STUB_SENT: sentLog });
    expect(readBatches(sentLog)).toEqual([ids.slice(0, 100), ids.slice(100)]);
    expect(readCursor()).toBe(lines.length);

    syncOnce({ STUB_SENT: sentLog });
    expect(readBatches(sentLog)).toEqual([ids.slice(0, 100), ids.slice(100)]);
  });

  test('all-malformed file sends nothing and keeps cursor unset until a valid event arrives', () => {
    installRecordingCurl();
    const sentLog = path.join(tmp, 'sent.jsonl');
    const jsonlPath = path.join(tmp, 'analytics', 'skill-usage.jsonl');
    fs.mkdirSync(path.join(tmp, 'analytics'), { recursive: true });

    const garbage = ['', 'not-json', ...(hasJq ? ['{"v":1,"half'] : [])];
    fs.writeFileSync(jsonlPath, garbage.join('\n') + '\n');

    syncOnce({ STUB_SENT: sentLog });
    expect(readBatches(sentLog)).toEqual([]);
    expect(readCursor()).toBeNull();

    fs.appendFileSync(jsonlPath, makeEvent('after-garbage') + '\n');
    syncOnce({ STUB_SENT: sentLog });
    expect(readBatches(sentLog)).toEqual([['after-garbage']]);
    expect(readCursor()).toBe(garbage.length + 1);
  });

  test('empty-insert response (inserted:0) does not advance the cursor or lose events', () => {
    installRecordingCurl();
    const sentLog = path.join(tmp, 'sent.jsonl');
    const jsonlPath = path.join(tmp, 'analytics', 'skill-usage.jsonl');
    fs.mkdirSync(path.join(tmp, 'analytics'), { recursive: true });

    fs.writeFileSync(jsonlPath, ['not-json', makeEvent('retry-a'), makeEvent('retry-b')].join('\n') + '\n');

    syncOnce({ STUB_SENT: sentLog, STUB_INSERTED: '0' });
    expect(readCursor()).toBeNull();

    syncOnce({ STUB_SENT: sentLog });
    expect(readCursor()).toBe(3);
    expect(readBatches(sentLog)).toEqual([['retry-a', 'retry-b'], ['retry-a', 'retry-b']]);

    syncOnce({ STUB_SENT: sentLog });
    expect(readBatches(sentLog)).toHaveLength(2);
  });

  test('an unterminated partial trailing line does not overshoot TOTAL_LINES or drop the completed event', () => {
    installRecordingCurl();
    const sentLog = path.join(tmp, 'sent.jsonl');
    const jsonlPath = path.join(tmp, 'analytics', 'skill-usage.jsonl');
    fs.mkdirSync(path.join(tmp, 'analytics'), { recursive: true });

    const ev3 = makeEvent('ev-3');
    const splitAt = Math.floor(ev3.length / 2);
    fs.writeFileSync(jsonlPath, makeEvent('ev-1') + '\n' + makeEvent('ev-2') + '\n' + ev3.slice(0, splitAt));

    syncOnce({ STUB_SENT: sentLog });
    expect(readBatches(sentLog)).toEqual([['ev-1', 'ev-2']]);
    expect(readCursor()).toBe(2);

    syncOnce({ STUB_SENT: sentLog });
    expect(readBatches(sentLog)).toEqual([['ev-1', 'ev-2']]);
    expect(readCursor()).toBe(2);

    fs.appendFileSync(jsonlPath, ev3.slice(splitAt) + '\n');
    syncOnce({ STUB_SENT: sentLog });
    expect(readBatches(sentLog)).toEqual([['ev-1', 'ev-2'], ['ev-3']]);
    expect(readCursor()).toBe(3);
  });
  test('jq operational failure (e.g. SIGKILL/137) stops before counting that line so no valid event is lost', () => {
    const realJq = Bun.which('jq');
    if (!realJq) return;
    installRecordingCurl();
    const sentLog = path.join(tmp, 'sent.jsonl');
    const jqCountFile = path.join(tmp, 'jq-calls');
    const jsonlPath = path.join(tmp, 'analytics', 'skill-usage.jsonl');
    fs.mkdirSync(path.join(tmp, 'analytics'), { recursive: true });
    fs.writeFileSync(jsonlPath, [makeEvent('op-1'), makeEvent('op-2'), makeEvent('op-3')].join('\n') + '\n');

    const flakyJq = path.join(tmp, 'bin', 'jq');
    fs.writeFileSync(flakyJq, [
      '#!/bin/sh',
      'n=0',
      'if [ -f "$JQ_COUNT" ]; then n="$(cat "$JQ_COUNT")"; fi',
      'n=$(( n + 1 ))',
      'printf "%s" "$n" > "$JQ_COUNT"',
      'if [ "$n" -eq 2 ]; then exit 137; fi',
      'exec "$REAL_JQ" "$@"',
      '',
    ].join('\n'), { mode: 0o755 });

    // Call 1 succeeds (op-1); call 2 exits 137 (operational failure): only op-1 is sent and cursor stops at 1.
    syncOnce({ STUB_SENT: sentLog, JQ_COUNT: jqCountFile, REAL_JQ: realJq });
    expect(readBatches(sentLog)).toEqual([['op-1']]);
    expect(readCursor()).toBe(1);

    // Once jq recovers, op-2 and op-3 are sent cleanly with zero drops or duplicates.
    fs.rmSync(flakyJq, { force: true });
    syncOnce({ STUB_SENT: sentLog });
    expect(readBatches(sentLog)).toEqual([['op-1'], ['op-2', 'op-3']]);
    expect(readCursor()).toBe(3);
  });
});
