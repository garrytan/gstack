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

interface PendingHeredoc {
  delimiter: string;
  stripTabs: boolean;
}

function parseHeredocOperator(line: string, pos: number): { heredoc: PendingHeredoc; nextPos: number } | null {
  let i = pos + 2;
  let stripTabs = false;
  if (line[i] === '-') {
    stripTabs = true;
    i++;
  }
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++;
  if (i >= line.length) return null;

  let delimiter = '';
  const start = i;
  while (i < line.length) {
    const ch = line[i]!;
    if (/\s|[;&|<>()]/.test(ch)) break;
    if (ch === "'" || ch === '"') {
      const q = ch;
      i++;
      while (i < line.length && line[i] !== q) {
        delimiter += line[i]!;
        i++;
      }
      if (i < line.length && line[i] === q) i++;
      continue;
    }
    if (ch === '\\' && i + 1 < line.length) {
      delimiter += line[i + 1]!;
      i += 2;
      continue;
    }
    delimiter += ch;
    i++;
  }
  if (!delimiter || i === start) return null;
  return { heredoc: { delimiter, stripTabs }, nextPos: i };
}

function sanitizeShellForCommandScan(script: string): { stripped: string; unquoted: string } {
  const lines = script.split(/\r?\n/);
  const strippedLines: string[] = [];
  const unquotedLines: string[] = [];
  const pendingHeredocs: PendingHeredoc[] = [];
  let inSingle = false;
  let inAnsiSingle = false;
  let inDouble = false;

  for (const line of lines) {
    if (pendingHeredocs.length > 0) {
      const cur = pendingHeredocs[0]!;
      const candidate = cur.stripTabs ? line.replace(/^\t+/, '') : line;
      if (candidate === cur.delimiter) {
        pendingHeredocs.shift();
      }
      const masked = ' '.repeat(line.length);
      strippedLines.push(masked);
      unquotedLines.push(masked);
      continue;
    }

    let sLine = '';
    let uLine = '';
    let arithDepth = 0;
    let i = 0;
    while (i < line.length) {
      const ch = line[i]!;
      if (inSingle) {
        sLine += ch;
        uLine += ' ';
        if (ch === "'") inSingle = false;
        i++;
        continue;
      }
      if (inAnsiSingle) {
        if (ch === '\\' && i + 1 < line.length) {
          sLine += ch + line[i + 1]!;
          uLine += '  ';
          i += 2;
          continue;
        }
        sLine += ch;
        uLine += ' ';
        if (ch === "'") inAnsiSingle = false;
        i++;
        continue;
      }
      if (inDouble) {
        if (ch === '\\' && i + 1 < line.length) {
          sLine += ch + line[i + 1]!;
          uLine += '  ';
          i += 2;
          continue;
        }
        sLine += ch;
        uLine += ' ';
        if (ch === '"') inDouble = false;
        i++;
        continue;
      }

      if (ch === '\\' && i + 1 < line.length) {
        sLine += ch + line[i + 1]!;
        uLine += line[i + 1] === "'" || line[i + 1] === '"' ? '  ' : ch + line[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === '$' && line[i + 1] === "'") {
        inAnsiSingle = true;
        sLine += "$'";
        uLine += '  ';
        i += 2;
        continue;
      }
      if (ch === "'") {
        inSingle = true;
        sLine += ch;
        uLine += ' ';
        i++;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        sLine += ch;
        uLine += ' ';
        i++;
        continue;
      }
      if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]!))) {
        const restMask = ' '.repeat(line.length - i);
        sLine += restMask;
        uLine += restMask;
        break;
      }
      if (ch === '(' && line[i + 1] === '(') {
        arithDepth++;
        sLine += '((';
        uLine += '((';
        i += 2;
        continue;
      }
      if (ch === ')' && line[i + 1] === ')' && arithDepth > 0) {
        arithDepth--;
        sLine += '))';
        uLine += '))';
        i += 2;
        continue;
      }
      if (arithDepth === 0 && ch === '<' && line[i + 1] === '<' && line[i + 2] !== '<') {
        const parsed = parseHeredocOperator(line, i);
        if (parsed) {
          pendingHeredocs.push(parsed.heredoc);
          const span = ' '.repeat(parsed.nextPos - i);
          sLine += span;
          uLine += span;
          i = parsed.nextPos;
          continue;
        }
      }
      sLine += ch;
      uLine += ch;
      i++;
    }
    strippedLines.push(sLine);
    unquotedLines.push(uLine);
  }

  return { stripped: strippedLines.join('\n'), unquoted: unquotedLines.join('\n') };
}

