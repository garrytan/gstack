import { bucketClass, parseChecks, runCiGate, type CiGateResult, type GhRunner } from '../ci-gate';
import { headCheckRows } from '../ci-head-checks';
import { isNotReviewed } from '../not-reviewed';
import type { ShipReceipt } from '../headless-artifacts';
import type { ShipPolicy } from '../ship-policy';
import { reviewPolicy } from '../ship-policy-review';

export type GateCheckRow = { name: string; bucket: string; link: string };
export type AuditedGateResult = CiGateResult & { headGreen?: boolean; rawChecks?: GateCheckRow[] };

export async function runGateWithAudit(
  repo: string,
  pr: string,
  expectHead: string,
  guarded: GhRunner,
): Promise<AuditedGateResult> {
  const restCache = new Map<string, ReturnType<GhRunner>>();
  const rawCheckOutputs: ReturnType<GhRunner>[] = [];
  const tap: GhRunner = args => {
    const res = guarded(args);
    if (args[0] === 'pr' && args[1] === 'checks') rawCheckOutputs.push(res);
    else if (args[0] === 'api' && args[1] !== 'graphql') restCache.set(args.join('\0'), res);
    return res;
  };
  const gate = await runCiGate({ repo, pr, expectHead, excludes: [], waitSeconds: 0, intervalSeconds: 0, registrationWaitSeconds: 0 }, tap);
  if (gate.verdict !== 'FAIL') return gate;
  const cached: GhRunner = args => restCache.get(args.join('\0')) ?? guarded(args);
  const head = headCheckRows(cached, repo, expectHead);
  const headGreen = !('error' in head) && head.rows.length > 0 && head.rows.every(r => bucketClass(r.bucket) === 'pass');
  const rawChecks: GateCheckRow[] = [];
  let rawOk = rawCheckOutputs.length > 0;
  for (const out of rawCheckOutputs) {
    const parsed = parseChecks(out);
    if (parsed.kind === 'rows') rawChecks.push(...parsed.rows);
    else if (parsed.kind !== 'none-required') rawOk = false;
  }
  return { ...gate, headGreen, rawChecks: rawOk ? rawChecks : undefined };
}

export class Failure extends Error {
  constructor(readonly code: string, message: string, readonly details: Record<string, unknown> = {}) {
    super(message);
  }
}
export function requireData(test: unknown, message = 'Incomplete provider response; refresh the inventory.'): asserts test {
  if (!test) throw new Failure('MQ_INCOMPLETE', message);
}
export type Authority = 'verified' | 'insufficient' | 'unknown';

export async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, signal: AbortSignal) => Promise<R>,
  parentSignal?: AbortSignal,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  const controller = new AbortController();
  const onParent = () => controller.abort();
  if (parentSignal?.aborted) controller.abort();
  else parentSignal?.addEventListener('abort', onParent, { once: true });
  let next = 0;
  let firstError: unknown;
  let failed = false;
  const worker = async () => {
    while (!controller.signal.aborted && next < items.length) {
      const idx = next++;
      try {
        out[idx] = await fn(items[idx]!, controller.signal);
      } catch (err) {
        if (!failed) { failed = true; firstError = err; controller.abort(); }
        break;
      }
    }
  };
  try {
    await Promise.allSettled(Array.from({ length: Math.min(limit, items.length) }, worker));
  } finally {
    parentSignal?.removeEventListener('abort', onParent);
  }
  if (failed) throw firstError;
  if (parentSignal?.aborted) throw new Failure('MQ_INCOMPLETE', 'Aborted concurrent provider request.');
  return out;
}

export async function runConcurrentPair<A, B>(
  fnA: (signal: AbortSignal) => Promise<A>,
  fnB: (signal: AbortSignal) => Promise<B>,
): Promise<[A, B]> {
  const ac = new AbortController();
  let firstError: unknown;
  let hasFirstError = false;
  const capture = (err: unknown) => {
    if (!hasFirstError) { hasFirstError = true; firstError = err; }
    ac.abort();
    throw err;
  };
  const [a, b] = await Promise.allSettled([
    Promise.resolve().then(() => fnA(ac.signal)).catch(capture),
    Promise.resolve().then(() => fnB(ac.signal)).catch(capture),
  ]);
  if (hasFirstError) throw firstError;
  if (a.status === 'rejected') throw a.reason;
  if (b.status === 'rejected') throw b.reason;
  return [a.value, b.value];
}

