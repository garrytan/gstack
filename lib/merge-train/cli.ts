/**
 * CLI entrypoint for bin/gstack-merge-train.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  buildTrainErrorEnvelope,
  formatTrainErrorStderr,
  type TrainEnvelopeCode,
  type TrainErrorContext,
} from '../result-codes-train';
import { loadReplayCorpus } from './replay-adapter';
import { runCorpusReplay } from './replay-corpus';
import { executeGuardedRepoCommand } from './sandbox';
import {
  checkShadowPreconditions,
  readPersistedShadowStateStrict,
  reconcileShadowFreeze,
  runBoundedShadow,
  shadowStateFilePath,
} from './shadow';
import {
  PROVISIONAL_DEFAULT_DEPTH,
  resolveKillSwitchMode,
  type MergeMethod,
  type TrainDepth,
} from './types';

export const CLI_VERSION = '2.0.0-shadow';

export interface ParsedCliArgs {
  readonly command: string;
  readonly maxDepth: number;
  readonly mergeMethod: MergeMethod;
  readonly shadowOnly: boolean;
  readonly allowRepoCommands: boolean;
  readonly reconcileMethodOverride: boolean;
  readonly clearFreeze: boolean;
  readonly json: boolean;
  readonly corpusPath?: string;
  readonly timelinePath?: string;
  readonly emitEventsPath?: string;
  readonly emitLiveReceiptPath?: string;
  readonly repoDir?: string;
  readonly baseRef?: string;
  readonly headRef?: string;
  readonly repairSha?: string;
  readonly programId?: string;
  readonly writerId?: string;
  readonly repoCommand?: string;
  readonly probePaths: readonly string[];
  readonly rawFlags: readonly string[];
  readonly parseError?: string;
}

const KNOWN_ENV_VARS = ['GSTACK_MERGE_TRAIN_ENABLED', 'GBRAIN_MERGE_TRAIN_CANARY', 'GSTACK_STATE_ROOT'] as const;

function presentEnvVarNames(env: NodeJS.ProcessEnv): readonly string[] {
  return KNOWN_ENV_VARS.filter((k) => env[k] !== undefined);
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const args = [...argv];
  const command = args[0] && !args[0].startsWith('-') ? args.shift()! : 'help';
  let maxDepth: number = PROVISIONAL_DEFAULT_DEPTH;
  let mergeMethod: MergeMethod = 'squash';
  let shadowOnly = command === 'shadow';
  let allowRepoCommands = false;
  let reconcileMethodOverride = false;
  let clearFreeze = false;
  let json = false;
  let corpusPath: string | undefined;
  let timelinePath: string | undefined;
  let emitEventsPath: string | undefined;
  let emitLiveReceiptPath: string | undefined;
  let repoDir: string | undefined;
  let baseRef: string | undefined;
  let headRef: string | undefined;
  let repairSha: string | undefined;
  let programId: string | undefined;
  let writerId: string | undefined;
  let repoCommand: string | undefined;
  const probePaths: string[] = [];
  const rawFlags: string[] = [command];
  let parseError: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '-h') return { command: 'help', maxDepth, mergeMethod, shadowOnly, allowRepoCommands, reconcileMethodOverride, clearFreeze, json, probePaths, rawFlags };
    if (a === '--version' || a === '-V') return { command: 'version', maxDepth, mergeMethod, shadowOnly, allowRepoCommands, reconcileMethodOverride, clearFreeze, json, probePaths, rawFlags };
    rawFlags.push(a);
    const nextVal = (flagName: string): string | undefined => {
      const v = args[++i];
      if (v === undefined || v.startsWith('-')) {
        parseError = parseError ?? `${flagName} requires a value`;
        if (v !== undefined && v.startsWith('-')) i -= 1;
        return undefined;
      }
      rawFlags.push(v);
      return v;
    };
    switch (a) {
      case '--max-depth': {
        const raw = nextVal('--max-depth');
        if (raw !== undefined) {
          const v = Number(raw);
          maxDepth = Number.isInteger(v) ? v : -1;
        }
        break;
      }
      case '--merge-method': {
        const v = nextVal('--merge-method');
        if (v !== undefined) mergeMethod = v === 'squash' ? 'squash' : v === 'merge' ? 'merge' : ('invalid' as MergeMethod);
        break;
      }
      case '--shadow-only': shadowOnly = true; break;
      case '--allow-repo-commands': allowRepoCommands = true; break;
      case '--reconcile-method-override': reconcileMethodOverride = true; break;
      case '--clear-freeze': clearFreeze = true; break;
      case '--json': json = true; break;
      case '--corpus': corpusPath = nextVal('--corpus'); break;
      case '--timeline': timelinePath = nextVal('--timeline'); break;
      case '--emit-shadow-events': emitEventsPath = nextVal('--emit-shadow-events'); break;
      case '--emit-live-receipt': emitLiveReceiptPath = nextVal('--emit-live-receipt'); break;
      case '--repo-dir': repoDir = nextVal('--repo-dir'); break;
      case '--base': baseRef = nextVal('--base'); break;
      case '--head': headRef = nextVal('--head'); break;
      case '--repair-sha': repairSha = nextVal('--repair-sha'); break;
      case '--program-id': programId = nextVal('--program-id'); break;
      case '--writer-id': writerId = nextVal('--writer-id'); break;
      case '--repo-command': repoCommand = nextVal('--repo-command'); break;
      case '--probe-path': {
        const p = nextVal('--probe-path');
        if (p) probePaths.push(p);
        break;
      }
      default:
        parseError = parseError ?? `unknown option: ${a}`;
        break;
    }
  }

  return {
    command,
    maxDepth,
    mergeMethod,
    shadowOnly,
    allowRepoCommands,
    reconcileMethodOverride,
    clearFreeze,
    json,
    corpusPath,
    timelinePath,
    emitEventsPath,
    emitLiveReceiptPath,
    repoDir,
    baseRef,
    headRef,
    repairSha,
    programId,
    writerId,
    repoCommand,
    probePaths,
    rawFlags,
    parseError,
  };
}

function usageText(): string {
  return [
    `gstack-merge-train ${CLI_VERSION} — bounded zero-authority speculative merge validator`,
    '',
    'Usage:',
    '  gstack-merge-train replay --corpus <file.json> [--timeline <file.ndjson>] [--max-depth 1|2|3] [--merge-method merge|squash] [--emit-shadow-events <out.json>] [--json]',
    '  gstack-merge-train shadow [--max-depth 1|2] [--merge-method merge|squash] [--repo-dir <dir>] [--base <ref>] [--head <ref>] [--corpus <file.json>] [--emit-shadow-events <out.json>] [--emit-live-receipt <out.json>] [--json]',
    '  gstack-merge-train run [--shadow-only] [--max-depth 1|2] [--merge-method merge|squash] [--json]',
    '  gstack-merge-train status [--json]',
    '  gstack-merge-train reconcile [--clear-freeze --repair-sha <40-hex-sha> [--repo-dir <dir>]] [--json]',
  ].join('\n');
}

export interface CliIo {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly env?: NodeJS.ProcessEnv;
}

function emitError(
  io: CliIo,
  parsed: ParsedCliArgs,
  code: TrainEnvelopeCode,
  cause: string,
  env: NodeJS.ProcessEnv,
): number {
  const ctx: Omit<TrainErrorContext, 'cause'> & { cause: string } = {
    version: CLI_VERSION,
    command: parsed.command,
    max_depth: parsed.maxDepth,
    merge_method: parsed.mergeMethod === 'squash' ? 'squash' : 'merge',
    shadow_only: parsed.shadowOnly,
    authority_mode:
      parsed.command === 'replay'
        ? 'read_only_replay'
        : parsed.shadowOnly
          ? 'shadow_zero_merge_authority'
          : 'serial_fallback',
    env_var_names: presentEnvVarNames(env),
    cause,
  };
  const envelope = buildTrainErrorEnvelope({
    code,
    context: ctx,
    callerFlags: parsed.rawFlags,
    writeTrace: code !== 'TRAIN_USAGE' && code !== 'REPO_COMMANDS_NOT_ALLOWED',
    env,
  });
  if (parsed.json) io.stdout(JSON.stringify(envelope, null, 2));
  else io.stderr(formatTrainErrorStderr(envelope));
  return envelope.exit_code;
}

function handleReplay(parsed: ParsedCliArgs, io: CliIo, env: NodeJS.ProcessEnv): number {
  if (!parsed.corpusPath) return emitError(io, parsed, 'TRAIN_USAGE', 'replay requires --corpus <path>', env);
  if (parsed.maxDepth < 1 || parsed.maxDepth > 3) {
    return emitError(io, parsed, 'TRAIN_USAGE', `replay --max-depth must be 1, 2, or 3 (got ${parsed.maxDepth})`, env);
  }
  try {
    const corpus = loadReplayCorpus({
      corpusPath: parsed.corpusPath,
      timelinePath: parsed.timelinePath,
      programIdOverride: parsed.programId,
      writerIdOverride: parsed.writerId,
    });
    const { stream, summary } = runCorpusReplay({
      corpus,
      maxDepth: parsed.maxDepth as TrainDepth,
      mergeMethod: parsed.mergeMethod,
      runMode: 'stage1_historical_replay',
    });
    let eventsPath: string | undefined;
    if (parsed.emitEventsPath) {
      fs.mkdirSync(path.dirname(path.resolve(parsed.emitEventsPath)), { recursive: true });
      fs.writeFileSync(parsed.emitEventsPath, `${JSON.stringify(stream, null, 2)}\n`, 'utf8');
      eventsPath = path.resolve(parsed.emitEventsPath);
    }
    const payload = { ok: true, ...summary, ...(eventsPath ? { events_output_path: eventsPath } : {}) };
    if (parsed.json) io.stdout(JSON.stringify(payload, null, 2));
    else io.stdout(`replay ok: corpus=${summary.corpus_id} depth=${summary.max_depth} prs=${summary.total_prs} events=${summary.events_emitted} spec_unknown=${summary.unknown_speculative_outcomes} ci_reuse_missed=${summary.ci_reuse_missed_count}/${summary.ci_reuse_observed}`);
    return 0;
  } catch (err) {
    return emitError(io, parsed, 'TRAIN_CORPUS_INVALID', err instanceof Error ? err.message : String(err), env);
  }
}

function handleShadow(parsed: ParsedCliArgs, io: CliIo, env: NodeJS.ProcessEnv): number {
  // Enforce kill-switch, depth ceiling, and persisted freeze/corruption BEFORE any --repo-command execution!
  const pre = checkShadowPreconditions(parsed.maxDepth, env);
  if (pre.kind === 'error') {
    return emitError(io, parsed, pre.code, pre.cause, env);
  }
  if (pre.kind === 'disabled') {
    if (parsed.maxDepth < 1) {
      return emitError(io, parsed, 'TRAIN_USAGE', `invalid --max-depth: ${parsed.maxDepth}`, env);
    }
    const disabledPayload = {
      ok: true,
      mode: 'shadow_disabled',
      authority_mode: 'shadow_zero_merge_authority',
      max_depth: Math.min(parsed.maxDepth, 2),
      merge_method: parsed.mergeMethod,
      zero_live_writes: true,
    };
    if (parsed.json) io.stdout(JSON.stringify(disabledPayload, null, 2));
    else io.stdout(`shadow ok: mode=shadow_disabled authority=shadow_zero_merge_authority depth=${disabledPayload.max_depth} method=${parsed.mergeMethod} zero_live_writes=true`);
    return 0;
  }

  if (parsed.repoCommand) {
    const cmdRes = executeGuardedRepoCommand({
      allowRepoCommands: parsed.allowRepoCommands,
      command: parsed.repoCommand,
      args: [],
      cwd: parsed.repoDir ?? process.cwd(),
      baseEnv: env,
    });
    if (!cmdRes.ok) {
      return emitError(
        io,
        parsed,
        cmdRes.code === 'REPO_COMMANDS_NOT_ALLOWED' ? 'REPO_COMMANDS_NOT_ALLOWED' : 'TRAIN_ADMISSION_REFUSED',
        cmdRes.detail,
        env,
      );
    }
  }

  const res = runBoundedShadow({
    maxDepth: parsed.maxDepth,
    mergeMethod: parsed.mergeMethod,
    repoDir: parsed.repoDir,
    baseRef: parsed.baseRef,
    headRef: parsed.headRef,
    probePaths: parsed.probePaths,
    corpusPath: parsed.corpusPath,
    timelinePath: parsed.timelinePath,
    emitEventsPath: parsed.emitEventsPath,
    programIdOverride: parsed.programId,
    writerIdOverride: parsed.writerId,
    reconcileMethodOverride: parsed.reconcileMethodOverride,
    env,
  });
  if (!res.ok) return emitError(io, parsed, res.code, res.cause, env);

  if (parsed.emitLiveReceiptPath && res.live_event_receipt) {
    try {
      fs.mkdirSync(path.dirname(path.resolve(parsed.emitLiveReceiptPath)), { recursive: true });
      fs.writeFileSync(parsed.emitLiveReceiptPath, `${JSON.stringify(res.live_event_receipt, null, 2)}\n`, 'utf8');
    } catch (err) {
      return emitError(io, parsed, 'TRAIN_ADMISSION_REFUSED', `failed writing live receipt: ${err instanceof Error ? err.message : String(err)}`, env);
    }
  }
  if (parsed.json) io.stdout(JSON.stringify(res, null, 2));
  else io.stdout(`shadow ok: mode=${res.mode} authority=${res.authority_mode} depth=${res.max_depth} method=${res.merge_method} zero_live_writes=true`);
  return 0;
}

/** Runs bin/gstack-merge-train CLI and returns POSIX exit code (0/1/2/3). */
export function runMergeTrainCli(argv: readonly string[], io?: Partial<CliIo>): number {
  const env = io?.env ?? process.env;
  const out: CliIo = {
    stdout: io?.stdout ?? ((s) => process.stdout.write(`${s}\n`)),
    stderr: io?.stderr ?? ((s) => process.stderr.write(`${s}\n`)),
    env,
  };
  const parsed = parseCliArgs(argv);
  if (parsed.command === 'help') { out.stdout(usageText()); return 0; }
  if (parsed.command === 'version') { out.stdout(`gstack-merge-train ${CLI_VERSION}`); return 0; }
  if (parsed.parseError) return emitError(out, parsed, 'TRAIN_USAGE', parsed.parseError, env);
  if (parsed.mergeMethod !== 'merge' && parsed.mergeMethod !== 'squash') {
    return emitError(out, parsed, 'TRAIN_USAGE', '--merge-method must be merge or squash', env);
  }

  switch (parsed.command) {
    case 'replay': return handleReplay(parsed, out, env);
    case 'shadow': return handleShadow(parsed, out, env);
    case 'run': {
      if (parsed.shadowOnly) return handleShadow(parsed, out, env);
      if (!Number.isInteger(parsed.maxDepth) || parsed.maxDepth < 1 || parsed.maxDepth > 2) {
        return emitError(out, parsed, 'TRAIN_SHADOW_DEPTH_EXCEEDED', `invalid max_depth=${parsed.maxDepth} (bounded ceiling 2)`, env);
      }
      const ks = resolveKillSwitchMode({
        GSTACK_MERGE_TRAIN_ENABLED: env.GSTACK_MERGE_TRAIN_ENABLED,
        GBRAIN_MERGE_TRAIN_CANARY: env.GBRAIN_MERGE_TRAIN_CANARY,
        shadowOnlyFlag: false,
      });
      if (ks === 'live_merge_requested') {
        return emitError(out, parsed, 'TRAIN_LIVE_MERGE_REFUSED', 'live merge authority is disabled in bounded shadow builds; pass --shadow-only or use existing serial landing', env);
      }
      const fallback = {
        ok: true,
        mode: 'serial_fallback',
        authority_mode: 'serial_fallback',
        effective_depth: 1,
        zero_live_writes: true,
        detail: 'kill-switch requires both GSTACK_MERGE_TRAIN_ENABLED=1 and GBRAIN_MERGE_TRAIN_CANARY=1; fell back to serial depth 1',
      };
      out.stdout(parsed.json ? JSON.stringify(fallback, null, 2) : 'run: serial_fallback (depth=1, zero_live_writes=true)');
      return 0;
    }
    case 'status': {
      const read = readPersistedShadowStateStrict(env);
      if (read.kind === 'corrupt') return emitError(out, parsed, 'TRAIN_LOCK_FROZEN', read.cause, env);
      const state = read.kind === 'ok' ? read.state : null;
      const payload = { ok: true, version: CLI_VERSION, state_file: shadowStateFilePath(env), state };
      out.stdout(
        parsed.json
          ? JSON.stringify(payload, null, 2)
          : `status: ${state ? `mode=${state.kill_switch_mode} depth=${state.max_depth} frozen=${Boolean(state.freeze_record && !state.freeze_record.cleared_at)}` : 'no_local_state'}`,
      );
      return 0;
    }
    case 'reconcile': {
      const rec = reconcileShadowFreeze({
        clearFreeze: parsed.clearFreeze,
        repairSha: parsed.repairSha,
        repoDir: parsed.repoDir,
        targetRef: parsed.baseRef,
        env,
      });
      if (!rec.ok) return emitError(out, parsed, rec.code, rec.cause, env);
      out.stdout(parsed.json ? JSON.stringify(rec, null, 2) : `reconcile ok: cleared=${rec.cleared} state_file=${rec.state_file}`);
      return 0;
    }
    default:
      return emitError(out, parsed, 'TRAIN_USAGE', `unknown subcommand: ${parsed.command}`, env);
  }
}
