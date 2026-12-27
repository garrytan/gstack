/**
 * PR 2 of the /ship + /review convergence lane: a repository with no version
 * source or CHANGELOG ships with `version: "none"` (E18); the documentation
 * audit's owner-accept path and the policy's doc caps (E11); the carry's git
 * floor, named patch-id refusal and branch-touched walk; the digit-bounded
 * stamp replacement.
 */
import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { checkDocsCaps, docsCapLine,  } from '../lib/ship-receipt-docs';
import { DOCS_CAPS_KEY_VERSION, validatePolicy } from '../lib/ship-policy';
import type { GitFixtureTemplate } from './helpers/git-fixture-template';
import { BASE_POLICY, cleanup, cloneFixture, fixtureTemplate, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';

const repos: FixtureRepo[] = [];
const templates = new Map<string, GitFixtureTemplate<null>>();
afterAll(() => { for (const t of templates.values()) t.dispose(); });
const fixture = (opts: Parameters<typeof makeFixtureRepo>[0] = {}) => {
  const key = JSON.stringify({ policy: opts.policy, version: opts.version });
  if (!templates.has(key)) templates.set(key, fixtureTemplate({ prefix: 'ship-receipt-2-', policy: opts.policy, version: opts.version }));
  const r = cloneFixture(templates.get(key)!, opts.prefix ?? 'ship-receipt-2-');
  repos.push(r);
  return r;
};
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });
setDefaultTimeout(30_000);

