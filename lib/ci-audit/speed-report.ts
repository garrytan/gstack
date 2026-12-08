import { escapePublicMarkdown } from './report';
import type { SpeedBottleneck, SpeedCacheLead, SpeedSection, SpeedShardGroup, SpeedStepHotspot } from './types';

function neutralizeMarkdownLinks(text: string): string {
  return text.replace(/!?\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)');
}

/** Escape Markdown table cells (pipes, newlines, and Markdown links/mentions/HTML in public-safe mode). */
export function escapeMarkdownTableCell(text: string, publicSafe: boolean, repoRoot?: string): string {
  let out = text.replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (publicSafe) {
    out = neutralizeMarkdownLinks(escapePublicMarkdown(out, repoRoot));
  }
  return out.replace(/\|/g, '\\|');
}

function scrubPublicSpeedText(text: string, root: string): string {
  return neutralizeMarkdownLinks(escapePublicMarkdown(text, root));
}

function sanitizeStep(st: SpeedStepHotspot, root: string): SpeedStepHotspot {
  return { ...st, name: scrubPublicSpeedText(st.name, root) };
}

function sanitizeBottleneck(b: SpeedBottleneck, root: string): SpeedBottleneck {
  return {
    ...b,
    workflow: scrubPublicSpeedText(b.workflow, root),
    job: scrubPublicSpeedText(b.job, root),
    job_id: b.job_id ? scrubPublicSpeedText(b.job_id, root) : undefined,
    lever: scrubPublicSpeedText(b.lever, root),
    top_steps: b.top_steps.map((st) => sanitizeStep(st, root)),
  };
}

function sanitizeShardGroup(sg: SpeedShardGroup, root: string): SpeedShardGroup {
  return {
    ...sg,
    workflow: scrubPublicSpeedText(sg.workflow, root),
    group: scrubPublicSpeedText(sg.group, root),
    os_family: scrubPublicSpeedText(sg.os_family, root),
    slowest_shard: scrubPublicSpeedText(sg.slowest_shard, root),
  };
}

function sanitizeCacheLead(cl: SpeedCacheLead, root: string): SpeedCacheLead {
  return {
    ...cl,
    workflow: scrubPublicSpeedText(cl.workflow, root),
    job: scrubPublicSpeedText(cl.job, root),
    step: scrubPublicSpeedText(cl.step, root),
    note: scrubPublicSpeedText(cl.note, root),
  };
}

/** Deep-scrub every string leaf in SpeedSection (including fleet per_repo sections) for --public-safe. */
export function sanitizeSpeedForPublic(speed: SpeedSection, repoRoot: string): SpeedSection {
  return {
    ...speed,
    repo: scrubPublicSpeedText(speed.repo, repoRoot),
    workflows_profiled: speed.workflows_profiled.map((w) => scrubPublicSpeedText(w, repoRoot)),
    long_pole_job: speed.long_pole_job ? scrubPublicSpeedText(speed.long_pole_job, repoRoot) : null,
    bottlenecks: speed.bottlenecks.map((b) => sanitizeBottleneck(b, repoRoot)),
    top_steps: speed.top_steps.map((st) => sanitizeStep(st, repoRoot)),
    shard_groups: speed.shard_groups.map((sg) => sanitizeShardGroup(sg, repoRoot)),
    queue_wait: {
      ...speed.queue_wait,
      note: scrubPublicSpeedText(speed.queue_wait.note, repoRoot),
    },
    cache_leads: speed.cache_leads.map((cl) => sanitizeCacheLead(cl, repoRoot)),
    ...(speed.note ? { note: scrubPublicSpeedText(speed.note, repoRoot) } : {}),
    ...(speed.per_repo ? { per_repo: speed.per_repo.map((sub) => sanitizeSpeedForPublic(sub, repoRoot)) } : {}),
  };
}

function fmtSec(val: number | null): string {
  return val === null ? 'n/a' : `${val}s`;
}

function fmtTokenNum(val: number | null): string {
  return val === null ? 'null' : String(val);
}

/**
 * Stable single-line speed trailer emitted immediately before the unchanged final CI_AUDIT: line.
 * Single-token fields come first; JSON-quoted long_pole="..." (or null) comes last.
 */
export function formatSpeedSummaryLine(speed: SpeedSection): string {
  const longPoleTok = speed.long_pole_job === null ? 'null' : JSON.stringify(speed.long_pole_job);
  return [
    'CI_AUDIT_SPEED:',
    `wall_p50_s=${fmtTokenNum(speed.wall_p50_s)}`,
    `wall_p95_s=${fmtTokenNum(speed.wall_p95_s)}`,
    `waiting_p95_s=${fmtTokenNum(speed.waiting_p95_s)}`,
    `runs=${speed.runs_analyzed}`,
    `heads=${speed.distinct_heads}`,
    `sampling=${speed.sampling_basis}`,
    `long_pole=${longPoleTok}`,
  ].join(' ');
}

