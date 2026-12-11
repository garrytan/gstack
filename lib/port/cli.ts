import {
  getGstackVersion,
  getPortJsonSchema,
  initPortConfig,
  loadPortConfig,
} from './config';
import { runAudit } from './audit';
import { maybeFetchBaseBeforeConfig, parseApprovedLabelFlag } from './base-fetch';
import { runCheckSlice } from './check-slice';
import { runCut } from './cut';
import { resolveMaxOutputBytes } from './exec';
import { runGaps, type ScopedLabelApproval } from './gaps';
import { runParity } from './parity';
import { parseEdgesCmdFlag } from './edges-cmd';
import { postProcessPlan } from './verify';
import { resolveRepoRoot } from './git';
import { runPlan } from './plan';
import {
  buildPortJsonError,
  formatErrorFooter,
  formatFooter,
  formatJsonEnvelope,
  formatRedactedResultLine,
  isPortError,
  renderAuditText,
  renderCheckSliceText,
  renderCutText,
  renderGapsText,
  renderParityText,
  renderInitConfigText,
  planVerifyProgress,
  renderPlanText,
  renderStatusText,
  renderSyncText,
  sanitizeText,
  writeRedactedPortErrorLog,
} from './report';
import { runStatus } from './status';
import { runSync } from './sync';
import {
  PortError,
  type LineCountMode,
  type LoadedPortConfig,
  type PortCommandName,
  type PortRefs,
  type PortStructuredWarning,
  type PortTrustMode,
} from './types';

interface ParsedArgs {
  command: string;
  root?: string;
  base?: string;
  trunk?: string;
  head?: string;
  overrideBase: boolean;
  ci: boolean;
  trust?: PortTrustMode;
  configPath?: string;
  json: boolean;
  publicSafe: boolean;
  allowRepoCommands: boolean;
  dryRun: boolean;
  push: boolean;
  remote?: string;
  materializeConflicts: boolean;
  runParity: boolean;
  parityFiles: string[];
  receipt?: string;
  cap?: number;
  lineCountMode?: LineCountMode;
  maxOutputBytes?: number;
  writePath?: string;
  detect: boolean;
  force: boolean;
  portPaths: string[];
  kind?: string;
  now?: string;
  openPrsFile?: string;
  planPath?: string;
  openSource?: 'auto' | 'local_branches' | 'none';
  strictWarnings: boolean;
  mutantsFile?: string;
  mutants: string[];
  list: boolean;
  cleanup: boolean;
  order?: 'forward' | 'reverse';
  resume?: string | true;
  verify: boolean;
  verifyResume?: string;
  maxVerifyRuns?: number;
  edgesCmd?: import('./types').CommandSpec;
  today?: string;
  fromFile?: string;
  initBaseline: boolean;
  labels: string[];
  approvedLabels: ScopedLabelApproval[];
  sliceId?: string;
  branch?: string;
  onto?: string;
  fetchFlag: boolean;
  noFetchFlag: boolean;
  allowStaleBase: boolean;
  allowUnverified: boolean;
  help: boolean;
  version: boolean;
}

