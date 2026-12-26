import * as fs from 'node:fs';
import * as path from 'node:path';

/** The engineering review's loading/completion case proposes a bounded batch-read API in this repository. */
export function repositoryPlanFixtures(): Record<string, string> {
  const dir = path.resolve(import.meta.dir, '../fixtures/carve-existing-repository');
  const companion = 'review/TODOS-format.md';
  const baseline = Object.fromEntries(['README.md', 'src/repository.ts', 'example.ts'].map(file => [file, fs.readFileSync(path.join(dir, file), 'utf8')]));
  // Only the proposed-work label differs; current API/error contracts stay intact.
  baseline['README.md'] = baseline['README.md'].replace('The cache in PLAN.md is proposed work.', 'The batch-read method in PLAN.md is proposed work.');
  return {
    'PLAN.md': fs.readFileSync(path.join(dir, 'engineering-batch-read-plan.md'), 'utf8'),
    ...baseline,
    [companion]: fs.readFileSync(path.resolve(import.meta.dir, '../..', companion), 'utf8'),
  };
}
