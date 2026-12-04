import { classifyRunnerLabel } from '../pricing';
import type { CheckSummary, Finding } from '../types';
import type { WorkflowStep } from '../yaml';
import type { StaticCheckContext } from './ci01-premium-labels';

function parseSleepSeconds(raw: string): number | null {
  const m = raw.trim().match(/^(\d+(?:\.\d+)?)([smhd])?$/i);
  if (!m) return null;
  const val = Number.parseFloat(m[1]!);
  if (!Number.isFinite(val)) return null;
  const unit = (m[2] ?? 's').toLowerCase();
  if (unit === 'm') return val * 60;
  if (unit === 'h') return val * 3600;
  if (unit === 'd') return val * 86400;
  return val;
}

function stripShellComments(script: string): string {
  const outLines: string[] = [];
  for (const line of script.split(/\r?\n/)) {
    let inSingle = false;
    let inDouble = false;
    let cut = line.length;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
      } else if (ch === '"' && !inSingle && line[i - 1] !== '\\') {
        inDouble = !inDouble;
      } else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]!))) {
        cut = i;
        break;
      }
    }
    outLines.push(line.slice(0, cut));
  }
  return outLines.join('\n');
}

function detectSoakInStep(step: WorkflowStep, minSeconds: number): string | null {
  if (!step.run) return null;
  const run = stripShellComments(step.run);

  for (const m of run.matchAll(/\bsleep\s+(\d+(?:\.\d+)?[smhd]?)\b/gi)) {
    const secs = parseSleepSeconds(m[1]!);
    if (secs !== null && secs >= minSeconds) {
      return `sleep ${m[1]} (${Math.round(secs)}s >= ${minSeconds}s threshold)`;
    }
  }

  if (/\bgh\s+run\s+watch\b/.test(run)) {
    return 'gh run watch blocks a runner while polling another workflow';
  }

  const hasPollLoop = /\b(?:while|until)\b[\s\S]{0,400}\bsleep\b/.test(run);
  if (hasPollLoop) {
    const tinyRetry = /\bsleep\s+(?:[1-9]|1\d|2\d|\$\(\(\s*\w+\s*\*\s*[1-5]\s*\)\))\b/.test(run)
      && !/\b(?:soak|poll|wait-for-run|watch|minutes?|hours?|3600|1800|7200)\b/i.test(run);
    if (!tinyRetry) {
      return 'polling loop with sleep inside job step';
    }
  }

  return null;
}

/** CI-04 (static): wall-clock soaks, long sleeps, or polling loops idling on paid >=8 vCPU runners. */
export function runCi04Static(ctx: StaticCheckContext): { summary: CheckSummary; findings: Finding[] } {
  const findings: Finding[] = [];
  let dynamicCount = 0;

  for (const wf of ctx.workflows) {
    for (const job of Object.values(wf.jobs)) {
      if (job.uses && job.runsOn.kind === 'unknown') continue;

      if (job.runsOn.unresolved) {
        dynamicCount++;
        const soakHits = job.steps
          .map((s) => ({ step: s, reason: detectSoakInStep(s, ctx.thresholds.soak_seconds_min) }))
          .filter((h): h is { step: WorkflowStep; reason: string } => h.reason !== null);

        findings.push({
          id: 'CI-04',
          fingerprint: `CI-04:${wf.file}:jobs.${job.id}:dynamic-runner`,
          severity: 'info',
          status: 'unverified_dynamic',
          category: 'runner-idle',
          title: `Runtime-dynamic runner in job "${job.id}" cannot be verified statically`,
          file: wf.file,
          key_path: `jobs.${job.id}.runs-on`,
          line: job.runsOnLine ?? job.line,
          evidence: soakHits.length > 0
            ? `runs-on is "${job.runsOn.raw}" and job contains wait/poll step (${soakHits[0]!.reason}); resolved runner labels require runtime inspection.`
            : `runs-on is "${job.runsOn.raw}"; runner SKU and vCPU count are decided at runtime.`,
          recommendation: 'Verify resolved job.labels in runtime telemetry to confirm paid >=8 vCPU runners are not idling on sleeps or polls.',
        });
      }

      const paidBigLabels = job.runsOn.labels.filter((label) => {
        const cls = classifyRunnerLabel(label, ctx.customRates);
        return cls.isPaidOnPublic && (cls.vcpus ?? 0) >= ctx.thresholds.soak_vcpu_min;
      });
      if (paidBigLabels.length === 0) continue;

      for (const step of job.steps) {
        const reason = detectSoakInStep(step, ctx.thresholds.soak_seconds_min);
        if (!reason) continue;
        findings.push({
          id: 'CI-04',
          fingerprint: `CI-04:${wf.file}:jobs.${job.id}:${step.stableId}`,
          severity: 'high',
          status: 'open',
          category: 'runner-idle',
          title: `Wall-clock sleep/poll on paid >= ${ctx.thresholds.soak_vcpu_min} vCPU runner in job "${job.id}"`,
          file: wf.file,
          key_path: `jobs.${job.id}.steps[${step.index}].run`,
          line: step.line ?? job.line,
          evidence: `Paid runner(s) [${paidBigLabels.join(', ')}] execute ${reason}.`,
          recommendation: 'Move wait/soak/poll steps onto a small or free standard runner (such as ubuntu-24.04) or split compute from waiting.',
        });
      }
    }
  }

  const openCount = findings.filter((f) => f.status !== 'unverified_dynamic').length;
  return {
    summary: {
      id: 'CI-04',
      status: openCount > 0 ? 'findings' : dynamicCount > 0 ? 'unverified_dynamic' : 'pass',
      findings_count: openCount,
      note: dynamicCount > 0
        ? `${dynamicCount} job(s) use runtime-dynamic runs-on expressions and require runtime job.labels verification.`
        : undefined,
    },
    findings,
  };
}
