import * as path from 'node:path';
import { resultLine } from '../result-codes';
import { initConfigFile } from './config';
import { runDiffAudit, runStaticAudit } from './checks/registry';
import {
  escapePublicMarkdown,
  renderTextReport,
  sanitizeReportForPublic,
  writeRedactedErrorLog,
  writeReportOutput,
} from './report';
import {
  CI_AUDIT_SCHEMAS,
  CiAuditError,
  type FailOnLevel,
} from './types';

export interface CliIo {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  cwd: () => string;
  onBeforeExecute?: (command: string) => void;
}

const VALID_FAIL_ON = new Set<FailOnLevel>(['critical', 'high', 'medium', 'low', 'none']);

interface ParsedArgs {
  command: string;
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
  today?: string;
  force: boolean;
  help: boolean;
}

function usageText(): string {
  return [
    'Usage: gstack-ci-audit [static|diff|init-config|schema] [options]',
    '',
    'Offline CI & GitHub Actions workflow hygiene and regression audit.',
    '',
    'Commands:',
    '  static        Audit workflows, scripts, and VM defaults offline (default)',
    '  diff          Compare current tree against --base using base-owned config',
    '  init-config   Create a starter .gstack/ci-audit.json config file',
    '  schema        Print the schema_version 1 JSON Schema for config and report',
    '',
    'Options:',
    '  --root <dir>             Repository root to audit (default: cwd)',
    '  --base <ref>             Base git ref for diff (default: origin/$GITHUB_BASE_REF or origin/HEAD)',
    '  --config <path>          Explicit .gstack/ci-audit.json path (static mode only)',
    '  --no-config              Ignore .gstack/ci-audit.json and use built-in defaults (static mode only)',
    '  --no-waivers             Ignore waivers (report all findings open)',
    '  --fail-on <level>        critical|high|medium|low|none (default: high for diff, none for static)',
    '  --json                   Emit pure JSON on stdout (warnings to stderr)',
    '  --public-safe            Scrub secrets, absolute paths, and escape @mentions/HTML',
    '  --allow-partial          Exit 0 even when workflow parsing is incomplete',
    '  --out <path>             Write report atomically to file in addition to stdout',
    '  --today <YYYY-MM-DD>     Override UTC date for waiver expiry and alert age checks',
    '  --force                  Overwrite existing .gstack/ci-audit.json in init-config',
    '  -h, --help               Show this help',
    '',
    'Exit codes: 0 pass | 1 findings | 2 input error | 3 dep/API | 4 incomplete | 70 internal',
    '',
  ].join('\n');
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
  };

  let idx = 0;
  if (argv[0] && !argv[0].startsWith('-')) {
    out.command = argv[0];
    idx = 1;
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
    if (arg === '-h' || arg === '--help') {
      out.help = true;
    } else if (arg === '--root') {
      out.root = nextVal('--root');
    } else if (arg === '--base') {
      out.base = nextVal('--base');
    } else if (arg === '--config') {
      out.config = nextVal('--config');
    } else if (arg === '--no-config') {
      out.noConfig = true;
    } else if (arg === '--no-waivers') {
      out.noWaivers = true;
    } else if (arg === '--fail-on') {
      const level = nextVal('--fail-on') as FailOnLevel;
      if (!VALID_FAIL_ON.has(level)) {
        throw new CiAuditError('CI_AUDIT_USAGE', 2, `Invalid --fail-on value: ${level}`, level);
      }
      out.failOn = level;
    } else if (arg === '--json') {
      out.json = true;
    } else if (arg === '--public-safe') {
      out.publicSafe = true;
    } else if (arg === '--allow-partial') {
      out.allowPartial = true;
    } else if (arg === '--out') {
      out.out = nextVal('--out');
    } else if (arg === '--today') {
      const d = nextVal('--today');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) {
        throw new CiAuditError('CI_AUDIT_USAGE', 2, `Invalid --today date (expected YYYY-MM-DD): ${d}`, d);
      }
      out.today = d;
    } else if (arg === '--force') {
      out.force = true;
    } else {
      throw new CiAuditError('CI_AUDIT_USAGE', 2, `Unknown argument: ${arg}`, arg);
    }
  }

  return out;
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

    if (args.command === 'run' || args.command === 'cache') {
      throw new CiAuditError(
        'CI_AUDIT_RUN_UNAVAILABLE',
        2,
        `Subcommand "${args.command}" requires live runtime support not included in this offline build. Run "gstack-ci-audit static" or "gstack-ci-audit diff --base <ref>" offline, or run /gstack-upgrade when runtime support is installed.`,
        args.command,
      );
    }

    if (args.command === 'schema') {
      const payload = JSON.stringify(CI_AUDIT_SCHEMAS, null, 2) + '\n';
      if (args.out) writeReportOutput(args.out, payload, { publicSafe: true });
      io.stdout(payload);
      return 0;
    }

    if (args.command === 'init-config') {
      const written = initConfigFile(args.root, { force: args.force });
      if (args.json) {
        io.stdout(JSON.stringify({ schema_version: 1, status: 'created', path: written }) + '\n');
      } else {
        io.stdout(`Created ${written}\n`);
      }
      return 0;
    }

    if (args.command !== 'static' && args.command !== 'diff') {
      throw new CiAuditError('CI_AUDIT_USAGE', 2, `Unknown subcommand: ${args.command}`, args.command);
    }

    if (args.command === 'diff' && (args.config || args.noConfig)) {
      throw new CiAuditError(
        'CI_AUDIT_USAGE',
        2,
        '--config and --no-config are not allowed in diff mode (diff always reads .gstack/ci-audit.json from --base)',
        args.config ? '--config' : '--no-config',
      );
    }
    if (args.config && args.noConfig) {
      throw new CiAuditError('CI_AUDIT_USAGE', 2, '--config and --no-config cannot be combined', '--no-config');
    }

    const result = args.command === 'diff'
      ? runDiffAudit({
          repoRoot: args.root,
          baseRef: args.base,
          noWaivers: args.noWaivers,
          failOn: args.failOn,
          allowPartial: args.allowPartial,
          todayIsoDate: args.today,
        })
      : runStaticAudit({
          repoRoot: args.root,
          configPath: args.config,
          noConfig: args.noConfig,
          noWaivers: args.noWaivers,
          failOn: args.failOn,
          allowPartial: args.allowPartial,
          todayIsoDate: args.today,
        });

    const finalReport = args.publicSafe ? sanitizeReportForPublic(result.report) : result.report;
    const output = args.json
      ? JSON.stringify(finalReport, null, 2) + '\n'
      : renderTextReport(finalReport, false);

    if (args.out) {
      writeReportOutput(args.out, output, { publicSafe: args.publicSafe });
    }
    io.stdout(output);

    if (result.exitCode === 4) {
      const reason = finalReport.workflows_failed.length > 0
        ? `${finalReport.workflows_failed.length} workflow(s) failed to parse`
        : 'incomplete coverage (skipped/truncated scripts or unresolved runner downgrade)';
      io.stderr(resultLine('gstack-ci-audit', 'CI_AUDIT_INCOMPLETE', sanitizeStderr(reason)) + '\n');
    } else if (finalReport.workflows_failed.length > 0) {
      io.stderr(
        sanitizeStderr(
          `warning: ${finalReport.workflows_failed.length} workflow(s) failed to parse: ` +
          finalReport.workflows_failed.map((w) => w.file).join(', '),
        ) + '\n',
      );
    }

    return result.exitCode;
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
