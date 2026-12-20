/**
 * The real brain round trip: where does a saved page live, and can the next
 * session read it from here?
 *
 * 1. Locate: `gbrain get <slug> --source <id>` for each active source in
 *    `gbrain sources list --json`. These run from gbrain's own config
 *    directory (spawnGbrain's default cwd), so no repo pin can narrow them.
 * 2. Read back like the next session: `gbrain get <slug>` from the caller's
 *    directory, with no --source, so the repo's `.gbrain-source` pin applies
 *    exactly as it does for the real readers.
 * 3. Classify with classifyRoundTrip (lib/brain-routes.ts).
 *
 * roundTrip is read-only: only `sources list` and `get` are issued. No
 * network call of its own, no model call. Every gbrain call has a timeout.
 * The CLI below adds --repair (lib/brain-repair.ts) and --recheck
 * (lib/brain-health-log.ts).
 */

import { spawnSync } from 'child_process';
import { existsSync } from 'fs';
import { buildGbrainEnv, gbrainChildCwd, gbrainInvocation, spawnGbrain } from './gbrain-exec';
import { parseSourcesList } from './gbrain-sources';
import { classifyRoundTrip, validateSlug, type RoundTripVerdict } from './brain-routes';
import { repairRoundTrip, type ReceiptWriter, type RepairOutcome } from './brain-repair';
import { pendingRechecks, recordBrainHealth } from './brain-health-log';

export interface ExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export type GbrainExec = (
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number; input?: string },
) => ExecResult;

export const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * spawnGbrain behind the injectable seam. No cwd means gbrain's config dir.
 * With input (a page for `gbrain put`), the same invocation, env and cwd as
 * spawnGbrain, with the input on stdin.
 */
export const spawnGbrainExec: GbrainExec = (args, opts) => {
  if (opts.input === undefined) {
    const r = spawnGbrain(args, { cwd: opts.cwd, baseEnv: opts.env, timeout: opts.timeoutMs });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error };
  }
  const inv = gbrainInvocation(args);
  const r = spawnSync(inv.cmd, inv.argv, {
    input: opts.input,
    encoding: 'utf-8',
    timeout: opts.timeoutMs,
    cwd: gbrainChildCwd(opts.cwd, opts.env),
    env: buildGbrainEnv({ baseEnv: opts.env }),
    shell: inv.shell,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error };
};

export interface RoundTripOptions {
  slug: string;
  /** The directory the next session reads from (the repo root, usually). */
  cwd: string;
  /** The registered gstack memory source id, or null when none is registered. */
  memorySource: string | null;
  env?: NodeJS.ProcessEnv;
  exec?: GbrainExec;
  timeoutMs?: number;
}

const firstLine = (text: string): string =>
  (text.split(/\r?\n/).find(line => line.trim() !== '') ?? '').trim().replace(/[.,;:]+$/, '');

type Lookup = { ok: true; present: boolean } | { ok: false; reason: string };

export function failure(what: string, r: ExecResult, timeoutMs: number): string {
  const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ETIMEDOUT') return `${what} timed out after ${timeoutMs} ms`;
  const detail = r.error ? r.error.message : firstLine(r.stderr) || `exit ${r.status}`;
  return `${what} failed: ${detail}`;
}

/** A `get` answer: the page, a clean page_not_found, or a gbrain failure. */
function readGet(what: string, r: ExecResult, timeoutMs: number): Lookup {
  if (!r.error && r.status === 0) return { ok: true, present: true };
  if (!r.error && r.stderr.includes('[page_not_found]')) return { ok: true, present: false };
  return { ok: false, reason: failure(what, r, timeoutMs) };
}

function activeSourceIds(stdout: string): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  const shaped = Array.isArray(parsed)
    || (!!parsed && typeof parsed === 'object' && Array.isArray((parsed as { sources?: unknown }).sources));
  if (!shaped) return null;
  return parseSourcesList(parsed)
    .filter(row => !row.archived && typeof row.id === 'string' && row.id !== '')
    .map(row => row.id as string);
}

export function roundTrip(opts: RoundTripOptions): RoundTripVerdict {
  const slug = validateSlug(opts.slug);
  const exec = opts.exec ?? spawnGbrainExec;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const run = (args: string[], cwd?: string) => exec(args, { cwd, env: opts.env, timeoutMs });
  const unavailable = (reason: string) =>
    classifyRoundTrip({ slug, memorySource: opts.memorySource, foundIn: null, readerSees: false, unavailableReason: reason });

  const list = run(['sources', 'list', '--json']);
  if (list.error || list.status !== 0) return unavailable(failure('gbrain sources list', list, timeoutMs));
  const ids = activeSourceIds(list.stdout);
  if (!ids) return unavailable('gbrain sources list returned unreadable output');

  const memorySource = opts.memorySource && ids.includes(opts.memorySource) ? opts.memorySource : null;
  if (!memorySource) return classifyRoundTrip({ slug, memorySource: null, foundIn: [], readerSees: false });

  const foundIn: string[] = [];
  for (const id of ids) {
    const got = readGet(`gbrain get --source ${id}`, run(['get', slug, '--source', id]), timeoutMs);
    if (!got.ok) return unavailable(got.reason);
    if (got.present) foundIn.push(id);
  }

  const reader = readGet('gbrain get', run(['get', slug], opts.cwd), timeoutMs);
  if (!reader.ok) return unavailable(reader.reason);

  return classifyRoundTrip({ slug, memorySource, foundIn, readerSees: reader.present });
}

