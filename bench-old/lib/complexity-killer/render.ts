/**
 * Complexity Killer renderer, always-on fail-closed redaction, and CLI.
 * Emits the 4-field Output North Star (cost, unique harm, safe action, reversal),
 * scrubs secrets on every run, and reuses ci-audit's atomic report writer and
 * exit-70 redacted crash handler.
 */
import * as os from 'node:os';
import * as path from 'node:path';
import {
  escapePublicMarkdown,
  neutralizeMarkdownLinks,
  recordRedactedCrash,
  redactStderrText,
  writeReportOutput,
} from '../ci-audit/report';
import { CiAuditError } from '../ci-audit/types';
import { redactHttpCredentials } from '../github-actions-normalize';
import { redactFindingSpans, redactJsonFindingSpans } from '../redact-engine';
import { resultLineWithDocs } from '../result-codes';
import { analyzeEvidence } from './analyze';
import {
  collectEvidence,
  ComplexityKillerError,
  translateCiAuditError,
  type Candidate,
  type CliIo,
  type ComplexityKillerOptions,
  type ComplexityKillerReport,
  type DataSourceStatus,
} from './collect';

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export const USAGE = [
  'Usage: gstack-complexity-killer [options]',
  '',
  'Read-only on-demand audit ranking candidate simplifications in 4 crisp fields:',
  '  (1) what costs money or time, (2) what harm it uniquely prevents,',
  '  (3) what can be removed safely, (4) how to reverse the change.',
  '',
  'Options:',
  '  --root <dir>          Repository root to inspect (default: cwd)',
  '  --live                Query GitHub Actions history (requires gh auth or GH_TOKEN)',
  '  --repo <owner/name>   Target GitHub slug for --live history (implies --live)',
  '  --offline             Disable GitHub API queries (default when --live/--repo omitted)',
  '  --days <n>            Live CI / review-log window in days (default: 14, max: 90)',
  '  --git-days <n>        Git churn window in days (default: 30, max: 365)',
  '  --max-list-calls <n>  GitHub Actions list-call cap for --live (default: 20)',
  '  --max-job-calls <n>   GitHub Actions job-call cap for --live (default: 30)',
  '  --deadline-s <n>      Live collection deadline in seconds (default: 30)',
  '  --top <n>             Max candidates shown per bucket (default: 10, max: 100)',
  '  --format <fmt>        Output format: text | markdown | json (default: text)',
  '  --json                Shorthand for --format json',
  '  --out <path>          Write report atomically to file (0600 unless --public-safe)',
  '  --public-safe         Strip local paths, escape @mentions/links, public redaction',
  '  --allow-partial       Exit 0 instead of 4 when live history is truncated',
  '  --no-cache            Bypass HistoryDiskCache during --live queries',
  '  --today <YYYY-MM-DD>  Fixed UTC reference date for deterministic runs/tests',
  '  --verbose             Print scrubbed diagnostics on internal errors',
  '  -h, --help            Show this help and exit 0',
  '',
  'Exit codes: 0 ok | 2 usage/redaction/path error | 3 GitHub auth/API error | 4 partial | 70 internal error',
].join('\n') + '\n';

function parsePositiveInt(flag: string, raw: string | undefined, min: number, max: number): number {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw new ComplexityKillerError('COMPLEXITY_KILLER_USAGE', 2, flag + ' requires an integer between ' + min + ' and ' + max + '.');
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new ComplexityKillerError('COMPLEXITY_KILLER_USAGE', 2, flag + ' must be between ' + min + ' and ' + max + ' (got ' + raw + ').');
  }
  return n;
}

function isValidCalendarDate(raw: string): boolean {
  const m = ISO_DATE_RE.exec(raw);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function safeFlagLabel(raw: string): string {
  const clean = raw.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 48);
  return clean || '(empty)';
}

function detectJsonMode(argv: string[]): boolean {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--json') return true;
    if (argv[i] === '--format' && argv[i + 1] === 'json') return true;
  }
  return false;
}

