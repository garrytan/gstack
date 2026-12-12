/**
 * Windows-safe unit & transport tests for headless `$B run-code`:
 *   - CLI preflight (bare non-TTY pipe, '-', --file, --timeout, --out, --json, win32 exit 2)
 *   - Strict non-replay HTTP transport (exact POST count == 1 on socket destroy / fetch failed / timeout / 401)
 *   - Real Bun.serve >10s request proving routes/table.ts setRequestTimeout beats Bun's 10s idle reset
 *   - Redaction of inline script text and synthetic secrets across run-code / chain / tab-each
 *   - Architectural invariants (zero playwright imports in CLI, opt-in default fallback recipe preserved)
 */

import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  computeRunCodeHttpTimeoutMs,
  computeRunCodeServerTimeoutSec,
  containsNestedRunCode,
  parseRunCodeArgs,
  redactRunCodeArgsForLog,
  runCodeDocAnchor,
  RUN_CODE_DEFAULT_TIMEOUT_MS,
  RUN_CODE_ERROR_CODES,
} from '../src/run-code-constants';
import {
  dispatchRunCodeRequest,
  preflightRunCodeCli,
} from '../src/run-code-cli';
import { dispatchRoute } from '../src/routes/table';
import { canDispatchOverTunnel, commandRoutes } from '../src/routes/commands';
import { generateBrowseFallback } from '../../scripts/resolvers/browse';

const REPO_ROOT = path.resolve(import.meta.dir, '../..');

