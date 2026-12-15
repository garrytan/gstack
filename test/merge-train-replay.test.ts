import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { deterministicGitSha } from '../lib/merge-train/crypto';
import { loadReplayCorpus } from '../lib/merge-train/replay-adapter';
import { runCorpusReplay } from '../lib/merge-train/replay-corpus';
import { runMergeTrainCli } from '../lib/merge-train/cli';
import { DEFAULT_RULESET_24519255_CHECKS } from '../lib/merge-train/types';

function makeFormatACorpus(dir: string): string {
  const p = path.join(dir, 'format-a.json');
  const data = {
    schema_version: '1.0.0',
    corpus_id: 'sample-historical-v1',
    program_id: 'SAMPLE-PROG',
    repository: {
      full_name: 'org/repo',
      default_branch: 'master',
      ruleset_24519255: { id: 24519255 },
      master_head_at_extraction: { sha: deterministicGitSha('base-a') },
    },
    merged_window_prs: [
      {
        number: 1001,
        title: 'Add parser option',
        pr_kind: 'ordinary',
        head_sha: deterministicGitSha('h1001'),
        merge_commit_sha: deterministicGitSha('m1001'),
        landed_tree_sha: deterministicGitSha('t1001'),
        created_at: '2026-12-14T07:00:00Z',
        merged_at: '2026-12-14T07:10:00Z',
        changed_file_paths: ['src/parser.ts'],
        workflow_runs_summary: { retried_runs_count: 1, ci_runner_minutes_total: 980, ci_runner_minutes_wasted: 14.5 },
        checks: { ruleset_24519255_all_green: true },
      },
      {
        number: 1002,
        title: 'Improve cache key',
        pr_kind: 'ordinary',
        head_sha: deterministicGitSha('h1002'),
        merge_commit_sha: deterministicGitSha('m1002'),
        landed_tree_sha: deterministicGitSha('t1002'),
        created_at: '2026-12-14T07:05:00Z',
        merged_at: '2026-12-14T07:20:00Z',
        changed_file_paths: ['src/cache.ts'],
        workflow_runs_summary: { retried_runs_count: 0, ci_runner_minutes_total: 960, ci_runner_minutes_wasted: 0 },
        checks: { ruleset_24519255_all_green: true },
      },
      {
        number: 1003,
        title: 'Polish formatter',
        pr_kind: 'ordinary',
        head_sha: deterministicGitSha('h1003'),
        merge_commit_sha: deterministicGitSha('m1003'),
        landed_tree_sha: deterministicGitSha('t1003'),
        created_at: '2026-12-14T07:08:00Z',
        merged_at: '2026-12-14T07:30:00Z',
        changed_file_paths: ['src/format.ts'],
        workflow_runs_summary: { retried_runs_count: 0, ci_runner_minutes_total: 950, ci_runner_minutes_wasted: 0 },
        checks: { ruleset_24519255_all_green: true },
      },
      {
        number: 1004,
        title: 'Release v0.60.900.0',
        pr_kind: 'release',
        head_sha: deterministicGitSha('h1004'),
        merge_commit_sha: deterministicGitSha('m1004'),
        landed_tree_sha: deterministicGitSha('t1004'),
        created_at: '2026-12-14T07:35:00Z',
        merged_at: '2026-12-14T07:45:00Z',
        changed_file_paths: ['VERSION', 'CHANGELOG.md'],
        workflow_runs_summary: { retried_runs_count: 0, ci_runner_minutes_total: 120, ci_runner_minutes_wasted: 0 },
        checks: { ruleset_24519255_all_green: true },
      },
    ],
  };
  fs.writeFileSync(p, JSON.stringify(data, null, 2));
  return p;
}

