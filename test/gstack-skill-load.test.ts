/**
 * Load-time injection (GST-3157): Claude Code runs a skill's `!\`cmd\`` lines
 * when the skill loads, and an injected command that exits non-zero or is not
 * allowed aborts the whole load. bin/gstack-skill-load must therefore always
 * exit 0 with one line on failure, and every Claude render that injects it
 * must grant it in allowed-tools (a bare Bash grant does not cover plan mode).
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { generatePreamble } from '../scripts/resolvers/preamble';
import { generateSkillPreamble } from '../scripts/resolvers/preamble-hoist';
import { addLoadGrant } from '../scripts/resolvers/load-injection';
import { HOST_PATHS, type TemplateContext } from '../scripts/resolvers/types';

const ROOT = path.resolve(import.meta.dir, '..');
const LOADER = path.join(ROOT, 'bin', 'gstack-skill-load');
const INJECTED = /(?:^|\s)!`/;

function fakeBin(start: string | null): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-skill-load-'));
  fs.copyFileSync(LOADER, path.join(dir, 'gstack-skill-load'));
  fs.copyFileSync(path.join(ROOT, 'bin', 'gstack-harness-pid.sh'), path.join(dir, 'gstack-harness-pid.sh'));
  fs.chmodSync(path.join(dir, 'gstack-skill-load'), 0o755);
  if (start !== null) {
    fs.writeFileSync(path.join(dir, 'gstack-skill-start'), `#!/usr/bin/env bash\n${start}\n`);
    fs.chmodSync(path.join(dir, 'gstack-skill-start'), 0o755);
  }
  return dir;
}

const SESSION_ENV_KEYS = [
  'GSTACK_SESSION_ID',
  'CLAUDE_SESSION_ID',
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_SESSION_ID',
  'CODEX_THREAD_ID',
  'GSTACK_PREAMBLE_NO_DEDUP',
] as const;

function load(dir: string, args: string[], env: Record<string, string> = {}) {
  const cleanEnv: Record<string, string | undefined> = { ...process.env };
  for (const k of SESSION_ENV_KEYS) delete cleanEnv[k];
  const r = spawnSync('bash', [path.join(dir, 'gstack-skill-load'), ...args], { encoding: 'utf-8', timeout: 20_000, env: { ...cleanEnv, ...env } });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe.skipIf(process.platform === 'win32')('bin/gstack-skill-load', () => {
  test('start passes the start output through, with the harness pid', () => {
    const dir = fakeBin('echo "SKILL_START_PROTO: 1"; echo "ARGS: $*"');
    try {
      const r = load(dir, ['start', '--skill', 'autoplan', '--model', 'claude']);
      expect(r.status).toBe(0);
      expect(r.stdout).toStartWith('SKILL_START_PROTO: 1\n');
      expect(r.stdout).toMatch(/^ARGS: --skill autoplan --model claude --parent-pid [0-9]+$/m);
      expect(r.stderr).toBe('');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  for (const [label, start, line] of [
    ['a failing start', 'echo partial; echo oops >&2; exit 4', 'SKILL_START: failed at load (exit 4); run the start command below yourself with Bash, then continue.'],
    ['a missing start', null, 'SKILL_START: failed at load (exit 127); run the start command below yourself with Bash, then continue.'],
  ] as const) {
    test(`${label} becomes one line and exit 0`, () => {
      const dir = fakeBin(start);
      try {
        const r = load(dir, ['start', '--skill', 'x']);
        expect(r.status).toBe(0);
        expect(r.stdout).toBe(`${line}\n`);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
  }

  test('a hung start is stopped at the timeout with everything it started', () => {
    const marker = `gstack-skill-load-test-${process.pid}`;
    const dir = fakeBin(`sleep 47 & bash -c 'exec -a ${marker} sleep 48'; echo never`);
    try {
      const t0 = Date.now();
      const r = load(dir, ['start', '--skill', 'x'], { GSTACK_SKILL_LOAD_TIMEOUT: '1' });
      expect(Date.now() - t0).toBeLessThan(8_000);
      expect(r.status).toBe(0);
      expect(r.stdout).toBe('SKILL_START: timed out after 1s at load; run the start command below yourself with Bash, then continue.\n');
      const ps = spawnSync('ps', ['-eo', 'args'], { encoding: 'utf-8', timeout: 5_000 });
      expect(ps.stdout).not.toContain(marker);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('a leading-zero timeout is read as decimal', () => {
    const dir = fakeBin('sleep 30; echo never');
    try {
      const r = load(dir, ['start', '--skill', 'x'], { GSTACK_SKILL_LOAD_TIMEOUT: '08' });
      expect(r.stdout).toBe('SKILL_START: timed out after 8s at load; run the start command below yourself with Bash, then continue.\n');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);

  test('a timeout keeps what the start already printed', () => {
    const dir = fakeBin('echo "JUST_UPGRADED 1.0 2.0"; printf partial; sleep 30');
    try {
      const r = load(dir, ['start', '--skill', 'x'], { GSTACK_SKILL_LOAD_TIMEOUT: '1' });
      expect(r.status).toBe(0);
      expect(r.stdout).toBe('JUST_UPGRADED 1.0 2.0\npartial\nSKILL_START: timed out after 1s at load; run the start command below yourself with Bash, then continue.\n');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('preamble prints a shared preamble from any root, including a render dir outside the install root', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-skill-load-root-'));
    const render = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-skill-load-render-'));
    try {
      fs.mkdirSync(path.join(root, 'bin'));
      fs.copyFileSync(LOADER, path.join(root, 'bin', 'gstack-skill-load'));
      const bin = path.join(root, 'bin');
      const body = '<!-- AUTO-GENERATED from scripts/resolvers/preamble-hoist.ts — do not edit directly -->\n<!-- Regenerate: bun run gen:skill-docs -->\n# gstack shared preamble d8804c5ab6bf\n\nbody\n';
      for (const dir of [path.join(root, 'ship', 'sections'), path.join(render, 'ship', 'sections')]) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'preamble.md'), body);
        expect(load(bin, ['preamble', path.join(dir, 'preamble.md')]), dir).toEqual({ status: 0, stdout: body, stderr: '' });
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(render, { recursive: true, force: true });
    }
  });

  test('preamble refuses a file without a well-formed shared preamble header, with one line', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-skill-load-root-'));
    try {
      fs.mkdirSync(path.join(root, 'bin'));
      fs.copyFileSync(LOADER, path.join(root, 'bin', 'gstack-skill-load'));
      const bin = path.join(root, 'bin');
      const sections = path.join(root, 'ship', 'sections');
      fs.mkdirSync(sections, { recursive: true });
      const cases: Array<[string, string]> = [
        ['missing header', 'TOKEN\n# gstack shared preamble d8804c5ab6bf\n'],
        ['missing header after comments', '<!-- generated -->\nTOKEN\n'],
        ['malformed id', '# gstack shared preamble TOKEN\n'],
        ['short id', '# gstack shared preamble d8804c\nTOKEN\n'],
        ['trailing text', '# gstack shared preamble d8804c5ab6bf TOKEN\n'],
        ['wrong heading', '## gstack shared preamble d8804c5ab6bf\nTOKEN\n'],
        ['empty file', ''],
      ];
      for (const [label, text] of cases) {
        const file = path.join(sections, 'preamble.md');
        fs.writeFileSync(file, text);
        const r = load(bin, ['preamble', file]);
        expect(r.status, label).toBe(0);
        expect(r.stdout, label).not.toContain('TOKEN');
        expect(r.stdout.trim().split('\n'), label).toHaveLength(1);
        expect(r.stdout, label).toStartWith('SHARED_PREAMBLE: not loaded (');
      }
      const secret = path.join(root, 'secret.txt');
      fs.writeFileSync(secret, 'TOKEN');
      for (const target of [secret, path.join(sections, 'nope.md')]) {
        const r = load(bin, ['preamble', target]);
        expect(r.stdout, target).not.toContain('TOKEN');
        expect(r.stdout, target).toStartWith('SHARED_PREAMBLE: not loaded (');
      }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('preamble deduplicates identical content hash within the same session and invalidates across sessions, hash changes, missing IDs, and --force/env opt-outs', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-skill-load-dedup-'));
    const stateRoot = path.join(root, 'state');
    try {
      const bin = path.join(root, 'bin');
      fs.mkdirSync(bin, { recursive: true });
      fs.copyFileSync(LOADER, path.join(bin, 'gstack-skill-load'));
      fs.copyFileSync(path.join(ROOT, 'bin', 'gstack-state-root.sh'), path.join(bin, 'gstack-state-root.sh'));
      fs.chmodSync(path.join(bin, 'gstack-skill-load'), 0o755);

      const p1 = path.join(root, 'review', 'sections', 'preamble.md');
      const p2 = path.join(root, 'ship', 'sections', 'preamble.md');
      fs.mkdirSync(path.dirname(p1), { recursive: true });
      fs.mkdirSync(path.dirname(p2), { recursive: true });
      const bodyV1 = '<!-- AUTO-GENERATED -->\n# gstack shared preamble 61e2cb24e415\n\n## Ground Rules\n- v1\n';
      const bodyV2 = '<!-- AUTO-GENERATED -->\n# gstack shared preamble 99aabbccddee\n\n## Ground Rules\n- v2\n';
      fs.writeFileSync(p1, bodyV1);
      fs.writeFileSync(p2, bodyV1);
      const shortV1 = createHash('sha256').update(bodyV1).digest('hex').slice(0, 12);
      const shortV2 = createHash('sha256').update(bodyV2).digest('hex').slice(0, 12);

      const baseEnv = { GSTACK_STATE_ROOT: stateRoot };

      // (a) First call in a session emits the full preamble
      const first = load(bin, ['preamble', p1], { ...baseEnv, CLAUDE_SESSION_ID: 'sess-alpha' });
      expect(first).toEqual({ status: 0, stdout: bodyV1, stderr: '' });

      // (b) Second call in the SAME session with identical hash (even at a different skill path) emits the 1-line compact note naming the file for recovery after compaction or inside subagents
      const second = load(bin, ['preamble', p2], { ...baseEnv, CLAUDE_SESSION_ID: 'sess-alpha' });
      expect(second).toEqual({
        status: 0,
        stdout: `<!-- preamble already loaded in this session (${shortV1}); if not in your context, Read ${p2} -->\n`,
        stderr: '',
      });

      // Marker lives privately under state root outside sessions/ (0600) so active-session scanners never count or reap it
      const cacheDir = path.join(stateRoot, 'preamble-seen');
      const markers = fs.readdirSync(cacheDir).filter(f => f.endsWith('.sha256'));
      expect(markers).toHaveLength(1);
      expect(fs.statSync(path.join(cacheDir, markers[0]!)).mode & 0o777).toBe(0o600);
      expect(fs.existsSync(path.join(stateRoot, 'sessions'))).toBe(false);

      // (c1) A DIFFERENT session ID emits the full preamble (also verify CODEX_SESSION_ID and GSTACK_SESSION_ID)
      expect(load(bin, ['preamble', p1], { ...baseEnv, CLAUDE_SESSION_ID: 'sess-beta' }))
        .toEqual({ status: 0, stdout: bodyV1, stderr: '' });
      expect(load(bin, ['preamble', p1], { ...baseEnv, CODEX_SESSION_ID: 'sess-alpha' }))
        .toEqual({ status: 0, stdout: bodyV1, stderr: '' });
      expect(load(bin, ['preamble', p1], { ...baseEnv, CODEX_SESSION_ID: 'sess-alpha' }))
        .toEqual({ status: 0, stdout: `<!-- preamble already loaded in this session (${shortV1}); if not in your context, Read ${p1} -->\n`, stderr: '' });
      expect(load(bin, ['preamble', p1], { ...baseEnv, GSTACK_SESSION_ID: 'g-sess-1' }))
        .toEqual({ status: 0, stdout: bodyV1, stderr: '' });
      expect(load(bin, ['preamble', p1], { ...baseEnv, GSTACK_SESSION_ID: 'g-sess-1' }))
        .toEqual({ status: 0, stdout: `<!-- preamble already loaded in this session (${shortV1}); if not in your context, Read ${p1} -->\n`, stderr: '' });

      // (c2) Missing or whitespace-only session ID NEVER suppresses across repeated calls
      expect(load(bin, ['preamble', p1], baseEnv)).toEqual({ status: 0, stdout: bodyV1, stderr: '' });
      expect(load(bin, ['preamble', p1], baseEnv)).toEqual({ status: 0, stdout: bodyV1, stderr: '' });
      expect(load(bin, ['preamble', p1], { ...baseEnv, CLAUDE_SESSION_ID: '   ' })).toEqual({ status: 0, stdout: bodyV1, stderr: '' });

      // (c3) Changed file hash in the SAME session emits the full new preamble, then dedups against the new hash
      fs.writeFileSync(p1, bodyV2);
      expect(load(bin, ['preamble', p1], { ...baseEnv, CLAUDE_SESSION_ID: 'sess-alpha' }))
        .toEqual({ status: 0, stdout: bodyV2, stderr: '' });
      expect(load(bin, ['preamble', p1], { ...baseEnv, CLAUDE_SESSION_ID: 'sess-alpha' }))
        .toEqual({ status: 0, stdout: `<!-- preamble already loaded in this session (${shortV2}); if not in your context, Read ${p1} -->\n`, stderr: '' });

      // (d) Escape hatches (--force before/after file, and GSTACK_PREAMBLE_NO_DEDUP=1) emit full preamble
      expect(load(bin, ['preamble', '--force', p1], { ...baseEnv, CLAUDE_SESSION_ID: 'sess-alpha' }))
        .toEqual({ status: 0, stdout: bodyV2, stderr: '' });
      expect(load(bin, ['preamble', p1, '--force'], { ...baseEnv, CLAUDE_SESSION_ID: 'sess-alpha' }))
        .toEqual({ status: 0, stdout: bodyV2, stderr: '' });
      expect(load(bin, ['preamble', p1], { ...baseEnv, CLAUDE_SESSION_ID: 'sess-alpha', GSTACK_PREAMBLE_NO_DEDUP: '1' }))
        .toEqual({ status: 0, stdout: bodyV2, stderr: '' });

      // (e) Invalid file still returns not-loaded even inside an active session
      const bad = path.join(root, 'not-a-preamble.md');
      fs.writeFileSync(bad, 'SECRET_DATA\n');
      const invalid = load(bin, ['preamble', bad], { ...baseEnv, CLAUDE_SESSION_ID: 'sess-alpha' });
      expect(invalid.status).toBe(0);
      expect(invalid.stdout).toStartWith('SHARED_PREAMBLE: not loaded (');
      expect(invalid.stdout).not.toContain('SECRET_DATA');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('preamble preserves multiple distinct tier hashes per session (A -> B -> A dedups 2nd A) and caps marker at 64 valid hashes', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-skill-load-multi-'));
    const stateRoot = path.join(root, 'state');
    try {
      const bin = path.join(root, 'bin');
      fs.mkdirSync(bin, { recursive: true });
      fs.copyFileSync(LOADER, path.join(bin, 'gstack-skill-load'));
      fs.copyFileSync(path.join(ROOT, 'bin', 'gstack-state-root.sh'), path.join(bin, 'gstack-state-root.sh'));
      fs.copyFileSync(path.join(ROOT, 'bin', 'gstack-harness-pid.sh'), path.join(bin, 'gstack-harness-pid.sh'));
      fs.chmodSync(path.join(bin, 'gstack-skill-load'), 0o755);

      const pA = path.join(root, 'review', 'sections', 'preamble.md');
      const pB = path.join(root, 'ship', 'sections', 'preamble.md');
      fs.mkdirSync(path.dirname(pA), { recursive: true });
      fs.mkdirSync(path.dirname(pB), { recursive: true });
      const bodyA = '<!-- AUTO-GENERATED -->\n# gstack shared preamble aaaaaaaaaaaa\n\n## Tier 2\n';
      const bodyB = '<!-- AUTO-GENERATED -->\n# gstack shared preamble bbbbbbbbbbbb\n\n## Tier 4\n';
      fs.writeFileSync(pA, bodyA);
      fs.writeFileSync(pB, bodyB);
      const hashA = createHash('sha256').update(bodyA).digest('hex');
      const hashB = createHash('sha256').update(bodyB).digest('hex');
      const env = { GSTACK_STATE_ROOT: stateRoot, CLAUDE_SESSION_ID: 'multi-tier-sess' };

      // Load A -> full, Load B -> full, Load A again -> DEDUP HIT, Load B again -> DEDUP HIT
      expect(load(bin, ['preamble', pA], env)).toEqual({ status: 0, stdout: bodyA, stderr: '' });
      expect(load(bin, ['preamble', pB], env)).toEqual({ status: 0, stdout: bodyB, stderr: '' });
      expect(load(bin, ['preamble', pA], env)).toEqual({
        status: 0,
        stdout: `<!-- preamble already loaded in this session (${hashA.slice(0, 12)}); if not in your context, Read ${pA} -->\n`,
        stderr: '',
      });
      expect(load(bin, ['preamble', pB], env)).toEqual({
        status: 0,
        stdout: `<!-- preamble already loaded in this session (${hashB.slice(0, 12)}); if not in your context, Read ${pB} -->\n`,
        stderr: '',
      });

      const cacheDir = path.join(stateRoot, 'preamble-seen');
      const markers = fs.readdirSync(cacheDir).filter(f => f.endsWith('.sha256'));
      expect(markers).toHaveLength(1);
      const markerPath = path.join(cacheDir, markers[0]!);
      expect(fs.statSync(markerPath).mode & 0o777).toBe(0o600);
      expect(fs.readFileSync(markerPath, 'utf-8').trim().split('\n')).toEqual([hashA, hashB]);

      // Corrupt lines are stripped and the marker caps cleanly at 64 unique 64-hex hashes
      const seedHashes = Array.from({ length: 64 }, (_, i) =>
        createHash('sha256').update(`seed-${i}`).digest('hex'),
      );
      fs.writeFileSync(markerPath, `not-a-sha\n${seedHashes.join('\n')}\n../evil\n`);
      expect(load(bin, ['preamble', '--force', pA], env)).toEqual({ status: 0, stdout: bodyA, stderr: '' });
      const capped = fs.readFileSync(markerPath, 'utf-8').trim().split('\n');
      expect(capped).toHaveLength(64);
      expect(capped[0]).toBe(seedHashes[1]); // oldest evicted
      expect(capped[63]).toBe(hashA); // newest appended
      expect(capped.every(l => /^[0-9a-f]{64}$/.test(l))).toBe(true);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('preamble falls back to harness PID + start time when session env vars are absent, without colliding across processes or PID reuse', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-skill-load-harness-'));
    const stateRoot = path.join(root, 'state');
    try {
      const bin = path.join(root, 'bin');
      fs.mkdirSync(bin, { recursive: true });
      fs.copyFileSync(LOADER, path.join(bin, 'gstack-skill-load'));
      fs.copyFileSync(path.join(ROOT, 'bin', 'gstack-state-root.sh'), path.join(bin, 'gstack-state-root.sh'));
      fs.copyFileSync(path.join(ROOT, 'bin', 'gstack-harness-pid.sh'), path.join(bin, 'gstack-harness-pid.sh'));
      fs.chmodSync(path.join(bin, 'gstack-skill-load'), 0o755);

      const p1 = path.join(root, 'review', 'sections', 'preamble.md');
      const p2 = path.join(root, 'learn', 'sections', 'preamble.md');
      fs.mkdirSync(path.dirname(p1), { recursive: true });
      fs.mkdirSync(path.dirname(p2), { recursive: true });
      const body = '<!-- AUTO-GENERATED -->\n# gstack shared preamble cccccccccccc\n\n## Rules\n';
      fs.writeFileSync(p1, body);
      fs.writeFileSync(p2, body);
      const hash = createHash('sha256').update(body).digest('hex');
      const short = hash.slice(0, 12);

      const realPs = fs.existsSync('/bin/ps') ? '/bin/ps' : '/usr/bin/ps';
      fs.writeFileSync(
        path.join(bin, 'ps'),
        `#!/usr/bin/env bash
if [ "$1" = "-o" ] && [ "$2" = "comm=" ] && [ "$3" = "-p" ]; then
  actual=$("${realPs}" -o comm= -p "$4" 2>/dev/null | head -1)
  case "$actual" in
    bash|sh|zsh|dash|ksh|mksh|ash|fish|busybox) printf '%s\\n' "$actual" ;;
    *) printf 'claude\\n' ;;
  esac
  exit 0
fi
exec "${realPs}" "$@"
`,
        { mode: 0o755 },
      );

      const cleanEnv: Record<string, string | undefined> = {
        ...process.env,
        GSTACK_STATE_ROOT: stateRoot,
        PATH: `${bin}:${process.env.PATH || ''}`,
      };
      for (const k of SESSION_ENV_KEYS) delete cleanEnv[k];
      const loaderPath = path.join(bin, 'gstack-skill-load');

      // Spawn a single harness parent process making two env-var-free preamble calls -> 2nd hits dedup
      const runHarnessChild = () => {
        const script = `
          const { spawnSync } = require("node:child_process");
          const r1 = spawnSync("bash", [${JSON.stringify(loaderPath)}, "preamble", ${JSON.stringify(p1)}], { encoding: "utf8", timeout: 10000 });
          const r2 = spawnSync("bash", [${JSON.stringify(loaderPath)}, "preamble", ${JSON.stringify(p2)}], { encoding: "utf8", timeout: 10000 });
          const rForce = spawnSync("bash", [${JSON.stringify(loaderPath)}, "preamble", "--force", ${JSON.stringify(p2)}], { encoding: "utf8", timeout: 10000 });
          const rNoDedup = spawnSync("bash", [${JSON.stringify(loaderPath)}, "preamble", ${JSON.stringify(p2)}], { encoding: "utf8", timeout: 10000, env: { ...process.env, GSTACK_PREAMBLE_NO_DEDUP: "1" } });
          console.log(JSON.stringify({ pid: process.pid, r1: r1.stdout, r2: r2.stdout, rForce: rForce.stdout, rNoDedup: rNoDedup.stdout }));
        `;
        const res = spawnSync(process.execPath, ['-e', script], { encoding: 'utf-8', timeout: 20_000, env: cleanEnv });
        expect(res.status, res.stderr).toBe(0);
        return JSON.parse(res.stdout) as { pid: number; r1: string; r2: string; rForce: string; rNoDedup: string };
      };

      const sessionA = runHarnessChild();
      expect(sessionA.r1).toBe(body);
      expect(sessionA.r2).toBe(`<!-- preamble already loaded in this session (${short}); if not in your context, Read ${p2} -->\n`);
      expect(sessionA.rForce).toBe(body);
      expect(sessionA.rNoDedup).toBe(body);

      // A separate parent process (different PID / start time) MUST NOT hit session A's dedup marker
      const sessionB = runHarnessChild();
      expect(sessionB.r1).toBe(body);
      expect(sessionB.r2).toBe(`<!-- preamble already loaded in this session (${short}); if not in your context, Read ${p2} -->\n`);

      const cacheDir = path.join(stateRoot, 'preamble-seen');
      const markers = fs.readdirSync(cacheDir).filter(f => f.endsWith('.sha256'));
      expect(markers).toHaveLength(2);

      // Simulated PID reuse: pre-seeding a marker for this process's PID with a DIFFERENT start time must NOT match
      const staleSid = createHash('sha256').update(`harness:${process.pid}:DIFFERENT_START_TIME`).digest('hex').slice(0, 24);
      fs.writeFileSync(path.join(cacheDir, `${staleSid}.sha256`), `${hash}\n`, { mode: 0o600 });
      const freshState = path.join(root, 'state-reuse');
      fs.mkdirSync(path.join(freshState, 'preamble-seen'), { recursive: true });
      fs.writeFileSync(path.join(freshState, 'preamble-seen', `${staleSid}.sha256`), `${hash}\n`, { mode: 0o600 });
      const reuseEnv = { GSTACK_STATE_ROOT: freshState, PATH: `${bin}:${process.env.PATH || ''}` };
      expect(load(bin, ['preamble', p1], reuseEnv)).toEqual({ status: 0, stdout: body, stderr: '' });
      // Second call from the same test process now hits its real harness:<pid>:<real-start> marker
      expect(load(bin, ['preamble', p2], reuseEnv)).toEqual({
        status: 0,
        stdout: `<!-- preamble already loaded in this session (${short}); if not in your context, Read ${p2} -->\n`,
        stderr: '',
      });

      // Fallback is rejected when harness PID is 1, empty, unreadable, a shared harness, or any process not in the known single-session allowlist (e.g. pwsh, tcsh, bash, bun, tmux, Cursor Helper)
      for (const [label, stubBody, fakePsComm] of [
        ['pid 1', 'gstack_harness_pid() { echo 1; }\ngstack_shared_harness() { return 1; }', null],
        ['empty pid', 'gstack_harness_pid() { echo ""; }\ngstack_shared_harness() { return 1; }', null],
        ['unreadable start time', 'gstack_harness_pid() { echo 999999999; }\ngstack_shared_harness() { return 1; }', null],
        ['shared harness', 'gstack_harness_pid() { echo "$1"; }\ngstack_shared_harness() { return 0; }', null],
        ['tmux server', 'gstack_harness_pid() { echo "$1"; }\ngstack_shared_harness() { return 1; }', 'tmux: server'],
        ['ide host cursor', 'gstack_harness_pid() { echo "$1"; }\ngstack_shared_harness() { return 1; }', 'Cursor Helper'],
        ['bare shell fallback', 'gstack_harness_pid() { echo "$1"; }\ngstack_shared_harness() { return 1; }', 'bash'],
        ['unrecognized shell pwsh', 'gstack_harness_pid() { echo "$1"; }\ngstack_shared_harness() { return 1; }', 'pwsh'],
        ['unrecognized shell tcsh', 'gstack_harness_pid() { echo "$1"; }\ngstack_shared_harness() { return 1; }', 'tcsh'],
        ['unrecognized runtime bun', 'gstack_harness_pid() { echo "$1"; }\ngstack_shared_harness() { return 1; }', 'bun'],
      ] as const) {
        const isoBin = path.join(root, `bin-${label.replace(/\s+/g, '-')}`);
        const isoState = path.join(root, `state-${label.replace(/\s+/g, '-')}`);
        fs.mkdirSync(isoBin, { recursive: true });
        fs.copyFileSync(LOADER, path.join(isoBin, 'gstack-skill-load'));
        fs.copyFileSync(path.join(ROOT, 'bin', 'gstack-state-root.sh'), path.join(isoBin, 'gstack-state-root.sh'));
        fs.writeFileSync(path.join(isoBin, 'gstack-harness-pid.sh'), `${stubBody}\n`);
        fs.chmodSync(path.join(isoBin, 'gstack-skill-load'), 0o755);

        const isoEnv: Record<string, string> = { GSTACK_STATE_ROOT: isoState };
        if (fakePsComm) {
          fs.writeFileSync(path.join(isoBin, 'ps'), `#!/usr/bin/env bash\necho ${JSON.stringify(fakePsComm)}\n`, { mode: 0o755 });
          isoEnv.PATH = `${isoBin}:${process.env.PATH || ''}`;
        }
        expect(load(isoBin, ['preamble', p1], isoEnv), `${label} #1`).toEqual({ status: 0, stdout: body, stderr: '' });
        expect(load(isoBin, ['preamble', p1], isoEnv), `${label} #2`).toEqual({ status: 0, stdout: body, stderr: '' });
      }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('preamble falls back to private per-EUID TMPDIR cache when primary preamble-seen dir is a symlink, non-dir, or unwritable (container restart recovery)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-skill-load-fallback-'));
    try {
      const bin = path.join(root, 'bin');
      fs.mkdirSync(bin, { recursive: true });
      fs.copyFileSync(LOADER, path.join(bin, 'gstack-skill-load'));
      fs.copyFileSync(path.join(ROOT, 'bin', 'gstack-state-root.sh'), path.join(bin, 'gstack-state-root.sh'));
      fs.copyFileSync(path.join(ROOT, 'bin', 'gstack-harness-pid.sh'), path.join(bin, 'gstack-harness-pid.sh'));
      fs.chmodSync(path.join(bin, 'gstack-skill-load'), 0o755);

      const p1 = path.join(root, 'review', 'sections', 'preamble.md');
      const p2 = path.join(root, 'learn', 'sections', 'preamble.md');
      fs.mkdirSync(path.dirname(p1), { recursive: true });
      fs.mkdirSync(path.dirname(p2), { recursive: true });
      const body = '<!-- AUTO-GENERATED -->\n# gstack shared preamble dddddddddddd\n\n## Fallback\n';
      fs.writeFileSync(p1, body);
      fs.writeFileSync(p2, body);
      const short = createHash('sha256').update(body).digest('hex').slice(0, 12);
      const euid = typeof process.geteuid === 'function' ? process.geteuid() : 0;

      // Case 1: primary preamble-seen is a symlink (must NOT follow symlink; falls back to private TMPDIR cache)
      const symTarget = path.join(root, 'sym-target');
      const symState = path.join(root, 'state-sym');
      const symTmp = path.join(root, 'tmp-sym');
      fs.mkdirSync(symTarget, { recursive: true });
      fs.mkdirSync(symState, { recursive: true });
      fs.mkdirSync(symTmp, { recursive: true });
      fs.symlinkSync(symTarget, path.join(symState, 'preamble-seen'));
      const symEnv = { GSTACK_STATE_ROOT: symState, TMPDIR: symTmp, CLAUDE_SESSION_ID: 'sess-sym' };
      expect(load(bin, ['preamble', p1], symEnv)).toEqual({ status: 0, stdout: body, stderr: '' });
      expect(load(bin, ['preamble', p2], symEnv)).toEqual({
        status: 0,
        stdout: `<!-- preamble already loaded in this session (${short}); if not in your context, Read ${p2} -->\n`,
        stderr: '',
      });
      expect(fs.readdirSync(symTarget)).toEqual([]);
      const symFallback = path.join(symTmp, `gstack-preamble-seen-${euid}`);
      expect(fs.statSync(symFallback).mode & 0o777).toBe(0o700);
      expect(fs.readdirSync(symFallback).filter(f => f.endsWith('.sha256'))).toHaveLength(1);

      // Case 2: primary preamble-seen is a regular file (falls back cleanly to private TMPDIR cache)
      const fileState = path.join(root, 'state-file');
      const fileTmp = path.join(root, 'tmp-file');
      fs.mkdirSync(fileState, { recursive: true });
      fs.mkdirSync(fileTmp, { recursive: true });
      fs.writeFileSync(path.join(fileState, 'preamble-seen'), 'not-a-dir');
      const fileEnv = { GSTACK_STATE_ROOT: fileState, TMPDIR: fileTmp, CLAUDE_SESSION_ID: 'sess-file' };
      expect(load(bin, ['preamble', p1], fileEnv)).toEqual({ status: 0, stdout: body, stderr: '' });
      expect(load(bin, ['preamble', p2], fileEnv)).toEqual({
        status: 0,
        stdout: `<!-- preamble already loaded in this session (${short}); if not in your context, Read ${p2} -->\n`,
        stderr: '',
      });
      expect(fs.readdirSync(path.join(fileTmp, `gstack-preamble-seen-${euid}`)).filter(f => f.endsWith('.sha256'))).toHaveLength(1);

      // Case 3: simulated container restart where ticket 1 created preamble-seen/ and ticket 2 sees it as unwritable (0500, non-root)
      if (euid !== 0) {
        const roState = path.join(root, 'state-ro');
        const roTmp = path.join(root, 'tmp-ro');
        fs.mkdirSync(roTmp, { recursive: true });
        // Ticket 1 writes marker normally
        expect(load(bin, ['preamble', p1], { GSTACK_STATE_ROOT: roState, TMPDIR: roTmp, CLAUDE_SESSION_ID: 'ticket-1' })).toEqual({ status: 0, stdout: body, stderr: '' });
        expect(load(bin, ['preamble', p2], { GSTACK_STATE_ROOT: roState, TMPDIR: roTmp, CLAUDE_SESSION_ID: 'ticket-1' })).toEqual({
          status: 0,
          stdout: `<!-- preamble already loaded in this session (${short}); if not in your context, Read ${p2} -->\n`,
          stderr: '',
        });
        const primaryDir = path.join(roState, 'preamble-seen');
        expect(fs.readdirSync(primaryDir).filter(f => f.endsWith('.sha256'))).toHaveLength(1);
        // Simulate ticket 2 container restart where primary dir is no longer writable by ticket 2's process
        fs.chmodSync(primaryDir, 0o500);
        try {
          const t2Env = { GSTACK_STATE_ROOT: roState, TMPDIR: roTmp, CLAUDE_SESSION_ID: 'ticket-2' };
          expect(load(bin, ['preamble', p1], t2Env)).toEqual({ status: 0, stdout: body, stderr: '' });
          expect(load(bin, ['preamble', p2], t2Env)).toEqual({
            status: 0,
            stdout: `<!-- preamble already loaded in this session (${short}); if not in your context, Read ${p2} -->\n`,
            stderr: '',
          });
          // Primary dir untouched (still 1 marker from ticket 1); fallback holds ticket 2's marker
          expect(fs.readdirSync(primaryDir).filter(f => f.endsWith('.sha256'))).toHaveLength(1);
          const roFallback = path.join(roTmp, `gstack-preamble-seen-${euid}`);
          expect(fs.readdirSync(roFallback).filter(f => f.endsWith('.sha256'))).toHaveLength(1);
        } finally {
          fs.chmodSync(primaryDir, 0o700);
        }
      }

      // Case 3b: group/world-writable (0777) or non-searchable (0600) primary dir is rejected and falls back to strict 0700 TMPDIR cache; world-writable fallback is also refused
      if (euid !== 0) {
        for (const [label, mode] of [['world-writable', 0o777], ['no-search-bit', 0o600]] as const) {
          const badState = path.join(root, `state-${label}`);
          const badTmp = path.join(root, `tmp-${label}`);
          fs.mkdirSync(path.join(badState, 'preamble-seen'), { recursive: true });
          fs.mkdirSync(badTmp, { recursive: true });
          fs.chmodSync(path.join(badState, 'preamble-seen'), mode);
          try {
            const badEnv = { GSTACK_STATE_ROOT: badState, TMPDIR: badTmp, CLAUDE_SESSION_ID: `sess-${label}` };
            expect(load(bin, ['preamble', p1], badEnv), `${label} #1`).toEqual({ status: 0, stdout: body, stderr: '' });
            expect(load(bin, ['preamble', p2], badEnv), `${label} #2`).toEqual({
              status: 0,
              stdout: `<!-- preamble already loaded in this session (${short}); if not in your context, Read ${p2} -->\n`,
              stderr: '',
            });
            const fbDir = path.join(badTmp, `gstack-preamble-seen-${euid}`);
            expect(fs.statSync(fbDir).mode & 0o777, label).toBe(0o700);
            expect(fs.readdirSync(fbDir).filter(f => f.endsWith('.sha256')), label).toHaveLength(1);
          } finally {
            fs.chmodSync(path.join(badState, 'preamble-seen'), 0o700);
          }
        }
        // Pre-existing 0755 or 0777 shared TMPDIR fallback is rejected (dedup safely degrades to full cat)
        const sharedState = path.join(root, 'state-shared-fb');
        const sharedTmp = path.join(root, 'tmp-shared-fb');
        fs.mkdirSync(sharedState, { recursive: true });
        fs.writeFileSync(path.join(sharedState, 'preamble-seen'), 'not-a-dir');
        const badFb = path.join(sharedTmp, `gstack-preamble-seen-${euid}`);
        fs.mkdirSync(badFb, { recursive: true });
        fs.chmodSync(badFb, 0o755);
        const sharedEnv = { GSTACK_STATE_ROOT: sharedState, TMPDIR: sharedTmp, CLAUDE_SESSION_ID: 'sess-shared-fb' };
        expect(load(bin, ['preamble', p1], sharedEnv)).toEqual({ status: 0, stdout: body, stderr: '' });
        expect(load(bin, ['preamble', p2], sharedEnv)).toEqual({ status: 0, stdout: body, stderr: '' });
        expect(fs.readdirSync(badFb)).toEqual([]);
      }

      // Case 4: when ps is unavailable on Linux, gstack_harness_pid walks past bash via /proc/<pid>/stat and _is_known_single_session_harness falls back to /proc/<pid>/comm without weakening allowlist checks
      if (process.platform === 'linux') {
        const noPsBin = path.join(root, 'bin-no-ps');
        const noPsState = path.join(root, 'state-no-ps');
        fs.mkdirSync(noPsBin, { recursive: true });
        fs.copyFileSync(LOADER, path.join(noPsBin, 'gstack-skill-load'));
        fs.copyFileSync(path.join(ROOT, 'bin', 'gstack-state-root.sh'), path.join(noPsBin, 'gstack-state-root.sh'));
        fs.copyFileSync(path.join(ROOT, 'bin', 'gstack-harness-pid.sh'), path.join(noPsBin, 'gstack-harness-pid.sh'));
        // Verify gstack_harness_pid walks past a bash -c wrapper via /proc when ps fails
        const walkRes = spawnSync(
          'bash',
          ['-c', `PATH=${JSON.stringify(noPsBin)}:"$PATH" bash -c '. ${JSON.stringify(path.join(noPsBin, 'gstack-harness-pid.sh'))}; gstack_harness_pid "$PPID"'`],
          { encoding: 'utf-8', timeout: 10_000 },
        );
        expect(walkRes.status).toBe(0);
        expect(walkRes.stdout.trim()).toBe(String(process.pid));
        fs.writeFileSync(path.join(noPsBin, 'ps'), '#!/usr/bin/env bash\nexit 127\n', { mode: 0o755 });
        fs.chmodSync(path.join(noPsBin, 'gstack-skill-load'), 0o755);
        // Under bun test runner, /proc/<ppid>/comm is bun/bash (not in allowlist), so it MUST still reject fallback cleanly
        const noPsEnv = { GSTACK_STATE_ROOT: noPsState, PATH: `${noPsBin}:${process.env.PATH || ''}` };
        expect(load(noPsBin, ['preamble', p1], noPsEnv)).toEqual({ status: 0, stdout: body, stderr: '' });
        expect(load(noPsBin, ['preamble', p1], noPsEnv)).toEqual({ status: 0, stdout: body, stderr: '' });
      }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('addLoadGrant', () => {
  const ctx = { host: 'claude', tmplPath: 'x/SKILL.md.tmpl', paths: { ...HOST_PATHS.claude, binDir: '/opt/g/bin' } } as TemplateContext;
  const body = '\n---\n!`/opt/g/bin/gstack-skill-load start --skill "x"`\n';

  test('adds the grant for the render\'s own bin dir to an allowed-tools list', () => {
    expect(addLoadGrant('---\nname: x\nallowed-tools:\n  - Bash\n  - Read' + body, ctx))
      .toBe('---\nname: x\nallowed-tools:\n  - Bash\n  - Read\n  - Bash(/opt/g/bin/gstack-skill-load:*)' + body);
  });

  test('adds an allowed-tools list when the frontmatter has none', () => {
    expect(addLoadGrant('---\nname: x' + body, ctx)).toBe('---\nname: x\nallowed-tools:\n  - Bash(/opt/g/bin/gstack-skill-load:*)' + body);
  });

  test('refuses a scalar allowed-tools', () => {
    expect(() => addLoadGrant('---\nname: x\nallowed-tools: Bash' + body, ctx)).toThrow('allowed-tools must be a YAML list');
  });

  test('leaves a render with no injected line, or another host, unchanged', () => {
    const plain = '---\nname: x\nallowed-tools:\n  - Bash\n---\nbody\n';
    expect(addLoadGrant(plain, ctx)).toBe(plain);
    const codex = { ...ctx, host: 'codex' } as TemplateContext;
    expect(addLoadGrant('---\nname: x' + body, codex)).toBe('---\nname: x' + body);
  });
});

describe('load-time injection in renders', () => {
  const claudeSkills = ['.', ...fs.readdirSync(ROOT, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name)]
    .filter(dir => fs.existsSync(path.join(ROOT, dir, 'SKILL.md')) && fs.existsSync(path.join(ROOT, dir, 'SKILL.md.tmpl'))
      && fs.readFileSync(path.join(ROOT, dir, 'SKILL.md.tmpl'), 'utf-8').includes('{{PREAMBLE}}'));

  test('every Claude skill with a preamble injects the start (or its preamble, when gated) and grants the helper', () => {
    expect(claudeSkills.length).toBeGreaterThan(40);
    for (const skill of claudeSkills) {
      const text = fs.readFileSync(path.join(ROOT, skill, 'SKILL.md'), 'utf-8');
      const fm = text.slice(0, text.indexOf('\n---', 3));
      expect(fm, skill).toContain('\n  - Bash(~/.claude/skills/gstack/bin/gstack-skill-load:*)');
      const injected = text.split('\n').filter(l => INJECTED.test(l));
      expect(injected.length, skill).toBeGreaterThan(0);
      for (const l of injected) expect(l, skill).toMatch(/^!`~\/\.claude\/skills\/gstack\/bin\/gstack-skill-load (?:start --skill "[a-z0-9-]+" --model "[a-z0-9.-]+"|preamble ~\/\.claude\/skills\/gstack\/references\/preamble\.md)`$/);
      const gated = skill === 'plan-design-review' || skill === 'plan-eng-review';
      expect(injected.some(l => l.includes(' start ')), skill).toBe(!gated);
    }
  });

  test('/context-save and /context-restore run at preamble-tier 0 with no shared preamble or load-time injection', () => {
    for (const skill of ['context-save', 'context-restore']) {
      const text = fs.readFileSync(path.join(ROOT, skill, 'SKILL.md'), 'utf-8');
      expect(text, skill).toMatch(/^preamble-tier:\s*0$/m);
      expect(text, skill).not.toContain('gstack-skill-load');
      expect(text, skill).not.toContain('Shared preamble (load first)');
      expect(text, skill).not.toContain('references/preamble.md');
      expect(fs.existsSync(path.join(ROOT, skill, 'sections', 'preamble.md')), skill).toBe(false);
    }
  });

  test('/autoplan loads its start and shared preamble; the plain start command stays as the fallback', () => {
    const text = fs.readFileSync(path.join(ROOT, 'autoplan', 'SKILL.md'), 'utf-8');
    expect(text).toContain('!`~/.claude/skills/gstack/bin/gstack-skill-load preamble ~/.claude/skills/gstack/references/preamble.md`');
    expect(text).toContain('!`~/.claude/skills/gstack/bin/gstack-skill-load start --skill "autoplan" --model "claude"`');
    expect(text).toContain('```bash\n~/.claude/skills/gstack/bin/gstack-skill-start --skill "autoplan" --model "claude"\n```');
  });

  test('other hosts keep the instruction text and inject nothing', () => {
    for (const host of ['codex', 'factory', 'gbrain']) {
      for (const tier of [1, 3]) {
        const ctx = { skillName: 'autoplan', tmplPath: 'autoplan/SKILL.md.tmpl', host, paths: HOST_PATHS[host], preambleTier: tier } as TemplateContext;
        const text = tier === 1 ? generatePreamble(ctx) : generateSkillPreamble(ctx);
        expect(text.split('\n').filter(l => INJECTED.test(l)), `${host} tier ${tier}`).toEqual([]);
        expect(text).not.toContain('gstack-skill-load');
        expect(text).toContain('direct tool result of the\n`gstack-skill-start` command you just executed');
      }
    }
  });
});

describe('event-driven wait in bin/gstack-skill-load', () => {
  test.skipIf(process.platform === 'win32')('wakes immediately when gstack-skill-start exits (no 100ms polling loop)', () => {
    const dir = fakeBin('echo "SKILL_START_PROTO: 1"');
    try {
      const loaderSrc = fs.readFileSync(LOADER, 'utf-8');
      expect(loaderSrc).not.toContain('sleep 0.1');
      // Verify event-driven wait has no sleep-polling loop and exits promptly
      const loadSrc = fs.readFileSync(path.join(ROOT, 'bin', 'gstack-skill-load'), 'utf-8');
      expect(loadSrc).not.toContain('sleep 0.1');
      const times: number[] = [];
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now();
        const r = spawnSync(path.join(dir, 'gstack-skill-load'), ['start', '--skill', 'review'], {
          encoding: 'utf-8',
          timeout: 15_000,
        });
        times.push(performance.now() - t0);
        expect(r.status).toBe(0);
        expect(r.stdout.trim()).toBe('SKILL_START_PROTO: 1');
      }
      times.sort((a, b) => a - b);
      expect(times[2]).toBeLessThan(500);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32')('SIGTERM cleans up child process group without leaving orphans', async () => {
    const pidFile = path.join(os.tmpdir(), `gstack-skill-load-sigterm-${process.pid}-${Date.now()}.pid`);
    const dir = fakeBin(`sleep 30 & echo $! > "${pidFile}"; wait`);
    try {
      const child = spawn(path.join(dir, 'gstack-skill-load'), ['start', '--skill', 'review'], {
        env: { ...process.env, GSTACK_SKILL_LOAD_TIMEOUT: '15' },
        stdio: 'ignore',
      });
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(pidFile) && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 25));
      }
      expect(fs.existsSync(pidFile)).toBe(true);
      const grandchildPid = Number(fs.readFileSync(pidFile, 'utf-8').trim());
      expect(Number.isInteger(grandchildPid) && grandchildPid > 1).toBe(true);

      child.kill('SIGTERM');
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 3000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });

      // Give kernel a brief moment to reap the killed process group
      let alive = true;
      for (let i = 0; i < 20; i++) {
        try {
          process.kill(grandchildPid, 0);
          await new Promise(r => setTimeout(r, 25));
        } catch {
          alive = false;
          break;
        }
      }
      if (alive) {
        try { process.kill(grandchildPid, 'SIGKILL'); } catch {}
      }
      expect(alive).toBe(false);
    } finally {
      fs.rmSync(pidFile, { force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
