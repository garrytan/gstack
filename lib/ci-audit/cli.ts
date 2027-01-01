import * as fs from 'node:fs';
import * as path from 'node:path';
import type { HistoryTransport } from '../github-actions-history';
import { resultCodeUrl, resultLineWithDocs } from '../result-codes';
import type { CiAuditResultCode } from '../result-codes-ci-audit';
import { pruneHistoryCache } from './cache';
import type { LiveVmRecord } from './checks/ci09b-live-vms';
import { runDiffAudit, runStaticAudit } from './checks/registry';
import { renderCompareReport, runCompare } from './compare';
import { initConfigFile } from './config';
import {
  recordRedactedCrash,
  redactStderrText,
  renderTextReport,
  sanitizeReportForPublic,
  writeReportOutput,
} from './report';
import { runLiveAudit } from './runtime';
import { writeSnapshotHistoryFile } from './snapshot';
import { runSpeedAudit } from './speed';
import {
  CI_AUDIT_SCHEMAS,
  CI_AUDIT_SCHEMA_VERSION,
  CiAuditError,
  type AuditReport,
  type CiAuditRecoveryMeta,
  type CiAuditWeeklySnapshot,
  type FailOnLevel,
} from './types';

export interface CliIo {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  cwd: () => string;
  onBeforeExecute?: (command: string) => void;
  transport?: HistoryTransport;
  ubicloudLister?: () => { ok: boolean; vms?: LiveVmRecord[]; error?: string };
  nowMs?: () => number;
  isStderrTty?: boolean;
}

const VALID_FAIL_ON = new Set<FailOnLevel>(['critical', 'high', 'medium', 'low', 'none']);

const COMMON_AUDIT_FLAGS = [
  '--root', '--config', '--no-config', '--no-waivers', '--fail-on',
  '--json', '--public-safe', '--allow-partial', '--out', '--markdown-out', '--today',
];

export const ALLOWED_FLAGS_BY_COMMAND: Readonly<Record<string, ReadonlySet<string>>> = {
  static: new Set(COMMON_AUDIT_FLAGS),
  diff: new Set([
    '--root', '--base', '--no-waivers', '--fail-on',
    '--json', '--public-safe', '--allow-partial', '--out', '--markdown-out', '--today',
  ]),
  run: new Set([
    ...COMMON_AUDIT_FLAGS,
    '--repo', '--days', '--since', '--until', '--billing-csv', '--offline',
    '--vms-json', '--check-ubicloud-vms', '--keep-file',
    '--prior-snapshots', '--snapshot-out',
    '--max-list-calls', '--max-job-calls', '--deadline-s',
    '--cache-max-mb', '--no-cache', '--remote', '--no-speed',
  ]),
  speed: new Set([
    ...COMMON_AUDIT_FLAGS,
    '--repo', '--workflow', '--days', '--runs',
    '--max-list-calls', '--max-job-calls', '--deadline-s',
    '--cache-max-mb', '--no-cache', '--remote',
  ]),
  compare: new Set([
    '--root', '--repo', '--before', '--after', '--job', '--no-tests',
    '--json', '--public-safe', '--out', '--deadline-s',
  ]),
  'init-config': new Set(['--root', '--force', '--json']),
  cache: new Set(['--root', '--max-age-days', '--cache-max-mb', '--all', '--json']),
  schema: new Set(['--root', '--out', '--json']),
};

interface ParsedArgs {
  command: string;
  subcommand?: string;
  seenFlags: Set<string>;
  root: string;
  base?: string;
  config?: string;
  noConfig: boolean;
  noWaivers: boolean;
  failOn?: FailOnLevel;
  json: boolean;
  publicSafe: boolean;
  allowPartial: boolean;
  out?: string;
  markdownOut?: string;
  today?: string;
  force: boolean;
  help: boolean;
  repos: string[];
  workflow?: string;
  before?: string;
  after?: string;
  job?: string;
  noTests: boolean;
  days?: number;
  runs?: number;
  since?: string;
  until?: string;
  billingCsvPaths: string[];
  offline: boolean;
  vmsJson?: string;
  checkUbicloudVms: boolean;
  keepFile?: string;
  priorSnapshots?: string;
  snapshotOut?: string;
  maxListCalls?: number;
  maxJobCalls?: number;
  deadlineSeconds?: number;
  cacheMaxMb?: number;
  maxAgeDays?: number;
  noCache: boolean;
  noSpeed: boolean;
  all: boolean;
  remote: boolean;
}

