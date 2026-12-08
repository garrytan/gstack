import { parseEpochMs, type HistoryJobStep, type NormalizedJob as HistoryJob } from '../github-actions-normalize';
import type { SpeedStepBucket, SpeedStepHotspot } from './types';
import type { WorkflowJob, WorkflowStep } from './yaml';

export interface StepDurationSample {
  name: string;
  bucket: SpeedStepBucket;
  duration_s: number;
}

export interface JobStepBreakdown {
  waiting_s: number | null;
  active_s: number | null;
  setup_s: number | null;
  running_s: number | null;
  unclassified_active_s: number | null;
  unattributed_boot_s: number | null;
  checkout_s: number;
  cache_restore_s: number;
  cache_save_s: number;
  install_s: number;
  sawInstallStep: boolean;
  stepBreakdownAvailable: boolean;
  clockSkewClamped: number;
  steps: StepDurationSample[];
}

export interface ParsedShardIdentity {
  group: string;
  shardLabel: string;
  classification: 'explicit_axis' | 'config_group';
}

const EXPLICIT_RUNNING_RE = /\b(?:test|tests|spec|specs|jest|vitest|pytest|playwright\s+test|cypress|e2e|unit\s+test|integration\s+test|build|compile|bundle|typecheck|type-check|tsc|lint|eslint|oxlint|biome|ruff|flake8|mypy|pyright|clippy|check|verify|audit|bench|benchmark|read\s+.*version|compute\s+.*key|hash\s+.*key|cache\s+key|browser\s+cache\s+key)\b/i;
const POST_CACHE_SAVE_RE = /^post\s+(?:run\s+)?(?:actions\/cache|cache\b)/i;
const POST_CHECKOUT_RE = /^post\s+(?:run\s+)?(?:actions\/checkout|checkout\b)/i;
const RUNNER_BOOKKEEPING_RE = /^(?:set up job|complete job|set up runner)$/i;
const CHECKOUT_NAME_RE = /(?:^|\b)(?:run\s+)?(?:actions\/checkout|checkout\b|check\s+out\b)/i;
const CACHE_SAVE_NAME_RE = /(?:actions\/cache\/save|save\s+.*cache|upload\s+.*cache)/i;
const CACHE_RESTORE_NAME_RE = /(?:actions\/cache(?:\/restore)?|restore\s+.*cache|\bcache\b)/i;
const INSTALL_NAME_RE = /\b(?:install\s+dependenc(?:y|ies)|install\s+packages|install\s+deps|npm\s+(?:ci|install)|pnpm\s+(?:i|install)|yarn\s+install|bun\s+install|pip\s+install|uv\s+sync|poetry\s+install|bundle\s+install|composer\s+install|go\s+mod\s+download|cargo\s+fetch)\b/i;
const INSTALL_CMD_RE = /\b(?:npm\s+(?:ci|install)|pnpm\s+(?:i|install)|yarn(?:\s+install)?|bun\s+install|pip\s+install|uv\s+sync|poetry\s+install|bundle\s+install|composer\s+install|go\s+mod\s+download|cargo\s+fetch)\b/i;
const SETUP_NAME_RE = /(?:^|\b)(?:set\s*up\s+(?:node|bun|python|go|rust|ruby|java|dotnet|pnpm|uv|php|xcode|android)|actions\/setup-|oven-sh\/setup-bun|astral-sh\/setup-uv|pnpm\/action-setup|ruby\/setup-ruby)/i;

