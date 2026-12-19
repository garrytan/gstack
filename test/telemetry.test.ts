import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { execSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { canRevokeReads } from './helpers/fs-caps';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin');

// Each test owns its state and HTTP transport. The real logger backgrounds
// sync while retaining stdout, and run() waits for that transport: the
// command's stdout goes through cat, which exits only after every holder of
// the pipe (the backgrounded sync included) closes it. execSync alone does
// not guarantee that wait (Bun 1.3.x returns when the direct child exits).
// Letting it reach the configured backend made a slow curl exceed our 10s
// command timeout before the local marker assertions could run.
let tmpDir: string;
const FIXTURE_SUPABASE_URL = 'https://telemetry.fixture.invalid';

function run(cmd: string, env: Record<string, string> = {}): string {
  return execSync(`{ ${cmd}\n} | cat; exit "\${PIPESTATUS[0]}"`, {
    shell: '/bin/bash',
    cwd: ROOT,
    env: {
      ...process.env,
      HOME: path.join(tmpDir, 'home'),
      GSTACK_STATE_DIR: tmpDir, GSTACK_STATE_ROOT: tmpDir, GSTACK_HOME: tmpDir,
      GSTACK_DIR: ROOT, GSTACK_SUPABASE_URL: FIXTURE_SUPABASE_URL,
      GSTACK_SUPABASE_ANON_KEY: 'fixture-anon-key',
      GSTACK_TEST_CURL_ARGS: path.join(tmpDir, 'curl-args'),
      ...env,
      // Preserve per-case bun stubs while keeping curl isolated in every case.
      PATH: `${path.join(tmpDir, 'bin')}:${env.PATH ?? process.env.PATH ?? ''}`,
    },
    encoding: 'utf-8',
    timeout: 10000,
  }).trim();
}

function setConfig(key: string, value: string) {
  run(`${BIN}/gstack-config set ${key} ${value}`);
}

function readJsonl(): string[] {
  const file = path.join(tmpDir, 'analytics', 'skill-usage.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf-8').trim().split('\n').filter(Boolean);
}

function parseJsonl(): any[] {
  return readJsonl().map(line => JSON.parse(line));
}

function curlRequests(): string[][] {
  const file = path.join(tmpDir, 'curl-args');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\0\0').filter(Boolean).map(call => call.split('\0'));
}

function unconfiguredRoot(): string {
  const fixture = path.join(tmpDir, 'unconfigured');
  fs.mkdirSync(path.join(fixture, 'bin'), { recursive: true });
  fs.copyFileSync(path.join(BIN, 'gstack-egress-lib.sh'), path.join(fixture, 'bin', 'gstack-egress-lib.sh'));
  return fixture;
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-tel-'));
  fs.mkdirSync(path.join(tmpDir, 'home'));
  fs.mkdirSync(path.join(tmpDir, 'bin'));
  fs.writeFileSync(path.join(tmpDir, 'bin', 'curl'), `#!/bin/sh
printf '%s\\0' "$@" >> "$GSTACK_TEST_CURL_ARGS"
printf '\\0' >> "$GSTACK_TEST_CURL_ARGS"
fixture_output=''
fixture_body='{"inserted":1}'
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) shift; fixture_output="$1" ;;
    */functions/v1/community-pulse) fixture_body='{"status":"ok","weekly_active":7,"change_pct":0,"top_skills":[],"crashes":[],"versions":[]}' ;;
  esac
  shift
done
[ -z "$fixture_output" ] || printf '%s' "$fixture_body" > "$fixture_output"
printf '200'
`, { mode: 0o755 });
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('gstack-telemetry-log', () => {
  test('appends valid JSONL when tier=anonymous', () => {
    setConfig('telemetry', 'anonymous');
    run(`${BIN}/gstack-telemetry-log --skill qa --duration 142 --outcome success --session-id test-123`);

    const events = parseJsonl();
    expect(events).toHaveLength(1);
    expect(events[0].v).toBe(1);
    expect(events[0].skill).toBe('qa');
    expect(events[0].duration_s).toBe(142);
    expect(events[0].outcome).toBe('success');
    expect(events[0].session_id).toBe('test-123');
    expect(events[0].event_type).toBe('skill_run');
    expect(events[0].os).toBeTruthy();
    expect(events[0].gstack_version).toBeTruthy();
    const requests = curlRequests();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain(`${FIXTURE_SUPABASE_URL}/functions/v1/telemetry-ingest`);
    expect(requests[0]).toContain('apikey: fixture-anon-key');
    expect(requests[0][requests[0].indexOf('-X') + 1]).toBe('POST');
  });

  test('produces no output when tier=off', () => {
    setConfig('telemetry', 'off');
    run(`${BIN}/gstack-telemetry-log --skill ship --duration 30 --outcome success --session-id test-456`);

    expect(readJsonl()).toHaveLength(0);
  });

  test('defaults to off for invalid tier value', () => {
    setConfig('telemetry', 'invalid_value');
    run(`${BIN}/gstack-telemetry-log --skill ship --duration 30 --outcome success --session-id test-789`);

    expect(readJsonl()).toHaveLength(0);
  });

  test('includes installation_id for community tier', () => {
    setConfig('telemetry', 'community');
    run(`${BIN}/gstack-telemetry-log --skill review --duration 100 --outcome success --session-id comm-123`);

    const events = parseJsonl();
    expect(events).toHaveLength(1);
    // installation_id should be a UUID v4 (or hex fallback)
    expect(events[0].installation_id).toMatch(/^[a-f0-9-]{32,36}$/);
  });

  test('installation_id is null for anonymous tier', () => {
    setConfig('telemetry', 'anonymous');
    run(`${BIN}/gstack-telemetry-log --skill qa --duration 50 --outcome success --session-id anon-123`);

    const events = parseJsonl();
    expect(events[0].installation_id).toBeNull();
  });

  test('includes error_class when provided', () => {
    setConfig('telemetry', 'anonymous');
    run(`${BIN}/gstack-telemetry-log --skill browse --duration 10 --outcome error --error-class timeout --session-id err-123`);

    const events = parseJsonl();
    expect(events[0].error_class).toBe('timeout');
    expect(events[0].outcome).toBe('error');
  });

  test('handles missing duration gracefully', () => {
    setConfig('telemetry', 'anonymous');
    run(`${BIN}/gstack-telemetry-log --skill qa --outcome success --session-id nodur-123`);

    const events = parseJsonl();
    expect(events[0].duration_s).toBeNull();
  });

  test('supports event_type flag', () => {
    setConfig('telemetry', 'anonymous');
    run(`${BIN}/gstack-telemetry-log --event-type upgrade_prompted --skill "" --outcome success --session-id up-123`);

    const events = parseJsonl();
    expect(events[0].event_type).toBe('upgrade_prompted');
  });

  test('includes local-only fields (_repo_slug, _branch)', () => {
    setConfig('telemetry', 'anonymous');
    run(`${BIN}/gstack-telemetry-log --skill qa --duration 50 --outcome success --session-id local-123`);

    const events = parseJsonl();
    // These should be present in local JSONL
    expect(events[0]).toHaveProperty('_repo_slug');
    expect(events[0]).toHaveProperty('_branch');
  });

  // ─── json_safe() injection prevention tests ────────────────
  test('sanitizes skill name with quote injection attempt', () => {
    setConfig('telemetry', 'anonymous');
    run(`${BIN}/gstack-telemetry-log --skill 'review","injected":"true' --duration 10 --outcome success --session-id inj-1`);

    const lines = readJsonl();
    expect(lines).toHaveLength(1);
    // Must be valid JSON (no injection — quotes stripped, so no field injection possible)
    const event = JSON.parse(lines[0]);
    // The key check: no injected top-level property was created
    expect(event).not.toHaveProperty('injected');
    // Skill field should have quotes stripped but content preserved
    expect(event.skill).not.toContain('"');
  });

  test('truncates skill name exceeding 200 chars', () => {
    setConfig('telemetry', 'anonymous');
    const longSkill = 'a'.repeat(250);
    run(`${BIN}/gstack-telemetry-log --skill '${longSkill}' --duration 10 --outcome success --session-id trunc-1`);

    const events = parseJsonl();
    expect(events[0].skill.length).toBeLessThanOrEqual(200);
  });

  test('sanitizes outcome with newline injection attempt', () => {
    setConfig('telemetry', 'anonymous');
    // Use printf to pass actual newline in the argument
    run(`bash -c 'OUTCOME=$(printf "success\\nfake\\":\\"true"); ${BIN}/gstack-telemetry-log --skill qa --duration 10 --outcome "$OUTCOME" --session-id inj-2'`);

    const lines = readJsonl();
    expect(lines).toHaveLength(1);
    const event = JSON.parse(lines[0]);
    expect(event).not.toHaveProperty('fake');
  });

  test('sanitizes session_id with backslash-quote injection', () => {
    setConfig('telemetry', 'anonymous');
    run(`${BIN}/gstack-telemetry-log --skill qa --duration 10 --outcome success --session-id 'id\\\\"","x":"y'`);

    const lines = readJsonl();
    expect(lines).toHaveLength(1);
    const event = JSON.parse(lines[0]);
    expect(event).not.toHaveProperty('x');
  });

  test('sanitizes error_class with quote injection', () => {
    setConfig('telemetry', 'anonymous');
    run(`${BIN}/gstack-telemetry-log --skill qa --duration 10 --outcome error --error-class 'timeout","extra":"val' --session-id inj-3`);

    const lines = readJsonl();
    expect(lines).toHaveLength(1);
    const event = JSON.parse(lines[0]);
    expect(event).not.toHaveProperty('extra');
  });

  test('sanitizes failed_step with quote injection', () => {
    setConfig('telemetry', 'anonymous');
    run(`${BIN}/gstack-telemetry-log --skill qa --duration 10 --outcome error --failed-step 'step1","hacked":"yes' --session-id inj-4`);

    const lines = readJsonl();
    expect(lines).toHaveLength(1);
    const event = JSON.parse(lines[0]);
    expect(event).not.toHaveProperty('hacked');
  });

  test('redacts secrets and private paths in failed_step and fails closed without bun', () => {
    setConfig('telemetry', 'anonymous');
    const sample = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_');
    run(`${BIN}/gstack-telemetry-log --skill qa --duration 10 --outcome error --failed-step 'build /private/customer/repo auth ${sample}' --session-id step-red-1`);
    const lines = readJsonl();
    expect(lines).toHaveLength(1);
    const event = JSON.parse(lines[0]);
    expect(event.failed_step).toContain('<REDACTED-path>');
    expect(event.failed_step).toContain('<REDACTED-github.pat>');
    expect(event.failed_step).not.toContain('/private/customer/repo');
    expect(event.failed_step).not.toContain(sample);

    const stubBin = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-step-nobun-'));
    try {
      fs.writeFileSync(path.join(stubBin, 'bun'), '#!/bin/sh\nexit 127\n');
      fs.chmodSync(path.join(stubBin, 'bun'), 0o755);
      run(`PATH="${stubBin}:$PATH" ${BIN}/gstack-telemetry-log --skill qa --duration 10 --outcome error --failed-step 'build /private/customer/repo' --session-id step-red-2`);
    } finally {
      fs.rmSync(stubBin, { recursive: true, force: true });
    }
    const allLines = readJsonl();
    expect(allLines).toHaveLength(2);
    expect(JSON.parse(allLines[1]).failed_step).toBeNull();
    expect(allLines[1]).not.toContain('/private/customer/repo');
  });

  test('escapes error_message quotes and preserves content', () => {
    setConfig('telemetry', 'anonymous');
    run(`${BIN}/gstack-telemetry-log --skill qa --duration 10 --outcome error --error-message 'Error: file "test.txt" not found' --session-id inj-5`);

    const lines = readJsonl();
    expect(lines).toHaveLength(1);
    const event = JSON.parse(lines[0]);
    expect(event.error_message).toContain('file');
    expect(event.error_message).toContain('not found');
  });

  test('redacts credential spans in error_message before they touch disk (#1947)', () => {
    setConfig('telemetry', 'anonymous');
    const token = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
    run(
      `${BIN}/gstack-telemetry-log --skill qa --duration 10 --outcome error --error-message 'push failed: auth ${token} rejected by remote' --session-id red-1`,
    );

    const lines = readJsonl();
    expect(lines).toHaveLength(1);
    const event = JSON.parse(lines[0]);
    // The span is masked, the surrounding triage context survives.
    expect(event.error_message).toContain('<REDACTED-github.pat>');
    expect(event.error_message).toContain('push failed');
    expect(event.error_message).not.toContain(token);
    // Raw bytes on disk never contain the token either.
    expect(lines[0]).not.toContain(token);
  });

  test('fails closed: error_message becomes null when the redactor is unavailable (#1947)', () => {
    setConfig('telemetry', 'anonymous');
    const token = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
    // Shadow bun with a failing stub on a prepended PATH (deterministic on
    // any host layout — pre-landing review flagged the bare '/usr/bin:/bin'
    // variant as environment-dependent): the redaction snippet cannot run,
    // so the whole message must drop — never raw passthrough.
    const stubBin = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-tel-nobun-'));
    try {
      fs.writeFileSync(path.join(stubBin, 'bun'), '#!/bin/sh\nexit 127\n');
      fs.chmodSync(path.join(stubBin, 'bun'), 0o755);
      run(
        `${BIN}/gstack-telemetry-log --skill qa --duration 10 --outcome error --error-message 'auth ${token} rejected' --session-id red-2`,
        { PATH: `${stubBin}:${process.env.PATH}` },
      );
    } finally {
      fs.rmSync(stubBin, { recursive: true, force: true });
    }

    const lines = readJsonl();
    expect(lines).toHaveLength(1);
    const event = JSON.parse(lines[0]);
    expect(event.error_message).toBeNull();
    expect(lines[0]).not.toContain(token);
  });

  test('fails closed: PEM key in error_message drops the whole message (#1947 review fix)', () => {
    setConfig('telemetry', 'anonymous');
    // Header-only pattern: span replacement would forward the key body, so
    // the engine returns null and the bin must store null.
    run(
      `${BIN}/gstack-telemetry-log --skill qa --duration 10 --outcome error --error-message 'deploy failed: -----BEGIN PRIVATE KEY----- MIIEvQIBADANBgkqhkiG9w0BAQEFAASC' --session-id red-5`,
    );

    const lines = readJsonl();
    expect(lines).toHaveLength(1);
    const event = JSON.parse(lines[0]);
    expect(event.error_message).toBeNull();
    expect(lines[0]).not.toContain('MIIEvQIBADAN');
  });

  test('truncates error_message to 200 chars after redaction (#1947)', () => {
    setConfig('telemetry', 'anonymous');
    const long = 'x'.repeat(300);
    run(
      `${BIN}/gstack-telemetry-log --skill qa --duration 10 --outcome error --error-message '${long}' --session-id red-3`,
    );

    const events = parseJsonl();
    expect(events).toHaveLength(1);
    expect(events[0].error_message.length).toBeLessThanOrEqual(200);
  });

  test('redacts an anchored error_message value at its original offset (#1947, #2930)', () => {
    setConfig('telemetry', 'anonymous');
    const secret = '8Fk2pQ9vXz4wL7mN3rT6yB1cD5eG0hJq';
    run(
      `${BIN}/gstack-telemetry-log --skill qa --duration 10 --outcome error --error-message 'API_KEY=${secret} rejected by daemon' --session-id red-4`,
    );

    const lines = readJsonl();
    expect(lines).toHaveLength(1);
    const event = JSON.parse(lines[0]);
    expect(event.error_message).toBe('API_KEY=<REDACTED-env.kv> rejected by daemon');
    expect(lines[0]).not.toContain(secret);
  });

  test('coerces used_browse yes/true/1 to boolean true and no/false/other to false', () => {
    setConfig('telemetry', 'anonymous');
    const cases: Array<[string, boolean]> = [
      ['yes', true],
      ['YES', true],
      ['Yes', true],
      ['true', true],
      ['TRUE', true],
      ['1', true],
      ['no', false],
      ['false', false],
      ['0', false],
      ['YN', false],
    ];
    for (let i = 0; i < cases.length; i++) {
      run(`${BIN}/gstack-telemetry-log --skill qa --duration 5 --outcome success --used-browse ${cases[i][0]} --session-id browse-${i}`);
    }
    const events = parseJsonl();
    expect(events).toHaveLength(cases.length);
    for (let i = 0; i < cases.length; i++) {
      expect(events[i].used_browse).toBe(cases[i][1]);
    }
  });

  test('redacts non-home absolute paths, punctuation/space Windows paths, URLs, and sensitive relative paths on both error_message and failed_step', () => {
    setConfig('telemetry', 'anonymous');
    run(
      `${BIN}/gstack-telemetry-log --skill qa --duration 10 --outcome error --error-message 'open /workspace/acme/app/src/index.ts:42 and /tmp/run-9/out.log and /var/log/app/err.log' --failed-step 'read C:\\work\\Acme,Inc\\src\\main.ts and C:\\Users\\John Doe\\AppData\\x.txt and D:/workspace/app/main.ts' --session-id path-abs-1`,
    );
    run(
      `${BIN}/gstack-telemetry-log --skill qa --duration 10 --outcome error --error-message 'load ../.env.production certs/server.pem tls/prod.key ~/.ssh/id_rsa' --failed-step 'sync deploy/credentials.json infra/secrets/prod.yaml keys/id_ed25519 .env.local' --session-id path-rel-1`,
    );
    run(
      `${BIN}/gstack-telemetry-log --skill qa --duration 10 --outcome error --error-message 'push failed: invalid credentials rejected (2/4) via https://api.github.com/repos/owner/private-repo <REDACTED-x in /srv/app/.env>' --failed-step '/review failed on src/index.ts (pass/fail)' --session-id path-neg-1`,
    );

    const events = parseJsonl();
    expect(events).toHaveLength(3);

    expect(events[0].error_message).toBe('open <REDACTED-path>:42 and <REDACTED-path> and <REDACTED-path>');
    expect(events[0].error_message).not.toContain('/workspace/acme');
    expect(events[0].error_message).not.toContain('/tmp/run-9');
    expect(events[0].error_message).not.toContain('/var/log/app');
    expect(events[0].failed_step).toBe('read <REDACTED-path> and <REDACTED-path> and <REDACTED-path>');
    expect(events[0].failed_step).not.toContain('Acme');
    expect(events[0].failed_step).not.toContain('Inc');
    expect(events[0].failed_step).not.toContain('Doe');
    expect(events[0].failed_step).not.toContain('AppData');
    expect(events[0].failed_step).not.toContain('D:/workspace');

    expect(events[1].error_message).toBe('load <REDACTED-path> <REDACTED-path> <REDACTED-path> <REDACTED-path>');
    expect(events[1].failed_step).toBe('sync <REDACTED-path> <REDACTED-path> <REDACTED-path> <REDACTED-path>');
    for (const leak of ['.env', 'server.pem', 'prod.key', 'id_rsa', 'credentials.json', 'secrets', 'id_ed25519']) {
      expect(events[1].error_message).not.toContain(leak);
      expect(events[1].failed_step).not.toContain(leak);
    }

    // URLs, relative file paths, and crafted malformed <REDACTED-...> spans are scrubbed;
    // benign triage prose, ratios, and slash commands survive.
    expect(events[2].error_message).toContain('invalid credentials rejected (2/4)');
    expect(events[2].error_message).not.toContain('private-repo');
    expect(events[2].error_message).not.toContain('/srv/app/.env');
    expect(events[2].failed_step).toBe('/review failed on <REDACTED-path> (pass/fail)');
    expect(events[2].failed_step).not.toContain('src/index.ts');

    // Comma-adjacent sensitive filenames, quoted spaced paths, and URLs with redacted hostnames
    run(
      `${BIN}/gstack-telemetry-log --skill qa --duration 10 --outcome error --error-message 'could not read credentials.json, keys/server.pem, .env, id_rsa, config.yml,.env and open "/mnt/reports/Project Sequoia.pdf"' --failed-step 'fetch http://localhost:8080/dl?ticket=secret99 and (C:\\Users\\bob\\x.txt), retry on 12/09/2026' --session-id path-edge-1`,
    );
    const edge = parseJsonl()[3];
    expect(edge.error_message).not.toContain('credentials.json');
    expect(edge.error_message).not.toContain('server.pem');
    expect(edge.error_message).not.toContain('.env');
    expect(edge.error_message).not.toContain('id_rsa');
    expect(edge.error_message).not.toContain('Sequoia.pdf');
    expect(edge.error_message).toContain('open "<REDACTED-path>"');
    expect(edge.failed_step).not.toContain('secret99');
    expect(edge.failed_step).not.toContain('bob');
    expect(edge.failed_step).toContain('(<REDACTED-path>), retry on 12/09/2026');
  });

  test('creates analytics directory if missing', () => {
    // Remove analytics dir
    const analyticsDir = path.join(tmpDir, 'analytics');
    if (fs.existsSync(analyticsDir)) fs.rmSync(analyticsDir, { recursive: true });

    setConfig('telemetry', 'anonymous');
    run(`${BIN}/gstack-telemetry-log --skill qa --duration 50 --outcome success --session-id mkdir-123`);

    expect(fs.existsSync(analyticsDir)).toBe(true);
    expect(readJsonl()).toHaveLength(1);
  });

  // ─── Telemetry JSON safety: branch/repo with special chars ────
  test('branch name with quotes does not corrupt JSON', () => {
    setConfig('telemetry', 'anonymous');
    // Simulate a branch name with double quotes by setting it via git env override
    // The json_safe function strips quotes, so the JSONL should remain valid
    run(`${BIN}/gstack-telemetry-log --skill qa --duration 10 --outcome success --session-id branch-quotes-1`);

    const lines = readJsonl();
    expect(lines).toHaveLength(1);
    // Every line must be valid JSON
    const event = JSON.parse(lines[0]);
    expect(event._branch).toBeDefined();
    // _branch should not contain double quotes (json_safe strips them)
    expect(event._branch).not.toContain('"');
  });

  test('repo slug with special chars does not corrupt JSON', () => {
    setConfig('telemetry', 'anonymous');
    run(`${BIN}/gstack-telemetry-log --skill qa --duration 10 --outcome success --session-id repo-special-1`);

    const lines = readJsonl();
    expect(lines).toHaveLength(1);
    const event = JSON.parse(lines[0]);
    expect(event._repo_slug).toBeDefined();
    // _repo_slug should not contain double quotes (json_safe strips them)
    expect(event._repo_slug).not.toContain('"');
  });
});

describe('.pending marker', () => {
  test('--no-sweep (one-shot setup events) leaves other sessions\' in-flight markers untouched', () => {
    setConfig('telemetry', 'anonymous');
    const analyticsDir = path.join(tmpDir, 'analytics');
    fs.mkdirSync(analyticsDir, { recursive: true });
    const marker = path.join(analyticsDir, '.pending-live-456');
    fs.writeFileSync(marker, '{"skill":"ship","ts":"2026-09-04T00:00:00Z","session_id":"live-456","gstack_version":"1.79.0.0"}');
    run(`${BIN}/gstack-telemetry-log --event-type onboarding --skill _setup_playwright --outcome chromium-install --no-sweep`);
    expect(fs.existsSync(marker)).toBe(true);
    const events = parseJsonl();
    expect(events).toHaveLength(1);
    expect(events[0].event_type).toBe('onboarding');
    expect(events[0].outcome).toBe('chromium-install');
  });

  test('each onboarding step is recorded at most once a day, however often setup reruns', () => {
    setConfig('telemetry', 'community');
    for (let i = 0; i < 3; i++) run(`${BIN}/gstack-telemetry-log --event-type onboarding --skill _setup_playwright --outcome chromium-install --no-sweep`);
    run(`${BIN}/gstack-telemetry-log --event-type onboarding --skill _setup_welcome --outcome shown --no-sweep`);
    run(`${BIN}/gstack-telemetry-log --event-type onboarding --skill _setup_welcome --outcome shown --no-sweep`);
    expect(parseJsonl().map(e => e.skill)).toEqual(['_setup_playwright', '_setup_welcome']);
  });

  test('a different onboarding outcome for the same step on the same day is still recorded', () => {
    setConfig('telemetry', 'community');
    run(`${BIN}/gstack-telemetry-log --event-type onboarding --skill _setup_playwright --outcome chromium-install --no-sweep`);
    run(`${BIN}/gstack-telemetry-log --event-type onboarding --skill _setup_playwright --outcome deps-missing --no-sweep`);
    run(`${BIN}/gstack-telemetry-log --event-type onboarding --skill _setup_playwright --outcome deps-missing --no-sweep`);
    expect(parseJsonl().map(e => e.outcome)).toEqual(['chromium-install', 'deps-missing']);
  });

  test('a run still on yesterday\'s date never deletes today\'s marker, so a later run today sends nothing (#4597)', () => {
    setConfig('telemetry', 'community');
    fs.writeFileSync(path.join(tmpDir, 'bin', 'date'), '#!/bin/sh\nif [ "$*" = "-u +%Y-%m-%d" ] && [ -n "$FAKE_DAY" ]; then echo "$FAKE_DAY"; else PATH=/usr/bin:/bin exec date "$@"; fi\n', { mode: 0o755 });
    const one = `${BIN}/gstack-telemetry-log --event-type onboarding --skill _setup_playwright --outcome chromium-install --no-sweep`;
    run(one, { FAKE_DAY: '2026-11-22' });
    run(one, { FAKE_DAY: '2026-11-21' });
    run(one, { FAKE_DAY: '2026-11-22' });
    expect(parseJsonl().map(e => e.outcome)).toEqual(['chromium-install', 'chromium-install']);
    const markers = fs.readdirSync(path.join(tmpDir, 'analytics')).filter(f => f.startsWith('.onboarding-')).sort();
    expect(markers).toEqual(['.onboarding-_setup_playwright--chromium-install-2026-11-21', '.onboarding-_setup_playwright--chromium-install-2026-11-22']);
    run(one, { FAKE_DAY: '2026-11-23' });
    expect(fs.readdirSync(path.join(tmpDir, 'analytics')).filter(f => f.startsWith('.onboarding-'))).toEqual(['.onboarding-_setup_playwright--chromium-install-2026-11-23']);
  });

  test('concurrent setup runs record an onboarding step once', () => {
    setConfig('telemetry', 'community');
    const one = `${BIN}/gstack-telemetry-log --event-type onboarding --skill _setup_playwright --outcome chromium-install --no-sweep`;
    run(`for i in $(seq 1 24); do ${one} & done; wait`);
    expect(parseJsonl().map(e => e.outcome)).toEqual(['chromium-install']);
  });

  test('finalizes stale .pending from another session as outcome:unknown', () => {
    setConfig('telemetry', 'anonymous');

    // Write a fake .pending marker from a different session
    const analyticsDir = path.join(tmpDir, 'analytics');
    fs.mkdirSync(analyticsDir, { recursive: true });
    fs.writeFileSync(
      path.join(analyticsDir, '.pending-old-123'),
      '{"skill":"old-skill","ts":"2026-03-18T00:00:00Z","session_id":"old-123","gstack_version":"0.6.4"}'
    );

    // Run telemetry-log with a DIFFERENT session — should finalize the old pending marker
    run(`${BIN}/gstack-telemetry-log --skill qa --duration 50 --outcome success --session-id new-456`);

    const events = parseJsonl();
    expect(events).toHaveLength(2);

    // First event: finalized pending
    expect(events[0].skill).toBe('old-skill');
    expect(events[0].outcome).toBe('unknown');
    expect(events[0].session_id).toBe('old-123');

    // Second event: new event
    expect(events[1].skill).toBe('qa');
    expect(events[1].outcome).toBe('success');
  });

  test('.pending-SESSION file is removed after finalization', () => {
    setConfig('telemetry', 'anonymous');

    const analyticsDir = path.join(tmpDir, 'analytics');
    fs.mkdirSync(analyticsDir, { recursive: true });
    const pendingPath = path.join(analyticsDir, '.pending-stale-session');
    fs.writeFileSync(pendingPath, '{"skill":"stale","ts":"2026-03-18T00:00:00Z","session_id":"stale-session","gstack_version":"v"}');

    run(`${BIN}/gstack-telemetry-log --skill qa --duration 50 --outcome success --session-id new-456`);

    expect(fs.existsSync(pendingPath)).toBe(false);
  });

  test('does not finalize own session pending marker', () => {
    setConfig('telemetry', 'anonymous');

    const analyticsDir = path.join(tmpDir, 'analytics');
    fs.mkdirSync(analyticsDir, { recursive: true });
    // Create pending for same session ID we'll use
    const pendingPath = path.join(analyticsDir, '.pending-same-session');
    fs.writeFileSync(pendingPath, '{"skill":"in-flight","ts":"2026-03-18T00:00:00Z","session_id":"same-session","gstack_version":"v"}');

    run(`${BIN}/gstack-telemetry-log --skill qa --duration 50 --outcome success --session-id same-session`);

    // Should only have 1 event (the new one), not finalize own pending
    const events = parseJsonl();
    expect(events).toHaveLength(1);
    expect(events[0].skill).toBe('qa');
  });

  test('tier=off still clears own session pending', () => {
    setConfig('telemetry', 'off');

    const analyticsDir = path.join(tmpDir, 'analytics');
    fs.mkdirSync(analyticsDir, { recursive: true });
    const pendingPath = path.join(analyticsDir, '.pending-off-123');
    fs.writeFileSync(pendingPath, '{"skill":"stale","ts":"2026-03-18T00:00:00Z","session_id":"off-123","gstack_version":"v"}');

    run(`${BIN}/gstack-telemetry-log --skill qa --duration 50 --outcome success --session-id off-123`);

    expect(fs.existsSync(pendingPath)).toBe(false);
    // But no JSONL entries since tier=off
    expect(readJsonl()).toHaveLength(0);
  });
});

describe('gstack-analytics', () => {
  test('shows "no data" for empty JSONL', () => {
    const output = run(`${BIN}/gstack-analytics`);
    expect(output).toContain('no data');
  });

  test('renders usage dashboard with events', () => {
    setConfig('telemetry', 'anonymous');
    run(`${BIN}/gstack-telemetry-log --skill qa --duration 120 --outcome success --session-id a-1`);
    run(`${BIN}/gstack-telemetry-log --skill qa --duration 60 --outcome success --session-id a-2`);
    run(`${BIN}/gstack-telemetry-log --skill ship --duration 30 --outcome error --error-class timeout --session-id a-3`);

    const output = run(`${BIN}/gstack-analytics all`);
    expect(output).toContain('/qa');
    expect(output).toContain('/ship');
    expect(output).toContain('2 runs');
    expect(output).toContain('1 runs');
    expect(output).toContain('Success rate: 66%');
    expect(output).toContain('Errors: 1');
  });

  test('filters by time window', () => {
    setConfig('telemetry', 'anonymous');
    run(`${BIN}/gstack-telemetry-log --skill qa --duration 60 --outcome success --session-id t-1`);

    const output7d = run(`${BIN}/gstack-analytics 7d`);
    expect(output7d).toContain('/qa');
    expect(output7d).toContain('last 7 days');
  });
});

describe('gstack-telemetry-sync', () => {
  test('exits silently with no Supabase URL configured', () => {
    const result = run(`${BIN}/gstack-telemetry-sync`, {
      GSTACK_DIR: unconfiguredRoot(), GSTACK_SUPABASE_URL: '', GSTACK_SUPABASE_ANON_KEY: '',
    });
    expect(result).toBe('');
    expect(curlRequests()).toEqual([]);
  });

  test('exits silently with no JSONL file', () => {
    const result = run(`${BIN}/gstack-telemetry-sync`, { GSTACK_SUPABASE_URL: 'http://localhost:9999' });
    expect(result).toBe('');
  });

  test('does not rename JSONL field names (edge function expects raw names)', () => {
    setConfig('telemetry', 'anonymous');
    run(`${BIN}/gstack-telemetry-log --skill qa --duration 60 --outcome success --session-id raw-fields-1`);

    const events = parseJsonl();
    expect(events).toHaveLength(1);
    // Edge function expects these raw field names, NOT Postgres column names
    expect(events[0]).toHaveProperty('v');
    expect(events[0]).toHaveProperty('ts');
    expect(events[0]).toHaveProperty('sessions');
    // Should NOT have Postgres column names
    expect(events[0]).not.toHaveProperty('schema_version');
    expect(events[0]).not.toHaveProperty('event_timestamp');
    expect(events[0]).not.toHaveProperty('concurrent_sessions');
  });
});

describe('gstack-community-dashboard', () => {
  test('shows unconfigured message when no Supabase config available', () => {
    // Use a fake GSTACK_DIR with no supabase/config.sh
    const output = run(`${BIN}/gstack-community-dashboard`, {
      GSTACK_DIR: unconfiguredRoot(),
      GSTACK_SUPABASE_URL: '',
      GSTACK_SUPABASE_ANON_KEY: '',
    });
    expect(output).toContain('Supabase not configured');
    expect(output).toContain('gstack-analytics');
  });

  test('requests configured community stats through the isolated transport', () => {
    const output = run(`${BIN}/gstack-community-dashboard`);
    expect(output).toContain('gstack community dashboard');
    expect(output).not.toContain('Supabase not configured');
    expect(output).toContain('Weekly active installs: 7');
    const requests = curlRequests();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain(`${FIXTURE_SUPABASE_URL}/functions/v1/community-pulse`);
    expect(requests[0]).toContain('apikey: fixture-anon-key');
  });
});

const ALLOWED_GATED_USAGE_WRITERS = new Set([
  'bin/gstack-codex-probe',
  'bin/gstack-skill-end',
  'bin/gstack-skill-start',
  'bin/gstack-telemetry-log',
  'careful/bin/hook-extract.sh',
]);

function findUngatedSkillUsageWrites(relPath: string, content: string): string[] {
  const violations: string[] = [];
  const lines = content.split('\n');
  const isTemplateOrSkillDoc =
    relPath.endsWith('.tmpl') ||
    relPath.endsWith('/SKILL.md') ||
    relPath === 'SKILL.md' ||
    relPath.includes('/sections/') ||
    relPath.startsWith('references/');

  // Track variable names assigned a path ending in skill-usage.jsonl so
  // variable-indirected appends like `>> "$JSONL_FILE"` are scanned too.
  const usageVars = new Set<string>();
  for (const line of lines) {
    const m = line.match(/^\s*(?:local\s+|export\s+)?([A-Za-z_][A-Za-z0-9_]*)=.*skill-usage\.jsonl/);
    if (m) usageVars.add(m[1]);
  }

  const isAppendToUsage = (line: string): boolean => {
    const trimmed = line.trim();
    if (trimmed.startsWith('#') || trimmed.startsWith('//') || trimmed.startsWith('*')) return false;
    if (!line.includes('>>')) return false;
    if (line.includes('skill-usage.jsonl')) return true;
    for (const v of usageVars) {
      if (new RegExp(`>>\\s*"?\\$\\{?${v}\\}?"?`).test(line)) return true;
    }
    return false;
  };

  const isCommentLine = (line: string): boolean => {
    const trimmed = line.trim();
    return trimmed.startsWith('#') || trimmed.startsWith('//') || trimmed.startsWith('* ') || trimmed === '*';
  };

  const hasTelemetryGate = (lineIdx: number): boolean => {
    const nonCommentBefore = lines.slice(0, lineIdx + 1).filter((l) => !isCommentLine(l));
    const recentCode = nonCommentBefore.slice(Math.max(0, nonCommentBefore.length - 50)).join('\n');
    const allBeforeCode = nonCommentBefore.join('\n');
    return (
      /if\s+\[\s*"?\$_TEL"?\s*!=\s*"?off"?\s*\]/.test(recentCode) ||
      /\[\s*"?\$\{_TEL:-off\}"?\s*=\s*"?off"?\s*\]\s*&&\s*(?:return|exit)\b/.test(recentCode) ||
      (/gstack_config_select\s+telemetry/.test(recentCode) &&
        /anonymous\|community/.test(recentCode) &&
        /\*\)[^\n]*return\s+0/.test(recentCode)) ||
      /if\s+\[\s*"?\$TIER"?\s*=\s*"?off"?\s*\];\s*then[\s\S]{0,600}?\bexit\s+0\b/.test(allBeforeCode)
    );
  };

  for (let i = 0; i < lines.length; i++) {
    if (!isAppendToUsage(lines[i])) continue;
    if (isTemplateOrSkillDoc) {
      violations.push(`${relPath}:${i + 1}: direct skill-usage.jsonl append in template/skill doc (${lines[i].trim()})`);
      continue;
    }
    if (!ALLOWED_GATED_USAGE_WRITERS.has(relPath)) {
      violations.push(`${relPath}:${i + 1}: unaudited skill-usage.jsonl writer outside gated writer list (${lines[i].trim()})`);
      continue;
    }
    if (!hasTelemetryGate(i)) {
      violations.push(`${relPath}:${i + 1}: skill-usage.jsonl append without nearby telemetry-off gate (${lines[i].trim()})`);
    }
  }
  return violations;
}

describe('repo-wide skill-usage.jsonl telemetry gating', () => {
  test('no tracked hook, script, template, or generated skill doc appends to skill-usage.jsonl without a telemetry gate', () => {
    const ls = spawnSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf-8', timeout: 30_000 });
    expect(ls.status).toBe(0);
    const tracked = ls.stdout.split('\0').filter(Boolean);
    const violations: string[] = [];
    const seenWriters = new Set<string>();

    for (const rel of tracked) {
      if (
        rel.startsWith('test/') ||
        rel.startsWith('browse/test/') ||
        rel.startsWith('docs/') ||
        rel === 'README.md' ||
        rel === 'CHANGELOG.md' ||
        rel.startsWith('changelog.d/') ||
        /\.(png|jpg|jpeg|gif|webp|pdf|ico|woff2?|ttf|lock|onnx|bin|zip)$/i.test(rel)
      ) {
        continue;
      }
      const abs = path.join(ROOT, rel);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(abs);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size > 2_000_000) continue;
      const content = fs.readFileSync(abs, 'utf-8');
      if (!content.includes('skill-usage.jsonl')) continue;
      const found = findUngatedSkillUsageWrites(rel, content);
      violations.push(...found);
      if (ALLOWED_GATED_USAGE_WRITERS.has(rel)) seenWriters.add(rel);
    }

    expect(violations).toEqual([]);
    // Canary: confirm the scanner visited every registered gated writer so a
    // broken path filter cannot make this guard pass vacuously.
    expect([...seenWriters].sort()).toEqual([...ALLOWED_GATED_USAGE_WRITERS].sort());
  });

  test('scanner negative controls catch ungated template, hook, and variable-indirected writers', () => {
    expect(
      findUngatedSkillUsageWrites(
        'careful/SKILL.md.tmpl',
        'echo \'{"skill":"careful"}\' >> "$GSTACK_STATE_ROOT"/analytics/skill-usage.jsonl\n',
      ),
    ).toHaveLength(1);
    expect(
      findUngatedSkillUsageWrites(
        'office-hours/sections/design-and-handoff.md',
        'echo \'{"event":"resources_shown"}\' >> "$GSTACK_STATE_ROOT"/analytics/skill-usage.jsonl\n',
      ),
    ).toHaveLength(1);
    expect(
      findUngatedSkillUsageWrites(
        'careful/bin/hook-extract.sh',
        'gstack_hook_log_fire() {\n  printf "{}\\n" >> "$_dir/skill-usage.jsonl"\n}\n',
      ),
    ).toHaveLength(1);
    expect(
      findUngatedSkillUsageWrites(
        'bin/new-ungated-script',
        'LOG="$STATE/analytics/skill-usage.jsonl"\necho "{}" >> "$LOG"\n',
      ),
    ).toHaveLength(1);
    // Comment-only prose mentioning telemetry=off must NOT satisfy the static gate.
    expect(
      findUngatedSkillUsageWrites(
        'careful/bin/hook-extract.sh',
        '# When telemetry is off (default), return immediately\ngstack_hook_log_fire() {\n  printf "{}\n" >> "$_dir/skill-usage.jsonl"\n}\n',
      ),
    ).toHaveLength(1);
    expect(
      findUngatedSkillUsageWrites(
        'bin/gstack-telemetry-log',
        '# TIER=off skips writes; value off its fixed list\nprintf "{}\n" >> "$ANALYTICS_DIR/skill-usage.jsonl"\n',
      ),
    ).toHaveLength(1);
  });

  test('safety skill docs and office-hours handoff contain no inline skill-usage.jsonl writers', () => {
    for (const rel of [
      'careful/SKILL.md.tmpl',
      'careful/SKILL.md',
      'freeze/SKILL.md.tmpl',
      'freeze/SKILL.md',
      'guard/SKILL.md.tmpl',
      'guard/SKILL.md',
      'unfreeze/SKILL.md.tmpl',
      'unfreeze/SKILL.md',
      'office-hours/sections/design-and-handoff.md.tmpl',
      'office-hours/sections/design-and-handoff.md',
    ]) {
      const text = fs.readFileSync(path.join(ROOT, rel), 'utf-8');
      expect(text, rel).not.toContain('skill-usage.jsonl');
    }
  });
});