function usageText(): string {
  return [
    'Usage: gstack-ci-audit [static|diff|run|speed|compare|init-config|cache prune|schema] [options]',
    '',
    'CI & GitHub Actions cost, critical-path speed, billing reconciliation, and workflow hygiene audit.',
    '',
    'Commands:',
    '  static        Audit workflows, scripts, VM defaults, speed checks (CI-10..12, CI-14) and speed leads (CI-15..16, CI-19..20) offline (default)',
    '  diff          Compare current tree against --base using base-owned config',
    '  run           Run live GitHub Actions telemetry, CI-00..CI-20, and --billing-csv reconciliation',
    '  speed         Profile PR wall-clock critical path (waiting/setup/running p50/p95, top steps, shard skew)',
    '  compare       Say whether a change made CI faster: --before <run ids> --after <run ids>',
    '  init-config   Create a starter .gstack/ci-audit.json config file',
    '  cache prune   Prune cached GitHub Actions job pages under $GSTACK_STATE_ROOT',
    '  schema        Print the schema_version 1 JSON Schema for config and report',
    '',
    'Common options:',
    '  --root <dir>             Repository root to audit (default: cwd)',
    '  --base <ref>             Base git ref for diff (default: origin/$GITHUB_BASE_REF or origin/HEAD)',
    '  --config <path>          Explicit .gstack/ci-audit.json path (static/run/speed)',
    '  --no-config              Ignore .gstack/ci-audit.json and use built-in defaults',
    '  --no-waivers             Ignore waivers (report all findings open)',
    '  --fail-on <level>        critical|high|medium|low|none (default: high for diff, none for static/run/speed)',
    '  --json                   Emit pure JSON on stdout (structured JSON errors on stderr)',
    '  --public-safe            Scrub secrets, absolute paths, and escape @mentions/HTML/links',
    '  --allow-partial          Exit 0/1 instead of 4 when coverage is partial/truncated',
    '  --out <path>             Write stdout payload atomically to file',
    '  --markdown-out <path>    Write rendered Markdown report atomically to file (useful with --json)',
    '  --today <YYYY-MM-DD>     Override UTC date for window/waiver/alert checks',
    '  --force                  Overwrite existing .gstack/ci-audit.json in init-config',
    '',
    'Speed & runtime options (speed / run):',
    '  --repo <owner/name>      Target GitHub repository (repeatable for run fleet rollup; single for speed)',
    '  --workflow <name|path>   Target one workflow for speed (exact path, basename, or display name)',
    '  --days <N>               Lookback window in days (default: 7 for run, rolling 14 ending now for speed)',
    '  --runs <N>               Target completed PR runs for speed Phase 2 (default: 100)',
    '  --since <YYYY-MM-DD>     Explicit window start date (UTC, run only)',
    '  --until <YYYY-MM-DD>     Explicit window end date (UTC, run only)',
    '  --billing-csv <path>     Provider billing/usage CSV (run only; repeatable)',
    '  --offline                Reconcile --billing-csv + local static checks with 0 API calls (run only)',
    '  --no-speed               Skip opportunistic PR speed profiling during run',
    '  --vms-json <path>        Inspect live ephemeral VMs from JSON file (CI-09b, run only)',
    '  --check-ubicloud-vms     Inspect live Ubicloud VMs via trusted gstack-ubi list (CI-09b, run only)',
    '  --keep-file <path>       Optional keep-until list for aged live VMs (CI-09b, run only)',
    '  --prior-snapshots <path> Read prior weekly snapshots for CI-00 (run only)',
    '  --snapshot-out <path>    Persist updated rolling weekly snapshot JSON (run only)',
    '  --max-list-calls <N>     Max run-list GET requests (default: 200 run, 20 speed)',
    '  --max-job-calls <N>      Max job-list GET requests (default: 200 run, auto max(150, 1.5*runs) speed)',
    '  --deadline-s <N>         Overall runtime budget in seconds (default: 120)',
    '  --cache-max-mb <N>       Private disk cache ceiling in MB (default: 100)',
    '  --no-cache               Disable reading/writing disk cache',
    '  --remote                 Always read workflows from GitHub Contents API',
    '  -h, --help               Show this help',
    '',
    'Compare options (compare):',
    '  --before <ids>           Run ids before the change: 123,456:2,789:1-5 (:N is an attempt; the first when left out)',
    '  --after <ids>            Run ids after the change, in the same form (at least 5 green runs on each side)',
    '  --job <name>             Compare one job instead of the whole workflow',
    '  --no-tests               These runs run no tests, so do not ask the logs for test counts',
    '',
    'Exit codes: 0 pass | 1 findings | 2 input error | 3 dep/API | 4 incomplete | 70 internal',
    '',
  ].join('\n');
}