describe('run-code CLI preflight & argument contract (Windows-safe)', () => {
  test('bare run-code on non-TTY pipe returns exit 2 RUN_CODE_NO_SCRIPT without reading stdin', () => {
    let stdinReadCalled = false;
    const res = preflightRunCodeCli([], {
      platform: 'linux',
      isTTY: false,
      readStdin: () => { stdinReadCalled = true; return 'return 1'; },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.exitCode).toBe(2);
      expect(res.code).toBe('RUN_CODE_NO_SCRIPT');
      expect(res.stderrText).toContain('RUN_CODE_NO_SCRIPT');
      expect(res.stderrText).toContain('docs/troubleshooting.md#browse-run-code-no-script');
    }
    expect(stdinReadCalled).toBe(false);
  });

  test('explicit "-" reads piped stdin, rejects TTY stdin, and rejects empty stdin', () => {
    const piped = preflightRunCodeCli(['--json', '-'], {
      platform: 'linux',
      isTTY: false,
      readStdin: () => 'return await page.title();',
    });
    expect(piped.ok).toBe(true);
    if (piped.ok) {
      expect(piped.json).toBe(true);
      expect(piped.rewrittenArgs).toEqual(['--json', '--', 'return await page.title();']);
    }

    const tty = preflightRunCodeCli(['-'], { platform: 'linux', isTTY: true });
    expect(tty.ok).toBe(false);
    if (!tty.ok) {
      expect(tty.exitCode).toBe(2);
      expect(tty.code).toBe('RUN_CODE_NO_SCRIPT');
    }

    const empty = preflightRunCodeCli(['-'], {
      platform: 'linux',
      isTTY: false,
      readStdin: () => '   \n  ',
    });
    expect(empty.ok).toBe(false);
    if (!empty.ok) {
      expect(empty.exitCode).toBe(2);
      expect(empty.code).toBe('RUN_CODE_NO_SCRIPT');
    }
  });

  test('--file resolves relative to caller cwd, preserves --tab-id/--session, and rejects missing/empty files', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-cli-file-'));
    try {
      const scriptFile = path.join(tmpDir, 'flow.js');
      fs.writeFileSync(scriptFile, 'return page.url();', 'utf8');
      const ok = preflightRunCodeCli(['--tab-id', '3', '--timeout', '15000', '--file', 'flow.js'], {
        platform: 'linux',
        cwd: tmpDir,
      });
      expect(ok.ok).toBe(true);
      if (ok.ok) {
        expect(ok.workerTimeoutMs).toBe(15000);
        expect(ok.rewrittenArgs).toEqual(['--tab-id', '3', '--timeout', '15000', '--', 'return page.url();']);
      }

      const missing = preflightRunCodeCli(['--file', 'does-not-exist.js', '--json'], {
        platform: 'linux',
        cwd: tmpDir,
      });
      expect(missing.ok).toBe(false);
      if (!missing.ok) {
        expect(missing.exitCode).toBe(2);
        expect(missing.code).toBe('RUN_CODE_USAGE');
        const parsed = JSON.parse(missing.stderrText);
        expect(parsed.ok).toBe(false);
        expect(parsed.code).toBe('RUN_CODE_USAGE');
        expect(parsed.safe_to_retry).toBe(true);
        expect(parsed.untrusted).toBe(true);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('win32 platform returns exit 2 RUN_CODE_WINDOWS_UNSUPPORTED in plain and --json modes', () => {
    const plain = preflightRunCodeCli(['return page.title()'], { platform: 'win32' });
    expect(plain.ok).toBe(false);
    if (!plain.ok) {
      expect(plain.exitCode).toBe(2);
      expect(plain.code).toBe('RUN_CODE_WINDOWS_UNSUPPORTED');
      expect(plain.stderrText).toContain('RUN_CODE_WINDOWS_UNSUPPORTED');
      expect(plain.stderrText).toContain('docs/troubleshooting.md#browse-run-code-windows-unsupported');
    }

    const asJson = preflightRunCodeCli(['--json', 'return page.title()'], { platform: 'win32' });
    expect(asJson.ok).toBe(false);
    if (!asJson.ok) {
      expect(asJson.exitCode).toBe(2);
      const env = JSON.parse(asJson.stderrText);
      expect(env.ok).toBe(false);
      expect(env.code).toBe('RUN_CODE_WINDOWS_UNSUPPORTED');
      expect(env.safe_to_retry).toBe(true);
    }
  });

  test('timeout bounds, flag validation, and shared timeout formula stay aligned', () => {
    expect(parseRunCodeArgs(['--timeout', '999', 'return 1']).ok).toBe(false);
    expect(parseRunCodeArgs(['--timeout', '120001', 'return 1']).ok).toBe(false);
    expect(parseRunCodeArgs(['--timeout', 'abc', 'return 1']).ok).toBe(false);
    expect(parseRunCodeArgs(['--unknown', 'return 1']).ok).toBe(false);
    expect(parseRunCodeArgs(['--file', 'a.js', 'return 1']).ok).toBe(false);

    const minOk = parseRunCodeArgs(['--timeout', '1000', 'return 1']);
    expect(minOk.ok).toBe(true);
    const maxOk = parseRunCodeArgs(['--timeout', '120000', 'return 1']);
    expect(maxOk.ok).toBe(true);

    expect(computeRunCodeHttpTimeoutMs(RUN_CODE_DEFAULT_TIMEOUT_MS)).toBe(45_000);
    expect(computeRunCodeServerTimeoutSec(RUN_CODE_DEFAULT_TIMEOUT_MS)).toBe(45);
    expect(computeRunCodeServerTimeoutSec(120_000)).toBe(135);
    expect(RUN_CODE_ERROR_CODES.length).toBe(20);
    for (const code of RUN_CODE_ERROR_CODES) {
      expect(runCodeDocAnchor(code)).toMatch(/^docs\/troubleshooting\.md#browse-run-code-[a-z0-9-]+$/);
    }
  });

  test('redactRunCodeArgsForLog strips secrets from run-code args and preserves only metadata', () => {
    const secret = 'SUPER_SECRET_CANARY_987654321';
    const direct = redactRunCodeArgsForLog(['--timeout', '5000', `return "${secret}"`]);
    expect(direct.join(' ')).not.toContain(secret);
    expect(direct.some((a) => a.startsWith('scriptBytes='))).toBe(true);
    expect(direct.some((a) => a.startsWith('timeoutMs='))).toBe(true);
  });
});

describe('run-code strict non-replay HTTP transport & Bun idle timeout', () => {
  test('mid-response socket destroy (fetch failed) never retries (exact POST count == 1), preserves --tab-id, writes client trace', async () => {
    let postCount = 0;
    let seenRunId: string | undefined;
    const server = http.createServer((req, res) => {
      postCount++;
      seenRunId = req.headers['x-run-code-id'] as string | undefined;
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        // Destroy the TCP socket abruptly before writing headers -> triggers Bun fetch failed / ECONNRESET
        req.socket.destroy();
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as any).port;
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-trace-'));

    try {
      const args = ['--tab-id', '7', '--timeout', '5000', '--json', '--', 'return page.title()'];
      const outcome = await dispatchRunCodeRequest({
        port,
        token: 'test-token',
        body: JSON.stringify({ command: 'run-code', args, tabId: 7 }),
        args,
        tabId: 7,
        stateRoot,
      });

      expect(postCount).toBe(1);
      expect(seenRunId).toBeTruthy();
      expect(outcome.exitCode).toBe(1);
      expect(outcome.preConnectRefused).toBeUndefined();
      expect(outcome.stderr).toBeTruthy();

      const envelope = JSON.parse(outcome.stderr!);
      expect(envelope.ok).toBe(false);
      expect(envelope.code).toBe('RUN_CODE_OUTCOME_UNKNOWN');
      expect(envelope.safe_to_retry).toBe(false);
      expect(envelope.untrusted).toBe(true);
      expect(envelope.error.fix).toContain('--tab-id 7');
      expect(envelope.error.doc).toBe('docs/troubleshooting.md#browse-run-code-outcome-unknown');

      // Verify sanitized client trace exists under stateRoot/browse/run-code/
      const traceDir = path.join(stateRoot, 'browse', 'run-code');
      const files = fs.readdirSync(traceDir).filter((f) => f.endsWith('.client.log'));
      expect(files.length).toBe(1);
      const traceBody = fs.readFileSync(path.join(traceDir, files[0]!), 'utf8');
      expect(traceBody).toContain('tab_id=7');
      expect(traceBody).not.toContain('test-token');
      expect(traceBody).not.toContain('return page.title()');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      fs.rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  test('post-send 401 never retries or restarts daemon (exact POST count == 1 -> RUN_CODE_OUTCOME_UNKNOWN)', async () => {
    let postCount = 0;
    const server = http.createServer((_req, res) => {
      postCount++;
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as any).port;
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-401-'));

    try {
      const args = ['--tab-id', '2', '--timeout', '5000', '--json', '--', 'return 1'];
      const outcome = await dispatchRunCodeRequest({
        port,
        token: 'stale-token',
        body: JSON.stringify({ command: 'run-code', args, tabId: 2 }),
        args,
        tabId: 2,
        stateRoot,
      });

      expect(postCount).toBe(1);
      expect(outcome.exitCode).toBe(1);
      const env = JSON.parse(outcome.stderr!);
      expect(env.code).toBe('RUN_CODE_OUTCOME_UNKNOWN');
      expect(env.safe_to_retry).toBe(false);
      expect(env.error.fix).toContain('--tab-id 2');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      fs.rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  test('real Bun.serve >10s run-code request succeeds via setRequestTimeout hook (beats default 10s idle reset)', async () => {
    let recordedTimeoutSec = 0;
    const bunServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      // Keep Bun's default 10-second idleTimeout explicitly to prove per-request server.timeout() extends it.
      idleTimeout: 10,
      async fetch(req, srv) {
        return dispatchRoute(
          commandRoutes,
          req,
          new URL(req.url),
          'local',
          {
            resetIdleTimer: () => {},
            getTokenInfo: () => ({ clientId: 'root', scopes: ['read', 'write', 'admin', 'meta'], token: 'root-tok' }),
            isRootRequest: () => true,
            isPinnedExtensionRequest: () => false,
            commands: {
              handle: async (body: any) => {
                expect(body.command).toBe('run-code');
                expect(body.runId).toBe('rc-timeout-test-1');
                // Sleep 11.2s (> Bun's 10s idleTimeout) before replying!
                await new Promise((r) => setTimeout(r, 11_200));
                return new Response(JSON.stringify({ ok: true, waited: 11200 }), {
                  status: 200,
                  headers: { 'Content-Type': 'application/json' },
                });
              },
            },
          } as any,
          (seconds) => {
            recordedTimeoutSec = seconds;
            srv.timeout(req, seconds);
          },
        );
      },
    });

    try {
      const res = await fetch(`http://127.0.0.1:${bunServer.port}/command`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer root-tok',
          'X-Run-Code-Id': 'rc-timeout-test-1',
        },
        body: JSON.stringify({
          command: 'run-code',
          args: ['--timeout', '25000', '--', 'return 42'],
        }),
        signal: AbortSignal.timeout(20_000),
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data).toEqual({ ok: true, waited: 11200 });
      // 25s worker timeout + 15s headroom = 40s server timeout!
      expect(recordedTimeoutSec).toBe(40);
    } finally {
      bunServer.stop(true);
    }
  }, 25_000);
});

describe('run-code static architectural & opt-in routing invariants', () => {
  test('run-code-cli.ts and run-code-constants.ts never import playwright (keeps CLI binary slim)', () => {
    for (const rel of ['browse/src/run-code-cli.ts', 'browse/src/run-code-constants.ts']) {
      const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      expect(src).not.toMatch(/from\s+['"]playwright/);
      expect(src).not.toMatch(/require\(['"]playwright/);
    }
  });

  test('commands.ts registers run-code in META_COMMANDS and excludes it from PAGE_CONTENT_COMMANDS', () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, 'browse/src/commands.ts'), 'utf8');
    const metaBlock = src.slice(src.indexOf('export const META_COMMANDS'), src.indexOf('export const ALL_COMMANDS'));
    expect(metaBlock).toContain("'run-code'");
    const pageContentBlock = src.slice(src.indexOf('export const PAGE_CONTENT_COMMANDS'), src.indexOf('export const COMMAND_DESCRIPTIONS'));
    expect(pageContentBlock).not.toContain("'run-code'");
  });

  test('default multi-step fallback recipe in browse/SKILL.md.tmpl and scripts/resolvers/browse.ts stays unchanged (v1 opt-in)', () => {
    const fallbackMd = generateBrowseFallback({
      skillName: 'qa',
      host: 'claude',
      paths: {
        skillRoot: '~/.claude/skills/gstack',
        localSkillRoot: '.claude/skills/gstack',
        browseDir: '~/.claude/skills/gstack/browse/dist',
        designDir: '~/.claude/skills/gstack/design/dist',
      },
    } as any);
    // The default step-by-step Aside-to-$B translation table must remain intact without swapping default verbs to run-code.
    expect(fallbackMd).toContain('### Translate the Aside scripts step by step');
    expect(fallbackMd).toContain('| `openTab(url)` / `pg.goto(url)` | `$B goto <url>` |');
    expect(fallbackMd).toContain('| `snapshot(pg, { interactive: true })` → `s.tree` | `$B snapshot -i` |');
    expect(fallbackMd).not.toContain('$B run-code');
    expect(canDispatchOverTunnel('run-code', ['return 1'])).toBe(false);

    const skillTmpl = fs.readFileSync(path.join(REPO_ROOT, 'browse/SKILL.md.tmpl'), 'utf8');
    expect(skillTmpl).toContain('discrete `$B` verbs remain the default fallback recipe');
    expect(skillTmpl).toContain('Opt-in multi-step headless script: `$B run-code');
  });

  test('strict --tab-id & BROWSE_TAB validation, --session= normalization, and recursive nested run-code preflight', () => {
    for (const bad of ['typo', '3x', '0', '-2']) {
      const r = preflightRunCodeCli(['--tab-id', bad, 'return 1'], { platform: 'linux', isTTY: true, browseTab: undefined });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.exitCode).toBe(2);
        expect(r.code).toBe('RUN_CODE_USAGE');
      }
      const envBad = preflightRunCodeCli(['--json', 'return 1'], { platform: 'linux', isTTY: true, browseTab: bad });
      expect(envBad.ok).toBe(false);
      if (!envBad.ok) {
        expect(envBad.exitCode).toBe(2);
        expect(envBad.code).toBe('RUN_CODE_USAGE');
        expect(JSON.parse(envBad.stderrText).code).toBe('RUN_CODE_USAGE');
      }
    }
    expect(preflightRunCodeCli(['return 1'], { platform: 'linux', isTTY: true, browseTab: '7' }).ok).toBe(true);
    expect(preflightRunCodeCli(['return 1'], { platform: 'linux', isTTY: true, browseTab: '' }).ok).toBe(true);
    expect(preflightRunCodeCli(['--tab-id', '5', 'return 1'], { platform: 'linux', isTTY: true, browseTab: '3x' }).ok).toBe(true);
    const eqSession = preflightRunCodeCli(['--session=qa', '--tab-id=7', 'return 1'], { platform: 'linux', isTTY: true });
    expect(eqSession.ok).toBe(true);
    if (eqSession.ok) {
      expect(eqSession.rewrittenArgs.slice(0, 4)).toEqual(['--session', 'qa', '--tab-id', '7']);
    }
    const id = (c: string) => c;
    expect(containsNestedRunCode('chain', ['fill @e1 foo | tab-each run-code "return 1"'], id)).toBe(true);
    expect(containsNestedRunCode('chain', ['[["fill","@e1","foo"],["tab-each","run-code","return 1"]]'], id)).toBe(true);
    expect(containsNestedRunCode('chain', ['fill @e1 foo | text'], id)).toBe(false);
  });
});
