/**
 * The receipts an older /ship wrote into pull request descriptions: gstack writes no new ones, `gstack-post` keeps the ones a body
 * holds, and a stop in their runs block still holds a pull request (lib/old-holds.ts).
 */
import { INTERNAL_ID } from './actors';
import { agentNotesOrBody, splitAgentNotes, withAgentNotes } from './agent-notes';
import { ARTIFACT_SCHEMAS, checkSchema, type ShipReceipt, type ValidationError } from './headless-artifacts';
import { isLabOriginatedRecord } from './lab-provenance';
import { type RunManifest } from './run-manifest';

export const RECEIPT_FENCE = 'gstack-ship-receipt';

/**
 * A /ship run id as receipts store and compare it: the run dir's name (GST-1955). Runs that passed `--run` the run dir's path put
 * `/home/<user>/.capy/work/ship-<n>` in 20 of 60 merged public receipts, so write keeps the name, and every comparison reads both
 * sides through runId, so an older entry that holds the path still names the same run.
 */
const runId = (run: string) => run.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1)!;

const sameRun = (a: unknown, b: unknown) => typeof a === 'string' && typeof b === 'string' && runId(a) === runId(b);

/** A home directory at the start of a path or after a separator: `/home/<u>/`, `/Users/<u>/`, `/root/` or `C:\\Users\\`. */
const HOME_PATH = /(?<![\w.~-])(?:\/(?:home|Users)\/[^\s/\\"']+\/|\/root\/|[A-Za-z]:[\\/]Users[\\/])/i;

/**
 * The receipt fields whose value or key holds a home path or a Capy thread or message id (INTERNAL_ID), by field path and never by
 * value (a leaking key shows as `<key n>`). write and carry refuse a receipt that names any on a repository gh does not report private (GST-1955).
 */
export function publicReceiptLeaks(receipt: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown, at: string): void => {
    if (typeof v === 'string') for (const [re, what] of [[HOME_PATH, 'a home path'], [INTERNAL_ID, 'a Capy thread or message id']] as const) { if (re.test(v)) out.push(`${at} (${what})`); }
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${at}[${i}]`));
    else if (v && typeof v === 'object') Object.entries(v).forEach(([k, x], i) => {
      const leaky = HOME_PATH.test(k) || INTERNAL_ID.test(k), seg = leaky ? `<key ${i}>` : k, here = at ? `${at}.${seg}` : seg;
      if (leaky) out.push(`${here} (a home path or Capy id in a key)`);
      walk(x, here);
    });
  };
  walk(receipt, '');
  return out;
}

const KEY_ORDER: Array<keyof ShipReceipt | 'docs' | 'run_manifest'> = [
  'schema_version', 'review', 'undo', 'pr', 'head', 'version', 'base', 'gated_tree', 'predecessor', 'tree', 'gate_reuse', 'gate', 'ci', 'ci_carried', 'spend_usd', 'calls',
  'session_kind', 'artifacts_consumed', 'run', 'thread', 'policy', 'queue_mode', 'preregistration', 'history',
  'head_tree', 'product_patch_id', 'gstack_version', 'review_depth', 'reviews', 'pregate', 'requires_remote', 'issues', 'approval', 'docs', 'review_loop',
  'cleared_by_trailer', 'cleared_by_review', 'ruled_notes', 'gate_dispositions', 'mechanical', 'review_targeted', 'outside_voice', 'design', 'review_exclude', 'review_exclude_fallback', 'docs_audit_read', 'carry', 'base_red', 'flaky_exception', 'no_stop', 'run_manifest', 'tool_channel', 'lab_name', 'tool_sha',
];

/** Keys in the fixed order so identifiers lead; undefined values are dropped. */
function orderReceipt(input: Partial<ShipReceipt> & { docs?: unknown; run_manifest?: RunManifest }): ShipReceipt {
  const out: Record<string, unknown> = {};
  for (const key of KEY_ORDER) if ((input as Record<string, unknown>)[key] !== undefined) out[key] = (input as Record<string, unknown>)[key];
  for (const key of Object.keys(input)) if (!(key in out) && (input as any)[key] !== undefined) out[key] = (input as any)[key];
  return { schema_version: 1, ...out } as ShipReceipt;
}

export function validateReceipt(receipt: unknown): ValidationError[] {
  const errors: ValidationError[] = [];
  checkSchema(receipt, ARTIFACT_SCHEMAS['ship-receipt'], '', errors, 'ship-receipt');
  return errors;
}

export function renderReceiptBlock(receipt: ShipReceipt): string {
  return '```' + RECEIPT_FENCE + '\n' + JSON.stringify(receipt, null, 2) + '\n```\n';
}

const BLOCK_RE = /```gstack-ship-receipt[ \t]*\r?\n([\s\S]*?)\r?\n```/;

/** A legacy receipt that opens the body, with the runs block right after it, as /ship posted before the Agent notes section. */
const LEGACY_TOP_RE = /^\s*```gstack-ship-receipt[ \t]*\r?\n[\s\S]*?\r?\n```[ \t]*(?:\r?\n|$)(?:\s*```gstack-receipt-runs[ \t]*\r?\n[\s\S]*?\r?\n```[ \t]*(?:\r?\n|$))?/;

/**
 * Where the receipt and its runs are read: the Agent notes section when it holds a receipt, else a legacy receipt that
 * opens the body (a section added later without one never hides it), else the section; a body without a section
 * gives the whole body. A receipt fence quoted in the readable part never binds.
 */
function receiptSource(body: string): string {
  const notes = splitAgentNotes(body).notes;
  if (notes === null || BLOCK_RE.test(notes)) return agentNotesOrBody(body);
  return LEGACY_TOP_RE.exec(body)?.[0] ?? notes;
}

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** The receipt block a PR body carries (receiptSource), parsed; `found: false` when absent. */
export function extractReceipt(body: string): { found: boolean; receipt?: ShipReceipt; raw?: string; errors: ValidationError[] } {
  const source = receiptSource(body);
  const m = BLOCK_RE.exec(source);
  if (!m) return { found: false, errors: [] };
  try {
    const parsed = JSON.parse(m[1]!);
    const errors = validateReceipt(parsed);
    if (isObj(parsed?.review_loop)) parsed.review_loop.passes ??= 0;
    return { found: true, receipt: parsed, raw: m[1], errors };
  } catch (e: any) {
    return { found: true, raw: m[1], errors: [{ code: 'ARTIFACT_SCHEMA', path: 'ship-receipt', message: `block is not JSON: ${e.message}` }] };
  }
}

/**
 * Every /ship run's receipt (GSTA-258 L4, receipt attribution): when a write or carry replaces a different receipt, the old one's
 * identifiers and counters move to an append-only `gstack-receipt-runs` block (one JSON line per run, oldest first, the
 * newest RECEIPT_RUNS_KEPT kept) right after the current block, so a later replay sees each run's review loop, not only the last.
 */
export const RUNS_FENCE = 'gstack-receipt-runs';

const RECEIPT_RUNS_KEPT = 30;

export const RUNS_RE = /```gstack-receipt-runs[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*(?:\r?\n|$)/;

/**
 * carry_kind (GST-2673): `recheck` when the latest carry hop was a scoped re-check (old receipts only: a re-check no longer
 * carries), `carry` for any other hop. status: a /ship run that
 * started and wrote no receipt yet (`started`, its counters so far) or ended on an infrastructure failure (`voided`).
 */
type ReceiptRun = Pick<ShipReceipt, 'head' | 'version' | 'gstack_version' | 'run' | 'review_loop' | 'tool_channel' | 'lab_name' | 'tool_sha'> & { depth?: string; carried_from?: string; carry_kind?: 'carry' | 'recheck'; status?: 'started' | 'voided'; mark?: 'stop' | 'grant' | 'abandoned' | 'prior'; tree?: string; grant?: string; by?: string; reason?: string; explicit_human_stop?: true; at?: string; covered_runs?: string[] };

/** The runs block keeps the newest RECEIPT_RUNS_KEPT run entries and every stop, grant or abandoned marker (lib/pr-review-history.ts), in order. */
function keptRuns(runs: readonly ReceiptRun[]): ReceiptRun[] {
  const keep = new Set(runs.filter(r => !r.mark).slice(-RECEIPT_RUNS_KEPT));
  return runs.filter(r => r.mark || keep.has(r)).map(r => {
    const nextRun = typeof r.run === 'string' && r.run !== runId(r.run) ? runId(r.run) : r.run;
    const nextCov = Array.isArray(r.covered_runs) ? r.covered_runs.map(c => (typeof c === 'string' ? runId(c) : '')).filter(Boolean) : undefined;
    if (nextRun !== r.run || (nextCov && JSON.stringify(nextCov) !== JSON.stringify(r.covered_runs))) {
      return { ...r, ...(nextRun !== undefined ? { run: nextRun } : {}), ...(nextCov ? { covered_runs: nextCov } : {}) };
    }
    return r;
  });
}

export function receiptRuns(body: string): ReceiptRun[] {
  const m = RUNS_RE.exec(receiptSource(body));
  return m ? m[1]!.split('\n').flatMap(l => { try { const o = JSON.parse(l); return o && typeof o.head === 'string' ? [o as ReceiptRun] : []; } catch { return []; } }) : [];
}

function receiptRun(r: ShipReceipt): ReceiptRun {
  const { head, version, gstack_version, run, review_loop, tool_channel, lab_name, tool_sha } = r;
  const hop = r.carry ? r.carry.reason.split(' + ').pop()! : undefined;
  const carry_kind = hop === undefined ? undefined : hop.includes('scoped re-check by ') ? 'recheck' : 'carry';
  return JSON.parse(JSON.stringify({ head, version, gstack_version, run, review_loop, depth: r.review_depth?.depth, carried_from: r.carry?.from, carry_kind, tool_channel, lab_name, tool_sha }));
}

/** Every receipt and runs block with the blank lines after it. */
const STRIP_RE = /```gstack-(?:ship-receipt|receipt-runs)[ \t]*\r?\n[\s\S]*?\r?\n```[ \t]*(?:\r?\n|$)(?:[ \t]*\r?\n)*/g;

/** Whether a replacement receipt retries the same run at the same head (in-place update, not a new run). */
function sameRunRetry(prior: ShipReceipt, receipt: ShipReceipt): boolean {
  if (isLabOriginatedRecord(prior) !== isLabOriginatedRecord(receipt)) return false;
  if (JSON.stringify(orderReceipt(prior)) === JSON.stringify(orderReceipt(receipt))) return true;
  if (prior.head !== receipt.head || (prior.head_tree && receipt.head_tree && prior.head_tree !== receipt.head_tree)) return false;
  return !prior.carry && !receipt.carry && prior.run !== undefined && receipt.run !== undefined && sameRun(prior.run, receipt.run);
}

/**
 * The receipt and its runs block go at the end of the body's Agent notes section, which is created when the body has
 * none; the section's other content stays above them. The section's old receipt and runs blocks and a legacy block
 * that opens the body are removed, so one receipt remains; a fence quoted in the readable part stays, since it never
 * binds. A replaced receipt joins the runs block.
 * A legacy body (a receipt and no section, as /ship posted before the section existed) keeps its layout: the block is
 * replaced in place at the top, because its Plan and issue lines sit in the readable part and a new section holding
 * only the receipt would hide them from the readers that prefer the section (a carry on an open PR, GST-1825).
 */
export function placeReceipt(body: string, receipt: ShipReceipt): string {
  const ex = extractReceipt(body), prior = ex.receipt, receiptLab = isLabOriginatedRecord(receipt);
  const runs = receiptRuns(body).filter(r => {
    if (isLabOriginatedRecord(r) !== receiptLab) return true;
    if (r.status && !receipt.carry && receipt.run !== undefined && sameRun(r.run, receipt.run)) return false;
    return !(!r.mark && !r.status && !r.carry_kind && !r.carried_from && !receipt.carry && receipt.run !== undefined && r.head === receipt.head && sameRun(r.run, receipt.run));
  });
  if (prior && prior.schema_version !== 2 && typeof prior.head === 'string' && !sameRunRetry(prior, receipt)) runs.push(receiptRun(prior));
  const kept = keptRuns(runs);
  const block = renderReceiptBlock(receipt) + (kept.length ? '\n```' + RUNS_FENCE + '\n' + kept.map(r => JSON.stringify(r)).join('\n') + '\n```\n' : '');
  if (ex.found && splitAgentNotes(body).notes === null) {
    const rest = body.replace(BLOCK_RE, '').replace(RUNS_RE, '').replace(/^\s+/, '');
    return block + (rest ? '\n' + rest : '');
  }
  const rest = body.replace(LEGACY_TOP_RE, '');
  const notes = (splitAgentNotes(rest).notes ?? '').replace(STRIP_RE, '').trim();
  return withAgentNotes(rest.replace(/^\s+/, ''), (notes ? notes + '\n\n' : '') + block);
}
