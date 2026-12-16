/**
 * Complexity Killer renderer, always-on fail-closed redaction, and CLI.
 * Emits the 4-field Output North Star (cost, unique harm, safe action, reversal),
 * scrubs secrets on every run, and reuses ci-audit's atomic report writer and
 * exit-70 redacted crash handler.
 */
import * as os from 'node:os';
import {
  escapePublicMarkdown,
  neutralizeMarkdownLinks,
  recordRedactedCrash,
  redactStderrText,
  writeReportOutput,
} from '../ci-audit/report';
import { CiAuditError } from '../ci-audit/types';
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
} from './collect';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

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

function safeFlagLabel(raw: string): string {
  const clean = raw.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 48);
  return clean || '(empty)';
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
  let sawFormat = false;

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
      if (!next) throw new ComplexityKillerError('COMPLEXITY_KILLER_USAGE', 2, '--root requires a directory path.');
      opts.root = next; i++; continue;
    }
    if (arg === '--repo') {
      if (!next) throw new ComplexityKillerError('COMPLEXITY_KILLER_USAGE', 2, '--repo requires owner/name.');
      opts.repo = next; i++; continue;
    }
    if (arg === '--out') {
      if (!next) throw new ComplexityKillerError('COMPLEXITY_KILLER_USAGE', 2, '--out requires a file path.');
      opts.out = next; i++; continue;
    }
    if (arg === '--format') {
      if (next !== 'text' && next !== 'markdown' && next !== 'json') {
        throw new ComplexityKillerError('COMPLEXITY_KILLER_USAGE', 2, '--format must be text, markdown, or json.');
      }
      sawFormat = true; opts.format = next; i++; continue;
    }
    if (arg === '--today') {
      if (!next || !ISO_DATE_RE.test(next)) {
        throw new ComplexityKillerError('COMPLEXITY_KILLER_USAGE', 2, '--today must be YYYY-MM-DD.');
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

  if (opts.live && opts.offline) {
    throw new ComplexityKillerError('COMPLEXITY_KILLER_USAGE', 2, '--live and --offline are mutually exclusive.');
  }
  if (sawJson && sawFormat && opts.format !== 'json') {
    throw new ComplexityKillerError('COMPLEXITY_KILLER_USAGE', 2, '--json conflicts with --format ' + opts.format + '.');
  }
  return { help: false, opts };
}

function sanitizePathString(text: string, repoRoot: string): string {
  let out = text;
  if (repoRoot) out = out.split(repoRoot).join('[repo]');
  const home = os.homedir();
  if (home) out = out.split(home).join('[home]');
  return out;
}

function sanitizeForPublic(text: string, repoRoot: string): string {
  return neutralizeMarkdownLinks(escapePublicMarkdown(sanitizePathString(text, repoRoot), repoRoot));
}

function sanitizeCandidateForPublic(c: Candidate, repoRoot: string): Candidate {
  const s = (v: string) => sanitizeForPublic(v, repoRoot);
  return {
    ...c,
    title: s(c.title),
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

export function sanitizeReportForPublic(report: ComplexityKillerReport): ComplexityKillerReport {
  const r = report.repo_root;
  const mapList = (xs: Candidate[]) => xs.map((c) => sanitizeCandidateForPublic(c, r));
  return {
    ...report,
    repo_root: '[repo]',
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
  const h = markdown ? '### ' + indexLabel + '. ' + c.title : indexLabel + '. ' + c.title;
  const b = (k: string) => (markdown ? '- **' + k + ':** ' : '   - ' + k + ': ');
  const backstopText = c.harm.backstops.length > 0 ? c.harm.backstops.join('; ') : 'none verified';
  const actionText = c.action.disposition + ' — ' + c.action.target + ' (' + c.action.recipe + ')'
    + (c.action.lock_reason ? ' [' + c.action.lock_reason + ']' : '');
  const revText = 'Check (' + c.reversal.check_provenance + '): ' + c.reversal.focused_check
    + ' | Pre-commit undo: ' + c.reversal.pre_commit_rollback
    + ' | Post-commit undo: ' + c.reversal.post_commit_rollback
    + (c.reversal.branch_protection_note ? ' | Note: ' + c.reversal.branch_protection_note : '');
  return [
    h,
    b('1. What costs money or time') + '[' + c.cost.provenance + '] ' + c.cost.summary,
    b('2. What harm it uniquely prevents') + '[' + c.harm.tier + ' / ' + c.harm.failure_class + ' / catch=' + c.harm.catch_signal + '] ' + c.harm.summary + ' Backstops: ' + backstopText + '.',
    b('3. What can be removed safely') + actionText,
    b('4. How to reverse the change') + revText,
  ];
}

export function renderFormattedReport(report: ComplexityKillerReport, markdown: boolean): string {
  const lines: string[] = [];
  const srcBanner = report.data_sources
    .map((s) => s.name + '=' + s.status + (s.reason ? '(' + s.reason + ')' : ''))
    .join(', ');
  lines.push(markdown ? '# Complexity Killer Audit' : 'Complexity Killer Audit');
  lines.push('Data sources: ' + srcBanner);
  const unlocks = report.data_sources.filter((s) => s.unlockHint).map((s) => s.unlockHint!);
  if (unlocks.length > 0) lines.push('Unlock full history: ' + unlocks.join(' | '));
  for (const w of report.warnings) lines.push('Warning: ' + w);
  lines.push('');

  lines.push(markdown ? '## #1 Most Consequential Simplification' : '#1 Most Consequential Simplification');
  if (report.headline) {
    lines.push(...renderCandidateBlock(report.headline, 'Top', markdown));
  } else if (report.buckets.needs_evidence.length > 0) {
    const topUnknown = report.buckets.needs_evidence[0]!;
    lines.push('No verified safe simplification found yet (all executable checks stay locked until evidenced).');
    lines.push('Highest-cost item needing evidence first: ' + topUnknown.title + ' — ' + topUnknown.cost.summary + '.');
    lines.push('Next step: run `gstack-complexity-killer --live` (requires `gh auth login` or `GH_TOKEN`) to measure real catch history.');
  } else {
    lines.push('No simplification candidates found in the audited surfaces.');
  }
  lines.push('');

  const sections: Array<{ heading: string; list: Candidate[] }> = [
    { heading: 'Safe to Simplify Now (' + report.totals.safe_to_simplify + ')', list: report.buckets.safe_to_simplify },
    { heading: 'Needs Evidence First — unknown / locked (' + report.totals.needs_evidence + ')', list: report.buckets.needs_evidence },
    { heading: 'Protected Guards — keep unique irreversible harm (' + report.totals.protected + ')', list: report.buckets.protected },
  ];
  for (const sec of sections) {
    lines.push(markdown ? '## ' + sec.heading : sec.heading);
    if (sec.list.length === 0) {
      lines.push('(none)');
    } else {
      sec.list.forEach((c, idx) => {
        lines.push(...renderCandidateBlock(c, String(idx + 1), markdown));
      });
    }
    lines.push('');
  }

  lines.push(
    'COMPLEXITY_KILLER: safe=' + report.totals.safe_to_simplify
      + ' unknown=' + report.totals.needs_evidence
      + ' protected=' + report.totals.protected
      + ' mode=' + report.mode
      + ' coverage=' + report.coverage,
  );
  return lines.join('\n') + '\n';
}

/** Always-on fail-closed secret redaction across every output format. */
export function applyFailClosedRedaction(
  payload: string,
  format: 'text' | 'markdown' | 'json',
  publicSafe: boolean,
): string {
  const repoVisibility = publicSafe ? 'public' : 'unknown';
  if (format === 'json') {
    const res = redactJsonFindingSpans(payload, { repoVisibility });
    if (res === null) {
      throw new ComplexityKillerError(
        'COMPLEXITY_KILLER_REDACTION_FAILED', 2,
        'JSON report matched an unredactable secret pattern; payload withheld fail-closed.',
      );
    }
    return res.body;
  }
  const redacted = redactFindingSpans(payload, { repoVisibility });
  if (redacted === null) {
    throw new ComplexityKillerError(
      'COMPLEXITY_KILLER_REDACTION_FAILED', 2,
      'Text report matched an unredactable secret pattern; payload withheld fail-closed.',
    );
  }
  return redacted.replace(/<REDACTED-([^>]+)>/g, '[REDACTED-$1]');
}

function emitError(
  err: ComplexityKillerError,
  jsonMode: boolean,
  io: CliIo,
  extra?: { incidentId?: string; tracePath?: string | null },
): void {
  const scrubbedMsg = redactStderrText(err.message);
  const line = resultLineWithDocs('gstack-complexity-killer', err.code, scrubbedMsg);
  const fix = err.fixOverride ? 'fix: ' + redactStderrText(err.fixOverride) : undefined;
  if (jsonMode) {
    io.stderr(JSON.stringify({
      error: true,
      code: err.code,
      exit_code: err.exitCode,
      message: scrubbedMsg,
      ...(err.causeCode ? { cause_code: err.causeCode } : {}),
      ...(err.fixOverride ? { fix: err.fixOverride } : {}),
      ...(extra?.incidentId ? { incident_id: extra.incidentId, trace_path: extra.tracePath ?? null } : {}),
      side_effects: 'none',
    }) + '\n');
    return;
  }
  io.stderr(line + '\n');
  if (fix) io.stderr(fix + '\n');
}

export async function complexityKillerMain(
  argv: string[],
  io: CliIo = {
    stdout: (s) => process.stdout.write(s),
    stderr: (s) => process.stderr.write(s),
    cwd: () => process.cwd(),
  },
): Promise<number> {
  let jsonMode = argv.includes('--json') || argv.includes('json');
  let verbose = argv.includes('--verbose');
  try {
    const parsed = parseArgs(argv, io.cwd());
    if (parsed.help) {
      io.stdout(USAGE);
      return 0;
    }
    const opts = parsed.opts;
    jsonMode = opts.format === 'json';
    verbose = opts.verbose;

    const evidence = await collectEvidence(opts, io);
    const rawReport = analyzeEvidence(evidence, opts);
    const report = opts.publicSafe ? sanitizeReportForPublic(rawReport) : rawReport;
    const rawPayload = opts.format === 'json'
      ? JSON.stringify(report, null, 2) + '\n'
      : renderFormattedReport(report, opts.format === 'markdown');
    const safePayload = applyFailClosedRedaction(rawPayload, opts.format, opts.publicSafe);

    if (opts.out) {
      try {
        writeReportOutput(opts.out, safePayload, { publicSafe: opts.publicSafe });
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
      );
      return 4;
    }
    return 0;
  } catch (err) {
    if (err instanceof ComplexityKillerError) {
      emitError(err, jsonMode, io);
      return err.exitCode;
    }
    if (err instanceof CiAuditError) {
      const mapped = translateCiAuditError(err);
      emitError(mapped, jsonMode, io);
      return mapped.exitCode;
    }
    const crash = recordRedactedCrash(err, io.cwd());
    const msg = 'incident_id=' + crash.incidentId
      + (crash.stateRelativePath ? ' (redacted trace at ' + crash.stateRelativePath + ')' : '')
      + ' — ' + crash.fallbackSummary;
    emitError(
      new ComplexityKillerError('COMPLEXITY_KILLER_INTERNAL', 70, msg),
      jsonMode,
      io,
      { incidentId: crash.incidentId, tracePath: crash.stateRelativePath },
    );
    if (verbose && err instanceof Error && err.stack) {
      io.stderr(redactStderrText(err.stack) + '\n');
    }
    return 70;
  }
}