const HELP_TEXT = `Usage: gstack-port <command> [options]

Commands:
  init-config [--detect] [--base <ref>] [--trunk <ref>] [--port-path <glob>] [--force]
  schema [--kind config|mutants|member-map|envelope|plan|cut|status|check-slice|sync|audit]
  plan [--base <ref>] [--trunk <ref>] [--cap <n>] [--write <path>] [--allow-repo-commands]
       [--edges-cmd <json-argv|cmd>] [--verify [--verify-resume <plan.json>] [--max-verify-runs <n>]]
  cut --plan <plan.json> --slice <slice-id> [--base <ref>] [--branch <name>] [--onto <ref>] [--no-fetch] [--dry-run] [--allow-unverified] [--force]
  check-slice [--base <ref>] [--head <ref>] [--fetch] [--allow-stale-base] [--plan <plan.json> --slice <id>]
              [--label <name>] [--approved-label <name>=<from>..<to>] [--run-parity] [--allow-repo-commands] [--receipt <path>]
  status [--base <ref>] [--trunk <ref>] [--cap <n>] [--now <ISO>] [--open-prs-file <path>] [--plan <plan.json>] [--strict-warnings]
  sync [--base <ref>] [--trunk <ref>] [--dry-run] [--allow-repo-commands] [--push] [--materialize-conflicts]
  audit [--head <ref>] [--allow-repo-commands] [--mutants-file <path>] [--mutant <id>] [--list] [--order forward|reverse] [--resume [<id>]] [--cleanup]
  parity [--head <ref>] [--today <YYYY-MM-DD>] --allow-repo-commands
  gaps [--base <ref>] [--head <ref>] [--label <name>] [--approved-label <name>=<from>..<to>] [--from-file <rows>] [--init-baseline] --allow-repo-commands

Global options:
  --root <dir>             Target git repository root (default: cwd)
  --ci                     Enforce CI mode (base-branch config only)
  --trust base|worktree    Explicit config trust mode (worktree refused in CI)
  --config <path>          Local config path override (refused in CI)
  --override-base          Allow --base differing from config.base_branch
  --max-output-bytes <n>   Bounded adapter capture cap (1024..134217728)
  --json                   Emit single versioned JSON envelope on stdout
  --public-safe            Strip local paths and escape mentions/HTML
  --version, --help        Show version or help
`;

function parseIntFlag(flag: string, value: string | undefined): number {
  if (!value || !/^\d+$/.test(value)) {
    throw new PortError('PORT_USAGE', `${flag} requires a positive integer value`);
  }
  return Number.parseInt(value, 10);
}

function parsePositiveIntFlag(flag: string, value: string | undefined): number {
  const n = parseIntFlag(flag, value);
  if (n <= 0) throw new PortError('PORT_USAGE', `${flag} requires a positive integer >= 1`);
  return n;
}

function createDefaultArgs(): ParsedArgs {
  return {
    command: '', overrideBase: false, ci: false, json: false, publicSafe: false,
    allowRepoCommands: false, dryRun: false, push: false, materializeConflicts: false,
    runParity: false, parityFiles: [], detect: false, force: false, portPaths: [],
    strictWarnings: false, mutants: [], list: false, cleanup: false, verify: false,
    initBaseline: false, labels: [], approvedLabels: [], fetchFlag: false,
    noFetchFlag: false, allowStaleBase: false, allowUnverified: false, help: false, version: false,
  };
}

