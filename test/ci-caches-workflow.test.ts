import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

const workflow = (name: string) => Bun.YAML.parse(fs.readFileSync(path.resolve(import.meta.dir, '..', '.github/workflows', name), 'utf8')) as any;
const caches = workflow('ci-caches.yml');
const suite = workflow('free-tests.yml').jobs['free-suite'].steps as any[];
const steps = caches.jobs.linux.steps as any[];

// Value: protects=pull requests find the browser and system packages in main's cache; fails_when=the two workflows name different
//   paths or keys, or a saved cache is not one Free Tests restores; why_new=run 53008177883 downloaded packages another pull request
//   had cached; seam=actions/cache inputs; no_claim=that GitHub keeps an entry
test('the caches saved on main are the ones free-suite restores, key for key', () => {
  const cached = (list: any[], verb: string) => list
    .filter(step => step.uses?.startsWith(`actions/cache${verb}@`))
    .map(step => ({ path: step.with.path, key: step.with.key }))
    .sort((a, b) => a.path.localeCompare(b.path));
  const wanted = [...cached(suite, ''), ...cached(suite, '/restore')].sort((a, b) => a.path.localeCompare(b.path));
  expect(wanted).toHaveLength(3);
  expect(cached(steps, '/restore')).toEqual(wanted);
  for (const id of ['playwright', 'apt_base']) {
    expect(steps.find(step => step.id === id).run, id).toBe(suite.find(step => step.id === id).run);
  }
  const saved = steps.filter(step => step.uses?.startsWith('actions/cache/save@'));
  expect(saved.map(step => step.with.path).sort()).toEqual(wanted.map(entry => entry.path).sort());
  for (const save of saved) {
    const id = /^steps\.(\w+)\.outputs\.cache-hit != 'true'$/.exec(save.if)?.[1];
    const restore = steps.find(step => step.id === id);
    expect(restore.with.path).toBe(save.with.path);
    expect(save.with.key).toBe(`\${{ steps.${id}.outputs.cache-primary-key }}`);
  }
});

test('only main saves them, and a pull request cannot start the job', () => {
  expect(Object.keys(caches.on).sort()).toEqual(['push', 'workflow_dispatch']);
  expect(caches.on.push).toEqual({ branches: ['main'] });
  expect(caches.jobs.linux.if).toBe("github.ref == 'refs/heads/main'");
  expect(caches.permissions).toEqual({ contents: 'read' });
});