const EXPLICIT_SHARD_KEYWORD_RE = /(?:^|[\s,:/_-])(?:shard|slice|chunk|partition|bucket|split)(?:[\s_#:-]*\d+|[\s_#:-]+[a-z0-9]+)?(?:$|\s|,|\/)/i;
const FRACTION_SHARD_RE = /^\d{1,3}\s*\/\s*\d{1,3}$/;

/** Nearest-rank percentile (1..100) returning null on empty input. */
export function nearestRankPercentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  const idx = Math.max(0, Math.min(sorted.length - 1, rank - 1));
  return Number(sorted[idx]!.toFixed(2));
}

function classifyByYamlAction(uses: string | undefined): SpeedStepBucket | null {
  if (!uses) return null;
  const action = uses.trim().split('@')[0]!.toLowerCase();
  if (action === 'actions/checkout') return 'checkout';
  if (action === 'actions/cache/save') return 'cache_save';
  if (action === 'actions/cache' || action === 'actions/cache/restore') return 'cache_restore';
  if (
    action.startsWith('actions/setup-') ||
    action === 'oven-sh/setup-bun' ||
    action === 'astral-sh/setup-uv' ||
    action === 'pnpm/action-setup' ||
    action === 'ruby/setup-ruby' ||
    action === 'dtolnay/rust-toolchain' ||
    action === 'swatinem/rust-cache'
  ) {
    return 'setup';
  }
  return null;
}

/**
 * Classify a runtime step into setup/running buckets.
 * Uses unambiguous YAML WorkflowStep.uses first, and matches explicit test/build/lint/metadata
 * patterns BEFORE generic install/cache regexes so steps like "Read the Playwright version for
 * the browser cache key" or "Test install.sh" are never misclassified as cache/install.
 */
export function classifyStepBucket(
  stepName: string,
  yamlStep?: WorkflowStep,
  extraSetupPatterns?: RegExp[],
): SpeedStepBucket {
  const name = stepName.trim();
  if (POST_CACHE_SAVE_RE.test(name)) return 'cache_save';
  if (POST_CHECKOUT_RE.test(name)) return 'checkout';
  if (RUNNER_BOOKKEEPING_RE.test(name)) return 'setup';

  const fromYaml = classifyByYamlAction(yamlStep?.uses);
  if (fromYaml) return fromYaml;

  if (EXPLICIT_RUNNING_RE.test(name)) return 'running';

  if (extraSetupPatterns && extraSetupPatterns.some((re) => re.test(name))) {
    return 'setup';
  }
  if (CHECKOUT_NAME_RE.test(name)) return 'checkout';
  if (CACHE_SAVE_NAME_RE.test(name)) return 'cache_save';
  if (CACHE_RESTORE_NAME_RE.test(name)) return 'cache_restore';
  if (INSTALL_NAME_RE.test(name)) return 'install';
  if (yamlStep?.run && INSTALL_CMD_RE.test(yamlStep.run) && !EXPLICIT_RUNNING_RE.test(yamlStep.run)) {
    return 'install';
  }
  if (SETUP_NAME_RE.test(name)) return 'setup';

  return 'running';
}

function isSetupBucket(b: SpeedStepBucket): boolean {
  return b !== 'running';
}

function buildUniqueYamlStepIndex(yamlJob?: WorkflowJob): Map<string, WorkflowStep> {
  const byName = new Map<string, WorkflowStep | null>();
  if (!yamlJob) return new Map();
  for (const st of yamlJob.steps) {
    const key = st.name?.trim().toLowerCase();
    if (!key) continue;
    byName.set(key, byName.has(key) ? null : st);
  }
  const unique = new Map<string, WorkflowStep>();
  for (const [k, v] of byName.entries()) {
    if (v) unique.set(k, v);
  }
  return unique;
}

function rawStepSpan(step: HistoryJobStep): { startMs: number; endMs: number; durS: number; clamped: boolean } | null {
  const sMs = parseEpochMs(step.started_at);
  const eMs = parseEpochMs(step.completed_at);
  if (sMs === null || eMs === null) return null;
  if (eMs < sMs) return { startMs: sMs, endMs: sMs, durS: 0, clamped: true };
  return { startMs: sMs, endMs: eMs, durS: (eMs - sMs) / 1000, clamped: false };
}

/**
 * Compute waiting, active, setup, running, and per-step durations for one HistoryJob.
 * Enforces strict parseEpochMs null-safety, clock-skew clamping, unattributed runner boot gap,
 * proportional 1s-rounding scaling so setup + running <= active, and null separation when
 * job.steps is absent/empty.
 */
export function computeJobStepBreakdown(
  job: HistoryJob,
  matchedYamlJob?: WorkflowJob,
  extraSetupPatterns?: RegExp[],
): JobStepBreakdown {
  let clockSkewClamped = 0;
  const createdMs = parseEpochMs(job.created_at);
  const startedMs = parseEpochMs(job.started_at);
  const completedMs = parseEpochMs(job.completed_at);

  let waitingS: number | null = null;
  if (createdMs !== null && startedMs !== null) {
    if (startedMs < createdMs) {
      clockSkewClamped++;
      waitingS = 0;
    } else {
      waitingS = (startedMs - createdMs) / 1000;
    }
  }

  let activeS: number | null = null;
  if (startedMs !== null && completedMs !== null) {
    if (completedMs < startedMs) {
      clockSkewClamped++;
      activeS = 0;
    } else {
      activeS = (completedMs - startedMs) / 1000;
    }
  }

  if (activeS === null || !Array.isArray(job.steps) || job.steps.length === 0) {
    return {
      waiting_s: waitingS,
      active_s: activeS,
      setup_s: null,
      running_s: null,
      unclassified_active_s: activeS,
      unattributed_boot_s: null,
      checkout_s: 0,
      cache_restore_s: 0,
      cache_save_s: 0,
      install_s: 0,
      sawInstallStep: false,
      stepBreakdownAvailable: false,
      clockSkewClamped,
      steps: [],
    };
  }

  const yamlSteps = buildUniqueYamlStepIndex(matchedYamlJob);
  const rawSteps: StepDurationSample[] = [];
  let firstValidStepStartMs: number | null = null;
  const buckets: Record<SpeedStepBucket, number> = {
    checkout: 0,
    cache_restore: 0,
    cache_save: 0,
    install: 0,
    setup: 0,
    running: 0,
  };

  for (const st of job.steps) {
    const span = rawStepSpan(st);
    if (!span) continue;
    if (span.clamped) clockSkewClamped++;
    if (firstValidStepStartMs === null || span.startMs < firstValidStepStartMs) {
      firstValidStepStartMs = span.startMs;
    }
    const yamlMatch = yamlSteps.get(st.name.trim().toLowerCase());
    const bucket = classifyStepBucket(st.name, yamlMatch, extraSetupPatterns);
    buckets[bucket] += span.durS;
    rawSteps.push({ name: st.name, bucket, duration_s: span.durS });
  }

  if (rawSteps.length === 0) {
    return {
      waiting_s: waitingS,
      active_s: activeS,
      setup_s: null,
      running_s: null,
      unclassified_active_s: activeS,
      unattributed_boot_s: null,
      checkout_s: 0,
      cache_restore_s: 0,
      cache_save_s: 0,
      install_s: 0,
      sawInstallStep: false,
      stepBreakdownAvailable: false,
      clockSkewClamped,
      steps: [],
    };
  }

  let unattributedBootS = 0;
  if (startedMs !== null && firstValidStepStartMs !== null) {
    const rawGap = (firstValidStepStartMs - startedMs) / 1000;
    if (rawGap < 0) clockSkewClamped++;
    unattributedBootS = Math.max(0, Math.min(rawGap, activeS));
  }

  const sumSteps = Object.values(buckets).reduce((a, b) => a + b, 0);
  const totalWithBoot = sumSteps + unattributedBootS;
  const scale = totalWithBoot > activeS && totalWithBoot > 0 ? activeS / totalWithBoot : 1;

  const scaledBuckets: Record<SpeedStepBucket, number> = {
    checkout: buckets.checkout * scale,
    cache_restore: buckets.cache_restore * scale,
    cache_save: buckets.cache_save * scale,
    install: buckets.install * scale,
    setup: buckets.setup * scale,
    running: buckets.running * scale,
  };
  const scaledBoot = unattributedBootS * scale;
  const scaledSteps = scale < 1
    ? rawSteps.map((s) => ({ ...s, duration_s: Number((s.duration_s * scale).toFixed(2)) }))
    : rawSteps.map((s) => ({ ...s, duration_s: Number(s.duration_s.toFixed(2)) }));

  const rawSetup =
    scaledBuckets.checkout +
    scaledBuckets.cache_restore +
    scaledBuckets.cache_save +
    scaledBuckets.install +
    scaledBuckets.setup +
    scaledBoot;
  const setupS = Math.min(activeS, rawSetup);
  const runningS = Math.min(Math.max(0, activeS - setupS), scaledBuckets.running);

  return {
    waiting_s: waitingS,
    active_s: activeS,
    setup_s: Number(setupS.toFixed(2)),
    running_s: Number(runningS.toFixed(2)),
    unclassified_active_s: 0,
    unattributed_boot_s: Number(scaledBoot.toFixed(2)),
    checkout_s: Number(scaledBuckets.checkout.toFixed(2)),
    cache_restore_s: Number(scaledBuckets.cache_restore.toFixed(2)),
    cache_save_s: Number(scaledBuckets.cache_save.toFixed(2)),
    install_s: Number(scaledBuckets.install.toFixed(2)),
    sawInstallStep: rawSteps.some((s) => s.bucket === 'install'),
    stepBreakdownAvailable: true,
    clockSkewClamped,
    steps: scaledSteps,
  };
}

/** Infer runner OS family from GitHub job.labels so shards only group within identical OS. */
export function inferOsFamily(labels: string[]): 'linux' | 'macos' | 'windows' | 'unknown' {
  for (const raw of labels) {
    const l = raw.toLowerCase();
    if (l.includes('macos') || l.includes('darwin') || l.includes('osx')) return 'macos';
    if (l.includes('windows') || l.includes('win32')) return 'windows';
    if (l.includes('ubuntu') || l.includes('linux') || l.includes('ubicloud')) return 'linux';
  }
  return 'unknown';
}

function extractTrailingBracketSuffixLinear(text: string): { prefix: string; inner: string } | null {
  const trimmed = text.trim();
  if (trimmed.length < 4) return null;
  const close = trimmed[trimmed.length - 1];
  const open = close === ')' ? '(' : close === ']' ? '[' : null;
  if (!open) return null;

  let depth = 0;
  let openIdx = -1;
  for (let i = trimmed.length - 1; i >= 0; i--) {
    const ch = trimmed[i];
    if (ch === close) depth++;
    else if (ch === open) {
      depth--;
      if (depth === 0) {
        openIdx = i;
        break;
      }
    }
  }
  if (openIdx <= 0) return null;
  const prefix = trimmed.slice(0, openIdx).trim();
  const inner = trimmed.slice(openIdx + 1, trimmed.length - 1).trim();
  if (!prefix || !inner) return null;
  return { prefix, inner };
}

function isExplicitPartitionToken(token: string): boolean {
  const t = token.trim();
  if (!t || t.length > 128) return false;
  if (FRACTION_SHARD_RE.test(t)) return true;
  if (EXPLICIT_SHARD_KEYWORD_RE.test(t)) return true;
  return false;
}

/**
 * Linear-time (ReDoS-proof) shard identity parser.
 * Never treats bare numeric version matrices (e.g. "test (20)", "test (22)", "test (24)")
 * as interchangeable shards unless backed by an explicit partition keyword, YAML shard axis,
 * or explicit config speed.shard_groups entry.
 */
export function parseShardIdentityLinear(
  runtimeJobName: string,
  yamlJob?: WorkflowJob,
  configShardGroups?: Record<string, string[]>,
): ParsedShardIdentity | null {
  const trimmed = runtimeJobName.trim();
  if (!trimmed) return null;

  if (configShardGroups) {
    const low = trimmed.toLowerCase();
    for (const [groupName, members] of Object.entries(configShardGroups)) {
      if (members.some((m) => m.trim().toLowerCase() === low)) {
        return { group: groupName, shardLabel: trimmed, classification: 'config_group' };
      }
    }
  }

  const bracket = extractTrailingBracketSuffixLinear(trimmed);
  if (bracket) {
    const parts = bracket.inner.split(',').map((p) => p.trim()).filter(Boolean);
    const hasExplicitPart = parts.some(isExplicitPartitionToken);
    const hasYamlShardAxis = Boolean(yamlJob?.matrix?.hasExplicitShardAxis);
    if (hasExplicitPart || hasYamlShardAxis) {
      return {
        group: bracket.prefix,
        shardLabel: bracket.inner,
        classification: 'explicit_axis',
      };
    }
    return null;
  }

  // Linear scan for trailing " - shard 1" / " shard-2" / " 1/4" without backtracking.
  const spaceIdx = trimmed.lastIndexOf(' ');
  if (spaceIdx > 0) {
    const tail = trimmed.slice(spaceIdx + 1).trim();
    if (FRACTION_SHARD_RE.test(tail)) {
      const prefix = trimmed.slice(0, spaceIdx).replace(/[-–—:]+$/, '').trim();
      if (prefix) return { group: prefix, shardLabel: tail, classification: 'explicit_axis' };
    }
    const lower = trimmed.toLowerCase();
    for (const kw of ['shard', 'slice', 'chunk', 'partition', 'bucket', 'split']) {
      const kwIdx = lower.lastIndexOf(kw);
      if (kwIdx <= 0) continue;
      const before = lower[kwIdx - 1]!;
      if (before !== ' ' && before !== '-' && before !== '_' && before !== '/') continue;
      const suffix = trimmed.slice(kwIdx);
      if (suffix.length <= 32 && isExplicitPartitionToken(suffix)) {
        const prefix = trimmed.slice(0, kwIdx).replace(/[\s\-–—_/:]+$/, '').trim();
        if (prefix) return { group: prefix, shardLabel: suffix, classification: 'explicit_axis' };
      }
    }
  }

  return null;
}

/** Aggregate per-step hotspots sorted by p50 descending, returning top N steps. */
export function aggregateTopSteps(
  stepSamples: StepDurationSample[],
  jobActiveP50S: number,
  limit = 8,
): SpeedStepHotspot[] {
  const byName = new Map<string, { name: string; bucket: SpeedStepBucket; values: number[] }>();
  for (const s of stepSamples) {
    const key = s.name.trim().toLowerCase();
    if (!key) continue;
    const slot = byName.get(key) ?? { name: s.name.trim(), bucket: s.bucket, values: [] };
    slot.values.push(s.duration_s);
    if (!isSetupBucket(slot.bucket) && isSetupBucket(s.bucket)) {
      // Preserve running classification if consistent; keep first seen bucket otherwise.
    }
    byName.set(key, slot);
  }

  const out: SpeedStepHotspot[] = [];
  for (const slot of byName.values()) {
    const p50 = nearestRankPercentile(slot.values, 50) ?? 0;
    const p95 = nearestRankPercentile(slot.values, 95) ?? p50;
    const share = jobActiveP50S > 0 ? Math.min(100, Number(((p50 / jobActiveP50S) * 100).toFixed(1))) : 0;
    out.push({
      name: slot.name,
      bucket: slot.bucket,
      p50_s: p50,
      p95_s: p95,
      share_of_job_pct: share,
      sample_count: slot.values.length,
    });
  }

  out.sort((a, b) => b.p50_s - a.p50_s || b.p95_s - a.p95_s || a.name.localeCompare(b.name));
  return out.slice(0, limit);
}