function parseCliArgs(argv: readonly string[]): ParsedArgs {
  const out = createDefaultArgs();

  let i = 0;
  while (i < argv.length) {
    const arg = argv[i]!;
    if (!arg.startsWith('-') && !out.command) {
      out.command = arg;
      i++;
      continue;
    }
    const next = () => {
      if (i + 1 >= argv.length) throw new PortError('PORT_USAGE', `${arg} requires a value`);
      i++;
      return argv[i]!;
    };
    switch (arg) {
      case '-h':
      case '--help': out.help = true; break;
      case '-v':
      case '--version': out.version = true; break;
      case '--root': out.root = next(); break;
      case '--base': out.base = next(); break;
      case '--trunk': out.trunk = next(); break;
      case '--head': out.head = next(); break;
      case '--override-base': out.overrideBase = true; break;
      case '--ci': out.ci = true; break;
      case '--trust': {
        const v = next();
        if (v !== 'base' && v !== 'worktree') throw new PortError('PORT_USAGE', '--trust must be "base" or "worktree"');
        out.trust = v;
        break;
      }
      case '--config': out.configPath = next(); break;
      case '--json': out.json = true; break;
      case '--public-safe': out.publicSafe = true; break;
      case '--allow-repo-commands': out.allowRepoCommands = true; break;
      case '--dry-run': out.dryRun = true; break;
      case '--push': out.push = true; break;
      case '--remote': out.remote = next(); break;
      case '--materialize-conflicts': out.materializeConflicts = true; break;
      case '--run-parity': out.runParity = true; break;
      case '--parity-files': out.parityFiles.push(...next().split(',').map((s) => s.trim()).filter(Boolean)); break;
      case '--receipt': out.receipt = next(); break;
      case '--cap': out.cap = parsePositiveIntFlag(arg, next()); break;
      case '--line-count-mode': {
        const v = next();
        if (v !== 'changed' && v !== 'added') throw new PortError('PORT_USAGE', '--line-count-mode must be "changed" or "added"');
        out.lineCountMode = v;
        break;
      }
      case '--max-output-bytes': out.maxOutputBytes = parseIntFlag(arg, next()); break;
      case '--write': out.writePath = next(); break;
      case '--verify': out.verify = true; break;
      case '--verify-resume': out.verifyResume = next(); out.verify = true; break;
      case '--max-verify-runs': out.maxVerifyRuns = parseIntFlag(arg, next()); break;
      case '--edges-cmd': out.edgesCmd = parseEdgesCmdFlag(next()); break;
      case '--today': out.today = next(); break;
      case '--from-file': out.fromFile = next(); break;
      case '--init-baseline': out.initBaseline = true; break;
      case '--label': {
        const lbl = next().trim();
        if (lbl) out.labels.push(lbl);
        break;
      }
      case '--approved-label': out.approvedLabels.push(parseApprovedLabelFlag(next())); break;
      case '--slice': out.sliceId = next(); break;
      case '--branch': out.branch = next(); break;
      case '--onto': out.onto = next(); break;
      case '--fetch': out.fetchFlag = true; break;
      case '--no-fetch': out.noFetchFlag = true; break;
      case '--allow-stale-base': out.allowStaleBase = true; break;
      case '--allow-unverified': out.allowUnverified = true; break;
      case '--detect': out.detect = true; break;
      case '--force': out.force = true; break;
      case '--port-path': out.portPaths.push(next()); break;
      case '--kind': out.kind = next(); break;
      case '--now': out.now = next(); break;
      case '--open-prs-file': out.openPrsFile = next(); break;
      case '--plan': out.planPath = next(); break;
      case '--open-source': {
        const v = next();
        if (v !== 'auto' && v !== 'local_branches' && v !== 'none') {
          throw new PortError('PORT_USAGE', '--open-source must be auto, local_branches, or none');
        }
        out.openSource = v;
        break;
      }
      case '--strict-warnings': out.strictWarnings = true; break;
      case '--mutants-file': out.mutantsFile = next(); break;
      case '--mutant': out.mutants.push(next()); break;
      case '--list': out.list = true; break;
      case '--cleanup': out.cleanup = true; break;
      case '--order': {
        const v = next();
        if (v !== 'forward' && v !== 'reverse') throw new PortError('PORT_USAGE', '--order must be forward or reverse');
        out.order = v;
        break;
      }
      case '--resume': {
        const peek = argv[i + 1];
        if (peek && !peek.startsWith('-')) {
          out.resume = next();
        } else {
          out.resume = true;
        }
        break;
      }
      default:
        throw new PortError('PORT_USAGE', `unknown argument: ${arg}`);
    }
    i++;
  }
  return out;
}

function refsFromLoaded(loaded?: LoadedPortConfig): PortRefs {
  if (!loaded) {
    return { base: null, base_sha: null, trunk: null, trunk_sha: null, shallow: false };
  }
  return {
    base: loaded.baseRef,
    base_sha: loaded.baseSha,
    trunk: loaded.trunkRef,
    trunk_sha: loaded.trunkSha,
    shallow: loaded.shallow,
  };
}

