import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { slugFromEnvironment } from '../bin-context';
import { atomicWriteSync } from '../fs-atomic';
import { redactHttpCredentials } from '../github-actions-normalize';
import { SafeReportRootError, assertNoUserSymlinks, ensurePrivateDirectory } from '../safe-report-root';
import { resolveStateRoot } from '../state-root';
import { formatSpeedSummaryLine, renderSpeedMarkdownSection, sanitizeSpeedForPublic } from './speed-report';
import { CiAuditError, type AuditReport, type Finding, type Lead } from './types';

function redactSecrets(text: string): string {
  return redactHttpCredentials(text);
}

/** Always-on stderr redaction (scrubs secrets and URL credentials even without --public-safe). */
export function redactStderrText(
  text: string,
  opts: { publicSafe?: boolean; repoRoot?: string } = {},
): string {
  const redacted = redactSecrets(text).replace(/<REDACTED([^>]*)>/g, '[REDACTED$1]');
  return opts.publicSafe ? escapePublicMarkdown(redacted, opts.repoRoot) : redacted;
}

function stripLocalPaths(text: string, repoRoot?: string): string {
  let out = text;
  if (repoRoot) {
    const resolved = path.resolve(repoRoot);
    out = out.split(resolved).join('[repo]');
    const posixResolved = resolved.split(path.sep).join('/');
    if (posixResolved !== resolved) out = out.split(posixResolved).join('[repo]');
  }
  const home = os.homedir();
  if (home) {
    out = out.split(home).join('[home]');
    const posixHome = home.split(path.sep).join('/');
    if (posixHome !== home) out = out.split(posixHome).join('[home]');
  }
  return out;
}

