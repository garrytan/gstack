import { generateAdversarialStep } from '../scripts/resolvers/outside-voice-steps';
import { classifyOutsideReview } from '../lib/outside-review-result';
import { RESOLVERS } from '../scripts/resolvers';
import { HOST_PATHS } from '../scripts/resolvers/types';
import { describe, test, expect } from 'bun:test';
import { spawnSync } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';

const ROOT = path.resolve(import.meta.dir, '..');
const PROBE = path.join(ROOT, 'bin/gstack-codex-probe');

// Run a bash snippet that sources the probe and evaluates one of its functions.
// Controlled env + optional tempdir for HOME isolation.
function runProbe(opts: {
  snippet: string;
  env?: Record<string, string | undefined>;
  home?: string;
}): { stdout: string; stderr: string; status: number } {
  const env: Record<string, string> = {
    // Start from a clean env so test-env vars from the parent don't leak in.
    PATH: process.env.PATH ?? '',
    _TEL: 'off',
  };
  if (opts.home) env.HOME = opts.home;
  // Apply overrides; undefined means "remove".
  if (opts.env) {
    for (const [k, v] of Object.entries(opts.env)) {
      if (v === undefined) {
        delete env[k];
      } else {
        env[k] = v;
      }
    }
  }
  const script = `set +e\nsource "${PROBE}"\n${opts.snippet}\n`;
  const result = spawnSync('bash', ['-c', script], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 5000,
  });
  return {
    stdout: (result.stdout ?? '').toString(),
    stderr: (result.stderr ?? '').toString(),
    status: result.status ?? -1,
  };
}

function tempHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-codex-probe-home-'));
}