/** Render the Markdown PR Critical-Path & Speed section (with GFM table cell escaping). */
export function renderSpeedMarkdownSection(speed: SpeedSection, publicSafe: boolean, repoRoot?: string): string[] {
  const cell = (s: string) => escapeMarkdownTableCell(s, publicSafe, repoRoot);
  const lines: string[] = [];
  lines.push('');
  lines.push(`## PR Speed & Critical Path (${cell(speed.repo)})`);
  lines.push(
    `Window: ${speed.window_start.slice(0, 10)}..${speed.window_end.slice(0, 10)} | ` +
    `Basis: ${speed.sampling_basis} (${speed.gate_basis}) | Steps: ${speed.step_breakdown} | ` +
    `Green runs: ${speed.runs_analyzed} across ${speed.distinct_heads} head(s) ` +
    `(excluded: ${speed.runs_excluded_cancelled} cancelled, ${speed.runs_excluded_failed} failed)`,
  );
  if (speed.api_calls) {
    lines.push(
      `API calls: list=${speed.api_calls.list}, jobs=${speed.api_calls.jobs}, ` +
      `remote_workflows=${speed.api_calls.remote_workflows}, cache_hits=${speed.api_calls.cache_hits}`,
    );
  }
  if (speed.note) {
    lines.push(`Note: ${cell(speed.note)}`);
  }

  lines.push('');
  lines.push('| Phase | p50 | p95 |');
  lines.push('| --- | ---: | ---: |');
  lines.push(`| Waiting (queue) | ${fmtSec(speed.waiting_p50_s)} | ${fmtSec(speed.waiting_p95_s)} |`);
  lines.push(`| Setup (checkout/cache/install) | ${fmtSec(speed.setup_p50_s)} | ${fmtSec(speed.setup_p95_s)} |`);
  lines.push(`| Running (tests/build/lint) | ${fmtSec(speed.running_p50_s)} | ${fmtSec(speed.running_p95_s)} |`);
  lines.push(`| PR Wall Clock (attempt-1 green) | ${fmtSec(speed.wall_p50_s)} | ${fmtSec(speed.wall_p95_s)} |`);

  if (speed.rerun_rate_pct !== null || speed.effective_commit_to_green_p95_s !== null) {
    lines.push(
      `Rerun rate: ${speed.rerun_rate_pct ?? 'n/a'}% | Effective commit-to-green p95: ${fmtSec(speed.effective_commit_to_green_p95_s)}`,
    );
  }

  if (speed.bottlenecks.length > 0) {
    lines.push('');
    lines.push('### Ranked Critical-Path Bottlenecks');
    lines.push('| # | Job | Workflow | Active p50/p95 | Crit-Path Saved | Local Saved | Cost Delta | Lever |');
    lines.push('| ---: | --- | --- | --- | ---: | ---: | --- | --- |');
    for (const b of speed.bottlenecks) {
      const costDelta = b.estimated_delta_runner_min !== null
        ? `${b.estimated_delta_runner_min >= 0 ? '+' : ''}${b.estimated_delta_runner_min} min${b.estimated_delta_usd !== null ? ` ($${b.estimated_delta_usd.toFixed(3)})` : ''}`
        : 'n/a';
      lines.push(
        `| ${b.rank} | ${cell(b.job)} | ${cell(b.workflow)} | ${b.active_p50_s}s / ${b.active_p95_s}s | ${fmtSec(b.critical_path_saved_p50_s)} | ${fmtSec(b.job_local_saved_p50_s)} | ${cell(costDelta)} | ${cell(b.lever)} |`,
      );
    }
  }

  if (speed.top_steps.length > 0) {
    lines.push('');
    lines.push(`### Slowest Steps (${cell(speed.long_pole_job ?? 'long pole')})`);
    lines.push('| Step | Bucket | p50 | p95 | Share |');
    lines.push('| --- | --- | ---: | ---: | ---: |');
    for (const st of speed.top_steps) {
      lines.push(`| ${cell(st.name)} | ${st.bucket} | ${st.p50_s}s | ${st.p95_s}s | ${st.share_of_job_pct}% |`);
    }
  }

  if (speed.shard_groups.length > 0) {
    lines.push('');
    lines.push('### Shard Balance');
    lines.push('| Group | OS | Shards | Max p50 | Median p50 | Skew | Wasted Tail | Slowest Shard |');
    lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |');
    for (const sg of speed.shard_groups) {
      lines.push(
        `| ${cell(sg.group)} | ${cell(sg.os_family)} | ${sg.shard_count} | ${sg.max_shard_p50_s}s | ${sg.median_shard_p50_s}s | ${sg.skew_ratio_p50}x | ${sg.wasted_tail_p50_s}s | ${cell(sg.slowest_shard)} |`,
      );
    }
  }

  lines.push('');
  lines.push(`Queue Wait: ${cell(speed.queue_wait.note)}`);

  if (speed.cache_leads.length > 0) {
    lines.push('');
    lines.push('### Advisory Cache Leads (Non-Blocking)');
    for (const cl of speed.cache_leads) {
      lines.push(`- ${cell(cl.job)} / ${cell(cl.step)}: restore p50 ${cl.cache_p50_s}s — ${cell(cl.note)}`);
    }
  }

  if (speed.per_repo && speed.per_repo.length > 1) {
    for (const sub of speed.per_repo) {
      lines.push(...renderSpeedMarkdownSection(sub, publicSafe, repoRoot));
    }
  }

  return lines;
}
