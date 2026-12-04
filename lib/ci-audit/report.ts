import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { slugFromEnvironment } from '../bin-context';
import { atomicWriteSync } from '../fs-atomic';
import { redactFindingSpans } from '../redact-engine';
import { SafeReportRootError, assertNoUserSymlinks, ensurePrivateDirectory } from '../safe-report-root';
import { resolveStateRoot } from '../state-root';
import { CiAuditError, type AuditReport, type Finding } from './types';

function redactSecrets(text: string): string {
  const scrubbed = redactFindingSpans(text, { repoVisibility: 'public' });
  return scrubbed ?? '[REDACTED]';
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

/** Escape GitHub @mentions and raw HTML/Markdown injection vectors in public-safe text. */
export function escapePublicMarkdown(text: string, repoRoot?: string): string {
  let out = stripLocalPaths(text, repoRoot);
  out = redactSecrets(out).replace(/<REDACTED([^>]*)>/g, '[REDACTED$1]');
  out = out.replace(/<!--/g, '&lt;!--').replace(/-->/g, '--&gt;');
  out = out.replace(/<(\/?[a-zA-Z][^>]*)>/g, '&lt;$1&gt;');
  out = out.replace(/(^|[\s(\[{"'/:_-])(@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?)/g, '$1`$2`');
  return out;
}

function sanitizeFindingForPublic(f: Finding, repoRoot: string): Finding {
  return {
    ...f,
    fingerprint: escapePublicMarkdown(f.fingerprint, repoRoot),
    title: escapePublicMarkdown(f.title, repoRoot),
    file: escapePublicMarkdown(f.file, repoRoot),
    key_path: f.key_path ? escapePublicMarkdown(f.key_path, repoRoot) : undefined,
    evidence: escapePublicMarkdown(f.evidence, repoRoot),
    recommendation: escapePublicMarkdown(f.recommendation, repoRoot),
    waiver: f.waiver
      ? {
          ...f.waiver,
          reason: escapePublicMarkdown(f.waiver.reason, repoRoot),
          approved_by: f.waiver.approved_by ? escapePublicMarkdown(f.waiver.approved_by, repoRoot) : undefined,
        }
      : undefined,
  };
}

/** Produce a public-safe copy of an AuditReport with secrets, paths, and @mentions scrubbed. */
export function sanitizeReportForPublic(report: AuditReport): AuditReport {
  const root = report.repo_root;
  return {
    ...report,
    repo_root: '<redacted>',
    base_ref: report.base_ref ? escapePublicMarkdown(report.base_ref, root) : undefined,
    workflows_failed: report.workflows_failed.map((w) => ({
      file: escapePublicMarkdown(w.file, root),
      error: escapePublicMarkdown(w.error, root),
    })),
    checks: report.checks.map((c) => ({
      ...c,
      note: c.note ? escapePublicMarkdown(c.note, root) : undefined,
    })),
    findings: report.findings.map((f) => sanitizeFindingForPublic(f, root)),
    waived_findings: report.waived_findings.map((f) => sanitizeFindingForPublic(f, root)),
    expired_waivers: report.expired_waivers.map((e) => ({
      ...e,
      fingerprint: escapePublicMarkdown(e.fingerprint, root),
      reason: escapePublicMarkdown(e.reason, root),
    })),
    diff: report.diff
      ? {
          ...report.diff,
          base_ref: escapePublicMarkdown(report.diff.base_ref, root),
          new_findings: report.diff.new_findings.map((f) => sanitizeFindingForPublic(f, root)),
          resolved_fingerprints: report.diff.resolved_fingerprints.map((fp) => escapePublicMarkdown(fp, root)),
          escape_hatch: report.diff.escape_hatch
            ? escapePublicMarkdown(report.diff.escape_hatch, root)
            : undefined,
        }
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

/** Render a concise Markdown/text report ending with the stable CI_AUDIT: line. */
export function renderTextReport(report: AuditReport, publicSafe = false): string {
  const r = publicSafe ? sanitizeReportForPublic(report) : report;
  const lines: string[] = [];
  const header = r.mode === 'diff'
    ? `# CI Audit Diff (base: ${r.base_ref ?? 'unknown'})`
    : '# CI Audit Static Report';
  lines.push(header);
  lines.push('');
  lines.push(
    `Workflows parsed: ${r.workflows_parsed}/${r.workflows_discovered} | ` +
    `Config: ${r.config_source} | Rates as of: ${r.rates_as_of}`,
  );

  if (r.workflows_failed.length > 0) {
    lines.push('');
    lines.push('## Workflow Parse Failures');
    for (const fail of r.workflows_failed) {
      lines.push(`- ${fail.file}: ${fail.error}`);
    }
  }

  lines.push('');
  lines.push('## Checks');
  for (const c of r.checks) {
    const suffix = c.note ? ` — ${c.note}` : '';
    lines.push(`- ${c.id}: ${c.status} (${c.findings_count} finding${c.findings_count === 1 ? '' : 's'})${suffix}`);
  }

  if (r.findings.length > 0) {
    lines.push('');
    lines.push(r.mode === 'diff' ? '## New Findings' : '## Findings');
    for (const f of r.findings) {
      const loc = f.line ? `${f.file}:${f.line}` : f.file;
      const tag = f.status !== 'open' ? ` [${f.status}]` : '';
      lines.push(`- [${f.severity.toUpperCase()}]${tag} ${f.id} ${f.title} (${loc})`);
      lines.push(`  Fingerprint: ${f.fingerprint}`);
      lines.push(`  Evidence: ${f.evidence}`);
      lines.push(`  Action: ${f.recommendation}`);
    }
  } else {
    lines.push('');
    lines.push(r.mode === 'diff' ? 'No new CI findings introduced against base.' : 'No open static findings.');
  }

  if (r.expired_waivers.length > 0) {
    lines.push('');
    lines.push('## Expired Waivers (Original Severity Restored)');
    for (const ew of r.expired_waivers) {
      lines.push(`- ${ew.fingerprint} (expired ${ew.expires}, restored ${ew.original_severity}): ${ew.reason}`);
    }
  }

  if (r.waived_findings.length > 0) {
    lines.push('');
    lines.push(`## Active Waivers (${r.waived_findings.length})`);
    for (const wf of r.waived_findings) {
      lines.push(`- ${wf.fingerprint} (${wf.waiver?.reason ?? 'waived'})`);
    }
  }

  if (r.diff?.escape_hatch) {
    lines.push('');
    lines.push('## Waiver Escape Hatch');
    lines.push(r.diff.escape_hatch);
  }

  lines.push('');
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
export function writeRedactedErrorLog(err: unknown, cwd: string): string | null {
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
    const rand = crypto.randomBytes(4).toString('hex');
    const logPath = path.join(dir, `error-${stamp}-${rand}.log`);
    const rawTrace = err instanceof Error ? (err.stack ?? err.message) : String(err);
    const body = [
      `timestamp: ${new Date().toISOString()}`,
      `code: CI_AUDIT_INTERNAL`,
      'trace:',
      stripLocalPaths(redactSecrets(rawTrace), cwd),
    ].join('\n') + '\n';
    atomicWriteSync(logPath, body, { mode: 0o600 });
    return logPath;
  } catch {
    return null;
  }
}