function safeFlagLabel(raw: string): string {
  const cleaned = redactStderrText(raw).replace(/[\r\n]+/g, ' ').trim();
  if (/^--?[a-z0-9][a-z0-9-]{0,40}$/i.test(cleaned)) return cleaned;
  return '<redacted-arg>';
}

function parsePosInt(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new CiAuditError('CI_AUDIT_USAGE', 2, `Flag ${flag} expects a positive integer.`, flag, { side_effect: 'none' });
  }
  const n = Number.parseInt(raw, 10);
  if (n < 1) {
    throw new CiAuditError('CI_AUDIT_USAGE', 2, `Flag ${flag} must be >= 1.`, flag, { side_effect: 'none' });
  }
  return n;
}

function parseArgs(argv: string[], defaultRoot: string): ParsedArgs {
  const out: ParsedArgs = {
    command: 'static',
    seenFlags: new Set<string>(),
    root: defaultRoot,
    noConfig: false,
    noWaivers: false,
    json: false,
    publicSafe: false,
    allowPartial: false,
    force: false,
    help: false,
    repos: [],
    billingCsvPaths: [],
    noTests: false,
    offline: false,
    checkUbicloudVms: false,
    noCache: false,
    noSpeed: false,
    all: false,
    remote: false,
  };

  let idx = 0;
  if (argv[0] && !argv[0].startsWith('-')) {
    out.command = argv[0];
    idx = 1;
    if (out.command === 'cache' && argv[1] && !argv[1].startsWith('-')) {
      out.subcommand = argv[1];
      idx = 2;
    }
  }

  const nextVal = (flag: string): string => {
    const val = argv[++idx];
    if (!val || val.startsWith('-')) {
      throw new CiAuditError('CI_AUDIT_USAGE', 2, `Flag ${flag} requires a value.`, flag, { side_effect: 'none' });
    }
    return val;
  };

  for (; idx < argv.length; idx++) {
    const arg = argv[idx]!;
    if (arg === '-h' || arg === '--help') { out.help = true; continue; }
    out.seenFlags.add(arg);
    if (arg === '--root') out.root = nextVal('--root');
    else if (arg === '--base') out.base = nextVal('--base');
    else if (arg === '--config') out.config = nextVal('--config');
    else if (arg === '--no-config') out.noConfig = true;
    else if (arg === '--no-waivers') out.noWaivers = true;
    else if (arg === '--fail-on') {
      const level = nextVal('--fail-on') as FailOnLevel;
      if (!VALID_FAIL_ON.has(level)) {
        throw new CiAuditError('CI_AUDIT_USAGE', 2, 'Invalid --fail-on value (expected critical|high|medium|low|none).', '--fail-on', { side_effect: 'none' });
      }
      out.failOn = level;
    } else if (arg === '--json') out.json = true;
    else if (arg === '--public-safe') out.publicSafe = true;
    else if (arg === '--allow-partial') out.allowPartial = true;
    else if (arg === '--out') out.out = nextVal('--out');
    else if (arg === '--markdown-out') out.markdownOut = nextVal('--markdown-out');
    else if (arg === '--today') {
      const d = nextVal('--today');
      const dayMs = /^\d{4}-\d{2}-\d{2}$/.test(d) ? Date.parse(`${d}T00:00:00Z`) : Number.NaN;
      if (!Number.isFinite(dayMs) || new Date(dayMs).toISOString().slice(0, 10) !== d) {
        throw new CiAuditError('CI_AUDIT_USAGE', 2, 'Invalid --today date (expected YYYY-MM-DD).', '--today', { side_effect: 'none' });
      }
      out.today = d;
    } else if (arg === '--force') out.force = true;
    else if (arg === '--repo') out.repos.push(nextVal('--repo'));
    else if (arg === '--workflow') out.workflow = nextVal('--workflow');
    else if (arg === '--days') out.days = parsePosInt(nextVal('--days'), '--days');
    else if (arg === '--runs') out.runs = parsePosInt(nextVal('--runs'), '--runs');
    else if (arg === '--since') out.since = nextVal('--since');
    else if (arg === '--until') out.until = nextVal('--until');
    else if (arg === '--billing-csv') out.billingCsvPaths.push(nextVal('--billing-csv'));
    else if (arg === '--before') out.before = nextVal('--before');
    else if (arg === '--after') out.after = nextVal('--after');
    else if (arg === '--job') out.job = nextVal('--job');
    else if (arg === '--no-tests') out.noTests = true;
    else if (arg === '--offline') out.offline = true;
    else if (arg === '--vms-json') out.vmsJson = nextVal('--vms-json');
    else if (arg === '--check-ubicloud-vms') out.checkUbicloudVms = true;
    else if (arg === '--keep-file') out.keepFile = nextVal('--keep-file');
    else if (arg === '--prior-snapshots') out.priorSnapshots = nextVal('--prior-snapshots');
    else if (arg === '--snapshot-out') out.snapshotOut = nextVal('--snapshot-out');
    else if (arg === '--max-list-calls') out.maxListCalls = parsePosInt(nextVal('--max-list-calls'), '--max-list-calls');
    else if (arg === '--max-job-calls') out.maxJobCalls = parsePosInt(nextVal('--max-job-calls'), '--max-job-calls');
    else if (arg === '--deadline-s') out.deadlineSeconds = parsePosInt(nextVal('--deadline-s'), '--deadline-s');
    else if (arg === '--cache-max-mb') out.cacheMaxMb = parsePosInt(nextVal('--cache-max-mb'), '--cache-max-mb');
    else if (arg === '--max-age-days') out.maxAgeDays = parsePosInt(nextVal('--max-age-days'), '--max-age-days');
    else if (arg === '--no-cache') out.noCache = true;
    else if (arg === '--no-speed') out.noSpeed = true;
    else if (arg === '--all') out.all = true;
    else if (arg === '--remote') out.remote = true;
    else {
      throw new CiAuditError('CI_AUDIT_USAGE', 2, `Unknown argument: ${safeFlagLabel(arg)}.`, '--help', { side_effect: 'none' });
    }
  }
  return out;
}