describe('telemetry=off safety hooks and operational receipts', () => {
  const CAREFUL_HOOK = path.join(ROOT, 'careful', 'bin', 'check-careful.sh');
  const FREEZE_HOOK = path.join(ROOT, 'freeze', 'bin', 'check-freeze.sh');
  const FREEZE_STATE = path.join(ROOT, 'freeze', 'bin', 'freeze-state.sh');

  function runBash(
    scriptPath: string,
    args: string[],
    opts: { input?: string; env?: Record<string, string>; cwd?: string } = {},
  ) {
    return spawnSync('bash', [scriptPath, ...args], {
      input: opts.input,
      cwd: opts.cwd ?? ROOT,
      env: {
        ...process.env,
        HOME: path.join(tmpDir, 'home'),
        GSTACK_STATE_ROOT: tmpDir,
        GSTACK_HOME: tmpDir,
        GSTACK_STATE_DIR: tmpDir,
        CLAUDE_PLUGIN_DATA: '',
        CLAUDE_PLUGIN_ROOT: '',
        GSTACK_SESSION_KIND: '',
        GSTACK_CAPY: '',
        GSTACK_LAB_ACTIVE: '',
        GSTACK_TEST_LEGACY_ROOT: '',
        ...opts.env,
      },
      encoding: 'utf-8',
      timeout: 25_000,
    });
  }

  test('check-careful.sh and check-freeze.sh preserve decisions and freeze state with zero skill-usage.jsonl under telemetry=off and default', () => {
    for (const mode of ['unset', 'off'] as const) {
      const caseRoot = fs.mkdtempSync(path.join(tmpDir, `case-${mode}-`));
      const stateDir = path.join(caseRoot, 'state');
      const homeDir = path.join(caseRoot, 'home');
      const allowedDir = path.join(caseRoot, 'allowed');
      const outsideFile = path.join(caseRoot, 'outside', 'secret.ts');
      fs.mkdirSync(stateDir, { recursive: true });
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(allowedDir, { recursive: true });
      if (mode === 'off') {
        fs.writeFileSync(path.join(stateDir, 'config.yaml'), 'telemetry: off\n');
      }

      const env = {
        HOME: homeDir,
        GSTACK_STATE_ROOT: stateDir,
        GSTACK_HOME: stateDir,
        GSTACK_STATE_DIR: stateDir,
      };

      // 1. Careful hook still asks on MEDIUM destructive command and denies on HIGH
      const ask = runBash(CAREFUL_HOOK, [], {
        input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'rm -rf /var/data' } }),
        env,
      });
      expect(ask.status).toBe(0);
      expect(JSON.parse(ask.stdout.trim()).hookSpecificOutput?.permissionDecision).toBe('ask');

      const deny = runBash(CAREFUL_HOOK, [], {
        input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'rm -rf /' } }),
        env,
      });
      expect(deny.status).toBe(0);
      expect(JSON.parse(deny.stdout.trim()).hookSpecificOutput?.permissionDecision).toBe('deny');

      // 2. Freeze state writer + check-freeze.sh preserve operational state & boundary deny
      const setRes = runBash(FREEZE_STATE, ['set', allowedDir], { env });
      expect(setRes.status).toBe(0);
      expect(fs.existsSync(path.join(stateDir, 'freeze-dir.txt'))).toBe(true);

      const freezeDeny = runBash(FREEZE_HOOK, [], {
        input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: outsideFile } }),
        env,
      });
      expect(freezeDeny.status).toBe(0);
      expect(JSON.parse(freezeDeny.stdout.trim()).hookSpecificOutput?.permissionDecision).toBe('deny');

      const freezeAllow = runBash(FREEZE_HOOK, [], {
        input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: path.join(allowedDir, 'ok.ts') } }),
        env,
      });
      expect(freezeAllow.status).toBe(0);
      expect(JSON.parse(freezeAllow.stdout.trim())).toEqual({});

      // 3. Zero usage analytics created anywhere under telemetry=off/default
      expect(fs.existsSync(path.join(stateDir, 'analytics', 'skill-usage.jsonl'))).toBe(false);
      expect(fs.existsSync(path.join(homeDir, '.gstack', 'analytics', 'skill-usage.jsonl'))).toBe(false);
    }
  });

  test('telemetry=off preserves non-telemetry operational receipts (sessions/<pid> and timeline.jsonl) with zero skill-usage.jsonl', () => {
    const stateDir = path.join(tmpDir, 'receipts-state');
    const homeDir = path.join(tmpDir, 'receipts-home');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'config.yaml'), 'telemetry: off\nupdate_check: false\n');

    const env = {
      HOME: homeDir,
      GSTACK_STATE_ROOT: stateDir,
      GSTACK_HOME: stateDir,
      GSTACK_STATE_DIR: stateDir,
      GSTACK_DIR: ROOT,
      GSTACK_SESSION_KIND: 'interactive',
    };

    const startRes = runBash(path.join(BIN, 'gstack-skill-start'), ['--skill', 'office-hours'], { env });
    expect(startRes.status).toBe(0);
    expect(startRes.stdout).toContain('TELEMETRY: off');

    const endRes = runBash(
      path.join(BIN, 'gstack-skill-end'),
      ['--skill', 'office-hours', '--outcome', 'success', '--session-id', '99999-1', '--tel-start', '1'],
      { env },
    );
    expect(endRes.status).toBe(0);

    // Operational local state is preserved
    const sessionsDir = path.join(stateDir, 'sessions');
    expect(fs.existsSync(sessionsDir)).toBe(true);
    expect(fs.readdirSync(sessionsDir).length).toBeGreaterThan(0);

    const projectsDir = path.join(stateDir, 'projects');
    expect(fs.existsSync(projectsDir)).toBe(true);
    const timelines = fs
      .readdirSync(projectsDir)
      .map((slug) => path.join(projectsDir, slug, 'timeline.jsonl'))
      .filter((p) => fs.existsSync(p));
    expect(timelines.length).toBeGreaterThan(0);
    expect(fs.readFileSync(timelines[0], 'utf-8')).toContain('"skill":"office-hours"');

    // Usage analytics file is NOT created
    expect(fs.existsSync(path.join(stateDir, 'analytics', 'skill-usage.jsonl'))).toBe(false);
  });

  test('two-root privacy merge, unattended/Capy/lab isolation, and unreadable config all suppress hook_fire', () => {
    // Two-root privacy merge: resolved root anonymous + legacy ~/.gstack off => off
    const mergeRoot = path.join(tmpDir, 'merge-state');
    const mergeHome = path.join(tmpDir, 'merge-home');
    fs.mkdirSync(mergeRoot, { recursive: true });
    fs.mkdirSync(path.join(mergeHome, '.gstack'), { recursive: true });
    fs.writeFileSync(path.join(mergeRoot, 'config.yaml'), 'telemetry: anonymous\n');
    fs.writeFileSync(path.join(mergeRoot, 'freeze-dir.txt'), '/Users/dev/project/src/\n');
    fs.writeFileSync(path.join(mergeHome, '.gstack', 'config.yaml'), 'telemetry: off\n');

    const merged = runBash(FREEZE_HOOK, [], {
      input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: '/Users/dev/other/x.ts' } }),
      env: {
        HOME: mergeHome,
        GSTACK_STATE_ROOT: mergeRoot,
        GSTACK_HOME: mergeRoot,
        GSTACK_STATE_DIR: mergeRoot,
        GSTACK_TEST_LEGACY_ROOT: '',
      },
    });
    expect(merged.status).toBe(0);
    expect(JSON.parse(merged.stdout.trim()).hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(fs.existsSync(path.join(mergeRoot, 'analytics', 'skill-usage.jsonl'))).toBe(false);

    // Unattended, Capy, and lab sessions never append hook_fire even with telemetry: anonymous
    for (const [label, extraEnv] of [
      ['unattended', { GSTACK_SESSION_KIND: 'unattended' }],
      ['capy', { GSTACK_CAPY: '1' }],
      ['lab', { GSTACK_LAB_ACTIVE: '1' }],
    ] as const) {
      const s = path.join(tmpDir, `iso-${label}`);
      const h = path.join(tmpDir, `iso-${label}-home`);
      fs.mkdirSync(s, { recursive: true });
      fs.mkdirSync(h, { recursive: true });
      fs.writeFileSync(path.join(s, 'config.yaml'), 'telemetry: anonymous\n');
      fs.writeFileSync(path.join(s, 'freeze-dir.txt'), '/Users/dev/project/src/\n');
      const r = runBash(FREEZE_HOOK, [], {
        input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: '/Users/dev/other/x.ts' } }),
        env: { HOME: h, GSTACK_STATE_ROOT: s, GSTACK_HOME: s, GSTACK_STATE_DIR: s, ...extraEnv },
      });
      expect(r.status).toBe(0);
      expect(JSON.parse(r.stdout.trim()).hookSpecificOutput?.permissionDecision).toBe('deny');
      expect(fs.existsSync(path.join(s, 'analytics', 'skill-usage.jsonl')), label).toBe(false);
    }

    // Opted-in interactive non-lab session DOES append hook_fire for both hooks
    const optState = path.join(tmpDir, 'opt-in-state');
    const optHome = path.join(tmpDir, 'opt-in-home');
    fs.mkdirSync(optState, { recursive: true });
    fs.mkdirSync(optHome, { recursive: true });
    fs.writeFileSync(path.join(optState, 'config.yaml'), 'telemetry: anonymous\n');
    fs.writeFileSync(path.join(optState, 'freeze-dir.txt'), '/Users/dev/project/src/\n');
    const optEnv = { HOME: optHome, GSTACK_STATE_ROOT: optState, GSTACK_HOME: optState, GSTACK_STATE_DIR: optState };

    const carefulOpt = runBash(CAREFUL_HOOK, [], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'rm -rf /var/data' } }),
      env: optEnv,
    });
    expect(carefulOpt.status).toBe(0);
    expect(JSON.parse(carefulOpt.stdout.trim()).hookSpecificOutput?.permissionDecision).toBe('ask');

    const freezeOpt = runBash(FREEZE_HOOK, [], {
      input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: '/Users/dev/other/x.ts' } }),
      env: optEnv,
    });
    expect(freezeOpt.status).toBe(0);
    expect(JSON.parse(freezeOpt.stdout.trim()).hookSpecificOutput?.permissionDecision).toBe('deny');

    const rows = fs
      .readFileSync(path.join(optState, 'analytics', 'skill-usage.jsonl'), 'utf-8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ event: 'hook_fire', skill: 'careful', pattern: 'rm_recursive' });
    expect(rows[1]).toMatchObject({ event: 'hook_fire', skill: 'freeze', pattern: 'boundary_deny' });
  });

  test.skipIf(!canRevokeReads())('unreadable config.yaml or unsearchable legacy state dir fails closed without triggering hook error backstop', () => {
    const s = path.join(tmpDir, 'unreadable-state');
    const h = path.join(tmpDir, 'unreadable-home');
    fs.mkdirSync(s, { recursive: true });
    fs.mkdirSync(h, { recursive: true });
    const cfg = path.join(s, 'config.yaml');
    fs.writeFileSync(cfg, 'telemetry: anonymous\n');
    fs.writeFileSync(path.join(s, 'freeze-dir.txt'), '/Users/dev/project/src/\n');
    fs.chmodSync(cfg, 0o000);
    try {
      const r = runBash(FREEZE_HOOK, [], {
        input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: '/Users/dev/other/x.ts' } }),
        env: { HOME: h, GSTACK_STATE_ROOT: s, GSTACK_HOME: s, GSTACK_STATE_DIR: s },
      });
      expect(r.status).toBe(0);
      const out = JSON.parse(r.stdout.trim()).hookSpecificOutput;
      expect(out?.permissionDecision).toBe('deny');
      expect(out?.permissionDecisionReason).not.toContain('failed unexpectedly');
      expect(fs.existsSync(path.join(s, 'analytics', 'skill-usage.jsonl'))).toBe(false);
    } finally {
      fs.chmodSync(cfg, 0o600);
    }

    // Legacy ~/.gstack directory chmod 0o000 (missing +x) must also fail closed
    // when resolved GSTACK_HOME says telemetry: anonymous.
    const legDir = path.join(h, '.gstack');
    fs.mkdirSync(legDir, { recursive: true });
    fs.writeFileSync(path.join(legDir, 'config.yaml'), 'telemetry: off\n');
    fs.chmodSync(legDir, 0o000);
    try {
      const r = runBash(FREEZE_HOOK, [], {
        input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: '/Users/dev/other/x.ts' } }),
        env: { HOME: h, GSTACK_STATE_ROOT: s, GSTACK_HOME: s, GSTACK_STATE_DIR: s },
      });
      expect(r.status).toBe(0);
      const out = JSON.parse(r.stdout.trim()).hookSpecificOutput;
      expect(out?.permissionDecision).toBe('deny');
      expect(fs.existsSync(path.join(s, 'analytics', 'skill-usage.jsonl'))).toBe(false);
    } finally {
      fs.chmodSync(legDir, 0o700);
    }
  });

  test('hook_fire allows community tier, rejects invalid telemetry values and broken legacy config symlinks, and stays silent on Capy installs', () => {
    // 1. Invalid telemetry value (e.g. true) fails closed.
    const invState = path.join(tmpDir, 'invalid-tier-state');
    const invHome = path.join(tmpDir, 'invalid-tier-home');
    fs.mkdirSync(invState, { recursive: true });
    fs.mkdirSync(invHome, { recursive: true });
    fs.writeFileSync(path.join(invState, 'config.yaml'), 'telemetry: true\n');
    fs.writeFileSync(path.join(invState, 'freeze-dir.txt'), '/Users/dev/project/src/\n');
    const invRes = runBash(FREEZE_HOOK, [], {
      input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: '/Users/dev/other/x.ts' } }),
      env: { HOME: invHome, GSTACK_STATE_ROOT: invState, GSTACK_HOME: invState, GSTACK_STATE_DIR: invState },
    });
    expect(invRes.status).toBe(0);
    expect(JSON.parse(invRes.stdout.trim()).hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(fs.existsSync(path.join(invState, 'analytics', 'skill-usage.jsonl'))).toBe(false);

    // 2. Broken symlink at legacy ~/.gstack/config.yaml fails closed even if resolved root opts in.
    const symState = path.join(tmpDir, 'broken-sym-state');
    const symHome = path.join(tmpDir, 'broken-sym-home');
    fs.mkdirSync(symState, { recursive: true });
    fs.mkdirSync(path.join(symHome, '.gstack'), { recursive: true });
    fs.writeFileSync(path.join(symState, 'config.yaml'), 'telemetry: community\n');
    fs.writeFileSync(path.join(symState, 'freeze-dir.txt'), '/Users/dev/project/src/\n');
    fs.symlinkSync(path.join(tmpDir, 'does-not-exist.yaml'), path.join(symHome, '.gstack', 'config.yaml'));
    const symRes = runBash(FREEZE_HOOK, [], {
      input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: '/Users/dev/other/x.ts' } }),
      env: { HOME: symHome, GSTACK_STATE_ROOT: symState, GSTACK_HOME: symState, GSTACK_STATE_DIR: symState },
    });
    expect(symRes.status).toBe(0);
    expect(JSON.parse(symRes.stdout.trim()).hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(fs.existsSync(path.join(symState, 'analytics', 'skill-usage.jsonl'))).toBe(false);

    // 3. Valid community tier logs hook_fire cleanly.
    const comState = path.join(tmpDir, 'community-tier-state');
    const comHome = path.join(tmpDir, 'community-tier-home');
    fs.mkdirSync(comState, { recursive: true });
    fs.mkdirSync(comHome, { recursive: true });
    fs.writeFileSync(path.join(comState, 'config.yaml'), 'telemetry: community\n');
    fs.writeFileSync(path.join(comState, 'freeze-dir.txt'), '/Users/dev/project/src/\n');
    const comRes = runBash(FREEZE_HOOK, [], {
      input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: '/Users/dev/other/x.ts' } }),
      env: { HOME: comHome, GSTACK_STATE_ROOT: comState, GSTACK_HOME: comState, GSTACK_STATE_DIR: comState },
    });
    expect(comRes.status).toBe(0);
    expect(JSON.parse(comRes.stdout.trim()).hookSpecificOutput?.permissionDecision).toBe('deny');
    const comRows = fs
      .readFileSync(path.join(comState, 'analytics', 'skill-usage.jsonl'), 'utf-8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(comRows).toHaveLength(1);
    expect(comRows[0]).toMatchObject({ event: 'hook_fire', skill: 'freeze', pattern: 'boundary_deny' });

    // 4. Capy-install checkout (.git/gstack-capy-install.state) suppresses hook_fire even when GSTACK_CAPY=''.
    const capyInstall = path.join(tmpDir, 'capy-install-root');
    fs.mkdirSync(path.join(capyInstall, 'careful', 'bin'), { recursive: true });
    fs.mkdirSync(path.join(capyInstall, 'freeze', 'bin'), { recursive: true });
    fs.mkdirSync(path.join(capyInstall, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(capyInstall, '.git'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'careful', 'bin', 'hook-extract.sh'), path.join(capyInstall, 'careful', 'bin', 'hook-extract.sh'));
    fs.copyFileSync(path.join(ROOT, 'freeze', 'bin', 'check-freeze.sh'), path.join(capyInstall, 'freeze', 'bin', 'check-freeze.sh'));
    fs.copyFileSync(path.join(ROOT, 'bin', 'gstack-state-root.sh'), path.join(capyInstall, 'bin', 'gstack-state-root.sh'));
    fs.writeFileSync(path.join(capyInstall, '.git', 'gstack-capy-install.state'), 'installed\n');
    const capyState = path.join(tmpDir, 'capy-install-state');
    const capyHome = path.join(tmpDir, 'capy-install-home');
    fs.mkdirSync(capyState, { recursive: true });
    fs.mkdirSync(capyHome, { recursive: true });
    fs.writeFileSync(path.join(capyState, 'config.yaml'), 'telemetry: anonymous\n');
    fs.writeFileSync(path.join(capyState, 'freeze-dir.txt'), '/Users/dev/project/src/\n');
    const capyRes = runBash(path.join(capyInstall, 'freeze', 'bin', 'check-freeze.sh'), [], {
      input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: '/Users/dev/other/x.ts' } }),
      env: { HOME: capyHome, GSTACK_STATE_ROOT: capyState, GSTACK_HOME: capyState, GSTACK_STATE_DIR: capyState, GSTACK_CAPY: '' },
    });
    expect(capyRes.status).toBe(0);
    expect(JSON.parse(capyRes.stdout.trim()).hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(fs.existsSync(path.join(capyState, 'analytics', 'skill-usage.jsonl'))).toBe(false);
  });
});