export function parseArgs(argv: string[], cwd: string): { help: boolean; opts: ComplexityKillerOptions } {
  const today = new Date().toISOString().slice(0, 10);
  const opts: ComplexityKillerOptions = {
    root: cwd, live: false, offline: false, days: 14, gitDays: 30,
    maxListCalls: 20, maxJobCalls: 30, deadlineSeconds: 30, top: 10,
    format: 'text', publicSafe: false, allowPartial: false, noCache: false,
    today, verbose: false,
  };
  let sawJson = false;
  let explicitFormat: 'text' | 'markdown' | 'json' | null = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '-h' || arg === '--help') return { help: true, opts };
    if (arg === 'audit') continue;
    if (arg === '--live') { opts.live = true; continue; }
    if (arg === '--offline') { opts.offline = true; continue; }
    if (arg === '--json') { sawJson = true; opts.format = 'json'; continue; }
    if (arg === '--public-safe') { opts.publicSafe = true; continue; }
    if (arg === '--allow-partial') { opts.allowPartial = true; continue; }
    if (arg === '--no-cache') { opts.noCache = true; continue; }
    if (arg === '--verbose') { opts.verbose = true; continue; }

    const next = argv[i + 1];
    if (arg === '--root') {
      if (!next || next.startsWith('-')) throw new ComplexityKillerError('COMPLEXITY_KILLER_USAGE', 2, '--root requires a directory path.');
      opts.root = next; i++; continue;
    }
    if (arg === '--repo') {
      if (!next || next.startsWith('-')) throw new ComplexityKillerError('COMPLEXITY_KILLER_USAGE', 2, '--repo requires owner/name.');
      opts.repo = next; i++; continue;
    }
    if (arg === '--out') {
      if (!next || next.startsWith('-')) throw new ComplexityKillerError('COMPLEXITY_KILLER_USAGE', 2, '--out requires a file path.');
      opts.out = next; i++; continue;
    }
    if (arg === '--format') {
      if (next !== 'text' && next !== 'markdown' && next !== 'json') {
        throw new ComplexityKillerError('COMPLEXITY_KILLER_USAGE', 2, '--format must be text, markdown, or json.');
      }
      explicitFormat = next; opts.format = next; i++; continue;
    }
    if (arg === '--today') {
      if (!next || !isValidCalendarDate(next)) {
        throw new ComplexityKillerError('COMPLEXITY_KILLER_USAGE', 2, '--today must be a valid YYYY-MM-DD calendar date.');
      }
      opts.today = next; i++; continue;
    }
    if (arg === '--days') { opts.days = parsePositiveInt('--days', next, 1, 90); i++; continue; }
    if (arg === '--git-days') { opts.gitDays = parsePositiveInt('--git-days', next, 1, 365); i++; continue; }
    if (arg === '--max-list-calls') { opts.maxListCalls = parsePositiveInt('--max-list-calls', next, 1, 200); i++; continue; }
    if (arg === '--max-job-calls') { opts.maxJobCalls = parsePositiveInt('--max-job-calls', next, 1, 500); i++; continue; }
    if (arg === '--deadline-s') { opts.deadlineSeconds = parsePositiveInt('--deadline-s', next, 5, 300); i++; continue; }
    if (arg === '--top') { opts.top = parsePositiveInt('--top', next, 1, 100); i++; continue; }

    throw new ComplexityKillerError('COMPLEXITY_KILLER_USAGE', 2, 'Unknown flag: ' + safeFlagLabel(arg));
  }

  if ((opts.live || Boolean(opts.repo)) && opts.offline) {
    throw new ComplexityKillerError('COMPLEXITY_KILLER_USAGE', 2, '--live/--repo and --offline are mutually exclusive.');
  }
  if (sawJson && explicitFormat !== null && explicitFormat !== 'json') {
    throw new ComplexityKillerError('COMPLEXITY_KILLER_USAGE', 2, '--json conflicts with --format ' + explicitFormat + '.');
  }
  return { help: false, opts };
}

