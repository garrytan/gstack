import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { deterministicGitSha } from '../lib/merge-train/crypto';
import { loadReplayCorpus } from '../lib/merge-train/replay-adapter';
import { runCorpusReplay } from '../lib/merge-train/replay-corpus';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeTempJson(name: string, data: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-train-replay-'));
  tempDirs.push(dir);
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
  return file;
}

describe('replay corpus adapter (Format A and Format B) and reducer-backed replay invariants', () => {
  test('Format A (merged_window_prs) sorts chronologically and runs reducer-backed replay at depths 1, 2, and 3', () => {
    const corpusPath = writeTempJson('format-a.json', {
      corpus_id: 'synthetic-window-v1',
      repository: { full_name: 'org/sample-repo', default_branch: 'master', ruleset_id: 24519255 },
      sole_protected_writer: 'primary-merge-lane',
      merged_window_prs: [
        {
          number: 103,
          title: 'feat: third ordinary PR',
          head_sha: deterministicGitSha('h103'),
          merge_commit_sha: deterministicGitSha('m103'),
          created_at: '2026-12-01T00:05:00Z',
          merged_at: '2026-12-01T00:30:00Z',
          changed_file_paths: ['src/c.ts'],
          checks: { ruleset_24519255_all_green: true, ci_job_runner_minutes_observed: 90 },
        },
        {
          number: 101,
          title: 'feat: first ordinary PR',
          head_sha: deterministicGitSha('h101'),
          merge_commit_sha: deterministicGitSha('m101'),
          created_at: '2026-12-01T00:00:00Z',
          merged_at: '2026-12-01T00:10:00Z',
          changed_file_paths: ['src/a.ts'],
          checks: { ruleset_24519255_all_green: true, ci_job_runner_minutes_observed: 80 },
        },
        {
          number: 102,
          title: 'feat: second ordinary PR',
          head_sha: deterministicGitSha('h102'),
          merge_commit_sha: deterministicGitSha('m102'),
          created_at: '2026-12-01T00:02:00Z',
          merged_at: '2026-12-01T00:20:00Z',
          changed_file_paths: ['src/b.ts'],
          checks: { ruleset_24519255_all_green: true, ci_job_runner_minutes_observed: 85 },
        },
        {
          number: 104,
          title: 'Release: v1.2.3',
          pr_kind: 'release',
          head_sha: deterministicGitSha('h104'),
          merge_commit_sha: deterministicGitSha('m104'),
          created_at: '2026-12-01T00:35:00Z',
          merged_at: '2026-12-01T00:40:00Z',
          changed_file_paths: ['VERSION', 'CHANGELOG.md'],
          checks: { ruleset_24519255_all_green: true, ci_job_runner_minutes_observed: 20 },
        },
      ],
    });

    const corpus = loadReplayCorpus({ corpusPath });
    expect(corpus.format).toBe('historical_window');
    expect(corpus.prs.map((p) => p.prNumber)).toEqual([101, 102, 103, 104]);
    expect(corpus.soleProtectedWriter).toBe('primary-merge-lane');

    const d1 = runCorpusReplay({ corpus, maxDepth: 1, mergeMethod: 'squash' });
    const d2 = runCorpusReplay({ corpus, maxDepth: 2, mergeMethod: 'squash' });
    const d3 = runCorpusReplay({ corpus, maxDepth: 3, mergeMethod: 'squash' });

    expect(d1.summary.reducer_landed_count).toBe(4);
    expect(d1.summary.speculative_slots_evaluated).toBe(0);
    expect(d2.summary.reducer_landed_count).toBe(4);
    expect(d2.summary.speculative_slots_evaluated).toBe(1);
    expect(d3.summary.reducer_landed_count).toBe(4);
    expect(d3.summary.speculative_slots_evaluated).toBe(2);
    expect(d3.summary.release_barriers_enforced).toBe(1);
    expect(d3.stream.events.every((e) => e.cas.merge_mutation_attempted === false)).toBe(true);
    expect(d3.stream.events.every((e) => Object.values(e.safety_flags).every((v) => v === false))).toBe(true);
  });

  test('Format B (landings + NDJSON timeline) tracks ci_reuse misses, -merge fallback, and bounded shadow cap', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-train-b-'));
    tempDirs.push(dir);
    const corpusPath = path.join(dir, 'landings.json');
    const timelinePath = path.join(dir, 'timeline.ndjson');

    fs.writeFileSync(timelinePath, [
      JSON.stringify({ ts_utc: '2026-12-02T00:00:00Z', event_type: 'merge_started', pr: 201, writer_id: 'serial-lane-1' }),
      JSON.stringify({ ts_utc: '2026-12-02T00:15:00Z', event_type: 'merge_completed', pr: 202, writer_id: 'serial-lane-1' }),
    ].join('\n'));

    fs.writeFileSync(corpusPath, JSON.stringify({
      corpus_id: 'landing-sample-v1',
      repository: 'org/sample-repo',
      target_branch: 'master',
      landings: [
        {
          pr: 201,
          title: 'feat: edit nomerge plugin file A',
          git: { pr_head_sha: deterministicGitSha('h201'), landed_sha: deterministicGitSha('m201'), landed_tree_sha: deterministicGitSha('t201') },
          timestamps: { pr_created_utc: '2026-12-02T00:00:00Z', merged_utc: '2026-12-02T00:05:00Z' },
          changed_file_paths: ['plugins/gbrain-context-engine/index.js'],
          ci_runs: { ci_reuse_hit_on_master_push: false, retries: [] },
          compute_runner_minutes: { pr_ci_min: 100, master_push_min: 75, retry_delta_min: 0 },
        },
        {
          pr: 202,
          title: 'feat: edit nomerge plugin file B (overlaps A)',
          git: { pr_head_sha: deterministicGitSha('h202'), landed_sha: deterministicGitSha('m202'), landed_tree_sha: deterministicGitSha('t202') },
          timestamps: { pr_created_utc: '2026-12-02T00:01:00Z', merged_utc: '2026-12-02T00:15:00Z' },
          changed_file_paths: ['plugins/gbrain-context-engine/index.js'],
          ci_runs: { ci_reuse_hit_on_master_push: true, retries: [] },
          compute_runner_minutes: { pr_ci_min: 100, master_push_min: 0, retry_delta_min: 0 },
        },
      ],
    }));

    const corpus = loadReplayCorpus({ corpusPath, timelinePath });
    expect(corpus.format).toBe('landing_adapter');
    expect(corpus.soleProtectedWriter).toBe('serial-lane-1');
    expect(corpus.ciReuseSummary).toEqual({ totalObserved: 2, missedCount: 1, missedPostMergeRunnerMin: 75 });

    // Bounded live shadow allows max_depth=2 and refuses max_depth=3
    expect(() => runCorpusReplay({ corpus, maxDepth: 3, mergeMethod: 'squash', runMode: 'stage2_bounded_live_shadow' })).toThrow('TRAIN_SHADOW_DEPTH_EXCEEDED');
    const shadow = runCorpusReplay({ corpus, maxDepth: 2, mergeMethod: 'squash', runMode: 'stage2_bounded_live_shadow' });
    expect(shadow.stream.authority_mode).toBe('shadow_zero_merge_authority');
    expect(shadow.stream.epistemic_class).toBe('BOUNDED_LIVE_SHADOW');
    // Second overlapping -merge PR fell back to serial_fallback_triggered
    expect(shadow.stream.events.some((e) => e.pr_number === 202 && e.event_type === 'serial_fallback_triggered')).toBe(true);
  });

  test('retry at Slot 0 lands both PRs cleanly and never clamps speculative slot_index downward to 0', () => {
    const corpusPath = writeTempJson('retry-batch.json', {
      corpus_id: 'retry-order-test',
      repository: 'org/sample-repo',
      target_branch: 'master',
      merged_window_prs: [
        {
          number: 301,
          title: 'feat: flaky slot-0 PR with retry',
          head_sha: deterministicGitSha('h301'),
          merge_commit_sha: deterministicGitSha('m301'),
          created_at: '2026-12-03T00:00:00Z',
          merged_at: '2026-12-03T00:10:00Z',
          changed_file_paths: ['src/retry-a.ts'],
          workflow_runs_summary: { retried_runs_count: 1, ci_runner_minutes_total: 60, ci_runner_minutes_wasted: 10 },
          checks: { ruleset_24519255_all_green: true },
        },
        {
          number: 302,
          title: 'feat: clean speculative slot-1 PR',
          head_sha: deterministicGitSha('h302'),
          merge_commit_sha: deterministicGitSha('m302'),
          created_at: '2026-12-03T00:01:00Z',
          merged_at: '2026-12-03T00:12:00Z',
          changed_file_paths: ['src/retry-b.ts'],
          workflow_runs_summary: { retried_runs_count: 0, ci_runner_minutes_total: 60, ci_runner_minutes_wasted: 0 },
          checks: { ruleset_24519255_all_green: true },
        },
        {
          number: 303,
          title: 'feat: clean slot-0 PR after retry',
          head_sha: deterministicGitSha('h303'),
          merge_commit_sha: deterministicGitSha('m303'),
          created_at: '2026-12-03T00:15:00Z',
          merged_at: '2026-12-03T00:20:00Z',
          changed_file_paths: ['src/retry-c.ts'],
          checks: { ruleset_24519255_all_green: true },
        },
        {
          number: 304,
          title: 'feat: clean slot-1 PR after retry',
          head_sha: deterministicGitSha('h304'),
          merge_commit_sha: deterministicGitSha('m304'),
          created_at: '2026-12-03T00:16:00Z',
          merged_at: '2026-12-03T00:25:00Z',
          changed_file_paths: ['src/retry-d.ts'],
          checks: { ruleset_24519255_all_green: true },
        },
      ],
    });

    const corpus = loadReplayCorpus({ corpusPath });
    const res = runCorpusReplay({ corpus, maxDepth: 2, mergeMethod: 'squash' });

    // Both PR 301 (retried) and PR 302 (shifted to Slot 0) advance cleanly through CAS, plus 303 and 304
    expect(res.summary.reducer_landed_count).toBe(4);
    expect(res.summary.retry_prs).toBe(1);

    // Every speculative event (unobserved_counterfactual_unknown) must keep slot_index >= 1 (never clamped to 0!)
    const specEvents = res.stream.events.filter((e) => e.speculative_outcome_evidence === 'unobserved_counterfactual_unknown');
    expect(specEvents.length).toBeGreaterThan(0);
    for (const ev of specEvents) {
      expect(ev.slot_index).toBeGreaterThanOrEqual(1);
      expect(ev.binding.ordered_ancestors).toHaveLength(ev.slot_index);
      expect(ev.speculative_ci_outcome).toBe('unknown');
    }

    // Verify malformed JSON roots throw cleanly
    const badPath = writeTempJson('bad.json', [1, 2, 3]);
    expect(() => loadReplayCorpus({ corpusPath: badPath })).toThrow('corpus JSON root must be an object');
  });
});