function emitSuccess(opts: {
  args: ParsedArgs;
  command: PortCommandName;
  status: string;
  configSource: string;
  trust: PortTrustMode;
  refs: PortRefs;
  warnings: string[];
  structuredWarnings?: PortStructuredWarning[];
  result: unknown;
  textBody: string;
  footerExtras?: Record<string, string | number | boolean | null | undefined>;
  repoRoot?: string;
}): number {
  const sanOpts = { publicSafe: opts.args.publicSafe, repoRoot: opts.repoRoot };
  for (const w of opts.warnings) {
    process.stderr.write(`warning: ${sanitizeText(w, sanOpts)}\n`);
  }
  if (opts.args.json) {
    process.stdout.write(
      formatJsonEnvelope(
        {
          schema_version: 1,
          command: opts.command,
          ok: true,
          exit_code: 0,
          config_source: opts.configSource,
          trust: opts.trust,
          refs: opts.refs,
          ...(opts.warnings.length > 0 ? { warnings: opts.warnings } : {}),
          ...(opts.structuredWarnings && opts.structuredWarnings.length > 0 ? { structured_warnings: opts.structuredWarnings } : {}),
          result: opts.result,
        },
        sanOpts,
      ),
    );
  } else {
    if (opts.textBody) process.stdout.write(opts.textBody + '\n');
    process.stdout.write(
      formatFooter({
        command: opts.command,
        status: opts.status,
        extras: opts.footerExtras,
        configSource: opts.configSource,
        trust: opts.trust,
        refs: opts.refs,
        sanOpts,
      }) + '\n',
    );
  }
  return 0;
}

function emitPortError(opts: {
  args: ParsedArgs;
  command: PortCommandName;
  err: PortError;
  configSource: string;
  trust: PortTrustMode;
  refs: PortRefs;
  warnings: string[];
  structuredWarnings?: PortStructuredWarning[];
  repoRoot?: string;
  renderGateText?: (gate: unknown) => string;
}): number {
  const sanOpts = { publicSafe: opts.args.publicSafe, repoRoot: opts.repoRoot, fixOverride: opts.err.fixOverride };
  for (const w of opts.warnings) {
    process.stderr.write(`warning: ${sanitizeText(w, sanOpts)}\n`);
  }
  process.stderr.write(formatRedactedResultLine(opts.command, opts.err.code, opts.err.detail, sanOpts) + '\n');
  const progress = opts.command === 'plan' ? planVerifyProgress(opts.err.gateResult) : null;

  if (opts.args.json) {
    process.stdout.write(
      formatJsonEnvelope(
        {
          schema_version: 1,
          command: opts.command,
          ok: false,
          exit_code: opts.err.exitCode,
          config_source: opts.configSource,
          trust: opts.trust,
          refs: opts.refs,
          ...(opts.warnings.length > 0 ? { warnings: opts.warnings } : {}),
          ...(opts.structuredWarnings && opts.structuredWarnings.length > 0 ? { structured_warnings: opts.structuredWarnings } : {}),
          ...(progress ?? {}),
          ...(opts.err.gateResult !== undefined ? { result: opts.err.gateResult } : {}),
          error: buildPortJsonError(opts.err.code, opts.err.detail, sanOpts),
        },
        sanOpts,
      ),
    );
  } else {
    if (opts.err.gateResult !== undefined && opts.renderGateText) {
      process.stdout.write(opts.renderGateText(opts.err.gateResult) + '\n');
    }
    process.stdout.write(
      formatErrorFooter({
        command: opts.command,
        code: opts.err.code,
        exitCode: opts.err.exitCode,
        progress,
        configSource: opts.configSource,
        trust: opts.trust,
        refs: opts.refs,
        sanOpts,
      }) + '\n',
    );
  }
  return opts.err.exitCode;
}

function checkSkippedNotInBase(loaded: LoadedPortConfig, args: ParsedArgs, cmd: PortCommandName): string | null {
  if (loaded.trust !== 'base' || !loaded.effectiveCi) return null;
  if (cmd === 'audit' && !args.cleanup && !loaded.config.audit?.mutants_file && !loaded.config.commands?.mutants_cmd) {
    return 'audit.mutants_file / commands.mutants_cmd is not configured in base .gstack/port.json yet';
  }
  if (cmd === 'parity' && (!loaded.config.parity?.arm_cmd || !loaded.config.parity.cases_file || !loaded.config.arms)) {
    return 'parity.arm_cmd / parity.cases_file / arms is not configured in base .gstack/port.json yet';
  }
  if (cmd === 'gaps' && !loaded.config.commands?.gap_cmd) {
    return 'commands.gap_cmd is not configured in base .gstack/port.json yet';
  }
  if (cmd === 'sync' && !args.dryRun && (!loaded.config.arms || !loaded.config.commands?.parity_test_cmd)) {
    return 'arms / commands.parity_test_cmd is not configured in base .gstack/port.json yet';
  }
  return null;
}