function makeFormatBCorpus(dir: string): { corpusPath: string; timelinePath: string } {
  const corpusPath = path.join(dir, 'format-b.json');
  const timelinePath = path.join(dir, 'timeline.ndjson');
  const data = {
    schema: 'adapter-replay/v1',
    program: 'SAMPLE-PROG',
    repository: { full_name: 'org/repo', target_branch: 'master', ruleset_id: 24519255 },
    landings: [
      {
        pr: 2001,
        title: 'Fix worker startup',
        kind: 'ordinary',
        writer_lane: 'sole-writer-1',
        reverted: true,
        reverts_pr: null,
        speculative_eligibility: { eligible_for_speculative_train: true, fail_closed_serial_reasons: [] },
        git: {
          pr_head_sha: deterministicGitSha('bh2001'),
          base_master_sha: deterministicGitSha('bb2000'),
          landed_sha: deterministicGitSha('bm2001'),
          landed_tree_sha: deterministicGitSha('bt2001'),
        },
        files: { paths: ['src/worker.ts'] },
        timestamps: { pr_created_utc: '2026-12-14T08:00:00Z', queue_eligible_utc: '2026-12-14T08:05:00Z', merged_utc: '2026-12-14T08:15:00Z' },
        ci_runs: { ci_reuse_hit_on_master_push: false, retries: [{ attempt: 2 }] },
        compute_runner_minutes: { pr_ci_min: 1000, retry_delta_min: 12.3, master_push_min: 1072.26, total_min: 2072.26 },
      },
      {
        pr: 2002,
        title: 'Add config option',
        kind: 'ordinary',
        writer_lane: 'sole-writer-1',
        reverted: false,
        reverts_pr: null,
        speculative_eligibility: { eligible_for_speculative_train: true, fail_closed_serial_reasons: [] },
        git: {
          pr_head_sha: deterministicGitSha('bh2002'),
          base_master_sha: deterministicGitSha('bm2001'),
          landed_sha: deterministicGitSha('bm2002'),
          landed_tree_sha: deterministicGitSha('bt2002'),
        },
        files: { paths: ['src/config.ts'] },
        timestamps: { pr_created_utc: '2026-12-14T08:02:00Z', queue_eligible_utc: '2026-12-14T08:06:00Z', merged_utc: '2026-12-14T08:25:00Z' },
        ci_runs: { ci_reuse_hit_on_master_push: true, retries: [] },
        compute_runner_minutes: { pr_ci_min: 980, retry_delta_min: 0, master_push_min: 43.26, total_min: 1023.26 },
      },
      {
        pr: 2003,
        title: 'Update workflow',
        kind: 'ordinary',
        writer_lane: 'sole-writer-1',
        reverted: false,
        reverts_pr: null,
        speculative_eligibility: { eligible_for_speculative_train: false, fail_closed_serial_reasons: ['touches_workflow'] },
        git: {
          pr_head_sha: deterministicGitSha('bh2003'),
          base_master_sha: deterministicGitSha('bm2002'),
          landed_sha: deterministicGitSha('bm2003'),
          landed_tree_sha: deterministicGitSha('bt2003'),
        },
        files: { paths: ['.github/workflows/test.yml'] },
        timestamps: { pr_created_utc: '2026-12-14T08:20:00Z', queue_eligible_utc: '2026-12-14T08:22:00Z', merged_utc: '2026-12-14T08:35:00Z' },
        ci_runs: { ci_reuse_hit_on_master_push: false, retries: [] },
        compute_runner_minutes: { pr_ci_min: 970, retry_delta_min: 0, master_push_min: 1072.26, total_min: 2042.26 },
      },
      {
        pr: 2004,
        title: 'Revert "Fix worker startup"',
        kind: 'revert',
        writer_lane: 'sole-writer-1',
        reverted: false,
        reverts_pr: 2001,
        speculative_eligibility: { eligible_for_speculative_train: false, fail_closed_serial_reasons: ['revert_pr'] },
        git: {
          pr_head_sha: deterministicGitSha('bh2004'),
          base_master_sha: deterministicGitSha('bm2003'),
          landed_sha: deterministicGitSha('bm2004'),
          landed_tree_sha: deterministicGitSha('bt2004'),
        },
        files: { paths: ['src/worker.ts'] },
        timestamps: { pr_created_utc: '2026-12-14T08:40:00Z', queue_eligible_utc: '2026-12-14T08:42:00Z', merged_utc: '2026-12-14T08:50:00Z' },
        ci_runs: { ci_reuse_hit_on_master_push: true, retries: [] },
        compute_runner_minutes: { pr_ci_min: 950, retry_delta_min: 0, master_push_min: 43.26, total_min: 993.26 },
      },
    ],
  };
  fs.writeFileSync(corpusPath, JSON.stringify(data, null, 2));
  fs.writeFileSync(
    timelinePath,
    `${JSON.stringify({ ts_utc: '2026-12-14T08:05:00Z', event_type: 'ci_dispatched', pr: 2001, writer_lane: 'sole-writer-1' })}\n`,
  );
  return { corpusPath, timelinePath };
}

