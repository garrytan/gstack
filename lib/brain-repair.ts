/**
 * Safe self-repair of a brain round trip (#5671): observe, repair, measure again.
 *
 * Only `wrong_source` is repaired: the page exists in gbrain, but not in the
 * gstack memory source. The repair copies it there, whole and unchanged:
 *
 * 1. Read it with `gbrain get <slug> --source <src> --include-content --json`
 *    from every source that holds it. Refuse when the content is missing or
 *    not whole, or when two sources hold different pages (no guessing).
 * 2. Write a content-free egress receipt (the gbrain DB may be remote), then
 *    `gbrain put <slug> --source <mem>` with the page on stdin. No
 *    --expected-revision, so gbrain only creates: an existing page in the
 *    memory source is never overwritten.
 * 3. Read the copy back from the memory source and compare it with the
 *    original.
 * 4. Run the full round trip again: the final class comes from the same
 *    measure as the diagnosis, never from trust in the put.
 *
 * Nothing is deleted, forced or re-pinned, and the original stays where it
 * is. Every other class is left alone with the reason (NOT_AUTO_REPAIRED).
 */

import { sha256Hex, writeReceipt } from './egress-receipt';
import { failure, roundTrip, spawnGbrainExec, DEFAULT_TIMEOUT_MS, type RoundTripOptions } from './brain-roundtrip';
import type { RoundTripClass, RoundTripVerdict } from './brain-routes';

export type RepairAction = 'none' | 'copied' | 'refused' | 'failed';

export interface RepairResult {
  action: RepairAction;
  /** The source the page was copied from (set when a copy was attempted). */
  from?: string;
  /** The memory source the page was copied to (set when a copy was attempted). */
  to?: string;
  reason: string;
}

export interface RepairOutcome {
  before: RoundTripVerdict;
  repair: RepairResult;
  after: RoundTripVerdict;
}

export type ReceiptWriter = (receipt: Parameters<typeof writeReceipt>[0]) => unknown;

export interface RepairOptions extends RoundTripOptions {
  /** Egress receipt writer; writeReceipt by default. Throwing stops the copy. */
  receipt?: ReceiptWriter;
}

/** Why each class is never repaired automatically. */
export const NOT_AUTO_REPAIRED: Record<Exclude<RoundTripClass, 'found' | 'wrong_source'>, string> = {
  scope_too_narrow: 'the page is already in the memory source; copying it into the pinned code source would put memory into the repo',
  not_stored: 'no stored copy to repair from; save the page again',
  no_memory_source: 'there is no gstack memory source to copy into',
  gbrain_unavailable: 'gbrain did not answer',
};

interface WholePage { content: string; body: string }

/** chars is gbrain's count; accept UTF-16 units, code points or bytes. */
function isWhole(content: string, chars: unknown): boolean {
  if (typeof chars !== 'number') return true;
  return chars === content.length || chars === [...content].length || chars === Buffer.byteLength(content);
}

function readWhole(
  slug: string, source: string, run: (args: string[], input?: string) => ReturnType<typeof spawnGbrainExec>, timeoutMs: number,
): { ok: true; page: WholePage } | { ok: false; reason: string } {
  const r = run(['get', slug, '--source', source, '--include-content', '--json']);
  if (r.error || r.status !== 0) return { ok: false, reason: failure(`gbrain get --source ${source}`, r, timeoutMs) };
  let parsed: { content?: unknown; compiled_truth?: unknown; chars?: unknown };
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    return { ok: false, reason: `gbrain returned no readable page content from ${source}` };
  }
  if (!parsed || typeof parsed.content !== 'string' || parsed.content === '') {
    return { ok: false, reason: `gbrain returned no readable page content from ${source}` };
  }
  if (!isWhole(parsed.content, parsed.chars)) {
    return { ok: false, reason: `the page read from ${source} is not whole (${parsed.content.length} of ${parsed.chars} characters)` };
  }
  const body = typeof parsed.compiled_truth === 'string' ? parsed.compiled_truth : parsed.content;
  return { ok: true, page: { content: parsed.content, body } };
}

export function repairRoundTrip(opts: RepairOptions): RepairOutcome {
  const before = roundTrip(opts);
  if (before.class === 'found') return { before, repair: { action: 'none', reason: 'Nothing to repair.' }, after: before };
  if (before.class !== 'wrong_source') {
    return { before, repair: { action: 'none', reason: NOT_AUTO_REPAIRED[before.class] }, after: before };
  }

  const exec = opts.exec ?? spawnGbrainExec;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  // No cwd: gbrain's own config dir, so no repo pin can redirect a read or the write.
  const run = (args: string[], input?: string) => exec(args, { env: opts.env, timeoutMs, input });
  const slug = before.slug;
  const to = before.memorySource!;
  const from = before.foundIn[0]!;
  const stop = (action: RepairAction, reason: string): RepairOutcome =>
    ({ before, repair: { action, from, to, reason }, after: action === 'failed' ? roundTrip(opts) : before });

  const copies: { source: string; page: WholePage }[] = [];
  for (const source of before.foundIn) {
    const got = readWhole(slug, source, run, timeoutMs);
    if (!got.ok) return stop('refused', got.reason);
    copies.push({ source, page: got.page });
  }
  const original = copies[0]!.page;
  const differing = copies.find(c => c.page.body !== original.body);
  if (differing) return stop('refused', `the page differs between ${from} and ${differing.source}; copy the right one by hand`);

  try {
    (opts.receipt ?? writeReceipt)({
      env: opts.env,
      sink: 'gbrain',
      host: 'gbrain-db (user-configured DATABASE_URL)',
      payloadClass: `brain-page-repair copy ${from} -> ${to} (sent by gbrain subprocess)`,
      bytes: Buffer.byteLength(original.content),
      sha256: sha256Hex(original.content),
      consent: `gstack-brain-roundtrip --repair; the page is already stored in this gbrain (source ${from})`,
    });
  } catch (err) {
    return stop('refused', `egress receipt failed: ${(err as Error).message}`);
  }

  const put = run(['put', slug, '--source', to], original.content);
  if (put.error || put.status !== 0) return stop('failed', failure(`gbrain put --source ${to}`, put, timeoutMs));

  const copy = readWhole(slug, to, run, timeoutMs);
  if (!copy.ok) return stop('failed', copy.reason);
  if (copy.page.body !== original.body) return stop('failed', `the copy in ${to} does not match the page in ${from}`);

  return { before, repair: { action: 'copied', from, to, reason: `copied ${slug} from ${from} to ${to}` }, after: roundTrip(opts) };
}