async function dispatchLoadedCommand(
  command: PortCommandName,
  args: ParsedArgs,
  repoRoot: string,
  loaded: LoadedPortConfig,
  sanOpts: { publicSafe: boolean; repoRoot: string },
): Promise<number> {
  if (command === 'plan') {
    if (args.edgesCmd && loaded.effectiveCi) {
      throw new PortError('PORT_USAGE', '--edges-cmd is refused in CI mode (declare commands.edges_cmd in base .gstack/port.json)');
    }
    const res = await runPlan({
      repoRoot, loaded, capOverride: args.cap, lineCountModeOverride: args.lineCountMode,
      allowRepoCommands: args.allowRepoCommands, maxOutputBytesOverride: args.maxOutputBytes,
      edgesCmdOverride: args.edgesCmd,
      writePath: args.writePath, publicSafe: args.publicSafe, resumePlanPath: args.verifyResume,
      postProcess: (plan, post, writeCheckpoint) => postProcessPlan(plan, post, {
        verify: args.verify,
        allowRepoCommands: args.allowRepoCommands,
        maxOutputBytes: resolveMaxOutputBytes(args.maxOutputBytes, loaded.config.commands?.max_output_bytes),
        maxRuns: args.maxVerifyRuns,
        edgesCmd: args.edgesCmd,
        onProgress: writeCheckpoint,
        log: (line) => process.stderr.write(sanitizeText(line, sanOpts) + '\n'),
      }),
    });
    if (planVerifyProgress(res)) {
      throw new PortError('PORT_SLICE_VERIFY_FAILED', 'verification ended before every slice passed; first unverified slice ' + res.verify!.first_unverified_slice, { gateResult: res });
    }
    return emitSuccess({
      args, command, status: 'ok', configSource: loaded.configSource, trust: loaded.trust, refs: refsFromLoaded(loaded),
      warnings: loaded.warnings, structuredWarnings: loaded.structuredWarnings, result: res, textBody: renderPlanText(res, sanOpts),
      footerExtras: { slices: res.slices.length, lines: res.total_source_lines, dep_order: res.dep_order, plan: res.plan_status, verified: res.verify ? `${res.verify.verified_slices}/${res.verify.total_slices}` : undefined }, repoRoot,
    });
  }
  if (command === 'cut') {
    const res = await runCut({
      repoRoot, loaded, planPath: args.planPath, sliceId: args.sliceId, branch: args.branch, onto: args.onto,
      capOverride: args.cap, lineCountModeOverride: args.lineCountMode, dryRun: args.dryRun,
      allowUnverified: args.allowUnverified, force: args.force,
    });
    return emitSuccess({
      args, command, status: res.dry_run ? 'dry_run' : 'ok', configSource: loaded.configSource, trust: loaded.trust, refs: refsFromLoaded(loaded),
      warnings: loaded.warnings, result: res, textBody: renderCutText(res, sanOpts),
      footerExtras: { slice: res.slice_id, commit: res.commit_sha ? res.commit_sha.slice(0, 12) : 'none', behind: res.behind_base, branch: res.branch }, repoRoot,
    });
  }
  if (command === 'check-slice') {
    const res = await runCheckSlice({
      repoRoot, loaded, headRef: args.head, capOverride: args.cap, lineCountModeOverride: args.lineCountMode,
      runParity: args.runParity, parityFilesOverride: args.parityFiles, allowRepoCommands: args.allowRepoCommands,
      receiptPath: args.receipt, maxOutputBytesOverride: args.maxOutputBytes, allowStaleBase: args.allowStaleBase,
      planPath: args.planPath, sliceId: args.sliceId, labels: args.labels, approvedLabels: args.approvedLabels,
    });
    return emitSuccess({
      args, command, status: 'ok', configSource: loaded.configSource, trust: loaded.trust, refs: refsFromLoaded(loaded),
      warnings: loaded.warnings, result: res, textBody: renderCheckSliceText(res, sanOpts),
      footerExtras: { lines: res.source_lines, cap: res.cap_source_lines, behind: res.behind_base, parity: res.parity_executed ? 'executed' : 'static' }, repoRoot,
    });
  }
  if (command === 'parity') {
    const res = await runParity({ repoRoot, loaded, headRef: args.head, allowRepoCommands: args.allowRepoCommands, today: args.today, maxOutputBytesOverride: args.maxOutputBytes });
    return emitSuccess({
      args, command, status: 'ok', configSource: loaded.configSource, trust: loaded.trust, refs: refsFromLoaded(loaded),
      warnings: [...loaded.warnings, ...res.unused_tolerances.map((t) => `parity tolerance "${t}" was not needed by any case`), ...res.expiring_tolerances.map((t) => `parity tolerance ${t} is close to expiry`)],
      result: res, textBody: renderParityText(res, sanOpts),
      footerExtras: { expected_cases: res.expected_cases, executed_cases: res.executed_cases, arms: res.arms.length + 1, losses: res.named_losses_applied.length }, repoRoot,
    });
  }
  if (command === 'gaps') {
    const res = await runGaps({
      repoRoot, loaded, headRef: args.head, fromFile: args.fromFile, initBaseline: args.initBaseline, labels: args.labels,
      approvedLabels: args.approvedLabels, allowRepoCommands: args.allowRepoCommands, maxOutputBytesOverride: args.maxOutputBytes,
    });
    return emitSuccess({
      args, command, status: res.baseline_state === 'initialized' ? 'initialized' : 'ok', configSource: loaded.configSource, trust: loaded.trust, refs: refsFromLoaded(loaded),
      warnings: [...loaded.warnings, ...res.warnings], result: res, textBody: renderGapsText(res, sanOpts),
      footerExtras: { source: res.source, detected: res.detected_calls, baseline: res.baseline_state, accepted: res.accepted.length }, repoRoot,
    });
  }
  if (command === 'status') {
    const res = runStatus({
      repoRoot, loaded, capOverride: args.cap, nowIso: args.now, openPrsFile: args.openPrsFile, openSourceMode: args.openSource, strictWarnings: args.strictWarnings, planPath: args.planPath,
    });
    return emitSuccess({
      args, command, status: res.overall_status, configSource: loaded.configSource, trust: loaded.trust, refs: refsFromLoaded(loaded),
      warnings: loaded.warnings, result: res, textBody: renderStatusText(res, sanOpts),
      footerExtras: { base_ahead: res.base_ahead, lag_h: res.sync_lag_hours, unlanded: res.unlanded_slices, open_source: res.open_source, ref_freshness: res.ref_freshness, plan_source: res.plan_source }, repoRoot,
    });
  }
  if (command === 'sync') {
    const res = await runSync({
      repoRoot, loaded, dryRun: args.dryRun, allowRepoCommands: args.allowRepoCommands, push: args.push,
      remote: args.remote, materializeConflicts: args.materializeConflicts, maxOutputBytesOverride: args.maxOutputBytes,
    });
    return emitSuccess({
      args, command, status: res.already_up_to_date ? 'up_to_date' : res.dry_run ? 'dry_run_ok' : 'ok',
      configSource: loaded.configSource, trust: loaded.trust, refs: refsFromLoaded(loaded),
      warnings: loaded.warnings, result: res, textBody: renderSyncText(res, sanOpts),
      footerExtras: { candidate: res.candidate_sha ? res.candidate_sha.slice(0, 12) : 'none', local: res.local_ref_state, remote: res.remote_ref_state, push: res.push, new_gaps: res.new_gaps }, repoRoot,
    });
  }
  const res = await runAudit({
    repoRoot, loaded, headRef: args.head, mutantsFileOverride: args.mutantsFile, mutantIds: args.mutants,
    listOnly: args.list, cleanupOnly: args.cleanup, order: args.order, resume: args.resume,
    allowRepoCommands: args.allowRepoCommands, maxOutputBytesOverride: args.maxOutputBytes,
  });
  return emitSuccess({
    args, command, status: res.mode === 'run' ? 'ok' : res.mode, configSource: loaded.configSource, trust: loaded.trust, refs: refsFromLoaded(loaded),
    warnings: loaded.warnings, result: res, textBody: renderAuditText(res, sanOpts),
    footerExtras: res.mode === 'run' ? { caught: res.caught, reachable: res.reachable, total: res.total, order: res.order } : undefined, repoRoot,
  });
}

