import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { trustedRunner, trustedTargetRunner } from './helpers/trusted-runner';

const DIR = path.resolve(import.meta.dir, '..', '.github/workflows');
const MOVED: Record<string, string[]> = {
  'free-tests.yml': ['reuse', 'docs-scope', 'docs-lane', 'sizing', 'free-plan', 'typecheck', 'quick-bun-default', 'free-test-shadow', 'free-tests'],
  'version-gate.yml': ['check'],
  'quality-gate.yml': ['quality'],
  'skill-docs.yml': ['check-freshness'],
  'actionlint.yml': ['actionlint'],
  'plain-title.yml': ['plain-title'],
  'evals.yml': ['route', 'screen-summary'],
  'windows-scoped-tests.yml': ['windows-scope', 'windows-scoped-tests'],
  'windows-setup-e2e.yml': ['windows-scope'],
  'codex-hooks.yml': ['real-codex'],
  'dependency-review.yml': ['dependency-review'],
};
const jobs = Object.entries(MOVED).flatMap(([file, ids]) => {
  const all = (Bun.YAML.parse(fs.readFileSync(path.join(DIR, file), 'utf8')) as { jobs: Record<string, { 'runs-on': string }> }).jobs;
  return ids.map(id => ({ file, id, runsOn: all[id]!['runs-on'] }));
});

interface Run { event: string; head?: string | null }
/** GitHub's own reading of the condition: a missing value equals '', and strings compare without case. */
function runnerFor(expression: string, { event, head }: Run): string {
  const values: Record<string, unknown> = { 'github.event_name': event, 'github.repository': 'garrytan/gstack', 'github.event.pull_request.head.repo.full_name': head };
  const text = (v: unknown) => String(v ?? '').toLowerCase();
  const operand = (o: string) => (o.startsWith("'") ? o.slice(1, -1) : (expect(Object.keys(values)).toContain(o), values[o]));
  const body = expression.replace(/^\$\{\{ | \}\}$/g, '')
    .replace(/(github[\w.]+) (==|!=) (github[\w.]+|'[^']*')/g, (_, a: string, op: string, b: string) => String((text(operand(a)) === text(operand(b))) === (op === '==')));
  expect(body).toMatch(/^[\w\s()&|'.-]+$/);
  return new Function(`return ${body}`)() as string;
}

describe('pull request checks run on Ubicloud only for trusted code', () => {
  // Value: protects=a fork's pull request never starts a billed runner while this repository's own never waits for GitHub's;
  //   fails_when=a moved job loses either half of the condition or names a label no runner has; why_new=only free-suite had the
  //   condition; seam=runs-on; no_claim=that a fork which edits the workflow is stopped (repository approval does that)
  test.each(jobs)('$file $id', ({ file, runsOn }) => {
    const target = file === 'plain-title.yml';
    const paid = /'(ubicloud-standard-[248])'/.exec(runsOn)?.[1];
    expect(paid).toBeDefined();
    expect(runsOn).toBe(target ? trustedTargetRunner(paid) : trustedRunner(paid));
    expect(fs.readFileSync(path.join(DIR, '..', 'actionlint.yaml'), 'utf8')).toContain(`- ${paid}\n`);
    const event = target ? 'pull_request_target' : 'pull_request';
    expect(runnerFor(runsOn, { event, head: 'garrytan/gstack' })).toBe(paid!);
    for (const head of ['someone/gstack', 'garrytan/gstack-fork', '', null, undefined]) {
      expect([head, runnerFor(runsOn, { event, head })]).toEqual([head, 'ubuntu-24.04']);
    }
    for (const trusted of ['push', 'workflow_dispatch']) expect(runnerFor(runsOn, { event: trusted })).toBe(target ? 'ubuntu-24.04' : paid!);
    for (const other of ['pull_request_target', 'schedule', 'issue_comment'].filter(e => e !== event)) {
      expect([other, runnerFor(runsOn, { event: other, head: 'someone/gstack' })]).toEqual([other, 'ubuntu-24.04']);
    }
  });
});