function escapeMentionsOutsideCodeSpans(text: string): string {
  return text.split(/(`[^`]*`)/g).map((seg, idx) =>
    idx % 2 === 1
      ? seg
      : seg.replace(/(^|[\s(\[{"'/:_-])(@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?)/g, '$1`$2`'),
  ).join('');
}

function collapseNewlines(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

/**
 * Neutralize Markdown links/images ([label](url) / ![alt](url)) idempotently for public-safe output.
 * The first pass rewrites simple links readably; the second separates every remaining "](", which
 * an inline link or image needs adjacent, so nested and empty-label forms cannot survive.
 */
export function neutralizeMarkdownLinks(text: string): string {
  return text.replace(/!?\[([^\]]*)\]\(([^)]*)\)/g, '$1 ($2)').replace(/\]\(/g, '] (');
}

/** Escape GitHub @mentions and raw HTML/Markdown injection vectors in public-safe text. */
export function escapePublicMarkdown(text: string, repoRoot?: string): string {
  let out = stripLocalPaths(text, repoRoot);
  out = redactSecrets(out).replace(/<REDACTED([^>]*)>/g, '[REDACTED$1]');
  out = out.replace(/<!--/g, '&lt;!--').replace(/-->/g, '--&gt;');
  out = out.replace(/<(\/?[a-zA-Z][^>]*)>/g, '&lt;$1&gt;');
  out = escapeMentionsOutsideCodeSpans(out);
  return out;
}

function sanitizePublicField(text: string, repoRoot: string): string {
  return neutralizeMarkdownLinks(escapePublicMarkdown(text, repoRoot));
}

function sanitizeFindingForPublic(f: Finding, repoRoot: string): Finding {
  return {
    ...f,
    fingerprint: sanitizePublicField(f.fingerprint, repoRoot),
    title: sanitizePublicField(f.title, repoRoot),
    file: sanitizePublicField(f.file, repoRoot),
    key_path: f.key_path ? sanitizePublicField(f.key_path, repoRoot) : undefined,
    evidence: sanitizePublicField(f.evidence, repoRoot),
    recommendation: sanitizePublicField(f.recommendation, repoRoot),
    waiver: f.waiver
      ? {
          ...f.waiver,
          reason: sanitizePublicField(f.waiver.reason, repoRoot),
          approved_by: f.waiver.approved_by ? sanitizePublicField(f.waiver.approved_by, repoRoot) : undefined,
        }
      : undefined,
  };
}

function sanitizeLeadForPublic(lead: Lead, root: string): Lead {
  return {
    ...sanitizeFindingForPublic(lead, root),
    where: lead.where.map((w) => ({
      workflow: sanitizePublicField(w.workflow, root),
      ...(w.job ? { job: sanitizePublicField(w.job, root) } : {}),
      ...(w.step ? { step: sanitizePublicField(w.step, root) } : {}),
    })),
    ...(lead.measured ? { measured: { ...lead.measured, summary: sanitizePublicField(lead.measured.summary, root) } } : {}),
  };
}

function renderLeadLines(report: AuditReport): string[] {
  const title = report.mode === 'diff' ? '## New Speed Leads' : '## Speed Leads';
  if (report.leads.length === 0) return report.mode === 'diff' ? [] : ['', `${title}`, 'None (CI-15 to CI-21).'];
  const lines = ['', title, 'Places that often cost CI time. They do not count as findings and never fail a run. Change one at a time and compare runs before and after.'];
  for (const lead of report.leads) {
    const loc = lead.line ? `${lead.file}:${lead.line}` : lead.file;
    const tag = !lead.measured ? 'not measured' : lead.measured.worth_trying ? 'measured' : 'measured, small';
    lines.push(`- [${tag}] ${lead.id} ${collapseNewlines(lead.title)} (${loc})`);
    lines.push(`  Fingerprint: ${collapseNewlines(lead.fingerprint)}`);
    if (lead.measured) lines.push(`  Run times: ${collapseNewlines(lead.measured.summary)}`);
    lines.push(`  Evidence: ${collapseNewlines(lead.evidence)}`);
    lines.push(`  Try: ${collapseNewlines(lead.recommendation)}`);
  }
  return lines;
}

function sanitizeRuntimeForPublic(rt: NonNullable<AuditReport['runtime']>, root: string): NonNullable<AuditReport['runtime']> {
  let sanitizedLedger = rt.ledger;
  if (rt.ledger) {
    const cleanByRepo: Record<string, number> = {};
    for (const [k, v] of Object.entries(rt.ledger.by_repo_usd)) {
      const ck = sanitizePublicField(k, root);
      cleanByRepo[ck] = Number(((cleanByRepo[ck] ?? 0) + v).toFixed(2));
    }
    sanitizedLedger = { ...rt.ledger, by_repo_usd: cleanByRepo };
  }
  return {
    ...rt,
    repos: rt.repos.map((r) => sanitizePublicField(r, root)),
    uncovered_ranges: rt.uncovered_ranges.map((u) => ({
      ...u,
      repo: u.repo ? sanitizePublicField(u.repo, root) : undefined,
      workflow: sanitizePublicField(u.workflow, root),
    })),
    ...(sanitizedLedger ? { ledger: sanitizedLedger } : {}),
    ...(rt.snapshot
      ? {
          snapshot: {
            ...rt.snapshot,
            repos: rt.snapshot.repos.map((r) => sanitizePublicField(r, root)),
            ...(rt.snapshot.pr_long_pole_job
              ? { pr_long_pole_job: sanitizePublicField(rt.snapshot.pr_long_pole_job, root) }
              : {}),
          },
        }
      : {}),
    per_repo: rt.per_repo.map((p) => ({
      ...p,
      repo: sanitizePublicField(p.repo, root),
    })),
  };
}

/** Produce a public-safe copy of an AuditReport with secrets, paths, and @mentions scrubbed. */
export function sanitizeReportForPublic(report: AuditReport): AuditReport {
  const root = report.repo_root;
  return {
    ...report,
    repo_root: '<redacted>',
    base_ref: report.base_ref ? sanitizePublicField(report.base_ref, root) : undefined,
    workflows_failed: report.workflows_failed.map((w) => ({
      file: sanitizePublicField(w.file, root),
      error: sanitizePublicField(w.error, root),
    })),
    checks: report.checks.map((c) => ({
      ...c,
      note: c.note ? sanitizePublicField(c.note, root) : undefined,
    })),
    findings: report.findings.map((f) => sanitizeFindingForPublic(f, root)),
    waived_findings: report.waived_findings.map((f) => sanitizeFindingForPublic(f, root)),
    leads: report.leads.map((l) => sanitizeLeadForPublic(l, root)),
    expired_waivers: report.expired_waivers.map((e) => ({
      ...e,
      fingerprint: sanitizePublicField(e.fingerprint, root),
      reason: sanitizePublicField(e.reason, root),
    })),
    diff: report.diff
      ? {
          ...report.diff,
          base_ref: sanitizePublicField(report.diff.base_ref, root),
          new_findings: report.diff.new_findings.map((f) => sanitizeFindingForPublic(f, root)),
          resolved_fingerprints: report.diff.resolved_fingerprints.map((fp) => sanitizePublicField(fp, root)),
          escape_hatch: report.diff.escape_hatch
            ? sanitizePublicField(report.diff.escape_hatch, root)
            : undefined,
        }
      : undefined,
    runtime: report.runtime
      ? sanitizeRuntimeForPublic(report.runtime, root)
      : undefined,
    speed: report.speed
      ? sanitizeSpeedForPublic(report.speed, root)
      : undefined,
  };
}

/** Stable final stdout summary line required in text/Markdown mode. */
export function formatSummaryLine(report: AuditReport): string {
  return [
    'CI_AUDIT:',
    `status=${report.status}`,
    `critical=${report.counts.critical}`,
    `high=${report.counts.high}`,
    `medium=${report.counts.medium}`,
    `unverified=${report.counts.unverified}`,
    `coverage=${report.coverage}`,
    `rates_as_of=${report.rates_as_of}`,
  ].join(' ');
}

function renderRuntimeSectionLines(rt: NonNullable<AuditReport['runtime']>): string[] {
  const lines: string[] = [];
  const spendStr = rt.billed_usd !== undefined
    ? `$${rt.billed_usd.toFixed(2)} billed (est. $${rt.estimated_usd.toFixed(2)})`
    : `$${rt.estimated_usd.toFixed(2)} [${rt.cost_basis}]`;
  lines.push(
    `Window: ${rt.window_start.slice(0, 10)}..${rt.window_end.slice(0, 10)} | ` +
    `Repos: ${rt.repos.join(', ') || 'local'} | Runs: ${rt.total_runs} | ` +
    `Minutes: ${rt.total_minutes.toFixed(1)} (+/-${rt.ci95_half_width_minutes.toFixed(1)} 95% CI) | Spend: ${spendStr}`,
  );
  lines.push(
    `Deduplicated savings opportunity: $${rt.deduplicated_savings_usd.toFixed(2)} (${rt.deduplicated_savings_minutes.toFixed(1)} min) | ` +
    `Observed failed: ${rt.observed_failed_minutes.toFixed(1)} min | Avoidable cancel/repeat: ${rt.avoidable_waste_minutes.toFixed(1)} min`,
  );
  if (rt.ledger) {
    lines.push('', '## Reconciled Billing Ledger');
    lines.push(`- Period: ${rt.ledger.period_start}..${rt.ledger.period_end} (${rt.ledger.provider_formats.join(', ')})`);
    const nonActionsPart = rt.ledger.non_actions_usd !== 0 ? ` + Non-Actions $${rt.ledger.non_actions_usd.toFixed(2)}` : '';
    lines.push(
      `- Account Total: $${rt.ledger.account_total_usd.toFixed(2)} = ` +
      `Matched Repos $${rt.ledger.matched_repos_usd.toFixed(2)} + ` +
      `Unallocated Pool $${rt.ledger.unallocated_pool_usd.toFixed(2)} + ` +
      `Adjustments $${rt.ledger.adjustments_usd.toFixed(2)}${nonActionsPart} (delta $${rt.ledger.reconciliation_delta_usd.toFixed(2)})`,
    );
  }
  if (rt.per_repo.length > 1) {
    lines.push('', '## Fleet Rollup');
    for (const pr of rt.per_repo) {
      const bStr = pr.billed_usd !== undefined ? ` | billed $${pr.billed_usd.toFixed(2)}` : '';
      lines.push(`- ${pr.repo} (${pr.visibility}): ${pr.runs_count} runs, ${pr.total_minutes.toFixed(1)} min, est $${pr.estimated_usd.toFixed(2)}${bStr}`);
    }
  }
  if (rt.uncovered_ranges.length > 0) {
    lines.push('', '## Truncated / Uncovered Ranges');
    for (const u of rt.uncovered_ranges.slice(0, 10)) {
      lines.push(`- ${u.workflow} (${u.start_iso}..${u.end_iso}): ${u.reason}`);
    }
  }
  return lines;
}

/** Render a concise Markdown/text report ending with optional CI_AUDIT_SPEED: and stable CI_AUDIT: lines. */
export function renderTextReport(report: AuditReport, publicSafe = false): string {
  const r = publicSafe ? sanitizeReportForPublic(report) : report;
  const lines: string[] = [];
  const header = r.mode === 'diff'
    ? `# CI Audit Diff (base: ${r.base_ref ?? 'unknown'})`
    : r.mode === 'speed'
      ? '# CI Audit Speed & Critical-Path Report'
      : r.mode === 'run'
        ? '# CI Audit Runtime Report'
        : '# CI Audit Static Report';
  lines.push(header, '');
  lines.push(
    `Workflows parsed: ${r.workflows_parsed}/${r.workflows_discovered} | ` +
    `Config: ${r.config_source} | Coverage: ${r.coverage} | Rates as of: ${r.rates_as_of}`,
  );

  if (r.runtime) lines.push(...renderRuntimeSectionLines(r.runtime));
  if (r.speed) lines.push(...renderSpeedMarkdownSection(r.speed, publicSafe, r.repo_root));

  if (r.workflows_failed.length > 0) {
    lines.push('', '## Workflow Parse Failures');
    for (const fail of r.workflows_failed) lines.push(`- ${fail.file}: ${fail.error}`);
  }

  lines.push('', '## Checks');
  for (const c of r.checks) {
    const suffix = c.note ? ` — ${c.note}` : '';
    lines.push(`- ${c.id}: ${c.status} (${c.findings_count} finding${c.findings_count === 1 ? '' : 's'})${suffix}`);
  }

  if (r.findings.length > 0) {
    lines.push('', r.mode === 'diff' ? '## New Findings' : '## Findings');
    for (const f of r.findings) {
      const loc = f.line ? `${f.file}:${f.line}` : f.file;
      const tag = f.status !== 'open' ? ` [${f.status}]` : '';
      lines.push(`- [${f.severity.toUpperCase()}]${tag} ${f.id} ${collapseNewlines(f.title)} (${loc})`);
      lines.push(`  Fingerprint: ${collapseNewlines(f.fingerprint)}`);
      lines.push(`  Evidence: ${collapseNewlines(f.evidence)}`);
      lines.push(`  Action: ${collapseNewlines(f.recommendation)}`);
    }
  } else {
    lines.push('', r.mode === 'diff' ? 'No new CI findings introduced against base.' : 'No open findings.');
  }

  lines.push(...renderLeadLines(r));

  if (r.expired_waivers.length > 0) {
    lines.push('', '## Expired Waivers (Original Severity Restored)');
    for (const ew of r.expired_waivers) {
      lines.push(`- ${ew.fingerprint} (expired ${ew.expires}, restored ${ew.original_severity}): ${ew.reason}`);
    }
  }
  if (r.waived_findings.length > 0) {
    lines.push('', `## Active Waivers (${r.waived_findings.length})`);
    for (const wf of r.waived_findings) {
      lines.push(`- ${wf.fingerprint} (${wf.waiver?.reason ?? 'waived'})`);
    }
  }
  if (r.diff?.escape_hatch) {
    lines.push('', '## Waiver Escape Hatch', r.diff.escape_hatch);
  }

  lines.push('');
  if (r.speed) lines.push(formatSpeedSummaryLine(r.speed));
  lines.push(formatSummaryLine(r));
  return lines.join('\n') + '\n';
}

/** Write report output atomically after rejecting symlink traversals, enforcing private permissions for non-public-safe reports and preserving stricter existing modes. */
export function writeReportOutput(
  outPath: string,
  content: string,
  opts: { publicSafe?: boolean } = {},
): string {
  try {
    const resolved = path.resolve(outPath);
    const parent = path.dirname(resolved);
    if (!fs.existsSync(parent)) {
      assertNoUserSymlinks(parent);
      fs.mkdirSync(parent, { recursive: true });
    }
    const safeTarget = assertNoUserSymlinks(resolved);
    let existingMode: number | undefined;
    try {
      existingMode = fs.lstatSync(safeTarget).mode & 0o777;
    } catch {
      existingMode = undefined;
    }
    const mode = opts.publicSafe
      ? existingMode
      : existingMode !== undefined
        ? existingMode & 0o600
        : 0o600;
    atomicWriteSync(safeTarget, content, mode !== undefined ? { mode } : {});
    return safeTarget;
  } catch (err) {
    if (err instanceof SafeReportRootError) {
      throw new CiAuditError('CI_AUDIT_UNSAFE_OUTPUT_PATH', 2, err.message);
    }
    throw new CiAuditError('CI_AUDIT_UNSAFE_OUTPUT_PATH', 2, (err as Error).message);
  }
}

/**
 * Persist a redacted internal error trace under
 * $GSTACK_STATE_ROOT/projects/<slug>/ci-audit/error-*.log (mode 0600).
 */
export interface RedactedCrashRecord {
  incidentId: string;
  absPath: string | null;
  stateRelativePath: string | null;
  fallbackSummary: string;
}

/** Record an internal crash with incident ID, state-relative locator, and compact redacted fallback summary. */
export function recordRedactedCrash(err: unknown, cwd: string): RedactedCrashRecord {
  const incidentId = `ci-${crypto.randomBytes(4).toString('hex')}`;
  const rawTrace = err instanceof Error ? (err.stack ?? err.message) : String(err);
  const errClass = err instanceof Error ? err.name : 'Error';
  const rawMsg = err instanceof Error ? err.message : String(err);
  const fallbackSummary = `${errClass}: ${collapseNewlines(stripLocalPaths(redactSecrets(rawMsg), cwd)).slice(0, 140)}`;

  try {
    const stateRoot = resolveStateRoot();
    fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
    const safeStateRoot = assertNoUserSymlinks(stateRoot);
    const slug = slugFromEnvironment(safeStateRoot, cwd) || 'unknown';
    const projectsDir = path.join(safeStateRoot, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true, mode: 0o700 });
    const slugDir = path.join(projectsDir, slug);
    fs.mkdirSync(slugDir, { recursive: true, mode: 0o700 });
    const dir = ensurePrivateDirectory(slugDir, 'ci-audit');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const fileName = `error-${stamp}-${incidentId}.log`;
    const logPath = path.join(dir, fileName);
    const body = [
      `timestamp: ${new Date().toISOString()}`,
      `incident_id: ${incidentId}`,
      `code: CI_AUDIT_INTERNAL`,
      'trace:',
      stripLocalPaths(redactSecrets(rawTrace), cwd),
    ].join('\n') + '\n';
    atomicWriteSync(logPath, body, { mode: 0o600 });
    return {
      incidentId,
      absPath: logPath,
      stateRelativePath: `$GSTACK_STATE_ROOT/projects/${slug}/ci-audit/${fileName}`,
      fallbackSummary,
    };
  } catch {
    return { incidentId, absPath: null, stateRelativePath: null, fallbackSummary };
  }
}

export function writeRedactedErrorLog(err: unknown, cwd: string): string | null {
  return recordRedactedCrash(err, cwd).absPath;
}
