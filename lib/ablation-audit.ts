/**
 * gstack-ablation-audit — deterministic CLI and library for auditing agent
 * instruction ablations:
 *   1. audit-transcripts  workspace-scoped file-open & leak auditor (Claude + Codex JSONL)
 *   2. blind-pack         anonymized Arm X / Arm Y diff-packet builder + verbosity telemetry
 *   3. check-bounds       ITT-before-PP bounds checker (ceiling, floor & inconclusive refusal)
 *
 * Pure Node/Bun builtins only (zero third-party dependencies).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  auditTranscripts,
  ManifestValidationError,
  UnknownTranscriptShapeError,
  WorkspaceContainmentError,
  type AuditTranscriptsOptions,
  type ReplicateManifestEntry,
  type TranscriptAuditReport,
} from './ablation-audit-transcripts';
import {
  BlindPackConfigError,
  buildBlindPackets,
  DEFAULT_VERBOSITY_WARN_RATIO,
  type BlindPackOptions,
  type BlindPackReport,
  type BlindPairInput,
} from './ablation-audit-blind';
import {
  BoundsInputError,
  checkBounds,
  DEFAULT_CEILING,
  DEFAULT_CONFIDENCE,
  DEFAULT_FLOOR,
  DEFAULT_MDD,
  type AblationTrialRecord,
  type CheckBoundsInput,
  type CheckBoundsOptions,
  type CheckBoundsReport,
} from './ablation-audit-bounds';

export * from './ablation-audit-transcripts';
export * from './ablation-audit-blind';
export * from './ablation-audit-bounds';

export const EXIT = {
  OK: 0,
  REFUSED: 1,
  USAGE: 2,
  CONTAINMENT_OR_IO: 3,
  UNKNOWN_SHAPE: 4,
} as const;

export const MAIN_HELP = `gstack-ablation-audit — deterministic audit CLI for agent instruction ablations

Usage:
  gstack-ablation-audit <subcommand> [options]

Subcommands:
  audit-transcripts   Audit Claude Code and Codex JSONL session transcripts for
                      opened vs. passive-only instruction files, unobserved
                      on-demand skills, and contamination leaks with strict
                      workspace containment.
  blind-pack          Strip commit SHAs, branch names, condition-revealing file
                      paths, timestamps, and arm labels into anonymized Arm X /
                      Arm Y packets with a separate deterministic unblind key
                      and verbosity-bias telemetry.
  check-bounds        Evaluate ablation pilot or full run results with
                      Intention-to-Treat (ITT) reported before Per-Protocol (PP)
                      dropout rates, refusing cut verdicts on baseline ceiling,
                      floor collapse, or noise-band ties.

Run "gstack-ablation-audit <subcommand> --help" for subcommand options.

Exit codes:
  0  Clean / bounds valid / blind packets verified with zero leaks
  1  Contamination detected, blind-pack leak found, or cut verdict refused
  2  Usage error, unknown flag, or invalid input schema
  3  Workspace containment violation or file I/O error
  4  Unrecognized or malformed transcript JSONL shape

Docs: docs/designs/ABLATION_AUDIT.md`;

const AUDIT_TRANSCRIPTS_HELP = `Usage:
  gstack-ablation-audit audit-transcripts [files...] [options]

Options:
  --dir <path>             Directory of .jsonl transcripts (single run/project)
  --manifest <file.json>   Replicate manifest JSON (arm, transcript, worktree, status, stripped_files)
  --workspace <dir>        Declared workspace root (discovers instruction files and validates transcript cwds)
  --allowed-root <dir>     Strict containment root every transcript must resolve inside
  --allow-worktree <dir>   Additional allowed replicate worktree root (repeatable)
  --stripped <path>        Condition file stripped in the audited arm; flags reads as leaks (repeatable/CSV)
  --expect-file <path>     Additional instruction file path to track (repeatable)
  --include-docs           Also track docs/adr/** and docs/architecture/** files
  --include-sidechain      Include sidechain/subagent records in Claude Code transcripts
  --json                   Emit machine-readable JSON output
  -h, --help               Show this help text`;

const BLIND_PACK_HELP = `Usage:
  gstack-ablation-audit blind-pack --arm-a <file> --arm-b <file> --out <dir> [options]
  gstack-ablation-audit blind-pack --manifest <pairs.json> --out <dir> [options]

Options:
  --arm-a <file>                 Diff or output artifact for Arm A
  --arm-b <file>                 Diff or output artifact for Arm B
  --label-a <name>               Real label for Arm A (default: "A")
  --label-b <name>               Real label for Arm B (default: "B")
  --task-id <id>                 Task identifier for single-pair mode (default: "task-01")
  --manifest <pairs.json>        JSON file listing paired A/B artifacts
  --out <dir>                    Output directory for anonymized Arm X / Arm Y packets (required)
  --key-out <file>               Separate unblind key JSON path (must live outside --out)
  --seed <string>                Deterministic seed for Arm X / Arm Y assignment
  --strip-branch <name>          Branch name to strip and verify absent (repeatable)
  --strip-path <segment>         Condition-revealing path prefix/segment to redact (repeatable)
  --strip-term <text>            Extra label or condition term to redact (repeatable)
  --strip-condition-file <path>  Remove unified diff sections touching this file (repeatable)
  --verbosity-warn-ratio <num>   Byte ratio triggering verbosity-skew warning (default: 1.25)
  --json                         Emit machine-readable JSON output
  -h, --help                     Show this help text`;

const CHECK_BOUNDS_HELP = `Usage:
  gstack-ablation-audit check-bounds --input <results.json|jsonl> [options]

Options:
  --input <file>          Results JSON or JSONL file (required)
  --baseline <arm>        Baseline arm name (overrides input baseline_arm)
  --candidate <arm>       Candidate arm name (overrides input candidate_arm)
  --ceiling <0..1>        Refuse cut when baseline ITT >= ceiling (default: 0.75)
  --floor <0..1>          Refuse cut when baseline ITT <= floor (default: 0.10)
  --mdd <0..1>            Minimum detectable ITT delta (default: 0.15)
  --confidence <0.9|0.95|0.99>  Confidence interval level (default: 0.95)
  --pilot                 Baseline-only pilot headroom check (ceiling & floor only)
  --json                  Emit machine-readable JSON output
  -h, --help              Show this help text`;

class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

function takeValue(args: string[], idx: number, flag: string): string {
  const val = args[idx + 1];
  if (val === undefined) throw new UsageError(`Flag "${flag}" requires a value.`);
  return val;
}

function parseNumberFlag(raw: string, flag: string): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new UsageError(`Flag "${flag}" expects a finite number, got "${raw}".`);
  return n;
}

function parseCsvFlag(raw: string): string[] {
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

function readJsonFile(filePath: string, label: string): unknown {
  let raw: string;
  try {
    raw = fs.readFileSync(path.resolve(filePath), 'utf8');
  } catch (err) {
    throw new WorkspaceContainmentError(`Cannot read ${label} "${filePath}": ${(err as Error).message}`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new UsageError(`Invalid JSON in ${label} "${filePath}": ${(err as Error).message}`);
  }
}

function parseBoundsInputFile(filePath: string): CheckBoundsInput {
  let raw: string;
  try {
    raw = fs.readFileSync(path.resolve(filePath), 'utf8');
  } catch (err) {
    throw new WorkspaceContainmentError(`Cannot read bounds input "${filePath}": ${(err as Error).message}`);
  }
  const trimmed = raw.trim();
  if (!trimmed) throw new BoundsInputError('Bounds input file is empty.');
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return { trials: parsed as AblationTrialRecord[] };
    if (typeof parsed === 'object' && parsed !== null) {
      const obj = parsed as Record<string, unknown>;
      if (typeof obj.arm === 'string' && !('trials' in obj) && !('arms' in obj)) {
        return { trials: [obj as unknown as AblationTrialRecord] };
      }
      return obj as CheckBoundsInput;
    }
    throw new BoundsInputError('Bounds JSON must be an object or an array of trial records.');
  } catch (err) {
    if (err instanceof BoundsInputError) throw err;
    const lines = trimmed.split('\n').map((l) => l.trim()).filter(Boolean);
    const trials: AblationTrialRecord[] = [];
    for (const [idx, line] of lines.entries()) {
      try {
        trials.push(JSON.parse(line) as AblationTrialRecord);
      } catch {
        throw new BoundsInputError(`Invalid JSON or JSONL at line ${idx + 1} of "${filePath}".`);
      }
    }
    return { trials };
  }
}

function parseAuditTranscriptsArgs(args: string[]): { opts: AuditTranscriptsOptions; json: boolean; help: boolean } {
  const opts: AuditTranscriptsOptions = {
    inputs: [],
    allowWorktrees: [],
    strippedFiles: [],
    expectFiles: [],
  };
  let json = false;
  let manifestPath: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-h' || a === '--help') return { opts, json, help: true };
    if (a === '--json') { json = true; continue; }
    if (a === '--include-docs') { opts.includeDocs = true; continue; }
    if (a === '--include-sidechain') { opts.includeSidechain = true; continue; }
    if (a === '--dir') { opts.dir = takeValue(args, i++, a); continue; }
    if (a === '--manifest') { manifestPath = takeValue(args, i++, a); continue; }
    if (a === '--workspace') { opts.workspace = takeValue(args, i++, a); continue; }
    if (a === '--allowed-root') { opts.allowedRoot = takeValue(args, i++, a); continue; }
    if (a === '--allow-worktree') { opts.allowWorktrees!.push(takeValue(args, i++, a)); continue; }
    if (a === '--stripped') { opts.strippedFiles!.push(...parseCsvFlag(takeValue(args, i++, a))); continue; }
    if (a === '--expect-file') { opts.expectFiles!.push(...parseCsvFlag(takeValue(args, i++, a))); continue; }
    if (a.startsWith('-')) throw new UsageError(`Unknown option for audit-transcripts: "${a}".`);
    opts.inputs.push(a);
  }

  if (manifestPath) {
    const parsed = readJsonFile(manifestPath, 'manifest');
    const runs = Array.isArray(parsed)
      ? parsed
      : (typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { runs?: unknown }).runs)
        ? (parsed as { runs: unknown[] }).runs
        : null);
    if (!runs) throw new UsageError('Manifest must be a JSON array or an object with a "runs" array.');
    opts.manifest = runs as ReplicateManifestEntry[];
  }
  if (!opts.dir && opts.inputs.length === 0 && (!opts.manifest || opts.manifest.length === 0)) {
    throw new UsageError('audit-transcripts requires at least one transcript file, --dir, or --manifest.');
  }
  return { opts, json, help: false };
}

function parseBlindPackArgs(args: string[]): { opts: BlindPackOptions; json: boolean; help: boolean } {
  let armA: string | undefined;
  let armB: string | undefined;
  let labelA = 'A';
  let labelB = 'B';
  let taskId = 'task-01';
  let manifestPath: string | undefined;
  let outDir: string | undefined;
  let keyOut: string | undefined;
  let seed: string | undefined;
  let verbosityWarnRatio = DEFAULT_VERBOSITY_WARN_RATIO;
  const stripBranches: string[] = [];
  const stripPaths: string[] = [];
  const stripTerms: string[] = [];
  const stripConditionFiles: string[] = [];
  let json = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-h' || a === '--help') {
      return { opts: { pairs: [], outDir: '' }, json, help: true };
    }
    if (a === '--json') { json = true; continue; }
    if (a === '--arm-a') { armA = takeValue(args, i++, a); continue; }
    if (a === '--arm-b') { armB = takeValue(args, i++, a); continue; }
    if (a === '--label-a') { labelA = takeValue(args, i++, a); continue; }
    if (a === '--label-b') { labelB = takeValue(args, i++, a); continue; }
    if (a === '--task-id') { taskId = takeValue(args, i++, a); continue; }
    if (a === '--manifest') { manifestPath = takeValue(args, i++, a); continue; }
    if (a === '--out') { outDir = takeValue(args, i++, a); continue; }
    if (a === '--key-out') { keyOut = takeValue(args, i++, a); continue; }
    if (a === '--seed') { seed = takeValue(args, i++, a); continue; }
    if (a === '--strip-branch') { stripBranches.push(...parseCsvFlag(takeValue(args, i++, a))); continue; }
    if (a === '--strip-path') { stripPaths.push(...parseCsvFlag(takeValue(args, i++, a))); continue; }
    if (a === '--strip-term') { stripTerms.push(...parseCsvFlag(takeValue(args, i++, a))); continue; }
    if (a === '--strip-condition-file') { stripConditionFiles.push(...parseCsvFlag(takeValue(args, i++, a))); continue; }
    if (a === '--verbosity-warn-ratio') { verbosityWarnRatio = parseNumberFlag(takeValue(args, i++, a), a); continue; }
    throw new UsageError(`Unknown option for blind-pack: "${a}".`);
  }

  if (!outDir) throw new UsageError('blind-pack requires --out <dir>.');
  if (verbosityWarnRatio <= 1) throw new UsageError('--verbosity-warn-ratio must be greater than 1.');

  let pairs: BlindPairInput[] = [];
  if (manifestPath) {
    const parsed = readJsonFile(manifestPath, 'pairs manifest');
    const rawPairs = Array.isArray(parsed)
      ? parsed
      : (typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { pairs?: unknown }).pairs)
        ? (parsed as { pairs: unknown[] }).pairs
        : null);
    if (!rawPairs) throw new UsageError('Pairs manifest must be a JSON array or an object with a "pairs" array.');
    pairs = rawPairs as BlindPairInput[];
  } else {
    if (!armA || !armB) throw new UsageError('blind-pack requires --arm-a <file> and --arm-b <file>, or --manifest <pairs.json>.');
    pairs = [{ task_id: taskId, arm_a: { label: labelA, path: armA }, arm_b: { label: labelB, path: armB } }];
  }

  return {
    opts: {
      pairs,
      outDir,
      keyOut,
      seed,
      stripBranches,
      stripPaths,
      stripTerms,
      stripConditionFiles,
      verbosityWarnRatio,
    },
    json,
    help: false,
  };
}

function parseCheckBoundsArgs(args: string[]): { inputPath: string; opts: CheckBoundsOptions; json: boolean; help: boolean } {
  let inputPath = '';
  const opts: CheckBoundsOptions = {
    ceiling: DEFAULT_CEILING,
    floor: DEFAULT_FLOOR,
    mdd: DEFAULT_MDD,
    confidence: DEFAULT_CONFIDENCE,
    pilot: false,
  };
  let json = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-h' || a === '--help') return { inputPath, opts, json, help: true };
    if (a === '--json') { json = true; continue; }
    if (a === '--pilot') { opts.pilot = true; continue; }
    if (a === '--input') { inputPath = takeValue(args, i++, a); continue; }
    if (a === '--baseline') { opts.baselineArm = takeValue(args, i++, a); continue; }
    if (a === '--candidate') { opts.candidateArm = takeValue(args, i++, a); continue; }
    if (a === '--ceiling') { opts.ceiling = parseNumberFlag(takeValue(args, i++, a), a); continue; }
    if (a === '--floor') { opts.floor = parseNumberFlag(takeValue(args, i++, a), a); continue; }
    if (a === '--mdd') { opts.mdd = parseNumberFlag(takeValue(args, i++, a), a); continue; }
    if (a === '--confidence') { opts.confidence = parseNumberFlag(takeValue(args, i++, a), a); continue; }
    throw new UsageError(`Unknown option for check-bounds: "${a}".`);
  }
  if (!inputPath) throw new UsageError('check-bounds requires --input <results.json|jsonl>.');
  return { inputPath, opts, json, help: false };
}

function formatPct(rate: number | null): string {
  return rate === null ? 'n/a' : `${(rate * 100).toFixed(1)}%`;
}

export function formatTranscriptAuditText(report: TranscriptAuditReport): string {
  const lines: string[] = [];
  lines.push(`VERDICT: ${report.verdict}`);
  lines.push(`Allowed root: ${report.allowed_root}`);
  if (report.workspace) lines.push(`Workspace: ${report.workspace}`);
  lines.push(`Containment: workspace_verified=${report.workspace_verified ? 'yes' : 'no'} cross_worktree_checked=${report.cross_worktree_checked ? 'yes' : 'no'}`);
  for (const w of report.warnings) lines.push(`Warning: ${w}`);
  lines.push('');
  lines.push('Intention-to-Treat (ITT) Summary:');
  lines.push(
    `  assigned=${report.itt.assigned_runs} completed=${report.itt.completed_runs} dropped=${report.itt.dropped_runs} (${formatPct(report.itt.dropout_rate)}) contaminated=${report.itt.contaminated_runs} (${formatPct(report.itt.contamination_rate)})`,
  );
  lines.push('Per-Protocol (PP) Summary:');
  lines.push(
    `  adherent=${report.per_protocol.adherent_runs} excluded=${report.per_protocol.excluded_runs} (${formatPct(report.per_protocol.excluded_rate)})`,
  );
  lines.push('');
  lines.push('Instruction File Audit:');
  if (report.files.length === 0) {
    lines.push('  (no instruction files observed or discovered)');
  } else {
    for (const f of report.files) {
      const size = f.bytes === null ? '?' : `${f.bytes}B`;
      const note = f.protection_reason ? ` — ${f.protection_reason}` : '';
      lines.push(
        `  [${f.status}] ${f.file} (tier=${f.tier}, bytes=${size}, opens=${f.opens}, sessions=${f.sessions_opened}/${report.itt.assigned_runs})${note}`,
      );
    }
  }
  if (report.unobserved_on_demand_skills.length > 0) {
    lines.push('');
    lines.push(`Unobserved on-demand skills (never eligible for auto-deletion): ${report.unobserved_on_demand_skills.join(', ')}`);
  }
  if (report.leaks.length > 0) {
    lines.push('');
    lines.push(`Contamination Leaks (${report.leaks.length}):`);
    for (const l of report.leaks) {
      lines.push(`  [${l.kind}] ${l.transcript}:${l.line} (${l.tool}): ${l.evidence}`);
    }
  }
  return lines.join('\n');
}

export function formatBlindPackText(report: BlindPackReport): string {
  const lines: string[] = [];
  lines.push(`VERDICT: ${report.verdict}`);
  lines.push(`Packets dir: ${report.out_dir}`);
  lines.push(`Manifest: ${report.manifest_path}`);
  lines.push(`Unblind key (separate): ${report.key_path}`);
  lines.push(`Pairs packed: ${report.pairs_packed} | Verbosity skew warnings: ${report.verbosity_skew_warnings} | Residual leaks: ${report.residual_leaks_total}`);
  for (const p of report.pairs) {
    const v = p.verbosity;
    const ratio = v.delta.byte_ratio === null ? 'n/a' : `${v.delta.byte_ratio}x`;
    lines.push(
      `  ${p.task_id}: Arm X (${v.arm_x.bytes}B, ${v.arm_x.lines}L, ~${v.arm_x.tokens_est} tok) vs Arm Y (${v.arm_y.bytes}B, ${v.arm_y.lines}L, ~${v.arm_y.tokens_est} tok) | delta=${v.delta.bytes >= 0 ? '+' : ''}${v.delta.bytes}B (${ratio}) longer=${v.longer_blind_arm}${v.verbosity_skew_warning ? ' [VERBOSITY_SKEW_WARNING]' : ''}`,
    );
    for (const leak of p.residual_leaks) {
      lines.push(`    LEAK [${leak.kind}] ${leak.blind_arm}:${leak.line}: ${leak.snippet}`);
    }
  }
  return lines.join('\n');
}

export function formatCheckBoundsText(report: CheckBoundsReport): string {
  const lines: string[] = [];
  lines.push(`VERDICT: ${report.verdict}`);
  lines.push(`Headroom OK: ${report.headroom_ok ? 'yes' : 'no'} | Decisive: ${report.decisive ? 'yes' : 'no'} | Cut authorized: ${report.cut_authorized ? 'yes' : 'no'}`);
  if (report.refusal_reason) lines.push(`Reason: ${report.refusal_reason}`);
  lines.push(
    `Thresholds: ceiling=${formatPct(report.thresholds.ceiling)} floor=${formatPct(report.thresholds.floor)} mdd=${(report.thresholds.mdd * 100).toFixed(1)}pp confidence=${Math.round(report.thresholds.confidence * 100)}%`,
  );
  lines.push('');
  lines.push('Intention-to-Treat (ITT) Results:');
  for (const m of Object.values(report.itt.arms)) {
    const ci = `[${formatPct(m.ci.low)}, ${formatPct(m.ci.high)}]`;
    lines.push(`  ${m.arm}: ${m.passed}/${m.assigned} = ${formatPct(m.rate)} CI ${ci}`);
  }
  lines.push('');
  lines.push('Per-Protocol (PP) Results:');
  for (const m of Object.values(report.per_protocol.arms)) {
    const ci = m.ci ? `[${formatPct(m.ci.low)}, ${formatPct(m.ci.high)}]` : '[n/a]';
    lines.push(
      `  ${m.arm}: ${m.passed}/${m.adherent} = ${formatPct(m.rate)} CI ${ci} | dropouts=${m.dropouts} (${formatPct(m.dropout_rate)}) contaminated=${m.contaminated}`,
    );
  }
  if (report.comparison) {
    const c = report.comparison;
    lines.push('');
    lines.push(
      `Comparison (${c.candidate_arm} vs ${c.baseline_arm}): ITT delta=${c.itt_delta >= 0 ? '+' : ''}${(c.itt_delta * 100).toFixed(1)}pp CI [${(c.itt_delta_ci.low * 100).toFixed(1)}pp, ${(c.itt_delta_ci.high * 100).toFixed(1)}pp] | PP delta=${c.pp_delta === null ? 'n/a' : `${c.pp_delta >= 0 ? '+' : ''}${(c.pp_delta * 100).toFixed(1)}pp`}`,
    );
  }
  if (report.warnings.length > 0) {
    lines.push('');
    lines.push('Warnings:');
    for (const w of report.warnings) lines.push(`  - ${w}`);
  }
  return lines.join('\n');
}

export async function ablationAuditMain(
  argv: string[],
  io: { stdout?: (s: string) => void; stderr?: (s: string) => void } = {},
): Promise<number> {
  const out = io.stdout ?? ((s: string) => { process.stdout.write(s); });
  const err = io.stderr ?? ((s: string) => { process.stderr.write(s); });

  const [sub, ...rest] = argv;
  if (!sub || sub === '-h' || sub === '--help') {
    out(`${MAIN_HELP}\n`);
    return EXIT.OK;
  }

  try {
    if (sub === 'audit-transcripts') {
      const { opts, json, help } = parseAuditTranscriptsArgs(rest);
      if (help) { out(`${AUDIT_TRANSCRIPTS_HELP}\n`); return EXIT.OK; }
      const report = auditTranscripts(opts);
      out((json ? JSON.stringify(report, null, 2) : formatTranscriptAuditText(report)) + '\n');
      return report.verdict === 'ABLATION_TRANSCRIPTS_CLEAN' ? EXIT.OK : EXIT.REFUSED;
    }
    if (sub === 'blind-pack') {
      const { opts, json, help } = parseBlindPackArgs(rest);
      if (help) { out(`${BLIND_PACK_HELP}\n`); return EXIT.OK; }
      const report = buildBlindPackets(opts);
      out((json ? JSON.stringify(report, null, 2) : formatBlindPackText(report)) + '\n');
      return report.verdict === 'BLIND_PACK_CLEAN' ? EXIT.OK : EXIT.REFUSED;
    }
    if (sub === 'check-bounds') {
      const { inputPath, opts, json, help } = parseCheckBoundsArgs(rest);
      if (help) { out(`${CHECK_BOUNDS_HELP}\n`); return EXIT.OK; }
      const input = parseBoundsInputFile(inputPath);
      const report = checkBounds(input, opts);
      out((json ? JSON.stringify(report, null, 2) : formatCheckBoundsText(report)) + '\n');
      return report.verdict === 'ABLATION_BOUNDS_OK' || report.verdict === 'ABLATION_PILOT_HEADROOM_OK'
        ? EXIT.OK
        : EXIT.REFUSED;
    }
    throw new UsageError(`Unknown subcommand "${sub}". Expected one of: audit-transcripts, blind-pack, check-bounds.`);
  } catch (e) {
    if (e instanceof UsageError || e instanceof ManifestValidationError || e instanceof BlindPackConfigError || e instanceof BoundsInputError) {
      err(`Error: ${e.message}\n`);
      return EXIT.USAGE;
    }
    if (e instanceof WorkspaceContainmentError) {
      err(`${e.code}: ${e.message}\n`);
      return EXIT.CONTAINMENT_OR_IO;
    }
    if (e instanceof UnknownTranscriptShapeError) {
      err(`${e.code}: ${e.message}\n`);
      return EXIT.UNKNOWN_SHAPE;
    }
    const nodeErr = e as NodeJS.ErrnoException;
    if (nodeErr && typeof nodeErr.code === 'string' && ['ENOENT', 'EACCES', 'EISDIR', 'ENOTDIR'].includes(nodeErr.code)) {
      err(`IO_ERROR: ${nodeErr.message}\n`);
      return EXIT.CONTAINMENT_OR_IO;
    }
    err(`Error: ${e instanceof Error ? e.message : String(e)}\n`);
    return EXIT.CONTAINMENT_OR_IO;
  }
}