function canonicalTargetPath(rawPath: string): string {
  const resolved = path.resolve(rawPath);
  try { return fs.realpathSync(resolved); } catch {}
  try {
    const parentReal = fs.realpathSync(path.dirname(resolved));
    return path.join(parentReal, path.basename(resolved));
  } catch {
    return resolved;
  }
}

function validateParsedCommand(args: ParsedArgs): void {
  const allowed = ALLOWED_FLAGS_BY_COMMAND[args.command];
  if (!allowed) {
    throw new CiAuditError(
      'CI_AUDIT_USAGE',
      2,
      'Unknown subcommand. Expected static, diff, run, speed, compare, init-config, cache prune, or schema.',
      'subcommand',
      { side_effect: 'none' },
    );
  }
  if (args.command === 'diff' && (args.config || args.noConfig)) {
    throw new CiAuditError(
      'CI_AUDIT_USAGE',
      2,
      '--config and --no-config are not allowed in diff mode (diff always reads .gstack/ci-audit.json from --base).',
      args.config ? '--config' : '--no-config',
      { side_effect: 'none' },
    );
  }
  for (const flag of args.seenFlags) {
    if (!allowed.has(flag)) {
      const owners = Object.entries(ALLOWED_FLAGS_BY_COMMAND)
        .filter(([, set]) => set.has(flag))
        .map(([cmd]) => cmd);
      const hint = owners.length > 0 ? ` Supported by: ${owners.join(', ')}.` : '';
      throw new CiAuditError(
        'CI_AUDIT_USAGE',
        2,
        `Flag ${safeFlagLabel(flag)} is not supported by "${args.command}".${hint}`,
        flag,
        { side_effect: 'none' },
      );
    }
  }
  if (args.config && args.noConfig) {
    throw new CiAuditError('CI_AUDIT_USAGE', 2, '--config and --no-config cannot be combined.', '--no-config', { side_effect: 'none' });
  }
  if (args.command === 'speed' && args.repos.length > 1) {
    throw new CiAuditError(
      'CI_AUDIT_USAGE',
      2,
      'speed profiles one repository at a time (repeated --repo is only supported by run).',
      '--repo',
      { side_effect: 'none' },
    );
  }
  if (args.command === 'compare') {
    if (!args.before || !args.after) throw new CiAuditError('CI_AUDIT_USAGE', 2, 'compare needs --before <run ids> and --after <run ids>.', args.before ? '--after' : '--before', { side_effect: 'none' });
    if (args.repos.length > 1) throw new CiAuditError('CI_AUDIT_USAGE', 2, 'compare reads one repository at a time.', '--repo', { side_effect: 'none' });
  }
  const outTargets: Array<{ flag: string; canonical: string }> = [];
  if (args.out) outTargets.push({ flag: '--out', canonical: canonicalTargetPath(args.out) });
  if (args.markdownOut) outTargets.push({ flag: '--markdown-out', canonical: canonicalTargetPath(args.markdownOut) });
  if (args.snapshotOut) outTargets.push({ flag: '--snapshot-out', canonical: canonicalTargetPath(args.snapshotOut) });
  for (let i = 0; i < outTargets.length; i++) {
    for (let j = i + 1; j < outTargets.length; j++) {
      if (outTargets[i]!.canonical === outTargets[j]!.canonical) {
        throw new CiAuditError(
          'CI_AUDIT_USAGE',
          2,
          `${outTargets[i]!.flag} and ${outTargets[j]!.flag} resolve to the same file path; pass distinct paths so one output does not overwrite the other.`,
          outTargets[j]!.flag,
          { side_effect: 'none' },
        );
      }
    }
  }
}

