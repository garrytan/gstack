import * as path from 'node:path';
import type { HistoryTransport } from '../github-actions-history';
import { resultLine } from '../result-codes';
import { pruneHistoryCache } from './cache';
import type { LiveVmRecord } from './checks/ci09b-live-vms';
import { runDiffAudit, runStaticAudit } from './checks/registry';
import { initConfigFile } from './config';
import {
  escapePublicMarkdown,
  renderTextReport,
  sanitizeReportForPublic,
  writeRedactedErrorLog,
  writeReportOutput,
} from './report';
import { runLiveAudit } from './runtime';
import { CI_AUDIT_SCHEMAS, CI_AUDIT_SCHEMA_VERSION, CiAuditError, type FailOnLevel } from './types';

export interface CliIo {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  cwd: () => string;
  onBeforeExecute?: (command: string) => void;
  transport?: HistoryTransport;
  ubicloudLister?: () => { ok: boolean; vms?: LiveVmRecord[]; error?: string };
  nowMs?: () => number;
}

const VALID_FAIL_ON = new Set<FailOnLevel>(['critical', 'high', 'medium', 'low', 'none']);

interface ParsedArgs {
  command: string;
  subcommand?: string;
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
  days?: number;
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
  all: boolean;
  remote: boolean;
}

function usageText(): string {
  return [
    'Usage: gstack-ci-audit [static|diff|run|init-config|cache prune|schema] [options]',
    '',
    'CI & GitHub Actions cost, billing reconciliation, and workflow hygiene audit.',
    '',
    'Commands:',
    '  static        Audit workflows, scripts, and VM defaults offline (default)',
    '  diff          Compare current tree against --base using base-owned config',
    '  run           Run live GitHub Actions telemetry, CI-00..CI-09, and --billing-csv reconciliation',
    '  init-config   Create a starter .gstack/ci-audit.json config file',
    '  cache prune   Prune cached GitHub Actions job pages under $GSTACK_STATE_ROOT',
    '  schema        Print the schema_version 1 JSON Schema for config and report',
    '',
    'Common options:',
    '  --root <dir>             Repository root to audit (default: cwd)',
    '  --base <ref>             Base git ref for diff (default: origin/$GITHUB_BASE_REF or origin/HEAD)',
    '  --config <path>          Explicit .gstack/ci-audit.json path (static/run)',
    '  --no-config              Ignore .gstack/ci-audit.json and use built-in defaults',
    '  --no-waivers             Ignore waivers (report all findings open)',
    '  --fail-on <level>        critical|high|medium|low|none (default: high for diff, none for static/run)',
    '  --json                   Emit pure JSON on stdout (warnings to stderr)',
    '  --public-safe            Scrub secrets, absolute paths, and escape @mentions/HTML',
    '  --allow-partial          Exit 0/1 instead of 4 when coverage is partial/truncated',
    '  --out <path>             Write stdout payload atomically to file',
    '  --markdown-out <path>    Write rendered Markdown report atomically to file (useful with --json)',
    '  --today <YYYY-MM-DD>     Override UTC date for window/waiver/alert checks',
    '  --force                  Overwrite existing .gstack/ci-audit.json in init-config',
    '',
    'Runtime & billing options (run):',
    '  --repo <owner/name>      Target GitHub repository (repeatable for fleet rollup)',
    '  --days <N>               Lookback window in days when --since/--until omitted (default: 7)',
    '  --since <YYYY-MM-DD>     Explicit window start date (UTC)',
    '  --until <YYYY-MM-DD>     Explicit window end date (UTC)',
    '  --billing-csv <path>     Provider billing/usage CSV (GitHub, Ubicloud, or generic; repeatable)',
    '  --offline                Reconcile --billing-csv + local static checks with 0 GitHub API calls',
    '  --vms-json <path>        Inspect live ephemeral VMs from JSON file (CI-09b)',
    '  --check-ubicloud-vms     Inspect live Ubicloud VMs via trusted gstack-ubi list (CI-09b)',
    '  --keep-file <path>       Optional keep-until list for aged live VMs (CI-09b)',
    '  --prior-snapshots <path> Read prior weekly snapshots (JSON or issue body) for CI-00',
    '  --snapshot-out <path>    Persist updated rolling weekly snapshot JSON',
    '  --max-list-calls <N>     Max GitHub run-list GET requests (default: 200)',
    '  --max-job-calls <N>      Max GitHub job-list GET requests (default: 200)',
    '  --deadline-s <N>         Overall runtime budget in seconds (default: 120)',
    '  --cache-max-mb <N>       Private disk cache ceiling in MB (default: 100)',
    '  --no-cache               Disable reading/writing disk cache',
    '  --remote                 Always read workflows from GitHub Contents API',
    '  -h, --help               Show this help',
    '',
    'Exit codes: 0 pass | 1 findings | 2 input error | 3 dep/API | 4 incomplete | 70 internal',
    '',
  ].join('\n');
}

