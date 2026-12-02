import * as fs from 'node:fs';
import * as path from 'node:path';
import { sliceBetween } from './skill-fixture';

const DEFAULT_FULL_PREAMBLE_REF = path.resolve(import.meta.dir, '../../references/preamble-full.md');

/** Keep the bounded Code Quality fixture on the real engineering decision path. */
export function sharedLibsPlanExcerpt(entrypoint: string, review: string, fullPreambleRef?: string): string {
  const auqSource = fullPreambleRef !== undefined
    ? fullPreambleRef
    : entrypoint.includes('## AskUserQuestion Format')
      ? entrypoint
      : fs.readFileSync(DEFAULT_FULL_PREAMBLE_REF, 'utf8');
  return [
    sliceBetween(auqSource, '## AskUserQuestion Format', '## Artifacts Sync'),
    sliceBetween(entrypoint, '## My engineering preferences', '## Cognitive Patterns'),
    sliceBetween(review, '## Review record and write policy', '## Prior Learnings'),
    sliceBetween(review, '**Plan-review evidence:**', '## Decision procedure'),
    sliceBetween(review, '## Decision procedure', '## Scope Challenge'),
    sliceBetween(review, '### 2. Code quality review', '### 3. Test review'),
    sliceBetween(entrypoint, '**Blocked outcome:**', '## EXIT PLAN MODE GATE'),
  ].join('\n\n');
}