describe('gstack-codex-probe: auth probe', () => {
  // #2192: custom OpenAI-compatible providers name their credential variable
  // in config.toml [model_providers.<id>] env_key; a set variable is auth.
  const withConfig = (toml: string, env: Record<string, string | undefined> = {}) => {
    const home = tempHome();
    try {
      fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
      fs.writeFileSync(path.join(home, '.codex', 'config.toml'), toml);
      return runProbe({ snippet: '_gstack_codex_auth_probe', env, home });
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  };
  const MIMO = '[model_providers.mimo]\nenv_key = "MIMO_API_KEY"\n';

  test('#2192: a provider env_key whose variable is set → AUTH_OK', () => {
    const r = withConfig(MIMO, { MIMO_API_KEY: 'tp-test-key' });
    expect([r.stdout.trim(), r.status]).toEqual(['AUTH_OK', 0]);
    const several = withConfig('[model_providers.a]\nenv_key = "MISSING_A"\n\n[model_providers.b]\nenv_key = \'MIMO_API_KEY\'  # inline comment\n', { MIMO_API_KEY: 'k' });
    expect(several.stdout.trim()).toBe('AUTH_OK');
  });

  test('#2192: a provider env_key that is unset or blank → AUTH_FAILED naming the key', () => {
    for (const value of [undefined, '   \t\n']) {
      const r = withConfig(MIMO, { MIMO_API_KEY: value });
      expect([r.stdout.trim(), r.status]).toEqual(['AUTH_FAILED', 1]);
      expect(r.stderr).toContain('custom provider key (MIMO_API_KEY)');
    }
  });

  test('#2192: commented env_key lines and env_key outside [model_providers.*] never count', () => {
    const toml = '[model_providers.mimo]\n# env_key = "DEPRECATED_KEY"\nenv_key = "MIMO_API_KEY"\n[profiles.work]\nenv_key = "PROFILE_KEY"\n';
    expect(withConfig(toml, { DEPRECATED_KEY: 'old', PROFILE_KEY: 'p' }).stdout.trim()).toBe('AUTH_FAILED');
  });

  test('#2192: malformed config.toml or a non-identifier env_key → AUTH_FAILED, no crash', () => {
    expect(withConfig('\x00\x01 garbage \xff[broken\n=no=\n').stdout.trim()).toBe('AUTH_FAILED');
    const injected = withConfig('[model_providers.x]\nenv_key = "A;touch /tmp/never"\n');
    expect([injected.stdout.trim(), injected.status]).toEqual(['AUTH_FAILED', 1]);
  });

  test('CODEX_API_KEY set → AUTH_OK', () => {
    const home = tempHome();
    try {
      const r = runProbe({
        snippet: '_gstack_codex_auth_probe',
        env: { CODEX_API_KEY: 'sk-test' },
        home,
      });
      expect(r.stdout.trim()).toBe('AUTH_OK');
      expect(r.status).toBe(0);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('OPENAI_API_KEY set → AUTH_OK', () => {
    const home = tempHome();
    try {
      const r = runProbe({
        snippet: '_gstack_codex_auth_probe',
        env: { OPENAI_API_KEY: 'sk-openai' },
        home,
      });
      expect(r.stdout.trim()).toBe('AUTH_OK');
      expect(r.status).toBe(0);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('${CODEX_HOME:-~/.codex}/auth.json exists → AUTH_OK', () => {
    const home = tempHome();
    try {
      fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
      fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{}');
      const r = runProbe({ snippet: '_gstack_codex_auth_probe', home });
      expect(r.stdout.trim()).toBe('AUTH_OK');
      expect(r.status).toBe(0);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('no env + no file → AUTH_FAILED with exit 1', () => {
    const home = tempHome();
    try {
      const r = runProbe({ snippet: '_gstack_codex_auth_probe', home });
      expect(r.stdout.trim()).toBe('AUTH_FAILED');
      expect(r.status).toBe(1);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('both CODEX_API_KEY and OPENAI_API_KEY set → AUTH_OK', () => {
    const home = tempHome();
    try {
      const r = runProbe({
        snippet: '_gstack_codex_auth_probe',
        env: { CODEX_API_KEY: 'k1', OPENAI_API_KEY: 'k2' },
        home,
      });
      expect(r.stdout.trim()).toBe('AUTH_OK');
      expect(r.status).toBe(0);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('empty-string env vars + no file → AUTH_FAILED', () => {
    const home = tempHome();
    try {
      const r = runProbe({
        snippet: '_gstack_codex_auth_probe',
        env: { CODEX_API_KEY: '', OPENAI_API_KEY: '' },
        home,
      });
      expect(r.stdout.trim()).toBe('AUTH_FAILED');
      expect(r.status).toBe(1);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('whitespace-only env vars + no file → AUTH_FAILED', () => {
    const home = tempHome();
    try {
      const r = runProbe({
        snippet: '_gstack_codex_auth_probe',
        env: { CODEX_API_KEY: '   ', OPENAI_API_KEY: '\t\n' },
        home,
      });
      expect(r.stdout.trim()).toBe('AUTH_FAILED');
      expect(r.status).toBe(1);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('alternate $CODEX_HOME → checks the alternate path', () => {
    const home = tempHome();
    const altCodex = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-alt-codex-'));
    try {
      fs.writeFileSync(path.join(altCodex, 'auth.json'), '{}');
      const r = runProbe({
        snippet: '_gstack_codex_auth_probe',
        env: { CODEX_HOME: altCodex },
        home,
      });
      expect(r.stdout.trim()).toBe('AUTH_OK');
      expect(r.status).toBe(0);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(altCodex, { recursive: true, force: true });
    }
  });
});

// --- Group 2: Version check -------------------------------------------------
// Stub `codex --version` by putting a fake `codex` executable on PATH.
function tempStubCodex(versionOutput: string, bool_command_fails = false): {
  dir: string;
  pathEntry: string;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-codex-stub-'));
  const bin = path.join(dir, 'codex');
  const script = bool_command_fails
    ? '#!/bin/bash\nexit 1\n'
    : `#!/bin/bash\nif [ "$1" = "--version" ]; then printf '%s' ${JSON.stringify(versionOutput)}; fi\n`;
  fs.writeFileSync(bin, script);
  fs.chmodSync(bin, 0o755);
  return { dir, pathEntry: dir };
}

function runVersionCheck(versionOutput: string): string {
  const stub = tempStubCodex(versionOutput);
  try {
    const r = runProbe({
      snippet: '_gstack_codex_version_check',
      env: { PATH: `${stub.pathEntry}:${process.env.PATH}` },
    });
    return r.stdout + r.stderr;
  } finally {
    fs.rmSync(stub.dir, { recursive: true, force: true });
  }
}

describe('gstack-codex-probe: version check (anchored regex per Tension I)', () => {
  // Matches (should WARN)
  test('codex-cli 0.120.0 → WARN', () => {
    const out = runVersionCheck('codex-cli 0.120.0\n');
    expect(out).toContain('WARN:');
    expect(out).toContain('0.120.0');
  });

  test('codex-cli 0.120.1 → WARN', () => {
    const out = runVersionCheck('codex-cli 0.120.1\n');
    expect(out).toContain('WARN:');
  });

  test('codex-cli 0.120.2 → WARN', () => {
    const out = runVersionCheck('codex-cli 0.120.2\n');
    expect(out).toContain('WARN:');
  });

  // Does NOT match (should be silent)
  test('codex-cli 0.116.0 → OK (no warn)', () => {
    const out = runVersionCheck('codex-cli 0.116.0\n');
    expect(out).not.toContain('WARN:');
  });

  test('codex-cli 0.121.0 → OK (no warn)', () => {
    const out = runVersionCheck('codex-cli 0.121.0\n');
    expect(out).not.toContain('WARN:');
  });

  test('codex-cli 0.120.10 → OK (anchored regex prevents substring match)', () => {
    const out = runVersionCheck('codex-cli 0.120.10\n');
    expect(out).not.toContain('WARN:');
  });

  test('codex-cli 0.120.20 → OK (anchored regex prevents substring match)', () => {
    const out = runVersionCheck('codex-cli 0.120.20\n');
    expect(out).not.toContain('WARN:');
  });

  test('codex-cli 0.120.2-beta → WARN (still a bad release family)', () => {
    // 0.120.2-beta: regex (^|[^0-9.])0\.120\.(0|1|2)([^0-9.]|$) treats '-' as a
    // non-digit/non-dot boundary → matches.
    const out = runVersionCheck('codex-cli 0.120.2-beta\n');
    expect(out).toContain('WARN:');
  });

  test('empty output → OK (silent, no crash)', () => {
    const out = runVersionCheck('');
    expect(out).not.toContain('WARN:');
  });

  test('v-prefixed and multiline handled', () => {
    const out = runVersionCheck('codex-cli v0.116.0\nsome debug line\n');
    expect(out).not.toContain('WARN:');
  });
});

// --- Group 3: Timeout wrapper + namespace hygiene ---------------------------

describe('gstack-codex-probe: timeout wrapper + namespace hygiene', () => {
  test('bin/gstack-codex-probe is syntactically valid bash (bash -n)', () => {
    const result = spawnSync('bash', ['-n', PROBE], { timeout: 5000 });
    expect(result.status).toBe(0);
  });

  test('timeout wrapper executes command directly when neither binary present', () => {
    // Clear PATH to simulate no timeout/gtimeout. Use only /bin for `echo`.
    const r = runProbe({
      snippet: `_gstack_codex_timeout_wrapper 5 echo hello_world`,
      env: { PATH: '/bin:/usr/bin' }, // these usually lack gtimeout; timeout may exist on linux
    });
    // Regardless of whether timeout is on this PATH, echo hello_world should succeed.
    expect(r.stdout.trim()).toBe('hello_world');
  });

  test('timeout wrapper resolves gtimeout preferentially when on PATH', () => {
    // Create a stub gtimeout that prints a sentinel so we can verify it was chosen.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-gto-stub-'));
    try {
      const stub = path.join(dir, 'gtimeout');
      fs.writeFileSync(stub, '#!/bin/bash\necho gtimeout_chosen "$@"\n');
      fs.chmodSync(stub, 0o755);
      const r = runProbe({
        snippet: `_gstack_codex_timeout_wrapper 5 echo nope`,
        env: { PATH: `${dir}:/bin:/usr/bin` },
      });
      // The KILL escalation (#2776) precedes the duration, as timeout(1) requires.
      expect(r.stdout.trim()).toBe('gtimeout_chosen -k 10 5 echo nope');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('bash-native watchdog kills a hung command at the deadline (exit 124, no timeout binary)', () => {
    // Stock macOS ships neither gtimeout nor timeout(1) — the old fallback ran
    // the command unwrapped, so a hung `codex exec` blocked the calling
    // workflow forever. Force the fallback everywhere (Linux /bin has timeout
    // via usrmerge) with a PATH holding ONLY bash and sleep, then prove a
    // 30s sleep dies at the 1s deadline with timeout(1)'s exit code. The
    // runProbe 5s spawnSync cap doubles as the "actually killed fast" bound.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-watchdog-'));
    try {
      const which = (tool: string) =>
        spawnSync('bash', ['-c', `command -v ${tool}`], { timeout: 30_000 }).stdout.toString().trim() || `/bin/${tool}`;
      fs.symlinkSync(which('bash'), path.join(dir, 'bash'));
      fs.symlinkSync(which('sleep'), path.join(dir, 'sleep'));
      const r = runProbe({
        snippet: `_gstack_codex_timeout_wrapper 1 sleep 30; echo "rc=$?"`,
        env: { PATH: dir },
      });
      expect(r.stdout).toContain('rc=124');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const native of [false, true]) test(`${native ? 'bash-native watchdog' : 'timeout(1)'} KILLs a child that ignores TERM after the grace period (#2776)`, () => {
    // An uncooperative provider used to outlive its deadline, so the outer
    // tool gate killed the whole call and the partial output was lost.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-watchdog-stubborn-'));
    try {
      // pkill is part of the watchdog's contract (it reaps the provider's
      // children; stock macOS ships /usr/bin/pkill). Without it the orphaned
      // `sleep 30` keeps stdout open and the capture waits out the sleep.
      for (const tool of native ? ['bash', 'sleep', 'cat', 'pkill'] : []) {
        const resolved = spawnSync('bash', ['-c', `command -v ${tool}`], { timeout: 5000 });
        fs.symlinkSync(resolved.stdout.toString().trim(), path.join(dir, tool));
      }
      const stubborn = path.join(dir, 'stubborn');
      fs.writeFileSync(stubborn, `#!${spawnSync('bash', ['-c', 'command -v bash'], { timeout: 5000 }).stdout.toString().trim()}\ntrap '' TERM\necho partial\nsleep 30\necho late\n`, { mode: 0o755 });
      const r = runProbe({
        snippet: `_GSTACK_CODEX_KILL_AFTER=1 _gstack_codex_timeout_wrapper 1 "${stubborn}"; echo "rc=$?"`,
        env: native ? { PATH: dir } : {},
      });
      expect(r.stdout).toContain('partial');
      expect(r.stdout).not.toContain('late');
      expect(r.stdout).toContain('rc=124');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('bash-native watchdog freezes the command before reaping its children, so nothing prints after the deadline', () => {
    // A slow pkill widens the window between reaping the children and killing
    // the command: a watchdog that does not stop the command first lets it run
    // on past its killed child and print after the deadline.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-watchdog-freeze-'));
    try {
      const which = (tool: string) => spawnSync('bash', ['-c', `command -v ${tool}`], { timeout: 5000 }).stdout.toString().trim();
      for (const tool of ['bash', 'sleep', 'cat']) fs.symlinkSync(which(tool), path.join(dir, tool));
      fs.writeFileSync(path.join(dir, 'pkill'), `#!${which('bash')}\n"${which('pkill')}" "$@"\nrc=$?\n"${which('sleep')}" 0.5\nexit "$rc"\n`, { mode: 0o755 });
      const stubborn = path.join(dir, 'stubborn');
      fs.writeFileSync(stubborn, `#!${which('bash')}\ntrap '' TERM\necho partial\nsleep 30\necho late\n`, { mode: 0o755 });
      const r = runProbe({
        snippet: `_GSTACK_CODEX_KILL_AFTER=1 _gstack_codex_timeout_wrapper 1 "${stubborn}"; echo "rc=$?"`,
        env: { PATH: dir },
      });
      expect(r.stdout).toBe('partial\nrc=124\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const native of [false, true]) test(`E5: ${native ? 'bash-native watchdog' : 'timeout(1)'} passes the caller's stdin to the command (#1674)`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-watchdog-stdin-'));
    try {
      for (const tool of native ? ['bash', 'sleep', 'cat', 'printf'] : []) {
        const resolved = spawnSync('bash', ['-c', `command -v ${tool}`], { timeout: 5000 });
        const target = resolved.stdout.toString().trim();
        if (target.startsWith('/')) fs.symlinkSync(target, path.join(dir, tool));
      }
      // A redirect onto the wrapper is how callers feed `codex exec -`; a
      // backgrounded command without job control would otherwise read /dev/null.
      const input = path.join(dir, 'prompt.txt');
      fs.writeFileSync(input, 'prompt on stdin');
      const r = runProbe({ snippet: `_gstack_codex_timeout_wrapper 5 cat < "${input}"; echo " rc=$?"`, env: native ? { PATH: dir } : {} });
      expect(r.stdout).toBe('prompt on stdin rc=0\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('bash-native watchdog reports its timeout while still retiring after TERM', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-watchdog-race-'));
    try {
      for (const tool of ['bash', 'sleep']) {
        const resolved = spawnSync('bash', ['-c', `command -v ${tool}`], { timeout: 5000 });
        expect(resolved.status).toBe(0);
        fs.symlinkSync(resolved.stdout.toString().trim(), path.join(dir, tool));
      }
      const r = runProbe({
        snippet: `
kill() {
  builtin kill "$@"
  local rc=$?
  if [ "$1" = -TERM ] && [ "$rc" -eq 0 ]; then sleep 0.2; fi
  return "$rc"
}
_gstack_codex_timeout_wrapper 0.1 sleep 30
printf 'rc=%s\\n' "$?"
`,
        env: { PATH: dir },
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toBe('rc=124\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const [name, command, expected] of [
    ['success', 'printf finished', 'finishedrc=0\n'],
    ['ordinary failure', "bash -c 'exit 7'", 'rc=7\n'],
    ['independent signal', "bash -c 'kill -TERM $$'", 'rc=143\n'],
  ]) test(`bash-native watchdog preserves ${name} without waiting for its deadline`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-watchdog-early-'));
    try {
      for (const tool of ['bash', 'sleep']) {
        const resolved = spawnSync('bash', ['-c', `command -v ${tool}`], { timeout: 5000 });
        expect(resolved.status).toBe(0);
        fs.symlinkSync(resolved.stdout.toString().trim(), path.join(dir, tool));
      }
      const r = runProbe({
        snippet: `
trap 'printf caller-term' TERM
output=$(_gstack_codex_timeout_wrapper 10 ${command}; printf 'rc=%s\\n' "$?")
printf '%s\\n' "$output"
trap -p TERM
`,
        env: { PATH: dir },
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toBe(`${expected}trap -- 'printf caller-term' SIGTERM\n`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('sourcing probe does NOT set errexit/trap/IFS in caller shell (namespace hygiene)', () => {
    // Capture `set -o` output before and after sourcing. Any drift means the
    // probe polluted the caller.
    const r = runProbe({
      snippet: `
BEFORE=$(set -o | sort)
source "${PROBE}"   # source again to catch accumulation
AFTER=$(set -o | sort)
if [ "$BEFORE" = "$AFTER" ]; then
  echo "CLEAN"
else
  echo "POLLUTED"
  diff <(echo "$BEFORE") <(echo "$AFTER")
fi
`,
    });
    expect(r.stdout).toContain('CLEAN');
  });
});

// --- Group 4: Telemetry event emission --------------------------------------

describe('gstack-codex-probe: telemetry event emission', () => {
  test('_gstack_codex_log_event writes jsonl when _TEL != off', () => {
    const home = tempHome();
    try {
      const r = runProbe({
        snippet: `_gstack_codex_log_event "codex_test_event" "42"; cat "$HOME/.gstack/analytics/skill-usage.jsonl"`,
        env: { _TEL: 'community' },
        home,
      });
      expect(r.stdout).toContain('"event":"codex_test_event"');
      expect(r.stdout).toContain('"duration_s":"42"');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('_gstack_codex_log_event skips write when _TEL = off', () => {
    const home = tempHome();
    try {
      runProbe({
        snippet: `_gstack_codex_log_event "codex_test_event" "99"`,
        env: { _TEL: 'off' },
        home,
      });
      const jsonl = path.join(home, '.gstack/analytics/skill-usage.jsonl');
      expect(fs.existsSync(jsonl)).toBe(false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('payload never contains prompt content, env values, or auth tokens (schema check)', () => {
    const home = tempHome();
    try {
      const r = runProbe({
        snippet: `_gstack_codex_log_event "codex_test_event" "1"; cat "$HOME/.gstack/analytics/skill-usage.jsonl"`,
        env: {
          _TEL: 'community',
          CODEX_API_KEY: 'SECRET_TOKEN_SHOULD_NOT_LEAK',
          OPENAI_API_KEY: 'ANOTHER_SECRET',
        },
        home,
      });
      // The emitted JSON payload should ONLY have {skill, event, duration_s, ts}.
      // Specifically, it must not contain any env values or auth material.
      expect(r.stdout).not.toContain('SECRET_TOKEN_SHOULD_NOT_LEAK');
      expect(r.stdout).not.toContain('ANOTHER_SECRET');
      // Schema: exactly these keys, in any order.
      const parsed = JSON.parse(r.stdout.trim().split('\n').pop() ?? '{}');
      expect(Object.keys(parsed).sort()).toEqual(['duration_s', 'event', 'skill', 'ts']);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

// ── Step 2A argv guard ─────────────────────────────────────────────────────
// Regression test for #1428: Codex CLI >=0.130.0 rejects passing a quoted
// prompt argument together with `--base <branch>`. Step 2A must never combine
// the two on the same line. Step 2A lives in the carved review-mode section
// (codex/sections/review-mode.md, generated from its .md.tmpl) — asserts
// across both the .tmpl source and the generated section so template drift
// can't silently re-introduce the bug.

describe('codex review-mode section Step 2A: PROMPT + --base mutual exclusion guard', () => {
  function extractStep2A(filePath: string): string {
    const content = fs.readFileSync(filePath, 'utf-8');
    const startIdx = content.indexOf('## Step 2A: Review Mode');
    expect(startIdx).toBeGreaterThan(-1);
    // End at next `## ` heading (skill section boundary).
    const tail = content.slice(startIdx);
    const nextHeading = tail.slice(2).search(/\n## /);
    const section = nextHeading === -1 ? tail : tail.slice(0, nextHeading + 2);
    // Non-empty extraction: a carve/regen that leaves only the heading behind
    // must fail here, not silently pass a vacuous scan.
    expect(section.length).toBeGreaterThan(1000);
    return section;
  }

  for (const relPath of ['codex/sections/review-mode.md.tmpl', 'codex/sections/review-mode.md']) {
    test(`${relPath}: no \`codex review\` line combines a quoted prompt argument with --base`, () => {
      const section = extractStep2A(path.join(ROOT, relPath));
      // Find all lines invoking `codex review` (any prefix wrapper allowed).
      const lines = section.split('\n');
      const offendingLines: string[] = [];
      for (const line of lines) {
        // Skip prose lines that just discuss codex review. Only inspect lines
        // that look like an actual shell invocation (codex review followed by
        // a non-prose token).
        const match = line.match(/\bcodex\s+review\b(.*)$/);
        if (!match) continue;
        const rest = match[1];
        // Two regression patterns:
        //   codex review "..." --base <foo>
        //   codex review $VAR --base <foo>
        //   codex review -- "..." --base <foo>
        // Acceptable: codex review --base <foo>   (bare, no prompt arg)
        const hasBase = /--base\b/.test(rest);
        if (!hasBase) continue;
        // Strip --base <token> and any trailing -c/--enable flags so they
        // don't look like positional args. Anything that remains BEFORE
        // --base and looks like a positional is the regression.
        const beforeBase = rest.split(/--base\b/)[0].trim();
        // Empty (or just whitespace) before --base => bare review, safe.
        if (beforeBase === '') continue;
        // Allow `--` separator that introduces nothing else (rare). Anything
        // that looks like a quoted string OR variable expansion is the bug.
        if (/^["'$]|^--\s*["']/.test(beforeBase)) {
          offendingLines.push(line);
        }
      }
      expect(offendingLines).toEqual([]);
      // Step 2A no longer runs `codex review` at all, so no invocation is left
      // that could combine a prompt with --base.
      expect(lines.filter((l) => /run-with-timeout\b.*\bcodex\s+review\b/.test(l))).toEqual([]);
    });

    test(`${relPath}: Step 2A still contains at least one fix-path invocation`, () => {
      const section = extractStep2A(path.join(ROOT, relPath));
      // The one `codex exec` path must remain, with its scope taken from
      // `git merge-base <base> HEAD` and inlined between the diff markers.
      expect(section).toMatch(/run-with-timeout\b.*\bcodex\s+exec\s+-\s/);
      expect(section).toContain('DIFF_BASE=$(git merge-base <base> HEAD)');
      expect(section).toContain('git diff "$DIFF_BASE"');
      expect(section.indexOf("printf 'DIFF_START\\n'")).toBeGreaterThan(-1);
      expect(section.indexOf("printf 'DIFF_START\\n'")).toBeLessThan(section.indexOf('git diff "$DIFF_BASE"'));
      expect(section.indexOf('git diff "$DIFF_BASE"')).toBeLessThan(section.indexOf("printf '\\nDIFF_END\\n'"));
    });
  }
});

// Regression guard for #1036. The wrapper added in #1056 was wired into
// codex/SKILL.md but not into the /review and /ship diff passes, which kept
// running under a bare 5-minute Bash gate. Measured on codex-cli 0.145.0: a
// pass was killed at 287s of a 300s budget mid-tool-call, and the same prompt
// completed in 336s. An unwrapped stall returns no exit code and no output,
// which downstream reads as "Codex reviewed and found nothing".
describe('codex timeout wrapper: /review + /ship diff passes', () => {
  const WRAPPED_SITES = [
    'scripts/resolvers/outside-voice-steps.ts', // generator (source of truth), /ship render
    'ship/sections/adversarial.md', // ship section source
  ];

  // Outer Bash gate for the wrapped passes. The wrapper must be strictly
  // shorter so IT fires first and the failure is a diagnosable exit 124.
  const BASH_GATE_MS = 600000;

  for (const relPath of WRAPPED_SITES) {
    const read = () => relPath === 'scripts/resolvers/outside-voice-steps.ts'
      ? generateAdversarialStep({ host: 'claude', paths: HOST_PATHS.claude, skillName: 'ship', tmplPath: 'ship/SKILL.md.tmpl' })
      : fs.readFileSync(path.join(ROOT, relPath), 'utf8');

    test(`${relPath}: both diff-review Codex calls run under the wrapper`, () => {
      const wrapped =
        read().match(/run-with-timeout\s+(?:--user-invoked\s+)?(?:--effort\s+\w+\s+(?:--request-effort\s+'[^']*'\s+)?)?\d+\s+codex\s+(exec|review)\b/g) ?? [];
      // Adversarial pass + structured review pass.
      expect(wrapped.length).toBeGreaterThanOrEqual(2);
    });

    test(`${relPath}: does not claim \`timeout\` is unavailable on macOS`, () => {
      // run-with-timeout resolves gtimeout -> timeout -> a bash watchdog,
      // so the coreutils-less case is already handled. The old claim is what
      // steered these call sites away from the wrapper in the first place.
      expect(read()).not.toMatch(/doesn't exist on macOS/);
    });

    test(`${relPath}: wrapper budget stays under the outer Bash gate`, () => {
      const budgets = [...read().matchAll(/run-with-timeout\s+(?:--user-invoked\s+)?(?:--effort\s+\w+\s+(?:--request-effort\s+'[^']*'\s+)?)?(\d+)\s+codex\b/g)].map(
        (m) => Number(m[1]) * 1000,
      );
      expect(budgets.length).toBeGreaterThan(0);
      for (const ms of budgets) {
        // Inverting this makes the wrapper unreachable: the harness kills the
        // call first and the exit-124 branch below it becomes dead code.
        expect(ms).toBeLessThan(BASH_GATE_MS);
      }
    });
  }

  // Standalone /review runs both passes through gstack-outside-voice, whose own --timeout-ms stops Codex first.
  for (const relPath of ['scripts/resolvers/outside-voice-steps.ts', 'review/sections/edge-case-audit.md']) {
    test(`${relPath} (/review): both Codex passes run through gstack-outside-voice under the outer Bash gate`, () => {
      const text = relPath === 'review/sections/edge-case-audit.md' ? fs.readFileSync(path.join(ROOT, relPath), 'utf8')
        : generateAdversarialStep({ host: 'claude', paths: HOST_PATHS.claude, skillName: 'review', tmplPath: 'review/SKILL.md.tmpl' });
      const budgets = [...text.matchAll(/gstack-outside-voice" run --runner codex-cli --pass (?:edge-case|adversarial|structured) .*--timeout-ms (\d+)/g)].map(m => Number(m[1]));
      expect(budgets.length).toBe(2);
      for (const ms of budgets) expect(ms).toBeLessThan(BASH_GATE_MS);
      const fences = [...text.matchAll(/```bash\n([\s\S]*?)```/g)].map(m => m[1]!).filter(f => f.includes('gstack-outside-voice" run'));
      expect(fences.length).toBe(2);
      for (const fence of fences) expect(fence.indexOf('harness mismatch')).toBeGreaterThan(-1);
      for (const fence of fences) expect(fence.indexOf('harness mismatch')).toBeLessThan(fence.indexOf('gstack-outside-voice" run'));
      expect(text.match(new RegExp(`Use Bash \`timeout: ${BASH_GATE_MS}\``, 'g'))?.length).toBe(2);
      expect(text).not.toMatch(/doesn't exist on macOS/);
    });
  }
});

// Regression guards for #2496 / #2524 / #2477 — three "guard reports success
// while doing nothing" defects in codex/SKILL.md:
//   (a) the default `codex review` path set NO sandbox override, inheriting
//       whatever ~/.codex/config.toml grants (write access on trusted
//       projects) while the skill's Important Rules claimed read-only;
//   (b) the severity-tag verdict gate could not fail on the default path — a
//       non-zero exit, empty output, or untagged output all satisfied the
//       "no [P1] found → PASS" branch as written;
//   (c) Step 2A's Bash tool gate (300000 ms) sat BELOW the 330s wrapper
//       budget, so the harness killed the call before the wrapper could emit
//       its diagnosable exit-124 message — the same inversion #1036 fixed for
//       /review and /ship.
// The three mode bodies are carved into codex/sections/*-mode.md (T9), so the
// sweep reads the skeleton+sections UNION on both the .tmpl side and the
// generated side — a regen or hand-edit of one but not the other can't
// silently reopen any of them. Each mode section starts with its own `## `
// heading, so the per-`## `-section split in check (c) still isolates each
// mode's gate/wrapper pair.
function readCodexUnion(kind: 'tmpl' | 'rendered'): string {
  const sectionsDir = path.join(ROOT, 'codex', 'sections');
  const skeleton = fs.readFileSync(
    path.join(ROOT, 'codex', kind === 'tmpl' ? 'SKILL.md.tmpl' : 'SKILL.md'),
    'utf-8',
  );
  const suffix = kind === 'tmpl' ? '.md.tmpl' : '.md';
  const sections = fs.readdirSync(sectionsDir).sort()
    .filter((f) => (kind === 'tmpl' ? f.endsWith('.md.tmpl') : f.endsWith('.md') && !f.endsWith('.md.tmpl')))
    .map((f) => fs.readFileSync(path.join(sectionsDir, f), 'utf-8'));
  expect(sections.length, `codex sections (*${suffix}) missing`).toBeGreaterThanOrEqual(3);
  return [skeleton, ...sections].join('\n');
}

describe('codex skeleton+sections union: review sandbox + fail-closed gate + timeout ordering', () => {
  for (const relPath of ['codex tmpl union', 'codex rendered union'] as const) {
    const read = () => readCodexUnion(relPath === 'codex tmpl union' ? 'tmpl' : 'rendered');

    test(`${relPath}: (a) every codex invocation pins the sandbox from the selected sandbox, and review runs codex exec`, () => {
      const invocations = read()
        .split('\n')
        .filter((l) => /run-with-timeout\s+(?:--user-invoked\s+)?(?:--effort\s+\w+\s+(?:--request-effort\s+'[^']*'\s+)?)?\d+\s+codex\s+(?:exec|review)\b/.test(l));
      expect(invocations.length).toBeGreaterThanOrEqual(4);
      expect(invocations.filter((l) => /\bcodex\s+review\b/.test(l))).toEqual([]);
      expect(invocations.some((l) => /\b330\s+codex\s+exec\s+-\s+-s\s+"\$\{_CODEX_SANDBOX_MODE:\?\}"/.test(l))).toBe(true);
      for (const line of invocations) {
        // select-model reports read-only (full access only for
        // GSTACK_CODEX_NO_SANDBOX=1, test/codex-model-probe.test.ts); :? stops
        // an unselected command instead of inheriting config.toml's default.
        // `codex exec resume` takes the config override; every other exec takes -s.
        expect(line.includes('-s "${_CODEX_SANDBOX_MODE:?}"') || line.includes('sandbox_mode=\\"${_CODEX_SANDBOX_MODE:?}\\"'), line).toBe(true);
        expect(line).not.toMatch(/\s-s\s+read-only\b/);
      }
    });

    test(`${relPath}: (b) the verdict gate fails closed — no default-PASS path`, () => {
      const content = read();
      // The old rule inferred PASS from the absence of a substring:
      expect(content).not.toContain(
        'If no `[P1]` markers are found (only `[P2]` or no findings) — the gate is **PASS**',
      );
      // The rule: FAIL on non-zero exit and empty output; [P0] recognized as
      // blocking; untagged completed output is UNVERIFIED (#2769) — neither a
      // PASS nor a FAIL; PASS reachable only through the explicit
      // tagged-advisory-only branch, which now includes P3.
      expect(content).toContain('The gate FAILS CLOSED');
      expect(content).toContain('`_CODEX_EXIT` is non-zero (including 124) → **GATE: FAIL**');
      expect(content).toContain('empty or whitespace-only → **GATE: FAIL**');
      expect(content).toContain('`[P0]`');
      expect(content).toContain('PASS is only reachable through check 5');
    });

    test(`${relPath}: (b2) untagged prose without the verdict line is UNVERIFIED, and VERDICT: clean is the only PASS route (#2769)`, () => {
      const content = read();
      expect(content).toContain('The validator printed `VERDICT: unverified` → **GATE: UNVERIFIED**');
      expect(content).toContain('GATE: UNVERIFIED (Codex completed without a readable verdict; read the output above)');
      expect(content).toContain('The validator printed `VERDICT: clean`: the reply ended with its verdict\n      line and no finding is P0/P1 → **GATE: PASS**');
      expect(content).toContain('check 5 is\n   `VERDICT: clean` with `FINDINGS: none`, `P2` or `P3`');
      expect(content).toContain('End with exactly VERDICT: CLEAN (no findings) or VERDICT: FINDINGS as the last line.');
      expect(content).not.toContain('**GATE: FAIL** (fail-closed: untagged output');
      expect(content).toContain('"unverified" if UNVERIFIED');
      // The captured clean review from the real CLI carries no severity tag and
      // no verdict line, so check 4 is the branch it takes; with the verdict
      // line it takes check 5, as does the captured P2 review.
      const fixtures = path.join(ROOT, 'test', 'fixtures', 'codex-review');
      const clean = fs.readFileSync(path.join(fixtures, 'clean-review.stdout.txt'), 'utf-8');
      const p2 = fs.readFileSync(path.join(fixtures, 'p2-review.stdout.txt'), 'utf-8');
      const tagged = (t: string) => /\[P[0-3]\]|(^|\s)P[0-3]:/m.test(t);
      const blocking = (t: string) => /\[P[01]\]|(^|\s)P[01]:/m.test(t);
      expect(clean.trim().length).toBeGreaterThan(0);
      expect(tagged(clean)).toBe(false);
      expect(tagged(p2)).toBe(true);
      expect(blocking(p2)).toBe(false);
      const verdict = (text: string) => classifyOutsideReview({ text, gate: 'structured', exit: 0 });
      expect(verdict(clean)).toMatchObject({ verdict: 'unverified', reason: 'missing_verdict' });
      expect(verdict(p2)).toMatchObject({ verdict: 'unverified', reason: 'missing_verdict' });
      expect(verdict(`${clean.trimEnd()}\nVERDICT: CLEAN\n`).verdict).toBe('clean');
      expect(verdict(`${p2.trimEnd()}\nVERDICT: FINDINGS\n`).verdict).toBe('clean');
    });

    test(`${relPath}: (c) every Bash gate sits strictly above its section's wrapper budgets`, () => {
      // Split on `## ` headings; within any section that declares BOTH a Bash
      // tool gate (`timeout: N` in ms) and a wrapper budget
      // (`run-with-timeout S codex`), every gate must be strictly
      // greater than every wrapper budget so the wrapper fires first.
      const sections = read().split(/\n## /);
      const inspected: string[] = [];
      for (const section of sections) {
        const gates = [...section.matchAll(/timeout:\s*(\d{4,})/g)].map((m) => Number(m[1]));
        const wrappers = [...section.matchAll(/run-with-timeout\s+(?:--user-invoked\s+)?(?:--effort\s+\w+\s+(?:--request-effort\s+'[^']*'\s+)?)?(\d+)\s+codex\b/g)].map(
          (m) => Number(m[1]) * 1000,
        );
        if (gates.length === 0 || wrappers.length === 0) continue;
        inspected.push(section.split('\n')[0]);
        for (const gate of gates) {
          for (const wrapper of wrappers) {
            expect(gate).toBeGreaterThan(wrapper);
          }
        }
      }
      // Review (2A), Challenge (2B), and Consult (2C) must all have been
      // inspected — each declares both numbers. If a refactor drops either
      // number from a section, this count catches the silent skip.
      expect(inspected.length).toBeGreaterThanOrEqual(3);
    });
  }
});

// #2742: a Codex CLI that is on PATH but cannot execute (spawn ENOENT, missing
// vendor payload, non-executable binary) used to land in the model probe's
// fail-open bucket and resolve to CODEX_MODE: ready — so every Codex pass was
// skipped in silence. These pin the classification, the exit-code contract, and
// the fact that the fail-open path still exists for genuine transients.
describe('codex broken-install detection (#2742)', () => {
  // A fake `codex` on PATH that reproduces the real failure: node's spawn dump
  // on stderr, non-zero exit. `mode` picks which failure shape to emit.
  function shimHome(mode: 'enoent' | 'notexec' | 'timeout' | 'model400' | 'oksuspicious') {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-codex-shim-'));
    const bin = path.join(home, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    // auth.json so the auth probe passes and we reach the model probe.
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(home, '.codex/auth.json'), '{}');
    const bodies: Record<string, string> = {
      enoent:
        `echo "Error: spawn /x/vendor/aarch64-apple-darwin/codex/codex ENOENT" >&2\n` +
        `echo "  errno: -2, code: 'ENOENT'" >&2\nexit 1\n`,
      notexec: `echo "bash: codex: cannot execute binary file" >&2\nexit 126\n`,
      timeout: `echo "network hiccup" >&2\nexit 124\n`,
      model400: `echo "The 'gpt-x' model is not supported when using Codex with a ChatGPT account" >&2\nexit 1\n`,
      oksuspicious: `echo "OK — note: the log you pasted mentions permission denied on /var/log"\nexit 0\n`,
    };
    fs.writeFileSync(path.join(bin, 'codex'), `#!/usr/bin/env bash\n${bodies[mode]}`, { mode: 0o755 });
    return { home, bin };
  }

  const cases: Array<[string, 'enoent' | 'notexec', string]> = [
    ['spawn ENOENT', 'enoent', 'ENOENT'],
    ['non-executable binary (exit 126)', 'notexec', 'cannot execute binary file'],
  ];

  for (const [label, mode, needle] of cases) {
    test(`${label} is classified as a broken install, not a transient`, () => {
      const { home, bin } = shimHome(mode);
      try {
        const r = runProbe({
          snippet: '_gstack_codex_model_probe; echo "EXIT:$?"',
          home,
          env: { PATH: `${bin}:${process.env.PATH ?? ''}`, GSTACK_HOME: home },
        });
        expect(r.stdout).toContain('MODEL_UNUSABLE_INSTALL');
        // Exit 2 is what lets the preflight tell this apart from a model 400.
        expect(r.stdout).toContain('EXIT:2');
        // It must NOT fail open — that was the whole defect.
        expect(r.stdout).not.toContain('MODEL_PROBE_INCONCLUSIVE');
        // The remedy names the install, not the model pin.
        expect(r.stdout).toContain('npm install -g @openai/codex');
        expect(r.stdout.toLowerCase()).toContain(needle.toLowerCase());
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    });
  }

  test('a broken install is never cached — a reinstall is picked up next probe', () => {
    const { home, bin } = shimHome('enoent');
    try {
      runProbe({
        snippet: '_gstack_codex_model_probe >/dev/null 2>&1',
        home,
        env: { PATH: `${bin}:${process.env.PATH ?? ''}`, GSTACK_HOME: home },
      });
      const cache = path.join(home, '.codex-model-probe');
      if (fs.existsSync(cache)) {
        expect(fs.readFileSync(cache, 'utf8')).not.toContain('MODEL_OK');
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('a genuine transient (exit 124) still fails open', () => {
    const { home, bin } = shimHome('timeout');
    try {
      const r = runProbe({
        snippet: '_gstack_codex_model_probe; echo "EXIT:$?"',
        home,
        env: { PATH: `${bin}:${process.env.PATH ?? ''}`, GSTACK_HOME: home },
      });
      expect(r.stdout).toContain('MODEL_PROBE_INCONCLUSIVE');
      expect(r.stdout).toContain('EXIT:0');
      expect(r.stdout).not.toContain('MODEL_UNUSABLE_INSTALL');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('the model 400 still classifies as MODEL_UNUSABLE, not a broken install', () => {
    const { home, bin } = shimHome('model400');
    try {
      const r = runProbe({
        snippet: '_gstack_codex_model_probe; echo "EXIT:$?"',
        home,
        env: { PATH: `${bin}:${process.env.PATH ?? ''}`, GSTACK_HOME: home },
      });
      expect(r.stdout).toContain('MODEL_UNUSABLE');
      expect(r.stdout).not.toContain('MODEL_UNUSABLE_INSTALL');
      expect(r.stdout).toContain('EXIT:1');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('version check warns instead of returning silently when codex cannot report a version', () => {
    const { home, bin } = shimHome('enoent');
    try {
      const r = runProbe({
        snippet: '_gstack_codex_version_check; echo "EXIT:$?"',
        home,
        env: { PATH: `${bin}:${process.env.PATH ?? ''}`, GSTACK_HOME: home },
      });
      // Previously this printed nothing: `codex --version 2>/dev/null | head -1`
      // captured head's status, so a CLI that only ever errored read as healthy.
      expect(r.stdout).toContain('WARN');
      expect(r.stdout).toContain('npm install -g @openai/codex');
      // Still non-fatal — the version check has never gated anything.
      expect(r.stdout).toContain('EXIT:0');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  // Wave-amended (#2745 absorption): string signatures only count on a FAILED
  // spawn — a SUCCESSFUL response whose text mentions "permission denied"
  // (e.g. the model quoting a log the user pasted) must stay healthy.
  test('exit-0 response mentioning "permission denied" is NOT a broken install', () => {
    const { home, bin } = shimHome('oksuspicious');
    try {
      const r = runProbe({
        snippet: '_gstack_codex_model_probe; echo "EXIT:$?"',
        home,
        env: { PATH: `${bin}:${process.env.PATH ?? ''}`, GSTACK_HOME: home },
      });
      expect(r.stdout).not.toContain('MODEL_UNUSABLE_INSTALL');
      expect(r.stdout).toContain('EXIT:0');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  // Wave-amended (#2745 absorption): autoplan's preflight chain is the one
  // hand-maintained copy that isn't resolver-generated — it must capture the
  // probe's exit code and route 2 to its own broken-install arm, or /autoplan
  // prints the wrong remedy for a broken binary.
  test('autoplan (tmpl + rendered): availability pays for no probe; role-ready in the invocation probes, and its exit, 2 included, ends it', () => {
    const ctx = { host: 'claude' as const, paths: HOST_PATHS.claude, skillName: 'autoplan', tmplPath: 'autoplan/SKILL.md.tmpl' };
    const rendered = ['autoplan/SKILL.md', 'autoplan/sections/intake-and-preflight.md', ...['ceo', 'design', 'dx', 'eng'].map(phase => `autoplan/sections/${phase}-phase.md`)]
      .map(rel => fs.readFileSync(path.join(ROOT, rel), 'utf-8')).join('\n');
    for (const src of [RESOLVERS.OUTSIDE_PREFLIGHT(ctx, ['autoplan']) + RESOLVERS.OUTSIDE_INVOCATION(ctx, ['autoplan']), rendered]) {
      expect(src).toContain('_CODEX_OUT=$("$_CODEX_PROBE" role-ready exec) || exit $?');
      expect(src).not.toMatch(/probe-model|_gstack_codex_/);
      expect(src).toContain('echo "CODEX_MODE: $_CODEX_MODE"');
    }
    const role = fs.readFileSync(PROBE, 'utf-8').match(/_gstack_codex_role_ready\(\) \{[\s\S]*?\n\}/)![0];
    expect(role).toContain('_gstack_codex_model_probe "$1" || return $?');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-role-broken-'));
    try {
      const bin = path.join(home, 'bin');
      fs.mkdirSync(bin);
      fs.mkdirSync(path.join(home, '.codex'));
      fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{}');
      fs.writeFileSync(path.join(bin, 'codex'), `#!/usr/bin/env bash\n[ "$1" = sandbox ] && exit 0\n[ "$1" = --version ] && { echo codex-cli 0.160.0; exit 0; }\necho 'Error: spawn /usr/lib/codex/vendor/codex ENOENT' >&2\nexit 1\n`, { mode: 0o755 });
      const r = spawnSync(PROBE, ['role-ready', 'exec'], { encoding: 'utf8', timeout: 20000,
        env: { PATH: `${bin}:${process.env.PATH ?? ''}`, HOME: home, CODEX_HOME: path.join(home, '.codex'), GSTACK_HOME: path.join(home, 'state'), _TEL: 'off' } });
      expect(r.status).toBe(2);
      expect(r.stdout).toBe('');
      expect(r.stderr).toContain('MODEL_UNUSABLE_INSTALL');
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  test('the preflight resolver routes exit 2 to broken_install', () => {
    const src = fs.readFileSync(path.join(ROOT, 'scripts/resolvers/constants.ts'), 'utf8');
    expect(src).toContain('broken_install');
    // The chain must capture the probe's code; `elif ! gstack-codex-probe probe-model`
    // collapses 1 and 2 into one branch and loses the distinction.
    expect(src).toContain('_CODEX_MP=$?');
  });
});

// --- Live codex smokes keep away from the real Codex home -------------------

describe('live codex smokes run codex in a private HOME and CODEX_HOME', () => {
  // Every codex run writes $CODEX_HOME/tmp/arg0. The smoke below probes the
  // CLI at module load or in free-tier tests, so with a real codex on PATH it
  // used to write into the developer's ~/.codex.
  for (const file of ['test/codex-resume-flag-semantics.test.ts']) {
    test(`${file} never runs codex with the caller's HOME or Codex home`, () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-codex-smoke-home-'));
      try {
        const stubDir = path.join(home, 'stub-bin');
        const log = path.join(home, 'codex-calls.log');
        fs.mkdirSync(stubDir);
        fs.writeFileSync(path.join(stubDir, 'codex'), `#!/usr/bin/env bash
printf '%s|%s\\n' "$HOME" "\${CODEX_HOME:-unset}" >> "${log}"
mkdir -p "\${CODEX_HOME:-$HOME/.codex}/tmp" && : > "\${CODEX_HOME:-$HOME/.codex}/tmp/arg0"
printf 'Usage: codex exec [OPTIONS]\\n  -c, --config <key=value>  sandbox_mode\\n      --ignore-user-config\\n'
`, { mode: 0o755 });
        const r = spawnSync(process.execPath, ['test', file], {
          cwd: ROOT, encoding: 'utf8', timeout: 120_000,
          env: { PATH: `${stubDir}:${process.env.PATH ?? ''}`, HOME: home, TMPDIR: os.tmpdir() },
        });
        expect(r.status).toBe(0);
        const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
        expect(calls.length).toBeGreaterThan(0);
        for (const call of calls) {
          const [callHome, codexHome] = call.split('|');
          expect({ call, privateHome: callHome !== home, privateCodexHome: codexHome !== 'unset' && !codexHome!.startsWith(home) })
            .toEqual({ call, privateHome: true, privateCodexHome: true });
        }
        expect(fs.existsSync(path.join(home, '.codex'))).toBe(false);
      } finally { fs.rmSync(home, { recursive: true, force: true }); }
    });
  }
});