function handleStaticSubcommand(command: PortCommandName, args: ParsedArgs): number | null {
  if (command === 'schema') {
    try {
      const schema = getPortJsonSchema(args.kind ?? 'config');
      process.stdout.write(JSON.stringify(schema, null, 2) + '\n');
      return 0;
    } catch (err) {
      const pe = isPortError(err) ? err : new PortError('PORT_USAGE', (err as Error).message);
      return emitPortError({ args, command, err: pe, configSource: 'none', trust: 'base', refs: refsFromLoaded(), warnings: [] });
    }
  }
  return null;
}

function renderGateResultText(
  command: PortCommandName,
  gate: unknown,
  sanOpts: { publicSafe?: boolean; repoRoot?: string },
): string {
  if (command === 'plan') return renderPlanText(gate as Parameters<typeof renderPlanText>[0], sanOpts);
  if (command === 'cut') return renderCutText(gate as Parameters<typeof renderCutText>[0], sanOpts);
  if (command === 'check-slice') return renderCheckSliceText(gate as Parameters<typeof renderCheckSliceText>[0], sanOpts);
  if (command === 'status') return renderStatusText(gate as Parameters<typeof renderStatusText>[0], sanOpts);
  if (command === 'sync') return renderSyncText(gate as Parameters<typeof renderSyncText>[0], sanOpts);
  if (command === 'audit') return renderAuditText(gate as Parameters<typeof renderAuditText>[0], sanOpts);
  if (command === 'parity') return renderParityText(gate as Parameters<typeof renderParityText>[0], sanOpts);
  if (command === 'gaps') return renderGapsText(gate as Parameters<typeof renderGapsText>[0], sanOpts);
  return '';
}

