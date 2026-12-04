import type { CheckSummary, Finding } from '../types';
import type { StaticCheckContext } from './ci01-premium-labels';

const ACTIONS_COLLECTION_API_RE = /actions\/(?:workflows\/[^'"\s/]+\/runs|runs\/[^'"\s/]+\/(?:jobs|artifacts)|runs(?:[?'"\s]|$)|workflows(?:[?'"\s]|$)|caches(?:[?'"\s]|$)|artifacts(?:[?'"\s]|$))/i;
const ACTIONS_API_RE = /actions\/(?:workflows\/[^'"\s/]+\/runs|runs(?:\/[^'"\s/]+)*\/(?:jobs|artifacts)|runs(?:[?'"\s]|$)|workflows(?:[?'"\s]|$)|caches?(?:[?'"\s]|$)|artifacts(?:[?'"\s]|$))|settings\/billing/i;
const COST_SCRIPT_RE = /(?:billing|invoice|rate_per_min|minutes_usd|usd_total|total_usd|\bcost\b|\bspend\b)/i;
const API_CALL_RE = /\b(?:fetch\s*\(|gh\s+api\b|curl\b|getJson\s*\(|spawnSync\s*\(|execFileSync\s*\()/;
const TRUNCATION_HONESTY_RE = /\b(?:truncated|isTruncated|CI_AUDIT_TRUNCATED|pageCapReached|incomplete|throw\s+new\s+Error\([^)]*truncat)/i;

function findEnclosingSymbol(lines: string[], targetIdx: number): string {
  for (let i = targetIdx; i >= Math.max(0, targetIdx - 40); i--) {
    const line = lines[i]!;
    const tsFn = line.match(/(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/);
    if (tsFn) return tsFn[1]!;
    const arrowFn = line.match(/(?:export\s+)?(?:const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s*)?\(/);
    if (arrowFn) return arrowFn[1]!;
    const pyFn = line.match(/^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
    if (pyFn) return pyFn[1]!;
    const shFn = line.match(/^\s*(?:function\s+)?([A-Za-z_][A-Za-z0-9_-]*)\s*\(\)\s*\{/);
    if (shFn) return shFn[1]!;
  }
  return 'file-scope';
}

function sliceFunctionBody(lines: string[], startIdx: number): string {
  const start = Math.max(0, startIdx - 5);
  const end = Math.min(lines.length, startIdx + 35);
  return lines.slice(start, end).join('\n');
}

function nextOccurrenceFingerprint(counts: Map<string, number>, baseFp: string): string {
  const n = (counts.get(baseFp) ?? 0) + 1;
  counts.set(baseFp, n);
  return n === 1 ? baseFp : `${baseFp}#${n}`;
}

function scanUnpaginatedLoops(relPath: string, content: string): Finding[] {
  if (!ACTIONS_API_RE.test(content)) return [];
  const findings: Finding[] = [];
  const fpCounts = new Map<string, number>();
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const isPageCapLoop = /\bfor\s*\([^;]*;[^;]*page\s*<=?\s*[^;]+;/.test(line)
      || /\bwhile\s*\([^)]*page\s*<=?\s*\d+/.test(line);

    if (isPageCapLoop) {
      const windowText = sliceFunctionBody(lines, i);
      if (!ACTIONS_API_RE.test(windowText)) continue;
      if (TRUNCATION_HONESTY_RE.test(windowText)) continue;
      const symbol = findEnclosingSymbol(lines, i);
      const fp = nextOccurrenceFingerprint(fpCounts, `CI-08:${relPath}:unpaginated-loop:${symbol}`);
      findings.push({
        id: 'CI-08',
        fingerprint: fp,
        severity: 'high',
        status: 'open',
        category: 'script-honesty',
        title: `Silent page-cap loop on Actions/billing API in ${symbol} (${relPath})`,
        file: relPath,
        key_path: `symbol:${symbol}`,
        line: i + 1,
        evidence: `Loop "${line.trim()}" caps pagination without surfacing a truncated/incomplete flag or throwing when the cap is reached.`,
        recommendation: 'Return explicit truncation metadata (for example truncated: true) or bisect time windows so callers never report partial counts as complete.',
      });
      continue;
    }

    const isMutationGh = /(?:^|\s)(?:-X|--method)\s+['"]?(?:POST|PUT|PATCH|DELETE)\b/i.test(line);
    const hasExplicitPageParam = /(?:[?&]|(?:-f|-F|--field|--raw-field)\s+['"]?)page=/i.test(line);
    const isUnpaginatedGh = /\bgh\s+api\b/.test(line)
      && !isMutationGh
      && ACTIONS_COLLECTION_API_RE.test(line)
      && !/--paginate\b/.test(line)
      && !hasExplicitPageParam
      && !/per_page=1(?:\D|$)/.test(line);
    if (isUnpaginatedGh) {
      const windowText = sliceFunctionBody(lines, i);
      if (TRUNCATION_HONESTY_RE.test(windowText)) continue;
      const symbol = findEnclosingSymbol(lines, i);
      const fp = nextOccurrenceFingerprint(fpCounts, `CI-08:${relPath}:unpaginated-gh:${symbol}`);
      findings.push({
        id: 'CI-08',
        fingerprint: fp,
        severity: 'high',
        status: 'open',
        category: 'script-honesty',
        title: `Unpaginated gh api Actions/billing call in ${symbol} (${relPath})`,
        file: relPath,
        key_path: `symbol:${symbol}`,
        line: i + 1,
        evidence: `Command "${line.trim().slice(0, 120)}" queries GitHub Actions/billing without --paginate or explicit pagination.`,
        recommendation: 'Paginate explicitly and detect when results hit GitHub API caps instead of silently truncating.',
      });
    }
  }

  return findings;
}

function scanSilentZeroFallbacks(relPath: string, content: string): Finding[] {
  if ((!COST_SCRIPT_RE.test(content) && !COST_SCRIPT_RE.test(relPath)) || !API_CALL_RE.test(content)) return [];
  const findings: Finding[] = [];
  const fpCounts = new Map<string, number>();
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const block = lines.slice(i, Math.min(lines.length, i + 5)).join(' ');
    const isJsSilentZero = /\bcatch\b/.test(line) && /\bcatch\s*(?:\([^)]*\))?\s*\{\s*return\s+(?:0(?:\.0+)?|['"]\$?0(?:\.00)?['"]|\[\]|\{\s*(?:total|cost|spend|usd)[^}]*:\s*0(?:\.0+)?[^}]*\})\s*;?\s*\}/.test(block);
    const isShSilentZero = /\b(?:gh\s+api|curl)\b[^\n]*2>\/dev\/null[^\n]*\|\|\s*(?:echo\s+['"]?\$?0(?:\.00)?['"]?|true\b)/.test(line);

    if (!isJsSilentZero && !isShSilentZero) continue;
    if (isJsSilentZero) {
      let tryStart = -1;
      for (let j = i; j >= Math.max(0, i - 18); j--) {
        if (/\btry\s*\{/.test(lines[j]!)) {
          tryStart = j;
          break;
        }
      }
      if (tryStart < 0) continue;
      const tryBody = lines.slice(tryStart, i + 1).join('\n');
      if (!API_CALL_RE.test(tryBody)) continue;
    }
    if (/\b(?:warn|stderr|console\.error|incomplete|failed|errorCount|errors\.push)\b/i.test(block)) continue;

    const symbol = findEnclosingSymbol(lines, i);
    const fp = nextOccurrenceFingerprint(fpCounts, `CI-08:${relPath}:silent-zero-fallback:${symbol}`);
    findings.push({
      id: 'CI-08',
      fingerprint: fp,
      severity: 'high',
      status: 'open',
      category: 'script-honesty',
      title: `Silent $0.00 / empty error swallowing in cost script ${symbol} (${relPath})`,
      file: relPath,
      key_path: `symbol:${symbol}`,
      line: i + 1,
      evidence: `Error handler swallows API failure and falls back to zero/empty without logging or marking coverage incomplete.`,
      recommendation: 'Fail loudly or mark the report incomplete with an explicit error count instead of silently reporting $0.00.',
    });
  }

  return findings;
}

/** CI-08 (static): repo CI/billing script audit for silent pagination caps and $0.00 error swallowing (excludes test/**). */
export function runCi08Static(ctx: StaticCheckContext): { summary: CheckSummary; findings: Finding[] } {
  const findings: Finding[] = [];
  let scannedCandidates = 0;

  for (const script of ctx.scriptFiles) {
    if (ACTIONS_API_RE.test(script.content) || (COST_SCRIPT_RE.test(script.content) && API_CALL_RE.test(script.content))) {
      scannedCandidates++;
    }
    findings.push(...scanUnpaginatedLoops(script.relPath, script.content));
    findings.push(...scanSilentZeroFallbacks(script.relPath, script.content));
  }

  return {
    summary: {
      id: 'CI-08',
      status: scannedCandidates === 0 ? 'not_applicable' : findings.length > 0 ? 'findings' : 'pass',
      findings_count: findings.length,
      note: scannedCandidates === 0 ? 'No repository CI history or billing scripts found outside tests.' : undefined,
    },
    findings,
  };
}