/** One line: the class, where the page lives, the memory source and the repair. */
export function formatVerdict(v: RoundTripVerdict): string {
  // Nothing was looked up, so the line must not claim where the page is.
  if (v.class === 'gbrain_unavailable') return `${v.class}: could not check ${v.slug}. ${v.repair}`;
  const where = v.foundIn.length ? v.foundIn.join(', ') : 'no source';
  return `${v.class}: ${v.slug} is in ${where} (memory source: ${v.memorySource ?? 'none'}). ${v.repair}`;
}

const USAGE = 'usage: gstack-brain-roundtrip (--slug <slug> | --recheck) [--repair] [--json]';

export interface CliDeps {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  exec?: GbrainExec;
  /** Resolves the registered gstack memory source id (null when none). */
  memorySource: () => string | null;
  timeoutMs?: number;
  /** Egress receipt writer for --repair; writeReceipt by default. */
  receipt?: ReceiptWriter;
  /** Clock for the brain health log. */
  now?: () => Date;
}

type CliResult = { code: number; stdout: string; stderr: string };

/** found and gbrain_unavailable pass: gstack works without gbrain. */
const passes = (v: RoundTripVerdict) => v.class === 'found' || v.class === 'gbrain_unavailable';

function describeRepair(o: RepairOutcome): string {
  const lines = [formatVerdict(o.before)];
  const { action, reason } = o.repair;
  if (action === 'copied') lines.push(`repaired: ${reason}`);
  else if (action === 'refused') lines.push(`repair refused: ${reason}`);
  else if (action === 'failed') lines.push(`repair failed: ${reason}`);
  else if (o.before.class !== 'found') lines.push(`not repaired automatically: ${reason}`);
  if (action === 'copied' || action === 'failed') lines.push(`now ${formatVerdict(o.after)}`);
  return lines.join('\n');
}

/**
 * The bin's behavior. One page (--slug) or every page the brain health log
 * saw failing (--recheck); --repair copies a wrong_source page into the
 * memory source and measures again. Each check appends to brain-health.jsonl;
 * a log that cannot be written only warns. Exit 0 when every final class is
 * found or gbrain is unavailable, 1 otherwise, 2 on bad arguments.
 */
export function runRoundTripCli(argv: string[], deps: CliDeps): CliResult {
  let slug: string | undefined;
  let json = false;
  let repair = false;
  let recheck = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--json') json = true;
    else if (arg === '--repair') repair = true;
    else if (arg === '--recheck') recheck = true;
    else if (arg === '--slug' && i + 1 < argv.length) slug = argv[++i];
    else if (arg === '--slug') slug = undefined;
    else return { code: 2, stdout: '', stderr: `unknown argument: ${arg}\n${USAGE}\n` };
  }
  if (recheck && slug !== undefined) {
    return { code: 2, stdout: '', stderr: `--slug and --recheck cannot be used together\n${USAGE}\n` };
  }
  if (!recheck && slug === undefined) return { code: 2, stdout: '', stderr: `${USAGE}\n` };
  if (slug !== undefined) {
    try {
      validateSlug(slug);
    } catch (err) {
      return { code: 2, stdout: '', stderr: `${(err as Error).message}\n` };
    }
  }

  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => new Date());
  const memorySource = deps.memorySource();
  const warnings: string[] = [];

  const checkOne = (page: string, cwd: string): { final: RoundTripVerdict; text: string; data: unknown } => {
    const opts = { slug: page, cwd, env: deps.env, exec: deps.exec, timeoutMs: deps.timeoutMs, memorySource };
    let outcome: RepairOutcome;
    let text: string;
    let data: unknown;
    if (repair) {
      outcome = repairRoundTrip({ ...opts, receipt: deps.receipt });
      text = describeRepair(outcome);
      data = outcome;
    } else {
      const v = roundTrip(opts);
      outcome = { before: v, repair: { action: 'none', reason: 'check only' }, after: v };
      text = formatVerdict(v);
      data = v;
    }
    try {
      recordBrainHealth({
        ts: now().toISOString(), slug: page, cwd, memorySource: outcome.after.memorySource,
        before: outcome.before.class, action: outcome.repair.action, reason: outcome.repair.reason,
        after: outcome.after.class, foundIn: outcome.after.foundIn,
      }, env);
    } catch (err) {
      warnings.push(`warning: brain health log not written: ${(err as Error).message}`);
    }
    return { final: outcome.after, text, data };
  };

  const stderr = () => warnings.map(w => `${w}\n`).join('');

  if (slug !== undefined) {
    const r = checkOne(slug, deps.cwd);
    return { code: passes(r.final) ? 0 : 1, stdout: `${json ? JSON.stringify(r.data) : r.text}\n`, stderr: stderr() };
  }

  const pending = pendingRechecks(env);
  if (pending.length === 0) {
    const msg = 'recheck: no failing pages in the brain health log';
    return { code: 0, stdout: `${json ? JSON.stringify({ results: [] }) : msg}\n`, stderr: stderr() };
  }
  const lines: string[] = [];
  const results: unknown[] = [];
  let checked = 0;
  let found = 0;
  let failing = 0;
  for (const p of pending) {
    if (!existsSync(p.cwd)) {
      lines.push(`recheck: skipped ${p.slug}: its directory no longer exists`);
      continue;
    }
    const r = checkOne(p.slug, p.cwd);
    checked++;
    if (r.final.class === 'found') found++;
    if (!passes(r.final)) failing++;
    lines.push(r.text);
    results.push(r.data);
  }
  lines.push(`recheck: ${checked} checked, ${found} found, ${failing} still failing`);
  const stdout = json ? JSON.stringify({ results, checked, found, failing }) : lines.join('\n');
  return { code: failing > 0 ? 1 : 0, stdout: `${stdout}\n`, stderr: stderr() };
}