function oneLine(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

function sanitizePathString(text: string, repoRoot: string): string {
  let out = text;
  if (repoRoot) out = out.split(repoRoot).join('[repo]');
  const home = os.homedir();
  if (home) out = out.split(home).join('[home]');
  return out;
}

function neutralizeRefLinks(text: string): string {
  return text.replace(/\[([^\]]+)\]:\s*(https?:\/\/\S+)/gi, '($1: $2)');
}

function sanitizeForPublic(text: string, repoRoot: string): string {
  const collapsed = oneLine(sanitizePathString(text, repoRoot));
  return neutralizeRefLinks(neutralizeMarkdownLinks(escapePublicMarkdown(collapsed, repoRoot)));
}

function sanitizeSourceForPublic(s: DataSourceStatus, repoRoot: string): DataSourceStatus {
  return {
    ...s,
    ...(s.reason ? { reason: sanitizeForPublic(s.reason, repoRoot) } : {}),
    ...(s.unlockHint ? { unlockHint: sanitizeForPublic(s.unlockHint, repoRoot) } : {}),
  };
}

function sanitizeCandidateForPublic(c: Candidate, repoRoot: string): Candidate {
  const s = (v: string) => sanitizeForPublic(v, repoRoot);
  return {
    ...c,
    id: s(c.id),
    title: s(c.title),
    ...(c.original_failure_context ? { original_failure_context: s(c.original_failure_context) } : {}),
    ...(c.fence_axes
      ? {
          fence_axes: {
            worst_credible_harm: s(c.fence_axes.worst_credible_harm),
            observed_frequency: s(c.fence_axes.observed_frequency),
            downstream_detection: s(c.fence_axes.downstream_detection),
            reversibility: s(c.fence_axes.reversibility),
            recurring_cost_of_prevention: s(c.fence_axes.recurring_cost_of_prevention),
          },
        }
      : {}),
    cost: { ...c.cost, summary: s(c.cost.summary) },
    harm: { ...c.harm, summary: s(c.harm.summary), backstops: c.harm.backstops.map(s) },
    action: {
      ...c.action,
      target: s(c.action.target),
      recipe: s(c.action.recipe),
      ...(c.action.lock_reason ? { lock_reason: s(c.action.lock_reason) } : {}),
    },
    reversal: {
      ...c.reversal,
      focused_check: s(c.reversal.focused_check),
      pre_commit_rollback: s(c.reversal.pre_commit_rollback),
      post_commit_rollback: s(c.reversal.post_commit_rollback),
      ...(c.reversal.branch_protection_note ? { branch_protection_note: s(c.reversal.branch_protection_note) } : {}),
    },
  };
}

export function sanitizeReportForPublic(report: ComplexityKillerReport, rawRepoRoot = report.repo_root): ComplexityKillerReport {
  const r = rawRepoRoot && !rawRepoRoot.startsWith('[REDACTED-') ? rawRepoRoot : '';
  const mapList = (xs: Candidate[]) => xs.map((c) => sanitizeCandidateForPublic(c, r));
  return {
    ...report,
    repo_root: '[repo]',
    data_sources: report.data_sources.map((s) => sanitizeSourceForPublic(s, r)),
    headline: report.headline ? sanitizeCandidateForPublic(report.headline, r) : null,
    buckets: {
      safe_to_simplify: mapList(report.buckets.safe_to_simplify),
      needs_evidence: mapList(report.buckets.needs_evidence),
      protected: mapList(report.buckets.protected),
    },
    warnings: report.warnings.map((w) => sanitizeForPublic(w, r)),
  };
}

