import { classifyRunnerLabel } from '../pricing';
import type { CheckSummary, Finding } from '../types';
import type { WorkflowStep } from '../yaml';
import type { StaticCheckContext } from './ci01-premium-labels';
import { isPrGatingJob } from './pr-scope';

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
  quotedDelimiter: boolean;
  executable: boolean;
  bodyLines: string[];
}

const SHELL_HEREDOC_CMD_RE = /(?:^|\s)(?:(?:\/(?:usr\/)?bin\/)?(?:ba|z|da|k|a)?sh|ssh|docker\s+exec|kubectl\s+exec)(?=\s|$)/i;
const PIPE_TO_SHELL_RE = /\|\s*(?:(?:\/(?:usr\/)?bin\/)?(?:ba|z|da|k|a)?sh|ssh|docker\s+exec|kubectl\s+exec)(?=\s|$)/i;

function isExecutableHeredocCommand(unquotedPrefix: string, suffixAfterDelimiter: string): boolean {
  const lastSep = Math.max(
    unquotedPrefix.lastIndexOf(';'),
    unquotedPrefix.lastIndexOf('&'),
    unquotedPrefix.lastIndexOf('|'),
    unquotedPrefix.lastIndexOf('('),
    unquotedPrefix.lastIndexOf('{'),
  );
  const cmdSegment = lastSep >= 0 ? unquotedPrefix.slice(lastSep + 1) : unquotedPrefix;
  if (SHELL_HEREDOC_CMD_RE.test(cmdSegment)) return true;
  const beforeCommentOrSep = suffixAfterDelimiter.split(/[;#&]/)[0] ?? '';
  return PIPE_TO_SHELL_RE.test(beforeCommentOrSep);
}

function parseHeredocOperator(line: string, pos: number, executable: boolean): { heredoc: PendingHeredoc; nextPos: number } | null {
  let i = pos + 2;
  let stripTabs = false;
  if (line[i] === '-') {
    stripTabs = true;
    i++;
  }
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++;
  if (i >= line.length) return null;

  let delimiter = '';
  let quotedDelimiter = false;
  const start = i;
  while (i < line.length) {
    const ch = line[i]!;
    if (/\s|[;&|<>()]/.test(ch)) break;
    if (ch === "'" || ch === '"') {
      quotedDelimiter = true;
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
      quotedDelimiter = true;
      delimiter += line[i + 1]!;
      i += 2;
      continue;
    }
    delimiter += ch;
    i++;
  }
  if (!delimiter || i === start) return null;
  return { heredoc: { delimiter, stripTabs, quotedDelimiter, executable, bodyLines: [] }, nextPos: i };
}

function extractExpandingHeredocCmds(line: string): string {
  let out = '';
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === '\\' && i + 1 < line.length) {
      out += '  ';
      i += 2;
      continue;
    }
    if (ch === '$' && line[i + 1] === '(' && line[i + 2] === '(') {
      let depth = 1;
      let j = i + 3;
      while (j < line.length && depth > 0) {
        if (line[j] === '(' && line[j + 1] === '(') { depth++; j += 2; }
        else if (line[j] === ')' && line[j + 1] === ')') { depth--; j += 2; }
        else j++;
      }
      out += ' '.repeat(j - i);
      i = j;
      continue;
    }
    if (ch === '$' && line[i + 1] === '(') {
      let depth = 1;
      let j = i + 2;
      let inner = '';
      while (j < line.length && depth > 0) {
        if (line[j] === '\\' && j + 1 < line.length) { inner += line[j]! + line[j + 1]!; j += 2; continue; }
        if (line[j] === '(') depth++;
        else if (line[j] === ')') {
          depth--;
          if (depth === 0) { j++; break; }
        }
        inner += line[j]!;
        j++;
      }
      out += '; ' + inner + ' ;';
      i = j;
      continue;
    }
    if (ch === '`') {
      let j = i + 1;
      let inner = '';
      while (j < line.length && line[j] !== '`') {
        if (line[j] === '\\' && j + 1 < line.length) { inner += line[j + 1]!; j += 2; continue; }
        inner += line[j]!;
        j++;
      }
      if (j < line.length && line[j] === '`') j++;
      out += '; ' + inner + ' ;';
      i = j;
      continue;
    }
    out += ' ';
    i++;
  }
  return out;
}

function flushExecutableHeredoc(
  bodyLines: string[],
  strippedLines: string[],
  unquotedLines: string[],
  depth: number,
): void {
  if (bodyLines.length === 0) return;
  if (depth >= 4) {
    for (const l of bodyLines) {
      strippedLines.push(l);
      unquotedLines.push(l);
    }
    return;
  }
  const nested = sanitizeShellForCommandScan(bodyLines.join('\n'), depth + 1);
  strippedLines.push(...nested.stripped.split('\n'));
  unquotedLines.push(...nested.unquoted.split('\n'));
}

interface ShellScanState {
  inSingle: boolean;
  inAnsiSingle: boolean;
  inDouble: boolean;
  arithDepth: number;
  bracketArithDepth: number;
}

