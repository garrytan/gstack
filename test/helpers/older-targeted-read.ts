/** A targeted reader's dispatch as a gstack that still ran one recorded it: the brief on disk and its `rendered` ledger event. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkoutTree } from '../../lib/review-brief';
import { promptHash } from '../../lib/review-brief-check';
import { appendEvent } from '../../lib/review-ledger';
import { TARGETED_RULES, parseClassList, targetedBriefSha, targetedPatchId } from '../../lib/review-targeted';

/** Writes the brief and its event into `out` and returns both paths. `more` adds the manifest fields (`pass`, `stage`) a staged pass recorded. */
export function olderTargetedRender(work: string, out: string, classes: string, diffBase: string, more: Record<string, unknown> = {}): { file: string; ledger: string; sha256: string; bytes: number } {
  const list = parseClassList(classes)!;
  const workdir = fs.realpathSync(work);
  const git = (args: string[]) => spawnSync('git', args, { cwd: work, encoding: 'utf8', timeout: 30_000 }).stdout.trim();
  const text = `# Targeted Review Brief: ${list.join(', ')}\n\nIf no findings: output \`NO FINDINGS\` and nothing else.\nDIFF_BASE=${diffBase} && git diff "$DIFF_BASE"\n`;
  const file = path.join(out, 'targeted.prompt.md');
  const ledger = path.join(out, 'review-ledger.jsonl');
  const sha256 = promptHash(text), bytes = Buffer.byteLength(text);
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(file, text);
  appendEvent(ledger, { event: 'rendered', reader: 'targeted', role: 'targeted', name: null, file, sha256, bytes, workdir, tree: checkoutTree(workdir)!, verdict: 1, classes: list, rules: TARGETED_RULES, brief_sha: targetedBriefSha(), diff_base: diffBase, patch_id: targetedPatchId(work, diffBase), head: git(['rev-parse', 'HEAD']), ...more });
  return { file, ledger, sha256, bytes };
}