function renderCandidateBlock(c: Candidate, indexLabel: string, markdown: boolean): string[] {
  const dispBadge = c.fence_disposition ?? (c.bucket === 'protected' ? 'KEEP' : c.bucket === 'safe_to_simplify' ? (c.action.disposition === 'remove' ? 'REMOVE' : 'NARROW') : 'UNKNOWN');
  const h = markdown ? '### [' + dispBadge + '] ' + indexLabel + '. ' + oneLine(c.title) : '[' + dispBadge + '] ' + indexLabel + '. ' + oneLine(c.title);
  const b = (k: string) => (markdown ? '- **' + k + ':** ' : '   - ' + k + ': ');
  const backstopText = c.harm.backstops.length > 0 ? c.harm.backstops.map(oneLine).join('; ') : 'none verified';
  const savingsTag = c.cost.savings_kind && c.cost.savings_kind !== 'none' ? ' / ' + c.cost.savings_kind : '';
  const freqText = c.fence_axes ? oneLine(c.fence_axes.observed_frequency) : 'unknown';
  const origText = c.original_failure_context ? ' | Original failure history: ' + oneLine(c.original_failure_context) : '';
  const actionText = dispBadge + ' (' + c.action.disposition + ') — ' + oneLine(c.action.target) + ' (' + oneLine(c.action.recipe) + ')'
    + (c.action.lock_reason ? ' [' + oneLine(c.action.lock_reason) + ']' : '');
  const revText = (c.fence_axes ? oneLine(c.fence_axes.reversibility.split(' — ')[0]!) + ' | ' : '')
    + 'Check (' + c.reversal.check_provenance + '): ' + oneLine(c.reversal.focused_check)
    + ' | Pre-commit undo: ' + oneLine(c.reversal.pre_commit_rollback)
    + ' | Post-commit undo: ' + oneLine(c.reversal.post_commit_rollback)
    + (c.reversal.branch_protection_note ? ' | Note: ' + oneLine(c.reversal.branch_protection_note) : '');
  return [
    h,
    b('1. What costs money or time (recurring cost)') + '[' + c.cost.provenance + savingsTag + '] ' + oneLine(c.cost.summary),
    b('2. What harm it uniquely prevents (harm · frequency · downstream)') + '[' + c.harm.tier + ' / ' + c.harm.failure_class + ' / catch=' + c.harm.catch_signal + '] ' + oneLine(c.harm.summary) + ' | Observed frequency: ' + freqText + ' | Downstream detection: ' + backstopText + origText + '.',
    b('3. What can be removed safely (Chesterton\'s Fence)') + actionText,
    b('4. How to reverse the change (reversibility)') + revText,
  ];
}

export function renderFormattedReport(report: ComplexityKillerReport, markdown: boolean): string {
  const lines: string[] = [];
  const srcBanner = report.data_sources
    .map((s) => s.name + '=' + s.status + (s.reason ? '(' + oneLine(s.reason) + ')' : ''))
    .join(', ');
  const ft = report.fence_totals ?? { KEEP: report.totals.protected, NARROW: 0, REMOVE: 0, UNKNOWN: report.totals.needs_evidence };
  lines.push(markdown ? '# Complexity Killer Audit' : 'Complexity Killer Audit');
  lines.push('Chesterton\'s Fence dispositions (read-only; all 4 first-class): KEEP=' + ft.KEEP + ' | NARROW=' + ft.NARROW + ' | REMOVE=' + ft.REMOVE + ' | UNKNOWN=' + ft.UNKNOWN);
  lines.push('Data sources: ' + srcBanner);
  const unlocks = report.data_sources.filter((s) => s.unlockHint).map((s) => oneLine(s.unlockHint!));
  if (unlocks.length > 0) lines.push('Unlock full history: ' + unlocks.join(' | '));
  for (const w of report.warnings) lines.push('Warning: ' + oneLine(w));
  lines.push('');

  lines.push(markdown ? '## #1 Most Consequential Simplification' : '#1 Most Consequential Simplification');
  if (report.headline) {
    lines.push(...renderCandidateBlock(report.headline, 'Top', markdown));
  } else if (report.buckets.needs_evidence.length > 0) {
    const topUnknown = report.buckets.needs_evidence[0]!;
    lines.push('No verified safe simplification found yet (all executable checks stay locked until evidenced).');
    lines.push('Highest-cost item needing evidence first: ' + oneLine(topUnknown.title) + ' — ' + oneLine(topUnknown.cost.summary) + '.');
    lines.push('Next step: run `gstack-complexity-killer --live` (requires `gh auth login` or `GH_TOKEN`) to measure real catch history.');
  } else {
    lines.push('No simplification candidates found in the audited surfaces.');
  }
  lines.push('');

  const sections: Array<{ heading: string; list: Candidate[] }> = [
    { heading: 'Protected Guards — KEEP (' + report.totals.protected + ')', list: report.buckets.protected },
    { heading: 'Actionable Simplifications — NARROW / REMOVE (' + report.totals.safe_to_simplify + ')', list: report.buckets.safe_to_simplify },
    { heading: 'Hold in Place — UNKNOWN / Needs Evidence (' + report.totals.needs_evidence + ')', list: report.buckets.needs_evidence },
  ];
  for (const sec of sections) {
    lines.push(markdown ? '## ' + sec.heading : sec.heading);
    if (sec.list.length === 0) {
      lines.push('(none)');
    } else {
      for (let i = 0; i < sec.list.length; i++) {
        lines.push(...renderCandidateBlock(sec.list[i]!, String(i + 1), markdown));
      }
    }
    lines.push('');
  }

  lines.push(
    'COMPLEXITY_KILLER: keep=' + ft.KEEP
    + ' narrow=' + ft.NARROW
    + ' remove=' + ft.REMOVE
    + ' unknown=' + ft.UNKNOWN
    + ' safe=' + report.totals.safe_to_simplify
    + ' protected=' + report.totals.protected
    + ' mode=' + report.mode
    + ' coverage=' + report.coverage,
  );
  return lines.join('\n') + '\n';
}