function handleCliError(
  err: unknown,
  ctx: {
    args: ParsedArgs;
    command: PortCommandName;
    loaded?: LoadedPortConfig;
    repoRoot?: string;
    cwd: string;
    renderGateText: (gate: unknown) => string;
  },
): number {
  if (isPortError(err)) {
    return emitPortError({
      args: ctx.args, command: ctx.command, err,
      configSource: ctx.loaded?.configSource ?? 'none',
      trust: ctx.loaded?.trust ?? 'base',
      refs: refsFromLoaded(ctx.loaded),
      warnings: ctx.loaded?.warnings ?? [],
      structuredWarnings: ctx.loaded?.structuredWarnings,
      repoRoot: ctx.repoRoot,
      renderGateText: ctx.renderGateText,
    });
  }
  const logged = writeRedactedPortErrorLog(err, ctx.repoRoot ?? ctx.cwd, { publicSafe: ctx.args.publicSafe });
  const detail = logged.locator
    ? `trace written to ${logged.locator}`
    : `trace log unwritable (run_id=${logged.runId}): ${logged.fallbackTrace.replace(/\s+/g, ' ').slice(0, 300)}`;
  return emitPortError({
    args: ctx.args, command: ctx.command, err: new PortError('PORT_INTERNAL', detail),
    configSource: ctx.loaded?.configSource ?? 'none',
    trust: ctx.loaded?.trust ?? 'base',
    refs: refsFromLoaded(ctx.loaded),
    warnings: ctx.loaded?.warnings ?? [],
    repoRoot: ctx.repoRoot,
  });
}