/**
 * Write every requested output file in a fixed order: --out, --markdown-out, then --snapshot-out
 * last, so the rolling snapshot never advances without its report. A failure after an earlier
 * file was written reports that file as a partial side effect.
 */
function writeReportFiles(
  args: ParsedArgs,
  output: string,
  mdOutput: string,
  snapshots: CiAuditWeeklySnapshot[] | undefined,
): void {
  const writes: Array<{ flag: string; write: () => string }> = [];
  if (args.out) writes.push({ flag: '--out', write: () => writeReportOutput(args.out!, output, { publicSafe: args.publicSafe }) });
  if (args.markdownOut) writes.push({ flag: '--markdown-out', write: () => writeReportOutput(args.markdownOut!, mdOutput, { publicSafe: args.publicSafe }) });
  if (args.snapshotOut && snapshots) {
    writes.push({ flag: '--snapshot-out', write: () => writeSnapshotHistoryFile(args.snapshotOut!, snapshots, { publicSafe: args.publicSafe, repoRoot: path.resolve(args.root) }) });
  }
  const committed: Array<{ flag: string; file: string }> = [];
  for (const w of writes) {
    try {
      committed.push({ flag: w.flag, file: w.write() });
    } catch (err) {
      if (committed.length === 0) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      throw new CiAuditError(
        'CI_AUDIT_UNSAFE_OUTPUT_PATH',
        2,
        `Partial write failure: ${committed.map((c) => `${c.flag} committed to ${c.file}`).join(' and ')}, but ${w.flag} failed (${msg}).`,
        w.flag,
        { side_effect: 'partial', committed_files: committed.map((c) => c.file) },
      );
    }
  }
}