function scanShellLine(
  line: string,
  state: ShellScanState,
  pendingHeredocs: PendingHeredoc[],
): { sLine: string; uLine: string } {
  let sLine = '';
  let uLine = '';
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (state.inSingle) {
      sLine += ch;
      uLine += ' ';
      if (ch === "'") state.inSingle = false;
      i++;
      continue;
    }
    if (state.inAnsiSingle || state.inDouble) {
      const closing = state.inAnsiSingle ? "'" : '"';
      if (ch === '\\' && i + 1 < line.length) {
        sLine += ch + line[i + 1]!;
        uLine += '  ';
        i += 2;
        continue;
      }
      sLine += ch;
      uLine += ' ';
      if (ch === closing) {
        if (state.inAnsiSingle) state.inAnsiSingle = false;
        else state.inDouble = false;
      }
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
      state.inAnsiSingle = true;
      sLine += "$'";
      uLine += '  ';
      i += 2;
      continue;
    }
    if (ch === '$' && line[i + 1] === '[') {
      state.bracketArithDepth++;
      sLine += '$[';
      uLine += '$[';
      i += 2;
      continue;
    }
    if (ch === ']' && state.bracketArithDepth > 0) {
      state.bracketArithDepth--;
      sLine += ']';
      uLine += ']';
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      if (ch === "'") state.inSingle = true;
      else state.inDouble = true;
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
      state.arithDepth++;
      sLine += '((';
      uLine += '((';
      i += 2;
      continue;
    }
    if (ch === ')' && line[i + 1] === ')' && state.arithDepth > 0) {
      state.arithDepth--;
      sLine += '))';
      uLine += '))';
      i += 2;
      continue;
    }
    if (ch === '<' && line[i + 1] === '<' && line[i + 2] === '<') {
      sLine += '<<<';
      uLine += '<<<';
      i += 3;
      continue;
    }
    if (state.arithDepth === 0 && state.bracketArithDepth === 0 && ch === '<' && line[i + 1] === '<') {
      const isLetArith = /(?:^|[;&|({])\s*let\s+[^;&|({]*$/.test(uLine);
      if (isLetArith) {
        sLine += '<<';
        uLine += '<<';
        i += 2;
        continue;
      }
      const probe = parseHeredocOperator(line, i, false);
      if (probe) {
        probe.heredoc.executable = isExecutableHeredocCommand(uLine, line.slice(probe.nextPos));
        pendingHeredocs.push(probe.heredoc);
        const span = ' '.repeat(probe.nextPos - i);
        sLine += span;
        uLine += span;
        i = probe.nextPos;
        continue;
      }
    }
    sLine += ch;
    uLine += ch;
    i++;
  }
  return { sLine, uLine };
}

function sanitizeShellForCommandScan(script: string, depth = 0): { stripped: string; unquoted: string } {
  const lines = script.split(/\r?\n/);
  const strippedLines: string[] = [];
  const unquotedLines: string[] = [];
  const pendingHeredocs: PendingHeredoc[] = [];
  const state: ShellScanState = {
    inSingle: false,
    inAnsiSingle: false,
    inDouble: false,
    arithDepth: 0,
    bracketArithDepth: 0,
  };

  for (const line of lines) {
    if (pendingHeredocs.length > 0) {
      const cur = pendingHeredocs[0]!;
      const candidate = cur.stripTabs ? line.replace(/^\t+/, '') : line;
      if (candidate === cur.delimiter) {
        pendingHeredocs.shift();
        if (cur.executable) {
          flushExecutableHeredoc(cur.bodyLines, strippedLines, unquotedLines, depth);
        }
        const masked = ' '.repeat(line.length);
        strippedLines.push(masked);
        unquotedLines.push(masked);
        continue;
      }
      if (cur.executable) {
        cur.bodyLines.push(line);
      } else if (!cur.quotedDelimiter && (line.includes('$(') || line.includes('`'))) {
        const extracted = extractExpandingHeredocCmds(line);
        strippedLines.push(extracted);
        unquotedLines.push(extracted);
      } else {
        const masked = ' '.repeat(line.length);
        strippedLines.push(masked);
        unquotedLines.push(masked);
      }
      continue;
    }
    const { sLine, uLine } = scanShellLine(line, state, pendingHeredocs);
    strippedLines.push(sLine);
    unquotedLines.push(uLine);
  }

  for (const unclosed of pendingHeredocs) {
    if (unclosed.executable) {
      flushExecutableHeredoc(unclosed.bodyLines, strippedLines, unquotedLines, depth);
    }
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
const CMD_PREFIX = '(?:(?:exec(?:\\s+-a\\s+[^\\s-]\\S*|\\s+-[cl])*|command(?:\\s+-p)*|nohup|time|sudo(?:\\s+-[A-Za-z]+)*|env)\\s+|timeout(?:\\s+-[ks]\\s+[^\\s-]\\S*|\\s+-[ks][A-Za-z0-9=-]+|\\s+--[A-Za-z][A-Za-z0-9=-]*|\\s+-[A-Za-jl-rt-z][A-Za-z0-9=-]*)*\\s+(?:\\$\\{\\{[^}]+\\}\\}|[^\\s-]\\S*)\\s+|[A-Za-z_][A-Za-z0-9_]*=\\S+\\s+)*';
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
      if (paidBigLabels.length > 0) {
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
        continue;
      }

      // Standard PR-gating runner extension: wall-clock sleeps/polls still add directly to PR wait time.
      if (!job.runsOn.unresolved && isPrGatingJob(wf, job)) {
        for (const step of job.steps) {
          const reason = detectSoakInStep(step, ctx.thresholds.soak_seconds_min);
          if (!reason) continue;
          findings.push({
            id: 'CI-04',
            fingerprint: `CI-04:${wf.file}:jobs.${job.id}:${step.stableId}:pr-wait`,
            severity: 'medium',
            status: 'open',
            category: 'pr-latency',
            title: `Wall-clock sleep/poll on PR-gating runner in job "${job.id}"`,
            file: wf.file,
            key_path: `jobs.${job.id}.steps[${step.index}].run`,
            line: step.line ?? job.line,
            evidence: `PR-gating runner(s) [${job.runsOn.labels.join(', ') || job.runsOn.raw}] execute ${reason}, delaying PR feedback.`,
            recommendation: 'Replace fixed sleeps/polls on PR checks with readiness probes, shorter bounded retries, or an asynchronous post-merge job.',
          });
        }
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