const HOME_ROOT_PREFIX_RE = /^(\/(?:Users|home)\/)([a-z][a-z0-9_-]+\/.*)$/;

function redactLeafFailClosed(val: string, repoVisibility: 'public' | 'private', allowLocalHomePrefix: boolean): string {
  if (allowLocalHomePrefix) {
    const m = HOME_ROOT_PREFIX_RE.exec(val);
    if (m) {
      const probe = '/__ck_home__/' + m[2];
      if (redactFindingSpans(probe, { repoVisibility }) === null) {
        throw new ComplexityKillerError(
          'COMPLEXITY_KILLER_REDACTION_FAILED', 2,
          'Report matched an unredactable secret pattern; payload withheld fail-closed.',
        );
      }
      const scanned = redactHttpCredentials(probe).replace(/<REDACTED-([^>]+)>/g, '[REDACTED-$1]');
      if (scanned === probe) return val;
      return m[1] + scanned.replace(/^\/__ck_home__\//, '');
    }
  }
  if (redactFindingSpans(val, { repoVisibility }) === null) {
    throw new ComplexityKillerError(
      'COMPLEXITY_KILLER_REDACTION_FAILED', 2,
      'Report matched an unredactable secret pattern; payload withheld fail-closed.',
    );
  }
  return redactHttpCredentials(val).replace(/<REDACTED-([^>]+)>/g, '[REDACTED-$1]');
}

function redactValueLeavesFailClosed<T>(value: T, publicSafe: boolean, depth = 0, keyName?: string): T {
  const repoVisibility: 'public' | 'private' = publicSafe ? 'public' : 'private';
  if (typeof value === 'string') {
    return redactLeafFailClosed(value, repoVisibility, !publicSafe && depth === 1 && keyName === 'repo_root') as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValueLeavesFailClosed(item, publicSafe, depth + 1)) as T;
  }
  if (value && typeof value === 'object') {
    const out = Object.create(null) as Record<string, unknown>;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const safeKey = redactLeafFailClosed(k, repoVisibility, false);
      const safeVal = redactValueLeavesFailClosed(v, publicSafe, depth + 1, k);
      Object.defineProperty(out, safeKey, { value: safeVal, enumerable: true, writable: true, configurable: true });
    }
    return out as T;
  }
  return value;
}