function emitDiagnosticStderr(p: {
  io: CliIo;
  jsonMode: boolean;
  publicSafe: boolean;
  rootDir: string;
  code: CiAuditResultCode;
  exitCode: number;
  message: string;
  command: string;
  repo?: string;
  configSource?: string;
  recovery?: CiAuditRecoveryMeta;
}): void {
  const redactOpts = { publicSafe: p.publicSafe, repoRoot: p.rootDir };
  const safeMsg = redactStderrText(p.message, redactOpts);
  const docsUrl = resultCodeUrl(p.code);
  if (p.jsonMode) {
    const safeMode = p.command in ALLOWED_FLAGS_BY_COMMAND ? p.command : 'unknown';
    const redactedRepo = p.repo ? redactStderrText(p.repo, redactOpts) : '';
    const safeRepo = p.code !== 'CI_AUDIT_USAGE'
      && redactedRepo
      && !redactedRepo.includes('[REDACTED')
      && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/.test(redactedRepo)
      ? redactedRepo
      : null;
    const payload = {
      code: p.code,
      exit_code: p.exitCode,
      message: safeMsg,
      docs_url: docsUrl,
      recovery: {
        side_effect: p.recovery?.side_effect ?? 'none',
        cache_reuse: p.recovery?.cache_reuse ?? false,
        ...(p.recovery?.committed_files ? { committed_files: p.recovery.committed_files.map((f) => redactStderrText(f, redactOpts)) } : {}),
        ...(p.recovery?.retry_advice ? { retry_advice: redactStderrText(p.recovery.retry_advice, redactOpts) } : {}),
        ...(p.recovery?.budget_remaining !== undefined ? { budget_remaining: p.recovery.budget_remaining } : {}),
        ...(p.recovery?.budget_planned !== undefined ? { budget_planned: p.recovery.budget_planned } : {}),
        ...(p.recovery?.reset_at ? { reset_at: p.recovery.reset_at } : {}),
      },
      context: {
        mode: safeMode,
        repo: safeRepo,
        config_source: p.configSource ? redactStderrText(p.configSource, redactOpts) : null,
        bun_version: typeof Bun !== 'undefined' ? Bun.version : null,
        env_vars_checked: ['GH_TOKEN', 'GITHUB_TOKEN', 'GSTACK_STATE_ROOT'],
      },
    };
    p.io.stderr(JSON.stringify(payload) + '\n');
    return;
  }
  p.io.stderr(resultLineWithDocs('gstack-ci-audit', p.code, safeMsg) + '\n');
}