function parsePosInt(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw)) throw new CiAuditError('CI_AUDIT_USAGE', 2, `Flag ${flag} expects a positive integer: ${raw}`, flag);
  const n = Number.parseInt(raw, 10);
  if (n < 1) throw new CiAuditError('CI_AUDIT_USAGE', 2, `Flag ${flag} must be >= 1: ${raw}`, flag);
  return n;
}

function parseArgs(argv: string[], defaultRoot: string): ParsedArgs {
  const out: ParsedArgs = {
    command: 'static',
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
    offline: false,
    checkUbicloudVms: false,
    noCache: false,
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
      throw new CiAuditError('CI_AUDIT_USAGE', 2, `Flag ${flag} requires a value`, flag);
    }
    return val;
  };

  for (; idx < argv.length; idx++) {
    const arg = argv[idx]!;
    if (arg === '-h' || arg === '--help') out.help = true;
    else if (arg === '--root') out.root = nextVal('--root');
    else if (arg === '--base') out.base = nextVal('--base');
    else if (arg === '--config') out.config = nextVal('--config');
    else if (arg === '--no-config') out.noConfig = true;
    else if (arg === '--no-waivers') out.noWaivers = true;
    else if (arg === '--fail-on') {
      const level = nextVal('--fail-on') as FailOnLevel;
      if (!VALID_FAIL_ON.has(level)) throw new CiAuditError('CI_AUDIT_USAGE', 2, `Invalid --fail-on value: ${level}`, level);
      out.failOn = level;
    } else if (arg === '--json') out.json = true;
    else if (arg === '--public-safe') out.publicSafe = true;
    else if (arg === '--allow-partial') out.allowPartial = true;
    else if (arg === '--out') out.out = nextVal('--out');
    else if (arg === '--markdown-out') out.markdownOut = nextVal('--markdown-out');
    else if (arg === '--today') {
      const d = nextVal('--today');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new CiAuditError('CI_AUDIT_USAGE', 2, `Invalid --today date (expected YYYY-MM-DD): ${d}`, d);
      out.today = d;
    } else if (arg === '--force') out.force = true;
    else if (arg === '--repo') out.repos.push(nextVal('--repo'));
    else if (arg === '--days') out.days = parsePosInt(nextVal('--days'), '--days');
    else if (arg === '--since') out.since = nextVal('--since');
    else if (arg === '--until') out.until = nextVal('--until');
    else if (arg === '--billing-csv') out.billingCsvPaths.push(nextVal('--billing-csv'));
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
    else if (arg === '--all') out.all = true;
    else if (arg === '--remote') out.remote = true;
    else throw new CiAuditError('CI_AUDIT_USAGE', 2, `Unknown argument: ${arg}`, arg);
  }
  return out;
}

