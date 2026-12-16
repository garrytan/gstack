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

export function classifyRestPermissions(perms: Record<string, unknown> | null | undefined): { permission: string; authority: Authority } | null {
  if (!perms || typeof perms !== 'object') return null;
  if (perms.admin === true) return { permission: 'ADMIN', authority: 'verified' };
  if (perms.maintain === true) return { permission: 'MAINTAIN', authority: 'verified' };
  if (perms.push === true) return { permission: 'WRITE', authority: 'verified' };
  if (perms.triage === true) return { permission: 'TRIAGE', authority: 'insufficient' };
  if (perms.pull === true) return { permission: 'READ', authority: 'insufficient' };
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

export function graphArgs(query: string, variables: Record<string, unknown>) {
  return ['graphql', '-f', `query=${query}`, ...Object.entries(variables).flatMap(([k, v]) =>
    [typeof v === 'string' ? '-f' : '-F', `${k}=${v}`])];
}