describe('reducer-backed corpus replay and Draft 2020-12 shadow stream invariants', () => {
  test('replays Format A at depth 1, 2, 3 without coercing unobserved counterfactual combos to pass', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-mt-replay-a-'));
    try {
      const corpusPath = makeFormatACorpus(dir);
      const corpus = loadReplayCorpus({ corpusPath });
      expect(corpus.format).toBe('historical_window');
      expect(corpus.prs).toHaveLength(4);

      const d3 = runCorpusReplay({ corpus, maxDepth: 3, mergeMethod: 'squash' });
      expect(d3.summary.speculative_slots_evaluated).toBe(2);
      expect(d3.summary.unknown_speculative_outcomes).toBe(2);
      expect(d3.summary.release_barriers_enforced).toBe(1);
      expect(d3.stream.authority_mode).toBe('read_only_replay');
      expect(d3.stream.epistemic_class).toBe('SIMULATED_COUNTERFACTUAL');

      const slotsSeen = new Set(d3.stream.events.map((e) => e.slot_index));
      expect(slotsSeen.has(0)).toBe(true);
      expect(slotsSeen.has(1)).toBe(true);
      expect(slotsSeen.has(2)).toBe(true);

      for (const ev of d3.stream.events) {
        expect(ev.cas.merge_mutation_attempted).toBe(false);
        expect(ev.binding.ordered_ancestors).toHaveLength(ev.slot_index);
        expect(ev.binding.ordered_head_shas).toHaveLength(ev.slot_index + 1);
        expect(ev.binding.ordered_head_shas[ev.binding.ordered_head_shas.length - 1]).toBe(ev.binding.pr_head_sha);
        expect(ev.binding.required_checks_bound.ruleset_checks).toHaveLength(DEFAULT_RULESET_24519255_CHECKS.length);
        expect(ev.binding.required_checks_bound.speculative_green_substituted).toBe(false);
        if (ev.slot_index > 0) {
          expect(ev.speculative_ci_outcome).toBe('unknown');
          expect(ev.speculative_outcome_evidence).toBe('unobserved_counterfactual_unknown');
          expect(ev.predicted_vs_actual.mismatch_class).toBe('unobservable_unknown');
        }
        if (ev.invalidation_reason === 'retry_reenqueue' && ev.event_type === 'slot_invalidated') {
          expect(ev.timing.runner_minutes_wasted).toBeGreaterThan(0);
        }
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('replays Format B with timeline, attributes ci-reuse misses, and separates reverted ordinary PR from revert PR', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-mt-replay-b-'));
    try {
      const { corpusPath, timelinePath } = makeFormatBCorpus(dir);
      const corpus = loadReplayCorpus({ corpusPath, timelinePath });
      expect(corpus.format).toBe('landing_adapter');
      expect(corpus.soleProtectedWriter).toBe('sole-writer-1');
      expect(corpus.ciReuseSummary.missedCount).toBe(2);

      const d2 = runCorpusReplay({ corpus, maxDepth: 2, mergeMethod: 'squash' });
      expect(d2.summary.ordinary_prs).toBe(3);
      expect(d2.summary.revert_prs).toBe(1);
      expect(d2.summary.serial_only_prs).toBe(2);
      expect(d2.summary.ci_reuse_missed_count).toBe(2);

      const pr2001Events = d2.stream.events.filter((e) => e.pr_number === 2001);
      expect(pr2001Events.length).toBeGreaterThan(0);
      expect(pr2001Events[0].pr_kind).toBe('ordinary');
      expect(pr2001Events[0].predicted_vs_actual.actual_outcome).toBe('reverted_post_merge');

      const pr2004Events = d2.stream.events.filter((e) => e.pr_number === 2004);
      expect(pr2004Events[0].pr_kind).toBe('revert');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('fails closed with TRAIN_CORPUS_INVALID on corrupt corpus JSON with isolated GSTACK_STATE_ROOT', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-mt-bad-'));
    try {
      const badPath = path.join(dir, 'corrupt.json');
      fs.writeFileSync(badPath, '{ not valid json');
      const out: string[] = [];
      const code = runMergeTrainCli(['replay', '--corpus', badPath, '--json'], {
        stdout: (s) => out.push(s),
        stderr: () => {},
        env: { ...process.env, GSTACK_STATE_ROOT: dir },
      });
      expect(code).toBe(2);
      expect(JSON.parse(out.join('\n')).code).toBe('TRAIN_CORPUS_INVALID');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('sorts mixed timezone offsets chronologically and refuses non-green PRs to serial fallback without fabricating green checks', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-mt-tz-'));
    try {
      const corpusPath = path.join(dir, 'tz-red.json');
      fs.writeFileSync(
        corpusPath,
        JSON.stringify({
          corpus_id: 'tz-red-test',
          repository: 'garrytan/gbrain',
          merged_window_prs: [
            {
              number: 5002,
              title: 'feat: later UTC despite earlier wall-clock offset',
              merged_at_utc: '2026-01-01T05:00:00-08:00',
              created_at: '2026-01-01T04:00:00-08:00',
              required_checks_all_green: false,
            },
            {
              number: 5001,
              title: 'feat: earlier UTC',
              merged_at_utc: '2026-01-01T12:00:00Z',
              created_at: '2026-01-01T11:00:00Z',
              required_checks_all_green: true,
            },
          ],
        }),
      );
      const loaded = loadReplayCorpus({ corpusPath });
      // 12:00Z (PR 5001) comes BEFORE 05:00-08:00 == 13:00Z (PR 5002)
      expect(loaded.prs.map((p) => p.prNumber)).toEqual([5001, 5002]);
      const rep = runCorpusReplay({ corpus: loaded, maxDepth: 2, mergeMethod: 'squash' });
      const ev5002 = rep.stream.events.find((e) => e.pr_number === 5002)!;
      expect(ev5002.event_type).toBe('serial_fallback_triggered');
      expect(ev5002.binding.required_checks_bound.all_required_checks_green).toBe(false);
      expect(ev5002.binding.required_checks_bound.ruleset_checks.every((c) => c.conclusion === 'failure')).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