async function executeSubcommand(args: ParsedArgs, io: CliIo): Promise<number> {
  if (args.command === 'cache') {
    if (args.subcommand !== 'prune') {
      throw new CiAuditError('CI_AUDIT_USAGE', 2, 'Usage: gstack-ci-audit cache prune [--max-age-days N] [--cache-max-mb N] [--all] [--json]');
    }
    const pruned = pruneHistoryCache({ repoRoot: args.root, maxAgeDays: args.maxAgeDays, maxMb: args.cacheMaxMb, all: args.all });
    io.stdout(
      args.json
        ? JSON.stringify(pruned, null, 2) + '\n'
        : `Pruned ${pruned.removedFiles} cache file(s) (${pruned.freedBytes} bytes freed; ${pruned.remainingFiles} file(s) / ${pruned.remainingBytes} bytes remaining).\n`,
    );
    return 0;
  }

  if (args.command === 'schema') {
    const body = JSON.stringify(CI_AUDIT_SCHEMAS, null, 2) + '\n';
    if (args.out) writeReportOutput(args.out, body, { publicSafe: true });
    io.stdout(body);
    return 0;
  }

  if (args.command === 'init-config') {
    const dest = initConfigFile(args.root, { force: args.force });
    io.stdout(
      args.json
        ? JSON.stringify({ schema_version: CI_AUDIT_SCHEMA_VERSION, status: 'created', path: dest }, null, 2) + '\n'
        : `Created ${dest}\n`,
    );
    return 0;
  }

  if (args.command === 'compare') {
    const report = await runCompare({
      repoRoot: args.root, repo: args.repos[0], before: args.before!, after: args.after!, job: args.job, noTests: args.noTests,
      deadlineSeconds: args.deadlineSeconds, transport: io.transport, nowMs: io.nowMs,
    });
    const scrub = { publicSafe: args.publicSafe, repoRoot: args.root };
    const body = args.json
      ? JSON.stringify(report, (_key, value) => (typeof value === 'string' ? redactStderrText(value, scrub) : value), 2) + '\n'
      : renderCompareReport(report, scrub);
    if (args.out) writeReportOutput(args.out, body, { publicSafe: args.publicSafe });
    io.stdout(body);
    return 0;
  }

  const isTty = io.isStderrTty ?? Boolean(process.stderr.isTTY);
  const onProgress = isTty && !args.json ? (line: string) => io.stderr(redactStderrText(line, { publicSafe: args.publicSafe, repoRoot: args.root }) + '\n') : undefined;

  let runRes: { report: AuditReport; exitCode: 0 | 1 | 4; incompleteCode?: 'CI_AUDIT_TRUNCATED' | 'CI_AUDIT_INCOMPLETE'; incompleteDetail?: string; updatedSnapshots?: CiAuditWeeklySnapshot[] };
  if (args.command === 'speed') {
    runRes = await runSpeedAudit({
      repoRoot: args.root,
      repo: args.repos[0],
      workflowFilter: args.workflow,
      days: args.days,
      targetRuns: args.runs,
      maxListCalls: args.maxListCalls,
      maxJobCalls: args.maxJobCalls,
      deadlineSeconds: args.deadlineSeconds,
      cacheMaxMb: args.cacheMaxMb,
      noCache: args.noCache,
      configPath: args.config,
      noConfig: args.noConfig,
      noWaivers: args.noWaivers,
      failOn: args.failOn,
      allowPartial: args.allowPartial,
      todayIsoDate: args.today,
      forceRemote: args.remote,
      transport: io.transport,
      nowMs: io.nowMs,
      onProgress,
    });
  } else if (args.command === 'run') {
    runRes = await runLiveAudit({
      repoRoot: args.root,
      repos: args.repos,
      days: args.days,
      since: args.since,
      until: args.until,
      billingCsvPaths: args.billingCsvPaths,
      offline: args.offline,
      noSpeed: args.noSpeed,
      vmsJsonPath: args.vmsJson,
      checkUbicloudVms: args.checkUbicloudVms,
      keepFilePath: args.keepFile,
      priorSnapshotsPath: args.priorSnapshots,
      maxListCalls: args.maxListCalls,
      maxJobCalls: args.maxJobCalls,
      deadlineSeconds: args.deadlineSeconds,
      cacheMaxMb: args.cacheMaxMb,
      noCache: args.noCache,
      configPath: args.config,
      noConfig: args.noConfig,
      noWaivers: args.noWaivers,
      failOn: args.failOn,
      allowPartial: args.allowPartial,
      publicSafe: args.publicSafe,
      todayIsoDate: args.today,
      forceRemote: args.remote,
      transport: io.transport,
      ubicloudLister: io.ubicloudLister,
      nowMs: io.nowMs,
    });
  } else if (args.command === 'diff') {
    runRes = runDiffAudit({ repoRoot: args.root, baseRef: args.base, noWaivers: args.noWaivers, failOn: args.failOn, allowPartial: args.allowPartial, todayIsoDate: args.today });
  } else {
    runRes = runStaticAudit({ repoRoot: args.root, configPath: args.config, noConfig: args.noConfig, noWaivers: args.noWaivers, failOn: args.failOn, allowPartial: args.allowPartial, todayIsoDate: args.today });
  }

  const finalReport = args.publicSafe ? sanitizeReportForPublic(runRes.report) : runRes.report;
  // renderTextReport sanitizes for --public-safe itself; pass the raw report so text is scrubbed once.
  const mdOutput = renderTextReport(runRes.report, args.publicSafe);
  const output = args.json ? JSON.stringify(finalReport, null, 2) + '\n' : mdOutput;

  writeReportFiles(args, output, mdOutput, runRes.updatedSnapshots);
  io.stdout(output);

  if (runRes.exitCode === 4) {
    const incCode = runRes.incompleteCode === 'CI_AUDIT_TRUNCATED' ? 'CI_AUDIT_TRUNCATED' : 'CI_AUDIT_INCOMPLETE';
    const incDetail = runRes.incompleteDetail
      ?? (finalReport.workflows_failed.length > 0
        ? `${finalReport.workflows_failed.length} workflow(s) failed to parse`
        : 'incomplete coverage (skipped/truncated scripts or unresolved runner downgrade)');
    emitDiagnosticStderr({
      io,
      jsonMode: args.json,
      publicSafe: args.publicSafe,
      rootDir: args.root,
      code: incCode,
      exitCode: 4,
      message: incDetail,
      command: args.command,
      repo: args.repos[0],
      configSource: finalReport.config_source,
      recovery: { side_effect: args.out || args.markdownOut ? 'partial' : 'none', cache_reuse: true },
    });
  } else if (finalReport.workflows_failed.length > 0) {
    io.stderr(
      redactStderrText(
        `warning: ${finalReport.workflows_failed.length} workflow(s) failed to parse: ${finalReport.workflows_failed.map((w) => w.file).join(', ')}`,
        { publicSafe: args.publicSafe, repoRoot: args.root },
      ) + '\n',
    );
  }
  return runRes.exitCode;
}