export function isRateLimitedBody(stdout: string): boolean {
  let parsed: { data?: unknown; errors?: { type?: string; message?: string }[]; message?: string } | null = null;
  try { parsed = JSON.parse(stdout); } catch { return false; }
  if (Array.isArray(parsed?.errors)) {
    return parsed.errors.some(e => e?.type === 'RATE_LIMITED' || /\brate limit\b/i.test(String(e?.message ?? '')));
  }
  return !parsed?.data && typeof parsed?.message === 'string' && /\brate limit\b/i.test(parsed.message);
}
export const isRateLimitFailure = (stderr: string, stdout: string) =>
  /\b(?:HTTP 429|RATE_LIMITED|rate limit)\b/i.test(stderr) || isRateLimitedBody(stdout);
export const isQueryComplexityFailure = (stderr: string, stdout = '') =>
  /RESOURCE_LIMITS_EXCEEDED|Resource limits for this query exceeded|something went wrong while executing your query|\bHTTP (?:502|504)\b/i.test(`${stderr}\n${stdout}`);
export const isAuthFailure = (stderr: string) =>
  /\bHTTP 401\b|\b(?:gh auth login|not logged into|bad credentials|requires authentication)\b/i.test(stderr);

export function isAllFalseRestPermissions(perms: Record<string, unknown> | null | undefined): boolean {
  if (!perms || typeof perms !== 'object') return false;
  const keys = ['admin', 'maintain', 'push', 'triage', 'pull'];
  return keys.some(k => typeof perms[k] === 'boolean') && keys.every(k => perms[k] !== true);
}

export function classifyRestPermissions(
  perms: Record<string, unknown> | null | undefined,
  allowAppSentinel = false,
): { permission: string; authority: Authority } | null {
  if (!perms || typeof perms !== 'object') return null;
  if (perms.admin === true) return { permission: 'ADMIN', authority: 'verified' };
  if (perms.maintain === true) return { permission: 'MAINTAIN', authority: 'verified' };
  if (perms.push === true) return { permission: 'WRITE', authority: 'verified' };
  if (perms.triage === true) return { permission: 'TRIAGE', authority: 'insufficient' };
  if (perms.pull === true) return { permission: 'READ', authority: 'insufficient' };
  if (!allowAppSentinel && isAllFalseRestPermissions(perms)) {
    return { permission: 'NONE', authority: 'insufficient' };
  }
  return null;
}

export function classifyCollaboratorPermission(
  collab: Record<string, any> | null | undefined,
  expectedLogin: string,
): { permission: string; authority: Authority } | null {
  if (!collab || typeof collab !== 'object') return null;
  if (collab.user?.login && String(collab.user.login).toLowerCase() !== expectedLogin.toLowerCase()) return null;
  const raw = typeof collab.permission === 'string' ? collab.permission.toLowerCase() : '';
  const role = typeof collab.role_name === 'string' ? collab.role_name.toLowerCase() : '';
  if (raw === 'admin') return { permission: 'ADMIN', authority: 'verified' };
  if (raw === 'maintain' || (raw === 'write' && role === 'maintain')) return { permission: 'MAINTAIN', authority: 'verified' };
  if (raw === 'write') return { permission: 'WRITE', authority: 'verified' };
  if (raw === 'triage') return { permission: 'TRIAGE', authority: 'insufficient' };
  if (raw === 'read') return { permission: 'READ', authority: 'insufficient' };
  if (raw === 'none') return { permission: 'NONE', authority: 'insufficient' };
  return null;
}

const TARGETED_FAIL_CLOSED_ERRORS = new Set([
  'error:scope_error',
  'error:numstat_failed',
  'error:consumer_scan_failed',
  'error:gate_scan_unavailable',
]);
const RISK_REASON_RE = /^risk:(money|auth|secret)(?:\b|$)/;