export async function portMain(argv: readonly string[]): Promise<number> {
  let args: ParsedArgs;
  try {
    args = parseCliArgs(argv);
  } catch (err) {
    const pe = isPortError(err) ? err : new PortError('PORT_USAGE', (err as Error).message);
    const jsonFlag = argv.includes('--json');
    const pubFlag = argv.includes('--public-safe');
    return emitPortError({
      args: { ...({ json: jsonFlag, publicSafe: pubFlag } as ParsedArgs) },
      command: 'plan',
      err: pe,
      configSource: 'none',
      trust: 'base',
      refs: refsFromLoaded(),
      warnings: [],
    });
  }

  if (args.version) {
    process.stdout.write(`gstack-port ${getGstackVersion()}\n`);
    return 0;
  }
  if (args.help || !args.command || args.command === 'help') {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  const validCmds = new Set<PortCommandName>([
    'init-config', 'schema', 'plan', 'cut', 'check-slice', 'status', 'sync', 'audit', 'parity', 'gaps',
  ]);
  if (!validCmds.has(args.command as PortCommandName)) {
    return emitPortError({
      args,
      command: 'plan',
      err: new PortError('PORT_USAGE', `unknown subcommand "${args.command}"`),
      configSource: 'none',
      trust: 'base',
      refs: refsFromLoaded(),
      warnings: [],
    });
  }
  const command = args.command as PortCommandName;

  const quickExit = handleStaticSubcommand(command, args);
  if (quickExit !== null) return quickExit;

  const cwd = args.root ?? process.cwd();
  let repoRoot: string | undefined;
  let loaded: LoadedPortConfig | undefined;
  const sanOpts = () => ({ publicSafe: args.publicSafe, repoRoot });

  const renderGateForCmd = (gate: unknown): string => renderGateResultText(command, gate, sanOpts());

  try {
    repoRoot = resolveRepoRoot(cwd);

    if (command === 'init-config') {
      const res = initPortConfig(repoRoot, {
        detect: args.detect,
        base: args.base,
        trunk: args.trunk,
        portPaths: args.portPaths,
        force: args.force,
      });
      return emitSuccess({
        args,
        command,
        status: 'ok',
        configSource: 'worktree:.gstack/port.json',
        trust: 'worktree',
        refs: { base: res.config.base_branch, base_sha: null, trunk: res.config.trunk_branch, trunk_sha: null, shallow: false },
        warnings: [],
        result: res,
        textBody: renderInitConfigText(res, sanOpts()),
        repoRoot,
      });
    }

    if (args.edgesCmd && (args.ci || process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true')) {
      throw new PortError('PORT_USAGE', '--edges-cmd is refused in CI mode (declare commands.edges_cmd in base .gstack/port.json)');
    }
    const preFetch = maybeFetchBaseBeforeConfig({
      repoRoot,
      command,
      explicitBase: args.base,
      overrideBase: args.overrideBase,
      ci: args.ci,
      fetchFlag: args.fetchFlag,
      noFetchFlag: args.noFetchFlag,
      remote: args.remote,
      trust: args.trust,
      configPath: args.configPath,
    });
    loaded = loadPortConfig({
      repoRoot,
      base: preFetch.effectiveBaseArg ?? args.base,
      head: args.head ?? (command === 'check-slice' || command === 'gaps' || command === 'audit' ? 'HEAD' : undefined),
      trunk: args.trunk,
      overrideBase: args.overrideBase,
      ci: args.ci,
      trust: args.trust,
      configPath: args.configPath,
    });

    if (loaded.mode === 'bootstrap') {
      return emitSuccess({
        args,
        command,
        status: 'bootstrap',
        configSource: loaded.configSource,
        trust: loaded.trust,
        refs: refsFromLoaded(loaded),
        warnings: loaded.warnings,
        result: { status: 'bootstrap', config_valid: true, commands_executed: 0 },
        textBody: `Bootstrap mode: validated ${loaded.configSource} .gstack/port.json schema (not yet on base ref); executed 0 adapter commands.`,
        repoRoot,
      });
    }

    const skipReason = checkSkippedNotInBase(loaded, args, command);
    if (skipReason) {
      return emitSuccess({
        args,
        command,
        status: 'skipped_not_in_base',
        configSource: loaded.configSource,
        trust: loaded.trust,
        refs: refsFromLoaded(loaded),
        warnings: loaded.warnings,
        result: { status: 'skipped_not_in_base', reason: skipReason },
        textBody: `Skipped: ${skipReason}`,
        repoRoot,
      });
    }

    return await dispatchLoadedCommand(command, args, repoRoot, loaded, { publicSafe: args.publicSafe, repoRoot });
  } catch (err) {
    return handleCliError(err, { args, command, loaded, repoRoot, cwd, renderGateText: renderGateForCmd });
  }
}