function hasVisibleLoopBound(loopText: string): boolean {
  const hasCounterCheck = /(?:-lt|-le|-gt|-ge|<|<=|>|>=)\s*\$?\{?[A-Za-z0-9_]+\}?/.test(loopText)
    && /(?:\(\([^)]*(?:\+\+|--|\+=|-=)|\$\(\([^)]*[+-]\s*1|\blet\b|\bexpr\b|\bSECONDS\b|\bdate\s+\+%s\b|\bdeadline\b|\btimeout\b)/i.test(loopText);
  const hasTimeoutWrap = /(?:^|[;&|\n])\s*timeout\s+\d+/m.test(loopText);
  const hasBoundedBreak = /\bif\b[\s\S]{0,140}(?:-ge|-gt|-le|-lt|>=|>|==)[\s\S]{0,100}\b(?:break|exit|return)\b/.test(loopText);
  return hasCounterCheck || hasTimeoutWrap || hasBoundedBreak;
}

const CMD_BOUNDARY = '(?:^|[;&|({`\\n]|\\b(?:then|do|else|elif)\\b)\\s*';
const CMD_PREFIX = '(?:(?:exec(?:\\s+-a\\s+\\S+|\\s+-[cl])*|command(?:\\s+-[pvV])*|nohup|time|sudo(?:\\s+-[A-Za-z]+)*|env)\\s+|timeout\\s+(?:-[ks]\\s+\\S+\\s+|-[A-Za-z0-9=-]+\\s+)*\\S+\\s+|[A-Za-z_][A-Za-z0-9_]*=\\S+\\s+)*';
const CMD_SLEEP_RE = new RegExp(`${CMD_BOUNDARY}${CMD_PREFIX}(?:(?:/usr)?/bin/)?(sleep)\\s+['"]?(\\d+(?:\\.\\d+)?[smhd]?)['"]?(?=[\\s;&|)}\\n]|$)`, 'gim');
const CMD_GH_WATCH_RE = new RegExp(`${CMD_BOUNDARY}${CMD_PREFIX}gh\\s+run\\s+watch(?=[\\s;&|)}\\n]|$)`, 'm');

export function detectSoakInStep(step: WorkflowStep, minSeconds: number): string | null {
  if (!step.run) return null;
  const { stripped: run, unquoted } = sanitizeShellForCommandScan(step.run);

  for (const m of run.matchAll(CMD_SLEEP_RE)) {
    const idx = m.index ?? 0;
    if (idx > 0 && run[idx - 1] !== '\n' && unquoted[idx] !== run[idx]) {
      continue;
    }
    const sleepOffset = m[0]!.toLowerCase().lastIndexOf('sleep');
    if (sleepOffset >= 0 && unquoted.slice(idx + sleepOffset, idx + sleepOffset + 5).toLowerCase() !== 'sleep') {
      continue;
    }
    const secs = parseSleepSeconds(m[2]!);
    if (secs !== null && secs >= minSeconds) {
      return `sleep ${m[2]} (${Math.round(secs)}s >= ${minSeconds}s threshold)`;
    }
  }

  if (CMD_GH_WATCH_RE.test(unquoted)) {
    return 'gh run watch blocks a runner while polling another workflow';
  }

  const loopMatch = unquoted.match(/\b(?:while|until)\b[\s\S]{0,400}\bsleep\b[\s\S]{0,200}(?:\bdone\b|$)/);
  if (loopMatch) {
    const loopSlice = loopMatch[0]!;
    const tinySleep = /\bsleep\s+(?:[1-9]|1\d|2\d|\$\(\(\s*\w+\s*\*\s*[1-5]\s*\)\))\b/.test(loopSlice)
      && !/\b(?:soak|poll|wait-for-run|watch|minutes?|hours?|3600|1800|7200)\b/i.test(run);
    const bounded = hasVisibleLoopBound(loopSlice);
    if (!tinySleep || !bounded) {
      return bounded
        ? 'polling loop with sleep inside job step'
        : 'unbounded while/until sleep polling loop without visible iteration or timeout bound';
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
