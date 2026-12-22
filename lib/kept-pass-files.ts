/**
 * kept-pass-files: a copy of what a review pass has collected so far, in the state root beside the branch's review log, so a lost or
 * damaged run folder never takes a finding with it. lib/review-ledger.ts refreshes it whenever a reply is collected, judged or
 * quarantined; lib/review-finding-closure.ts reads it when the pass's own files cannot be read (docs/review-policy.md).
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveStateRoot, type StateRootEnv } from './state-root';

/** One file however its path is spelled, resolving existing ancestor symlinks even before the leaf exists. */
export function canonicalPath(f: string): string {
  const abs = path.resolve(f);
  try { return fs.realpathSync(abs); } catch {
    const parent = path.dirname(abs);
    return parent === abs ? abs : path.join(canonicalPath(parent), path.basename(abs));
  }
}

const REFRESH = new Set(['output', 'judge', 'quarantined']);
/** The ledger copy has its own name, so a search of a run folder that holds the state root never counts it as another pass. */
const NAMES = { ledger: 'kept-ledger.jsonl', merged: 'merged.jsonl', judged: 'judged.jsonl' } as const;
const dirOf = (ledger: string, env: StateRootEnv): string =>
  path.join(resolveStateRoot(env), 'review-pass-files', createHash('sha256').update(canonicalPath(ledger)).digest('hex').slice(0, 32));

/** Saves the ledger with the merged and judged files it names; the ledger goes last, so a copy cut short still names the files before it. */
export function keepPassFiles(ledger: string, event: string, env: StateRootEnv = process.env): void {
  if (!REFRESH.has(event)) return;
  const dir = dirOf(ledger, env);
  const save = (name: string, body: string) => {
    const tmp = path.join(dir, `${name}.${process.pid}.tmp`);
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    fs.renameSync(tmp, path.join(dir, name));
  };
  try {
    const events = fs.readFileSync(ledger, 'utf8').split('\n').filter(l => l.trim()).map(l => JSON.parse(l) as Record<string, unknown>);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const key of ['merged', 'judged'] as const) {
      const from = events.filter(e => typeof e[key] === 'string').at(-1)?.[key];
      if (typeof from === 'string' && fs.existsSync(from)) save(NAMES[key], fs.readFileSync(from, 'utf8'));
    }
    save(NAMES.ledger, events.map(e => `${JSON.stringify({ ...e, ...(e.merged ? { merged: path.join(dir, NAMES.merged) } : {}), ...(e.judged ? { judged: path.join(dir, NAMES.judged) } : {}) })}\n`).join(''));
  } catch (e) {
    process.stderr.write(`gstack-review-dispatch: no copy of this pass's findings was saved (${(e as Error).message}); if ${path.dirname(ledger)} is lost before the pass is logged, they are lost with it\n`);
  }
}

/** The saved copy of the pass whose ledger is, or was, at `ledger`. */
export function keptPassFiles(ledger: string | undefined, env: StateRootEnv = process.env): { ledger: string; merged: string } | undefined {
  if (!ledger) return;
  const dir = dirOf(ledger, env), kept = path.join(dir, NAMES.ledger);
  return fs.existsSync(kept) ? { ledger: kept, merged: path.join(dir, NAMES.merged) } : undefined;
}