function redactSerializedJsonFailClosed(redactedObj: unknown, publicSafe: boolean, trailingNewline: boolean): string {
  const repoVisibility: 'public' | 'private' = publicSafe ? 'public' : 'private';
  let homePrefix: string | null = null;
  let scanTarget = redactedObj;
  if (!publicSafe && redactedObj && typeof redactedObj === 'object' && !Array.isArray(redactedObj)) {
    const rec = redactedObj as Record<string, unknown>;
    if (typeof rec.repo_root === 'string') {
      const m = HOME_ROOT_PREFIX_RE.exec(rec.repo_root);
      if (m) {
        homePrefix = m[1]!;
        const copy = Object.create(null) as Record<string, unknown>;
        for (const [k, v] of Object.entries(rec)) {
          Object.defineProperty(copy, k, {
            value: k === 'repo_root' ? '/__ck_home__/' + m[2] : v,
            enumerable: true, writable: true, configurable: true,
          });
        }
        scanTarget = copy;
      }
    }
  }
  const res = redactJsonFindingSpans(JSON.stringify(scanTarget, null, 2), { repoVisibility });
  if (res === null) {
    throw new ComplexityKillerError(
      'COMPLEXITY_KILLER_REDACTION_FAILED', 2,
      'JSON report matched an unredactable secret pattern; payload withheld fail-closed.',
    );
  }
  let body = res.body.replace(/<REDACTED-([^>]+)>/g, '[REDACTED-$1]');
  if (homePrefix !== null) {
    body = body.replace(/^(  "repo_root": ")\/__ck_home__\//m, (_, p: string) => p + homePrefix);
  }
  return body + (trailingNewline ? '\n' : '');
}

/** Always-on fail-closed secret redaction across text, markdown, and json payloads. */
export function applyFailClosedRedaction(
  payload: string,
  format: 'text' | 'markdown' | 'json',
  publicSafe: boolean,
): string {
  const repoVisibility = publicSafe ? 'public' : 'private';
  if (format === 'json') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return redactLeafFailClosed(payload, repoVisibility, false);
    }
    const redacted = redactValueLeavesFailClosed(parsed, publicSafe);
    return redactSerializedJsonFailClosed(redacted, publicSafe, payload.endsWith('\n'));
  }
  return redactLeafFailClosed(payload, repoVisibility, false);
}