/** Main CLI entrypoint for bin/gstack-ci-audit. Returns strict exit code 0/1/2/3/4/70. */
export async function ciAuditMain(argv: string[], customIo?: Partial<CliIo>): Promise<number> {
  const io: CliIo = {
    stdout: (s) => process.stdout.write(s),
    stderr: (s) => process.stderr.write(s),
    cwd: () => process.cwd(),
    ...customIo,
  };

  let rootDir = io.cwd();
  let publicSafe = argv.includes('--public-safe');
  let jsonMode = argv.includes('--json');
  let command = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'static';
  let firstRepo: string | undefined;

  try {
    const args = parseArgs(argv, rootDir);
    publicSafe = args.publicSafe;
    jsonMode = args.json;
    command = args.command;
    firstRepo = args.repos[0];
    args.root = path.resolve(rootDir, args.root);
    rootDir = args.root;

    if (args.help) {
      io.stdout(usageText());
      return 0;
    }
    validateParsedCommand(args);
    io.onBeforeExecute?.(args.command);
    return await executeSubcommand(args, io);
  } catch (err) {
    if (err instanceof CiAuditError) {
      emitDiagnosticStderr({
        io,
        jsonMode,
        publicSafe,
        rootDir,
        code: err.code,
        exitCode: err.exitCode,
        message: err.message,
        command,
        repo: firstRepo,
        recovery: err.recovery,
      });
      return err.exitCode;
    }
    const crash = recordRedactedCrash(err, rootDir);
    const detail = publicSafe
      ? (crash.stateRelativePath
        ? `incident_id=${crash.incidentId} (redacted trace at ${crash.stateRelativePath})`
        : `incident_id=${crash.incidentId} (${crash.fallbackSummary})`)
      : (crash.absPath
        ? `incident_id=${crash.incidentId} (redacted trace written to ${crash.absPath})`
        : `incident_id=${crash.incidentId} (${crash.fallbackSummary})`);
    emitDiagnosticStderr({
      io,
      jsonMode,
      publicSafe, // the incident line is path-scoped above; public-safe mode still escapes the fallback summary
      rootDir,
      code: 'CI_AUDIT_INTERNAL',
      exitCode: 70,
      message: detail,
      command,
      repo: firstRepo,
      recovery: { side_effect: 'none', cache_reuse: true },
    });
    return 70;
  }
}
