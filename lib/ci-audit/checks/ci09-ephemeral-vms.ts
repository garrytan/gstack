import { classifyRunnerLabel } from '../pricing';
import type { CheckSummary, Finding } from '../types';
import type { StaticCheckContext } from './ci01-premium-labels';

const VM_SCRIPT_RE = /api\.ubicloud\.com|\bUBI_SIZE\b|\bUBI_GC_HOURS\b|\bUBI_TTL_HOURS\b|\bSWEEP_MAX_TTL_HOURS\b|\bubirun\b/i;

function scanVmScript(
  relPath: string,
  content: string,
  vmVcpuMax: number,
  vmTtlMaxHours: number,
): Finding[] {
  const findings: Finding[] = [];
  const seen = new Set<string>();
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    if (rawLine.length > 4096) continue;
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue;
    const hashIdx = rawLine.search(/\s#/);
    const line = hashIdx >= 0 ? rawLine.slice(0, hashIdx) : rawLine;

    const sizeMatch = line.match(/([A-Z0-9_]*SIZE[A-Z0-9_]*)\s*=\s*["']?(?:\$\{[A-Z0-9_]+:-)?((?:standard|premium|c\d|m\d|r\d)[-_]?(\d+))\}?["']?/i);
    if (sizeMatch) {
      const varName = sizeMatch[1]!;
      const sku = sizeMatch[2]!;
      const vcpus = Number.parseInt(sizeMatch[3]!, 10);
      if (Number.isFinite(vcpus) && vcpus > vmVcpuMax) {
        const fp = `CI-09a:${relPath}:default-size:${varName}`;
        if (!seen.has(fp)) {
          seen.add(fp);
          findings.push({
            id: 'CI-09a',
            fingerprint: fp,
            severity: 'high',
            status: 'open',
            category: 'ephemeral-vm',
            title: `Oversized default ephemeral VM "${sku}" (${vcpus} vCPU) in ${relPath}`,
            file: relPath,
            key_path: `var:${varName}`,
            line: i + 1,
            evidence: `${varName} defaults to "${sku}" (${vcpus} vCPU > ${vmVcpuMax} vCPU default ceiling).`,
            recommendation: `Lower the default ephemeral VM size (for example standard-4) and require an explicit override for larger VMs.`,
          });
        }
      }
    }

    const gcMatch = line.match(/([A-Z0-9_]*GC_HOURS[A-Z0-9_]*)\s*=\s*["']?(?:\$\{[A-Z0-9_]+:-)?(\d+)\}?["']?/);
    if (gcMatch) {
      const varName = gcMatch[1]!;
      const hours = Number.parseInt(gcMatch[2]!, 10);
      if (hours === 0) {
        const fp = `CI-09a:${relPath}:gc-disabled:${varName}`;
        if (!seen.has(fp)) {
          seen.add(fp);
          findings.push({
            id: 'CI-09a',
            fingerprint: fp,
            severity: 'high',
            status: 'open',
            category: 'ephemeral-vm',
            title: `Ephemeral VM garbage collection disabled by default (${varName}=0) in ${relPath}`,
            file: relPath,
            key_path: `var:${varName}`,
            line: i + 1,
            evidence: `${varName} defaults to 0, leaving orphaned ephemeral VMs running indefinitely.`,
            recommendation: 'Set a non-zero default garbage-collection window (for example UBI_GC_HOURS=4) so abandoned VMs are reaped automatically.',
          });
        }
      }
    }

    const ttlMatch = line.match(/([A-Z0-9_]*TTL_HOURS[A-Z0-9_]*)\s*=\s*["']?(?:\$\{[A-Z0-9_]+:-)?(\d+)\}?["']?/);
    if (ttlMatch) {
      const varName = ttlMatch[1]!;
      const hours = Number.parseInt(ttlMatch[2]!, 10);
      if (Number.isFinite(hours) && hours > vmTtlMaxHours) {
        const fp = `CI-09a:${relPath}:ttl-excessive:${varName}`;
        if (!seen.has(fp)) {
          seen.add(fp);
          findings.push({
            id: 'CI-09a',
            fingerprint: fp,
            severity: 'high',
            status: 'open',
            category: 'ephemeral-vm',
            title: `Excessive ephemeral VM TTL (${hours}h > ${vmTtlMaxHours}h) in ${relPath}`,
            file: relPath,
            key_path: `var:${varName}`,
            line: i + 1,
            evidence: `${varName} defaults to ${hours} hours, exceeding the ${vmTtlMaxHours}-hour cap.`,
            recommendation: `Cap default ephemeral VM TTL to <= ${vmTtlMaxHours} hours unless an explicit keep list authorizes a longer lifetime.`,
          });
        }
      }
    }
  }

  return findings;
}

/** CI-09a (static): ephemeral VM script defaults (size, GC, TTL). */
export function runCi09aStatic(ctx: StaticCheckContext): {
  summary: CheckSummary;
  findings: Finding[];
  hasVmScripts: boolean;
} {
  const findings: Finding[] = [];
  let vmScripts = 0;

  for (const script of ctx.scriptFiles) {
    if (!VM_SCRIPT_RE.test(script.content)) continue;
    vmScripts++;
    findings.push(
      ...scanVmScript(
        script.relPath,
        script.content,
        ctx.thresholds.vm_vcpu_max,
        ctx.thresholds.vm_ttl_max_hours,
      ),
    );
  }

  return {
    summary: {
      id: 'CI-09a',
      status: vmScripts === 0 ? 'not_applicable' : findings.length > 0 ? 'findings' : 'pass',
      findings_count: findings.length,
      note: vmScripts === 0 ? 'No ephemeral cloud VM launcher scripts detected.' : undefined,
    },
    findings,
    hasVmScripts: vmScripts > 0,
  };
}

function repoUsesPaidRunners(ctx: StaticCheckContext): boolean {
  for (const wf of ctx.workflows) {
    for (const job of Object.values(wf.jobs)) {
      for (const label of job.runsOn.labels) {
        const cls = classifyRunnerLabel(label, ctx.customRates);
        if (cls.isPaidOnPublic) return true;
        if (ctx.repoVisibility === 'private' && cls.provider === 'github' && cls.ratePerMinUsd !== 0) {
          return true;
        }
      }
    }
  }
  return false;
}

/** CI-09c (static): 90-day billing-alert attestation in .gstack/ci-audit.json when paid runners or VMs are used. */
export function runCi09cStatic(
  ctx: StaticCheckContext,
  hasVmScripts: boolean,
): { summary: CheckSummary; findings: Finding[] } {
  if (!hasVmScripts && !repoUsesPaidRunners(ctx)) {
    return {
      summary: {
        id: 'CI-09c',
        status: 'not_applicable',
        findings_count: 0,
        note: 'No paid runners or ephemeral VM scripts detected.',
      },
      findings: [],
    };
  }

  const maxAgeDays = ctx.thresholds.billing_alert_max_age_days;
  const verifiedAt = ctx.billingAlertVerifiedAt;
  if (!verifiedAt) {
    return {
      summary: { id: 'CI-09c', status: 'findings', findings_count: 1 },
      findings: [
        {
          id: 'CI-09c',
          fingerprint: 'CI-09c:.gstack/ci-audit.json:billing-alert-missing',
          severity: 'medium',
          status: 'open',
          category: 'billing-alert',
          title: 'Missing provider billing-alert attestation in .gstack/ci-audit.json',
          file: '.gstack/ci-audit.json',
          key_path: 'billing_alert.verified_at',
          evidence: 'Repository uses paid CI runners or ephemeral cloud VMs without a recorded billing_alert.verified_at date.',
          recommendation: 'Confirm monthly spend alerts are active in your GitHub/cloud billing console and record billing_alert.verified_at (YYYY-MM-DD) in .gstack/ci-audit.json.',
        },
      ],
    };
  }

  const verifiedMs = Date.parse(`${verifiedAt}T00:00:00Z`);
  const todayMs = Date.parse(`${ctx.todayIsoDate}T00:00:00Z`);
  const ageDays = Math.floor((todayMs - verifiedMs) / 86_400_000);
  if (ageDays < 0) {
    return {
      summary: { id: 'CI-09c', status: 'findings', findings_count: 1 },
      findings: [
        {
          id: 'CI-09c',
          fingerprint: 'CI-09c:.gstack/ci-audit.json:billing-alert-future',
          severity: 'medium',
          status: 'open',
          category: 'billing-alert',
          title: `Billing-alert attestation date ${verifiedAt} is in the future`,
          file: '.gstack/ci-audit.json',
          key_path: 'billing_alert.verified_at',
          evidence: `billing_alert.verified_at (${verifiedAt}) is after today (${ctx.todayIsoDate}); future-dated attestations are not valid.`,
          recommendation: 'Record the actual past or current UTC date (YYYY-MM-DD) when provider spend alerts were last verified.',
        },
      ],
    };
  }
  if (ageDays > maxAgeDays) {
    return {
      summary: { id: 'CI-09c', status: 'findings', findings_count: 1 },
      findings: [
        {
          id: 'CI-09c',
          fingerprint: 'CI-09c:.gstack/ci-audit.json:billing-alert-stale',
          severity: 'medium',
          status: 'open',
          category: 'billing-alert',
          title: `Billing-alert attestation is stale (${ageDays} days old > ${maxAgeDays} days)`,
          file: '.gstack/ci-audit.json',
          key_path: 'billing_alert.verified_at',
          evidence: `billing_alert.verified_at is ${verifiedAt} (${ageDays} days ago, limit ${maxAgeDays} days).`,
          recommendation: 'Re-verify provider spend alerts and update billing_alert.verified_at in .gstack/ci-audit.json.',
        },
      ],
    };
  }

  return {
    summary: { id: 'CI-09c', status: 'pass', findings_count: 0 },
    findings: [],
  };
}