describe('E11: the documentation audit record and the doc caps', () => {

  test('checkDocsCaps and docs-caps: one line per cap, over or absent exits 1 with DOCS_AUDIT_BLOCKED, no caps prints none declared', () => {
    expect(checkDocsCaps([{ path: 'a.md', max_bytes: 10 }, { path: 'b.md', max_bytes: 10 }, { path: 'c.md', max_bytes: 10 }], p => ({ 'a.md': 10, 'b.md': 11 } as Record<string, number>)[p] ?? null).map(docsCapLine))
      .toEqual(['DOCS_CAP: a.md 10/10 ok', 'DOCS_CAP: b.md 11/10 over', 'DOCS_CAP: c.md absent/10 over']);
    const repo = fixture();
    const none = runBin(repo, 'gstack-ship-receipt', ['docs-caps']);
    expect(none.status).toBe(EXIT.ok);
    expect(none.out.trim()).toBe('DOCS_CAP: none declared');
    const policy = path.join(repo.root, 'policy.json');
    fs.writeFileSync(policy, JSON.stringify({ docs: { caps: [{ path: 'docs/notes.md', max_bytes: 4096 }, { path: 'CHANGELOG.md', max_bytes: 16 }, { path: 'docs/missing.md', max_bytes: 10 }] }, min_gstack_version: DOCS_CAPS_KEY_VERSION }));
    const r = runBin(repo, 'gstack-ship-receipt', ['docs-caps', '--policy', policy]);
    expect(r.status).toBe(EXIT.fail);
    const changelogBytes = fs.statSync(path.join(repo.work, 'CHANGELOG.md')).size;
    expect(r.out.trim().split('\n')).toEqual([
      `DOCS_CAP: docs/notes.md ${fs.statSync(path.join(repo.work, 'docs/notes.md')).size}/4096 ok`,
      `DOCS_CAP: CHANGELOG.md ${changelogBytes}/16 over`,
      'DOCS_CAP: docs/missing.md absent/10 over',
    ]);
    expect(r.err).toContain('DOCS_AUDIT_BLOCKED');
    expect(r.err).toContain('2 of 3 documentation caps over: CHANGELOG.md, docs/missing.md');
    fs.writeFileSync(policy, JSON.stringify({ docs: { caps: [{ path: 'docs/notes.md', max_bytes: 4096 }] }, min_gstack_version: DOCS_CAPS_KEY_VERSION }));
    const ok = runBin(repo, 'gstack-ship-receipt', ['docs-caps', '--policy', policy, '--json']);
    expect(ok.status).toBe(EXIT.ok);
    expect(JSON.parse(ok.out)).toMatchObject({ over: 0, caps: [{ path: 'docs/notes.md', verdict: 'ok' }] });
    fs.writeFileSync(policy, JSON.stringify({ docs: { caps: [{ path: '../escape.md', max_bytes: 0 }] } }));
    const bad = runBin(repo, 'gstack-ship-receipt', ['docs-caps', '--policy', policy]);
    expect(bad.status).toBe(EXIT.fail);
    expect(bad.err).toContain('POLICY_CONTAINMENT');
    expect(bad.err).toContain('docs.caps[0].max_bytes');
    expect(runBin(repo, 'gstack-ship-receipt', ['docs-caps', '--policy', path.join(repo.root, 'nope.json')]).status).toBe(EXIT.usage);
  });

  test('docs-caps reads the caps from the base policy, so a branch that raises its own cap in the working tree still reports over', () => {
    const repo = fixture({ policy: { ...BASE_POLICY, docs: { caps: [{ path: 'CHANGELOG.md', max_bytes: 16 }] }, min_gstack_version: DOCS_CAPS_KEY_VERSION } });
    const raised = JSON.stringify({ ...BASE_POLICY, docs: { caps: [{ path: 'CHANGELOG.md', max_bytes: 1_000_000 }] }, min_gstack_version: DOCS_CAPS_KEY_VERSION }, null, 2) + '\n';
    fs.writeFileSync(path.join(repo.work, '.gstack', 'ship-policy.json'), raised);
    repo.git('add', '-A');
    repo.git('commit', '-qm', 'raise my own cap');
    const r = runBin(repo, 'gstack-ship-receipt', ['docs-caps', '--base', 'main']);
    expect(r.status).toBe(EXIT.fail);
    expect(r.out.trim()).toBe(`DOCS_CAP: CHANGELOG.md ${fs.statSync(path.join(repo.work, 'CHANGELOG.md')).size}/16 over`);
    expect(r.err).toContain('DOCS_AUDIT_BLOCKED');
    const explicit = runBin(repo, 'gstack-ship-receipt', ['docs-caps', '--policy', path.join(repo.work, '.gstack', 'ship-policy.json')]);
    expect(explicit.status).toBe(EXIT.ok);
    repo.git('update-ref', '-d', 'refs/remotes/origin/main');
    const gone = runBin(repo, 'gstack-ship-receipt', ['docs-caps', '--base', 'main']);
    expect(gone.status).toBe(EXIT.refused);
    expect(gone.err).toContain('POLICY_SOURCE_UNAVAILABLE');
  });

  test('the policy docs key validates its shape and needs min_gstack_version', () => {
    const codes = (raw: Record<string, unknown>) => validatePolicy(raw, { gstackVersion: '9.9.9.9' }).map(e => `${e.code}:${e.path}`);
    expect(codes({ docs: null })).toEqual([]);
    expect(codes({ docs: { caps: [] } })).toEqual(['POLICY_INVALID:docs']);
    expect(codes({ docs: { caps: [{ path: 'README.md', max_bytes: 100 }] }, min_gstack_version: DOCS_CAPS_KEY_VERSION })).toEqual([]);
    expect(codes({ docs: { caps: 'README.md' }, min_gstack_version: DOCS_CAPS_KEY_VERSION })).toEqual(['POLICY_INVALID:docs.caps']);
    expect(codes({ docs: { caps: [{ path: '/etc/x', max_bytes: 1.5, other: 1 }], limit: 1 }, min_gstack_version: DOCS_CAPS_KEY_VERSION }))
      .toEqual(['POLICY_INVALID:docs.limit', 'POLICY_INVALID:docs.caps[0].other', 'POLICY_CONTAINMENT:docs.caps[0].path', 'POLICY_INVALID:docs.caps[0].max_bytes']);
  });
});
