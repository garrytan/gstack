/**
 * Permanent zero-observer regression guard for Trunk Dynamic CI (CUT-B1b).
 *
 * The 6 learning-only `trunk-dynamic-ci` observer jobs across free-tests.yml,
 * windows-smoke.yml, windows-scoped-tests.yml, windows-setup-e2e.yml,
 * quality-gate.yml, and evals.yml had zero consumers, no outputs, and burned
 * ~10,000 PR dispatches/14d. Prevent reintroducing them or TRUNK_API_TOKEN in
 * any workflow under .github/workflows/.
 */
import { describe, test, expect } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const WORKFLOWS_DIR = path.join(ROOT, '.github', 'workflows');

describe('Trunk Dynamic CI observers retired', () => {
  // Value: protects=permanent zero-observer regression guard: prevents reintroducing dead trunk-dynamic-ci jobs, trunk-io/dynamic-ci action, or TRUNK_API_TOKEN; fails_when=any workflow under .github/workflows references trunk-dynamic-ci, trunk-io/dynamic-ci, or TRUNK_API_TOKEN; seam=.github/workflows/*.yml; no_claim=Trunk dashboard settings
  test('no workflow under .github/workflows carries a trunk-dynamic-ci observer or TRUNK_API_TOKEN', () => {
    const files = fs.readdirSync(WORKFLOWS_DIR).filter(f => /\.ya?ml$/i.test(f)).sort();
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const content = fs.readFileSync(path.join(WORKFLOWS_DIR, file), 'utf8');
      expect([file, /trunk-dynamic-ci|trunk-io\/dynamic-ci|TRUNK_API_TOKEN/i.test(content)]).toEqual([file, false]);
    }
  });
});