export function verifyUnfetchedReceiptDepth(
  receipt: ShipReceipt,
  rowHead: string,
  policy: ShipPolicy | null | undefined,
): string[] {
  const problems: string[] = [];
  if (isNotReviewed(receipt)) return problems;
  if (receipt.gstack_version && !receipt.review_depth) {
    problems.push('Run /gstack-ship: receipt records gstack_version without review_depth');
  }
  const rd = receipt.review_depth;
  if (!rd) return problems;
  if (!['light', 'standard', 'full', 'platform'].includes(rd.depth)) {
    problems.push('Run /gstack-ship: receipt has invalid review_depth');
  }
  const scanHead = typeof rd.gate_scan?.head === 'string' ? rd.gate_scan.head.toLowerCase() : '';
  if (!/^[0-9a-f]{40,64}$/.test(scanHead) || scanHead !== rowHead.toLowerCase()) {
    problems.push('Run /gstack-ship: gate scan head does not match PR head');
  }
  if (rd.gate_scan?.tagged === null) {
    problems.push('Run /gstack-ship: receipt gate scan is unavailable');
  } else if (typeof rd.gate_scan?.tagged !== 'number' || !Number.isInteger(rd.gate_scan.tagged) || rd.gate_scan.tagged < 0) {
    problems.push('Run /gstack-ship: receipt gate scan count is invalid');
  }
  const reasons = Array.isArray(rd.reasons) ? rd.reasons.map(String) : [];
  const hasDepthError = reasons.some(r => r.startsWith('error:'));
  const hasTargetedError = reasons.some(r => TARGETED_FAIL_CLOSED_ERRORS.has(r));
  const riskList = Array.isArray(rd.risk) ? rd.risk.map(String) : [];
  const hasRisk = riskList.length > 0 || reasons.some(r => r.startsWith('risk:'));
  const gateTagged = typeof rd.gate_scan?.tagged === 'number' && Number.isInteger(rd.gate_scan.tagged) && rd.gate_scan.tagged > 0 ? rd.gate_scan.tagged : 0;
  const requiresFull = rd.class === 'gate' || hasRisk || gateTagged > 0 || hasDepthError;
  if (requiresFull && rd.depth !== 'full') {
    problems.push('Run /gstack-ship: receipt review_depth is below required full depth');
  }
  if (rd.depth === 'platform') {
    const pol = reviewPolicy(policy);
    const pr = rd.platform_review;
    const fits = (rd.class === 'docs' || rd.class === 'tests') && rd.runtime_lines === 0 && !requiresFull;
    if (pol.platform !== 'on' || !fits || !pr || !pr.id || pr.head?.toLowerCase() !== rowHead.toLowerCase()) {
      problems.push('Run /gstack-ship: platform review depth is invalid for this head or base policy');
    }
  }
  const rt = receipt.review_targeted;
  const impliedTargeted = new Set<string>();
  if (hasTargetedError) {
    for (const cls of ['money', 'gate', 'auth', 'secret']) impliedTargeted.add(cls);
  }
  if (gateTagged > 0) impliedTargeted.add('gate');
  const detectedField = (rd as { detected?: unknown }).detected;
  if (Array.isArray(detectedField)) {
    for (const r of detectedField) {
      const s = String(r);
      if (s === 'money' || s === 'auth' || s === 'secret') impliedTargeted.add(s);
    }
  } else {
    for (const r of riskList) {
      if (r === 'money' || r === 'auth' || r === 'secret') impliedTargeted.add(r);
    }
    for (const reason of reasons) {
      const m = RISK_REASON_RE.exec(reason);
      if (m) impliedTargeted.add(m[1]!);
    }
  }
  if (rt && rt.status !== 'done') {
    problems.push('Run /gstack-ship: targeted review in receipt is not done');
  } else if (impliedTargeted.size > 0) {
    const covered = new Set(rt?.status === 'done' ? rt.classes : []);
    for (const cls of impliedTargeted) {
      if (!covered.has(cls as any)) {
        problems.push(`Run /gstack-ship: receipt omits required targeted review class ${cls}`);
        break;
      }
    }
  }
  return problems;
}

export function graphArgs(query: string, variables: Record<string, unknown>) {
  return ['graphql', '-f', `query=${query}`, ...Object.entries(variables).flatMap(([k, v]) =>
    [typeof v === 'string' ? '-f' : '-F', `${k}=${v}`])];
}
