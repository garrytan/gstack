import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin', 'gstack-analytics');

describe('bin/gstack-analytics multi-row deduplication and missing-skill guards', () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-analytics-dedup-'));
    fs.mkdirSync(path.join(stateDir, 'analytics'), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  function run(jsonl: string[], window: string = 'all'): string {
    fs.writeFileSync(
      path.join(stateDir, 'analytics', 'skill-usage.jsonl'),
      jsonl.join('\n') + '\n',
    );
    const { GSTACK_STATE_ROOT: _r, GSTACK_HOME: _h, GSTACK_STATE_DIR: _d, ...ambient } = process.env;
    const r = spawnSync('bash', [BIN, window], {
      env: { ...ambient, GSTACK_HOME: stateDir },
      encoding: 'utf-8',
      timeout: 30_000,
    });
    if (r.status !== 0) {
      throw new Error(`gstack-analytics failed (status ${r.status}): ${r.stderr}`);
    }
    return r.stdout;
  }

  test('counts a full start + skill-end + telemetry run once with accurate duration and error rate', () => {
    const output = run([
      '{"skill":"ship","ts":"2026-12-11T10:00:00Z","repo":"my-app"}',
      '{"skill":"ship","duration_s":"120","outcome":"error","browse":"false","session":"s-1","ts":"2026-12-11T10:02:00Z"}',
      '{"v":1,"ts":"2026-12-11T10:02:00Z","event_type":"skill_run","skill":"ship","session_id":"s-1","duration_s":120,"outcome":"error","_repo_slug":"my-app"}',
    ]);
    expect(output).toContain('/ship');
    expect(output).toContain('1 runs');
    expect(output).not.toContain('3 runs');
    expect(output).toContain('(avg 2m)');
    expect(output).toContain('Success rate: 0% | Errors: 1 | Total time: 2m');
    expect(output).toContain('Events: 1 skill runs');
  });

  test('preserves unmatched legacy single-row runs alongside completed 3-row runs', () => {
    const output = run([
      // Legacy / aborted start-only run of ship
      '{"skill":"ship","ts":"2026-12-11T09:00:00Z","repo":"my-app"}',
      // Completed 3-row run of ship
      '{"skill":"ship","ts":"2026-12-11T10:00:00Z","repo":"my-app"}',
      '{"skill":"ship","duration_s":"180","outcome":"success","browse":"false","session":"s-2","ts":"2026-12-11T10:03:00Z"}',
      '{"v":1,"ts":"2026-12-11T10:03:00Z","event_type":"skill_run","skill":"ship","session_id":"s-2","duration_s":180,"outcome":"success"}',
      // Standalone legacy safety skill row
      '{"skill":"careful","ts":"2026-12-11T11:00:00Z","repo":"my-app"}',
    ]);
    expect(output).toMatch(/\/ship\b[^\n]*2 runs\s+\(avg 3m\)/);
    expect(output).toMatch(/\/careful\b[^\n]*1 runs\s+\(avg 0s\)/);
    expect(output).toContain('Success rate: 100% | Errors: 0 | Total time: 3m');
    expect(output).toContain('Events: 3 skill runs');
  });

  test('deduplicates 2-row start + skill-end runs when telemetry is absent', () => {
    const output = run([
      '{"skill":"qa","ts":"2026-12-11T10:00:00Z","repo":"my-app"}',
      '{"skill":"qa","duration_s":"90","outcome":"success","browse":"true","session":"s-3","ts":"2026-12-11T10:01:30Z"}',
    ]);
    expect(output).toMatch(/\/qa\b[^\n]*1 runs\s+\(avg 1m\)/);
    expect(output).toContain('Events: 1 skill runs');
  });

  test('earlier completion does not consume a later unmatched start', () => {
    const output = run([
      '{"v":1,"ts":"2026-12-11T10:00:00Z","event_type":"skill_run","skill":"qa","session_id":"u-1","duration_s":60,"outcome":"success"}',
      '{"skill":"qa","ts":"2026-12-11T12:00:00Z","repo":"my-app"}',
    ]);
    expect(output).toMatch(/\/qa\b[^\n]*2 runs\s+\(avg 1m\)/);
    expect(output).toContain('Events: 2 skill runs');
  });

  test('deduplicates retried telemetry completions for the same session_id and empty-session runs', () => {
    const output = run([
      // Retried completion with same session_id
      '{"skill":"ship","ts":"2026-12-11T10:00:00Z","repo":"my-app"}',
      '{"skill":"ship","duration_s":"120","outcome":"success","session":"s-dup","ts":"2026-12-11T10:02:00Z"}',
      '{"v":1,"ts":"2026-12-11T10:02:00Z","event_type":"skill_run","skill":"ship","session_id":"s-dup","duration_s":120,"outcome":"success"}',
      '{"v":1,"ts":"2026-12-11T10:02:05Z","event_type":"skill_run","skill":"ship","session_id":"s-dup","duration_s":120,"outcome":"success"}',
      // Empty session id across start + end + telemetry
      '{"skill":"review","ts":"2026-12-11T11:00:00Z","repo":"my-app"}',
      '{"skill":"review","duration_s":"60","outcome":"success","session":"","ts":"2026-12-11T11:01:00Z"}',
      '{"v":1,"ts":"2026-12-11T11:01:00Z","event_type":"skill_run","skill":"review","session_id":"","duration_s":60,"outcome":"success"}',
    ]);
    expect(output).toMatch(/\/ship\b[^\n]*1 runs\s+\(avg 2m\)/);
    expect(output).toMatch(/\/review\b[^\n]*1 runs\s+\(avg 1m\)/);
    expect(output).toContain('Total time: 3m');
    expect(output).toContain('Events: 2 skill runs');
  });

  test('ignores missing/empty/non-string skill, _pending_finalize, and non-skill events in both all and 7d modes', () => {
    const recent = new Date(Date.now() - 60_000).toISOString();
    const rows = [
      `{"ts":"${recent}","repo":"my-app"}`,
      `{"skill":"","ts":"${recent}","repo":"my-app"}`,
      `{"skill":123,"ts":"${recent}","repo":"my-app"}`,
      `{"skill":null,"ts":"${recent}","repo":"my-app"}`,
      `{"v":1,"ts":"${recent}","event_type":"skill_run","skill":"_pending_finalize","outcome":"unknown"}`,
      `{"v":1,"ts":"${recent}","event_type":"upgrade_prompted","skill":""}`,
      `{"v":1,"ts":"${recent}","event_type":"onboarding","skill":"setup","outcome":"success"}`,
      `{"event":"hook_fire","skill":"careful","pattern":"rm_recursive","ts":"${recent}","repo":"my-app"}`,
      `{"skill":"codex","event":"codex_timeout","duration_s":"30","ts":"${recent}"}`,
      `{"skill":"office-hours","event":"resources_shown","count":3,"ts":"${recent}"}`,
      `{"skill":"review","ts":"${recent}","repo":"my-app"}`,
    ];

    for (const window of ['all', '7d']) {
      const output = run(rows, window);
      expect(output).toContain('/review');
      expect(output).toContain('Events: 1 skill runs');
      expect(output).not.toContain('_pending_finalize');
      expect(output).not.toContain('/setup');
      expect(output).not.toContain('/codex');
      expect(output).not.toContain('/office-hours');
      expect(output).not.toContain('/careful');
    }
  });
});