function recordCrashWithEnv(
  err: unknown,
  cwd: string,
  env?: Record<string, string | undefined>,
): ReturnType<typeof recordRedactedCrash> {
  if (!env) return recordRedactedCrash(err, cwd);
  const keys = [
    'GSTACK_STATE_ROOT', 'GSTACK_HOME', 'GSTACK_STATE_DIR', 'CLAUDE_PLUGIN_DATA',
    'CLAUDE_PLUGIN_ROOT', 'GSTACK_PROJECT_SLUG', 'HOME', 'USERPROFILE',
  ] as const;
  const saved: Record<string, string | undefined> = {};
  for (const k of keys) {
    saved[k] = process.env[k];
    const next = env[k];
    if (next === undefined) delete process.env[k];
    else process.env[k] = next;
  }
  try {
    return recordRedactedCrash(err, cwd);
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

function emitError(
  err: ComplexityKillerError,
  jsonMode: boolean,
  io: CliIo,
  ctx: { publicSafe: boolean; repoRoot?: string },
  extra?: { incidentId?: string; tracePath?: string | null; verboseStack?: string },
): void {
  const scrub = (t: string) => redactStderrText(t, { publicSafe: ctx.publicSafe, repoRoot: ctx.repoRoot });
  const scrubbedMsg = scrub(err.message);
  const scrubbedFix = err.fixOverride ? scrub(err.fixOverride) : undefined;
  const line = resultLineWithDocs('gstack-complexity-killer', err.code, scrubbedMsg);
  if (jsonMode) {
    io.stderr(JSON.stringify({
      error: true,
      code: err.code,
      exit_code: err.exitCode,
      message: scrubbedMsg,
      ...(err.causeCode ? { cause_code: err.causeCode } : {}),
      ...(scrubbedFix ? { fix: scrubbedFix } : {}),
      ...(extra?.incidentId ? { incident_id: extra.incidentId, trace_path: extra.tracePath ? scrub(extra.tracePath) : null } : {}),
      ...(extra?.verboseStack ? { verbose_stack: scrub(extra.verboseStack) } : {}),
      side_effects: 'none',
    }) + '\n');
    return;
  }
  io.stderr(line + '\n');
  if (scrubbedFix) io.stderr('fix: ' + scrubbedFix + '\n');
  if (extra?.verboseStack) io.stderr(scrub(extra.verboseStack) + '\n');
}

export async function complexityKillerMain(
  argv: string[],
  io: CliIo = {
    stdout: (s) => process.stdout.write(s),
    stderr: (s) => process.stderr.write(s),
    cwd: () => process.cwd(),
  },
): Promise<number> {
  let jsonMode = detectJsonMode(argv);
  let verbose = argv.includes('--verbose');
  let publicSafe = argv.includes('--public-safe');
  let repoRoot = io.cwd();
  try {
    const parsed = parseArgs(argv, io.cwd());
    if (parsed.help) {
      io.stdout(USAGE);
      return 0;
    }
    const opts = parsed.opts;
    jsonMode = opts.format === 'json';
    verbose = opts.verbose;
    publicSafe = opts.publicSafe;
    repoRoot = opts.root;

    const evidence = await collectEvidence(opts, io);
    repoRoot = evidence.repoRoot;
    const rawReport = analyzeEvidence(evidence, opts);
    const redactedReport = redactValueLeavesFailClosed(rawReport, opts.publicSafe);
    const report = opts.publicSafe ? sanitizeReportForPublic(redactedReport, rawReport.repo_root) : redactedReport;
    const safePayload = opts.format === 'json'
      ? redactSerializedJsonFailClosed(report, opts.publicSafe, true)
      : applyFailClosedRedaction(renderFormattedReport(report, opts.format === 'markdown'), opts.format, opts.publicSafe);

    if (opts.out) {
      const outPath = path.isAbsolute(opts.out) ? opts.out : path.resolve(io.cwd(), opts.out);
      try {
        writeReportOutput(outPath, safePayload, { publicSafe: opts.publicSafe });
      } catch (err) {
        if (err instanceof CiAuditError) throw translateCiAuditError(err);
        throw new ComplexityKillerError('COMPLEXITY_KILLER_UNSAFE_OUTPUT_PATH', 2, (err as Error).message);
      }
    }
    io.stdout(safePayload);

    if (evidence.liveCi.truncated && !opts.allowPartial) {
      emitError(
        new ComplexityKillerError(
          'COMPLEXITY_KILLER_PARTIAL', 4,
          'Live CI collection hit bounds: ' + (evidence.liveCi.truncationFlags.join(', ') || 'cap') + ' (cache kept).',
        ),
        jsonMode,
        io,
        { publicSafe, repoRoot },
      );
      return 4;
    }
    return 0;
  } catch (err) {
    if (err instanceof ComplexityKillerError) {
      emitError(err, jsonMode, io, { publicSafe, repoRoot });
      return err.exitCode;
    }
    if (err instanceof CiAuditError) {
      const mapped = translateCiAuditError(err);
      emitError(mapped, jsonMode, io, { publicSafe, repoRoot });
      return mapped.exitCode;
    }
    const crash = recordCrashWithEnv(err, repoRoot, io.env);
    const msg = 'incident_id=' + crash.incidentId
      + (crash.stateRelativePath ? ' (redacted trace at ' + crash.stateRelativePath + ')' : '')
      + ' — ' + crash.fallbackSummary;
    emitError(
      new ComplexityKillerError('COMPLEXITY_KILLER_INTERNAL', 70, msg),
      jsonMode,
      io,
      { publicSafe, repoRoot },
      {
        incidentId: crash.incidentId,
        tracePath: crash.stateRelativePath,
        ...(verbose && err instanceof Error && err.stack ? { verboseStack: err.stack } : {}),
      },
    );
    return 70;
  }
}
