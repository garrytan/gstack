/**
 * review-critical-closure: which critical findings an earlier review left open still lack proof of a fix at the commit being shipped.
 *
 * Reads the branch's whole review log, so a new /ship run, a review that never mentions the finding, or an edit elsewhere proves
 * nothing. Proof is one of: a clean full review of exactly this commit that lists the finding verified_closed; a fix commit that
 * carries the finding's Review-Finding trailer or changed its own line, then read clean by a later full review
 * (docs/review-policy.md#what-closes-a-finding); or an owner ruling, which the caller checks.
 */
import * as fs from 'node:fs';
import type { Env } from './approval-record';
import { readVerifiedClosuresAt } from './branch-review-starts';
import { isAuthoritativeForChannel } from './lab-provenance';
import { findingBlocks, findingId, hydrateRowFindings } from './review-finding-state';
import { parsePassQualifiedLedgerId } from './review-ledger-id';
import { rowTime } from './review-scope';
import { clearByReview, clearByTrailer, type OpenBlocker } from './review-trailer-clearing';
import { spawnSync } from './spawn-sync';

type Row = Record<string, any>;

const token = (v: unknown): string => (typeof v === 'string' ? v.trim().toLowerCase() : '');
const stateTokens = (f: Row): string[] => [f.action, f.status, f.disposition].map(token).filter(Boolean);
const FIX_CLAIMS = new Set(['fixed', 'auto-fixed', 'resolved', 'closed', 'verified_closed']);
const isCritical = (f: Row): boolean => token(f.severity) === 'critical' || token(f.severity_tier) === 'critical';

interface OpenCritical { blocker: OpenBlocker; names: string[]; openedAt: number; commit: string }

export function criticalFindingsWithoutProof(
  cwd: string,
  env: Env,
  o: { reviewLog: string; branchId: string; stateRoot: string; head: string; tree: string; baseRef: string; isRuled: (id: string) => boolean },
): string[] {
  let text = '';
  try { text = fs.readFileSync(o.reviewLog, 'utf8'); } catch { return []; }
  if (!/critical/i.test(text)) return [];
  const rows: Row[] = [];
  for (const line of text.split('\n')) {
    let r: Row;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r || typeof r !== 'object' || Array.isArray(r) || r.via !== 'ship' || !isAuthoritativeForChannel(r, env)) continue;
    const branch = token(r.review_binding?.branch_id) || token(r.logged_branch_id);
    if (branch && branch !== o.branchId) continue;
    const h = r.status_source === 'derived' && !(Array.isArray(r.findings) && r.findings.length)
      ? hydrateRowFindings(r, { stateRoot: o.stateRoot, cwd, verifySha256: true }) : undefined;
    rows.push(h?.ok ? { ...r, findings: h.findings, findings_from: r.findings_file } : r);
  }

  const open: OpenCritical[] = [];
  for (const r of rows) {
    for (const f of (Array.isArray(r.findings) ? r.findings : []) as Row[]) {
      if (!f || typeof f !== 'object') continue;
      const id = findingId(f), fp = typeof f.fingerprint === 'string' && f.fingerprint.trim() ? f.fingerprint.trim() : id;
      if (!id) continue;
      const bare = typeof f.ledger_id === 'string' ? f.ledger_id : '';
      const ledgerId = bare && !parsePassQualifiedLedgerId(bare) && Number.isSafeInteger(r.pass) && r.pass > 0 ? `p${r.pass}/${bare}` : bare;
      const at = open.findIndex(x => x.names.includes(fp) || (ledgerId !== '' && x.names.includes(ledgerId)));
      const states = stateTokens(f);
      if (states.includes('open')) {
        if (!findingBlocks(f) || (at < 0 && !isCritical(f))) continue;
        const next: OpenCritical = {
          blocker: ledgerId ? { id: ledgerId, fingerprint: fp } : fp,
          names: [...new Set([...(open[at]?.names ?? []), fp, ...(ledgerId ? [ledgerId] : [])])],
          openedAt: rowTime(r), commit: String(r.commit_full ?? ''),
        };
        if (at < 0) open.push(next); else open[at] = next;
      } else if (at >= 0 && !states.some(s => FIX_CLAIMS.has(s))) {
        open.splice(at, 1);
      }
    }
  }

  const landed = (commit: string): boolean => /^[0-9a-f]{40}$/i.test(commit)
    && spawnSync('git', ['merge-base', '--is-ancestor', commit, o.baseRef], { cwd, timeout: 30_000 }).status === 0;
  let left = open.filter(x => !x.names.some(o.isRuled) && !landed(x.commit));
  if (!left.length) return [];
  const verified = readVerifiedClosuresAt(o.reviewLog, { head: o.head, tree: o.tree }, { stateRoot: o.stateRoot, cwd }, env, o.branchId);
  left = left.filter(x => !verified.some(c => x.names.includes(c.id) && !(c.at < x.openedAt)));
  for (const clear of [clearByTrailer, clearByReview]) {
    if (!left.length) break;
    const cleared = new Set(clear(cwd, { head: o.head, baseRef: o.baseRef, rows, open: left.map(x => x.blocker) }).map(c => c.id));
    left = left.filter(x => !cleared.has(typeof x.blocker === 'string' ? x.blocker : x.blocker.id));
  }
  return left.map(x => (typeof x.blocker === 'string' ? x.blocker : x.blocker.fingerprint));
}