async function executeSubcommand(args: ParsedArgs, io: CliIo, sanitizeStderr: (m: string) => string): Promise<number> {
  if (args.command === 'cache') {
    if (args.subcommand !== 'prune') {
      throw new CiAuditError('CI_AUDIT_USAGE', 2, 'Usage: gstack-ci-audit cache prune [--max-age-days N] [--cache-max-mb N] [--all] [--json]');
    }
    const pruned = pruneHistoryCache({
      repoRoot: args.root,
      maxAgeDays: args.maxAgeDays,
      maxMb: args.cacheMaxMb,
      all: args.all,
    });
    const out = args.json
      ? JSON.stringify(pruned, null, 2) + '\n'
      : `Pruned ${pruned.removedFiles} cache file(s) (${pruned.freedBytes} bytes freed; ${pruned.remainingFiles} file(s) / ${pruned.remainingBytes} bytes remaining).\n`;
    io.stdout(out);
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

  if (args.command !== 'static' && args.command !== 'diff' && args.command !== 'run') {
    throw new CiAuditError('CI_AUDIT_USAGE', 2, `Unknown subcommand: ${args.command}. Expected static, diff, run, init-config, cache prune, or schema.`, args.command);
  }
  if (args.command === 'diff' && (args.config || args.noConfig)) {
    throw new CiAuditError('CI_AUDIT_USAGE', 2, '--config and --no-config are not allowed in diff mode (diff always reads .gstack/ci-audit.json from --base)', args.config ? '--config' : '--no-config');
  }
  if (args.config && args.noConfig) {
    throw new CiAuditError('CI_AUDIT_USAGE', 2, '--config and --no-config cannot be combined', '--no-config');
  }

  const runRes = args.command === 'run'
    ? await runLiveAudit({
        repoRoot: args.root,
        repos: args.repos,
        days: args.days,
        since: args.since,
        until: args.until,
        billingCsvPaths: args.billingCsvPaths,
        offline: args.offline,
        vmsJsonPath: args.vmsJson,
        checkUbicloudVms: args.checkUbicloudVms,
        keepFilePath: args.keepFile,
        priorSnapshotsPath: args.priorSnapshots,
        snapshotOutPath: args.snapshotOut,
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
      })
    : args.command === 'diff'
      ? runDiffAudit({ repoRoot: args.root, baseRef: args.base, noWaivers: args.noWaivers, failOn: args.failOn, allowPartial: args.allowPartial, todayIsoDate: args.today })
      : runStaticAudit({ repoRoot: args.root, configPath: args.config, noConfig: args.noConfig, noWaivers: args.noWaivers, failOn: args.failOn, allowPartial: args.allowPartial, todayIsoDate: args.today });

  const finalReport = args.publicSafe ? sanitizeReportForPublic(runRes.report) : runRes.report;
  const mdOutput = renderTextReport(finalReport, false);
  const output = args.json ? JSON.stringify(finalReport, null, 2) + '\n' : mdOutput;

  if (args.out) writeReportOutput(args.out, output, { publicSafe: args.publicSafe });
  if (args.markdownOut) writeReportOutput(args.markdownOut, mdOutput, { publicSafe: args.publicSafe });
  io.stdout(output);

  if (runRes.exitCode === 4) {
    const incCode: 'CI_AUDIT_TRUNCATED' | 'CI_AUDIT_INCOMPLETE' =
      'incompleteCode' in runRes && runRes.incompleteCode === 'CI_AUDIT_TRUNCATED'
        ? 'CI_AUDIT_TRUNCATED'
        : 'CI_AUDIT_INCOMPLETE';
    const incDetail = 'incompleteDetail' in runRes && typeof runRes.incompleteDetail === 'string'
      ? runRes.incompleteDetail
      : finalReport.workflows_failed.length > 0
        ? `${finalReport.workflows_failed.length} workflow(s) failed to parse`
        : 'incomplete coverage (skipped/truncated scripts or unresolved runner downgrade)';
    io.stderr(resultLine('gstack-ci-audit', incCode, sanitizeStderr(incDetail)) + '\n');
  } else if (finalReport.workflows_failed.length > 0) {
    io.stderr(sanitizeStderr(`warning: ${finalReport.workflows_failed.length} workflow(s) failed to parse: ${finalReport.workflows_failed.map((w) => w.file).join(', ')}`) + '\n');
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
  const sanitizeStderr = (msg: string): string => (publicSafe ? escapePublicMarkdown(msg, rootDir) : msg);
  try {
    const args = parseArgs(argv, rootDir);
    publicSafe = args.publicSafe;
    args.root = path.resolve(rootDir, args.root);
    rootDir = args.root;

    if (args.help) {
      io.stdout(usageText());
      return 0;
    }
    io.onBeforeExecute?.(args.command);
    return await executeSubcommand(args, io, sanitizeStderr);
  } catch (err) {
    if (err instanceof CiAuditError) {
      io.stderr(resultLine('gstack-ci-audit', err.code, sanitizeStderr(err.message)) + '\n');
      return err.exitCode;
    }
    const tracePath = writeRedactedErrorLog(err, rootDir);
    const detail = publicSafe
      ? (tracePath ? 'redacted trace written to private state log' : 'could not write trace log')
      : (tracePath ? `redacted trace written to ${tracePath}` : 'could not write trace log');
    io.stderr(resultLine('gstack-ci-audit', 'CI_AUDIT_INTERNAL', detail) + '\n');
    return 70;
  }
}
