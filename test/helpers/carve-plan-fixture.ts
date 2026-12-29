import * as fs from 'node:fs';
import * as path from 'node:path';

/** The section-loading case reviews a proposed cache against a real repository. */
export function repositoryPlanFixtures(plan: string): Record<string, string> {
  const dir = path.resolve(import.meta.dir, '../fixtures/carve-existing-repository');
  const companion = 'plan-devex-review/dx-hall-of-fame.md';
  return {
    'PLAN.md': plan + '\n## Existing project\nRead `README.md` and `src/repository.ts` for the current API and runtime.\nThe change adds the cache to that repository; the existing example must keep working.\n',
    ...Object.fromEntries(['README.md', 'src/repository.ts', 'example.ts'].map(file => [file, fs.readFileSync(path.join(dir, file), 'utf8')])),
    [companion]: fs.readFileSync(path.resolve(import.meta.dir, '../..', companion), 'utf8'),
  };
}
