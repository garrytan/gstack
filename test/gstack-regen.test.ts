/**
 * C4: the generated-file registry. Pins the wire contract (exit codes, result
 * codes, the `regen <id>:` lines, the trust boundary) on fixture repos under
 * os.tmpdir(). Incident p0-4-stale-goldens: a generator input changed, the
 * committed output did not, and `check` catches it in a scratch worktree
 * without touching the tree.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { missingDependencies, parseRegistry, runRegen, selectEntries, validateRegistry } from '../lib/regen';
import { BASE_REGISTRY, cleanup, commit, makeFixtureRepo, readFile, runBin, write, type FixtureRepo } from './helpers/pregate-fixture';

const repos: FixtureRepo[] = [];
const fixture = (opts?: Parameters<typeof makeFixtureRepo>[0]) => { const r = makeFixtureRepo(opts); repos.push(r); return r; };
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

/** gbrain's shape (GSTA-31): the generator degrades without its dependency and still exits 0. */
const DEPS_FIXTURE = {
  registry: { entries: [{ id: 'digest', command: 'node gen.js', outputs: ['generated/**'], inputs: ['src/version.js', 'gen.js'] }] },
  baseFiles: {
    'package.json': JSON.stringify({ name: 'fixture', version: '1.0.0', dependencies: { 'fixture-dep': '1.0.0' } }, null, 2) + '\n',
    'bun.lock': '{}\n',
    'gen.js': "const fs=require('fs');const {VERSION}=require('./src/version.js');let style='plain';try{style=require('fixture-dep').style;}catch{}fs.writeFileSync('generated/digest.md',`# digest v${VERSION} (${style})\\n`);\n",
    'generated/digest.md': '# digest v1.0.0 (fancy)\n',
  },
};

/** A repository whose nested packages have their own lockfile and install, with no workspace at the root (#5788). */
const nestedFixture = (baseFiles: Record<string, string> = {}) => {
  const gen = (dep: string, out: string) => `const {style}=require('${dep}');require('fs').writeFileSync('${out}',\`# api (\${style})\\n\`);\n`;
  const pkg = (dep: string) => JSON.stringify({ name: 'fixture', version: '1.0.0', devDependencies: { [dep]: '1.0.0' } }, null, 2) + '\n';
  return {
    registry: { entries: [
      { id: 'web', command: 'cd apps/web && node gen.js', outputs: ['apps/web/out/**'], inputs: ['src/version.js'] },
      { id: 'web-again', command: 'cd apps/web && node gen.js', outputs: ['apps/web/out/**'], inputs: ['src/version.js'] },
      { id: 'odd-name', command: "cd 'apps/[id]' && node gen.js", outputs: ['apps/*/out/**'], inputs: ['src/version.js'] },
      { id: 'root', command: 'node root-gen.js', outputs: ['root-out.md'], inputs: ['src/version.js'] },
    ] },
    baseFiles: {
      '.gitignore': 'node_modules/\n.gstack/tmp/\n',
      'package.json': pkg('root-dep'), 'yarn.lock': '', 'root-gen.js': gen('root-dep', 'root-out.md'), 'root-out.md': '# api (fancy)\n',
      'apps/web/package.json': pkg('web-dep'), 'apps/web/yarn.lock': '', 'apps/web/gen.js': gen('web-dep', 'out/api.md'), 'apps/web/out/api.md': '# api (fancy)\n',
      'apps/[id]/package.json': pkg('web-dep'), 'apps/[id]/gen.js': gen('web-dep', 'out/api.md'), 'apps/[id]/out/api.md': '# api (fancy)\n',
      ...baseFiles,
    },
  };
};

describe('validateRegistry (schema + containment, pure)', () => {
  test('the fixture registry validates; command null is a listed entry; inputs default to always', () => {
    expect(validateRegistry(BASE_REGISTRY)).toEqual([]);
    const parsed = parseRegistry(JSON.stringify({ entries: [{ id: 'a', command: 'x', outputs: ['out/**'] }] }));
    expect(parsed.errors).toEqual([]);
    expect(parsed.registry.entries[0]!.inputs).toEqual([]);
    expect(selectEntries(parsed.registry, ['anything']).map(e => e.id)).toEqual(['a']);
  });

  test('unknown keys, duplicate ids, empty outputs and bad commands are REGEN_REGISTRY_INVALID with the path named', () => {
    const codes = (r: unknown) => validateRegistry(r).map(e => `${e.code}:${e.path}`);
    expect(codes({ entries: [{ id: 'a', command: 'x', outputs: ['o'], extra: 1 }] })).toEqual(['REGEN_REGISTRY_INVALID:entries[0].extra']);
    expect(codes({ entries: [{ id: 'a', command: 'x', outputs: ['o'] }, { id: 'a', command: 'y', outputs: ['p'] }] })).toEqual(['REGEN_REGISTRY_INVALID:entries[1].id']);
    expect(codes({ entries: [{ id: 'a', command: 'x', outputs: [] }] })).toEqual(['REGEN_REGISTRY_INVALID:entries[0].outputs']);
    expect(codes({ entries: [{ id: 'A b', command: 'x', outputs: ['o'] }] })).toEqual(['REGEN_REGISTRY_INVALID:entries[0].id']);
    expect(codes({ entries: [{ id: 'a', command: '', outputs: ['o'] }] })).toEqual(['REGEN_REGISTRY_INVALID:entries[0].command']);
    expect(codes([])).toEqual(['REGEN_REGISTRY_INVALID:']);
    expect(codes({ entries: 'x' })).toEqual(['REGEN_REGISTRY_INVALID:entries']);
  });

  test('containment: `..`, absolute paths, newline commands, size and list caps are REGEN_CONTAINMENT', () => {
    const codes = (r: unknown) => validateRegistry(r).map(e => `${e.code}:${e.path}`);
    expect(codes({ entries: [{ id: 'a', command: 'x', outputs: ['../victim/**'] }] })).toEqual(['REGEN_CONTAINMENT:entries[0].outputs[0]']);
    expect(codes({ entries: [{ id: 'a', command: 'x', outputs: ['/etc/*'] }] })).toEqual(['REGEN_CONTAINMENT:entries[0].outputs[0]']);
    expect(codes({ entries: [{ id: 'a', command: 'x', outputs: ['o'], inputs: ['a/../../b'] }] })).toEqual(['REGEN_CONTAINMENT:entries[0].inputs[0]']);
    expect(codes({ entries: [{ id: 'a', command: 'x\nrm -rf /', outputs: ['o'] }] })).toEqual(['REGEN_CONTAINMENT:entries[0].command']);
    expect(codes({ entries: [{ id: 'a', command: 'x'.repeat(513), outputs: ['o'] }] })).toEqual(['REGEN_CONTAINMENT:entries[0].command']);
    expect(codes({ entries: [{ id: 'a', command: 'x', outputs: Array.from({ length: 65 }, (_, i) => `o${i}`) }] })).toEqual(['REGEN_CONTAINMENT:entries[0].outputs']);
    expect(codes({ entries: Array.from({ length: 65 }, (_, i) => ({ id: `e${i}`, command: 'x', outputs: ['o'] })) })).toEqual(['REGEN_REGISTRY_INVALID:entries']);
  });

  test('selectEntries: touched inputs or outputs select an entry; untouched entries with inputs are skipped', () => {
    const { registry } = parseRegistry(JSON.stringify(BASE_REGISTRY));
    expect(selectEntries(registry, ['src/version.js']).map(e => e.id)).toEqual(['digest', 'goldens']);
    expect(selectEntries(registry, ['generated/digest.md']).map(e => e.id)).toEqual(['digest']);
    expect(selectEntries(registry, ['README.md']).map(e => e.id)).toEqual([]);
    expect(selectEntries(registry).map(e => e.id)).toEqual(['digest', 'goldens']);
  });
});

describe('gstack-regen (bin)', () => {
  test('--help prints the exit table; no command and unknown commands are usage (2)', () => {
    const repo = fixture();
    expect(runBin(repo, 'gstack-regen', ['--help']).out).toContain('Exit codes: 0 ok · 1 fail · 2 usage · 3 refused or needs a flag');
    expect(runBin(repo, 'gstack-regen', []).status).toBe(EXIT.usage);
    expect(runBin(repo, 'gstack-regen', ['bogus']).status).toBe(EXIT.usage);
  });

  test('trust boundary: check lists the commands and exits 3 without --allow-repo-commands; nothing runs', () => {
    const repo = fixture();
    const r = runBin(repo, 'gstack-regen', ['check', '--base', 'main']);
    expect(r.status).toBe(EXIT.refused);
    expect(r.err).toContain('(REPO_COMMANDS_NOT_ALLOWED)');
    expect(r.out).toContain('COMMAND: digest="node gen.js" outputs=generated/**');
    expect(r.out).toContain('GSTACK_RESULT: skill=regen status=refused run=');
    expect(runBin(repo, 'gstack-regen', ['check', '--registry-from', 'head']).status).toBe(EXIT.refused);
  });

  test('the registry is read from origin/<base>: a command smuggled into the branch copy is not what runs', () => {
    const repo = fixture();
    commit(repo, { '.gstack/generated.json': JSON.stringify({ entries: [{ id: 'digest', command: 'node -e "require(\'fs\').writeFileSync(\'pwned\',\'x\')"', outputs: ['generated/**'] }] }) + '\n' });
    const r = runBin(repo, 'gstack-regen', ['check', '--base', 'main', '--allow-repo-commands']);
    expect(r.status).toBe(EXIT.ok);
    expect(r.out).toContain('registry: origin/main@');
    expect(r.out).toContain('regen digest: fresh');
    expect(fs.existsSync(path.join(repo.work, 'pwned'))).toBe(false);
    const head = runBin(repo, 'gstack-regen', ['check', '--registry-from', 'head', '--allow-repo-commands']);
    expect(head.out).toContain('registry: head (unreviewed)');
  });

  test('POLICY_SOURCE_UNAVAILABLE when origin/<base> does not resolve; never a silent working-tree fallback', () => {
    const repo = fixture();
    const r = runBin(repo, 'gstack-regen', ['check', '--base', 'nope', '--allow-repo-commands']);
    expect(r.status).toBe(EXIT.refused);
    expect(r.err).toContain('(POLICY_SOURCE_UNAVAILABLE)');
    expect(r.err).toContain('.gstack/generated.json');
  });

  test('p0-4-stale-goldens: a changed input with an unchanged output is stale, caught in a scratch worktree, tree untouched', () => {
    const repo = fixture();
    commit(repo, { 'src/version.js': "module.exports = { VERSION: '1.1.0' };\n" });
    const before = readFile(repo, 'generated/digest.md');
    const r = runBin(repo, 'gstack-regen', ['check', '--base', 'main', '--allow-repo-commands']);
    expect(r.status).toBe(EXIT.fail);
    expect(r.out).toMatch(/^regen digest: stale \(\d+ ms\) — stale: generated\/digest\.md — fix: node gen\.js  # then commit generated\/\*\* \(REGEN_STALE\)$/m);
    expect(r.out).toContain('regen goldens: listed — regenerate by hand: test/golden/*.txt (copy the rendered output by hand)');
    expect(r.out).toContain('REGEN: check 1 stale or failed (2 entries)');
    expect(r.out).toMatch(/GSTACK_RESULT: skill=regen status=complete run=[0-9a-f]{40}/);
    expect(readFile(repo, 'generated/digest.md')).toBe(before);
    expect(repo.git('status', '--porcelain')).toBe('');
    expect(repo.git('worktree', 'list').split('\n')).toHaveLength(1);
  });

  test('write regenerates in place and reports the written outputs; a second run is fresh', () => {
    const repo = fixture();
    commit(repo, { 'src/version.js': "module.exports = { VERSION: '1.1.0' };\n" });
    const w = runBin(repo, 'gstack-regen', ['write', '--base', 'main', '--allow-repo-commands']);
    expect(w.status).toBe(EXIT.ok);
    expect(w.out).toContain('regen digest: written');
    expect(w.out).toContain('stale: generated/digest.md');
    expect(readFile(repo, 'generated/digest.md')).toBe('# digest v1.1.0\n');
    const again = runBin(repo, 'gstack-regen', ['check', '--base', 'main', '--allow-repo-commands', '--json']);
    expect(again.status).toBe(EXIT.ok);
    const parsed = JSON.parse(again.out);
    expect(parsed.results.map((x: any) => [x.id, x.status])).toEqual([['digest', 'fresh'], ['goldens', 'listed']]);
    expect(parsed.wtree).toMatch(/^[0-9a-f]{40}$/);
  });

  // Value: protects=the receipt carry's generated class (only outputs a generator recreates) and a generator that reads
  // its own registered output (gen-skill-docs and qa/templates/functional-report-template.md); fails_when=the proof
  // deletes outputs before the verdict run, or proves a path the command never wrote; seam=runRegen; no_claim=-
  test('prove: a writer proves its touched output; a generator that reads its own output stays fresh and proves nothing', () => {
    const registryOf = (repo: FixtureRepo) => parseRegistry(fs.readFileSync(path.join(repo.work, '.gstack/generated.json'), 'utf8')).registry;
    const writer = fixture();
    commit(writer, { 'src/version.js': "module.exports = { VERSION: '1.1.0' };\n", 'generated/digest.md': '# digest v1.1.0\n', 'generated/notes.md': '# hand-written\n' });
    expect(runRegen({ repoRoot: writer.work, registry: registryOf(writer), mode: 'check', only: ['digest'], prove: ['generated/digest.md', 'generated/notes.md', 'src/version.js'] }).results)
      .toMatchObject([{ id: 'digest', status: 'fresh', proven: ['generated/digest.md'] }]);
    const selfRead = fixture({ registry: { entries: [{ id: 'self', command: 'node selfread.js', outputs: ['generated/**'], inputs: ['selfread.js'] }] }, baseFiles: { 'selfread.js': "const fs=require('fs');fs.writeFileSync('generated/digest.md',fs.readFileSync('generated/digest.md','utf8'));\n" } });
    commit(selfRead, { 'generated/digest.md': '# hand edit\n' });
    expect(runRegen({ repoRoot: selfRead.work, registry: registryOf(selfRead), mode: 'check', prove: ['generated/digest.md'] }).results)
      .toMatchObject([{ id: 'self', status: 'fresh', proven: [] }]);
  });

  test('a failing command is failed (exit 1, REGEN_COMMAND_FAILED, status incomplete); an output outside the declared globs is stale', () => {
    const repo = fixture({ registry: { entries: [{ id: 'boom', command: 'node -e "process.exit(7)"', outputs: ['generated/**'] }, { id: 'leak', command: 'node -e "require(\'fs\').writeFileSync(\'docs/extra.md\',\'x\')"', outputs: ['generated/**'] }] } });
    const r = runBin(repo, 'gstack-regen', ['check', '--base', 'main', '--allow-repo-commands']);
    expect(r.status).toBe(EXIT.fail);
    expect(r.out).toMatch(/regen boom: failed .*exit 7.*\(REGEN_COMMAND_FAILED\)/);
    expect(r.out).toMatch(/regen leak: stale .*outside declared outputs: docs\/extra\.md/);
    expect(r.out).toContain('GSTACK_RESULT: skill=regen status=incomplete');
    expect(fs.existsSync(path.join(repo.work, 'docs', 'extra.md'))).toBe(false);
  });

  test('--only and --touched restrict the entries; untracked edits count through the wtree seed', () => {
    const repo = fixture();
    write(repo.work, 'src/version.js', "module.exports = { VERSION: '2.0.0' };\n");
    const only = runBin(repo, 'gstack-regen', ['check', '--base', 'main', '--allow-repo-commands', '--only', 'goldens']);
    expect(only.out).not.toContain('regen digest');
    expect(only.status).toBe(EXIT.ok);
    const touched = runBin(repo, 'gstack-regen', ['check', '--base', 'main', '--allow-repo-commands', '--touched', 'README.md']);
    expect(touched.out).toContain('REGEN: check fresh (0 entries)');
    const all = runBin(repo, 'gstack-regen', ['check', '--base', 'main', '--allow-repo-commands']);
    expect(all.status).toBe(EXIT.fail);
    expect(all.out).toContain('regen digest: stale');
  });

  test('missing dependencies: a generator that exits 0 without node_modules is REGEN_DEPS_MISSING (install, then rerun), not REGEN_STALE; installed deps make it fresh', () => {
    const repo = fixture(DEPS_FIXTURE);
    commit(repo, { 'src/version.js': "module.exports = { VERSION: '1.0.0' };\n// touched\n" });
    const r = runBin(repo, 'gstack-regen', ['check', '--base', 'main', '--allow-repo-commands']);
    expect(r.status).toBe(EXIT.fail);
    expect(r.out).toMatch(/^regen digest: deps-missing \(\d+ ms\) — dependencies missing \(no node_modules\); run bun install, then rerun the check — differs without them: generated\/digest\.md \(REGEN_DEPS_MISSING\)$/m);
    expect(r.out).not.toContain('REGEN_STALE');
    expect(r.out).toContain('GSTACK_RESULT: skill=regen status=incomplete');
    const json = JSON.parse(runBin(repo, 'gstack-regen', ['check', '--base', 'main', '--allow-repo-commands', '--json']).out);
    expect(json.results.map((x: any) => [x.id, x.status])).toEqual([['digest', 'deps-missing']]);
    expect(repo.git('status', '--porcelain')).toBe('');

    write(repo.work, 'node_modules/fixture-dep/index.js', "exports.style = 'fancy';\n");
    const installed = runBin(repo, 'gstack-regen', ['check', '--base', 'main', '--allow-repo-commands']);
    expect(installed.status).toBe(EXIT.ok);
    expect(installed.out).toContain('regen digest: fresh');

    // With dependencies installed, a real input change is still stale.
    commit(repo, { 'src/version.js': "module.exports = { VERSION: '1.1.0' };\n" });
    const stale = runBin(repo, 'gstack-regen', ['check', '--base', 'main', '--allow-repo-commands']);
    expect(stale.status).toBe(EXIT.fail);
    expect(stale.out).toContain('regen digest: stale');
    expect(stale.out).toContain('(REGEN_STALE)');
    expect(stale.out).not.toContain('REGEN_DEPS_MISSING');
  });

  test('a nested package with its own git-ignored install: every entry finds it, the links are never reported or removed, and the real installs are untouched', () => {
    for (const ignore of ['node_modules/\n', 'node_modules\n']) {
      const repo = fixture(nestedFixture({ '.gitignore': `${ignore}.gstack/tmp/\n` }));
      write(repo.work, 'node_modules/root-dep/index.js', "exports.style = 'fancy';\n");
      write(repo.work, 'apps/web/node_modules/web-dep/index.js', "exports.style = 'fancy';\n");
      write(repo.work, 'apps/[id]/node_modules/web-dep/index.js', "exports.style = 'fancy';\n");
      expect(repo.git('status', '--porcelain')).toBe('');
      const r = runBin(repo, 'gstack-regen', ['check', '--base', 'main', '--allow-repo-commands', '--json']);
      expect(JSON.parse(r.out).results.map((x: any) => [x.id, x.status, x.changed, x.outside])).toEqual([['web', 'fresh', [], []], ['web-again', 'fresh', [], []], ['odd-name', 'fresh', [], []], ['root', 'fresh', [], []]]);
      expect(r.status).toBe(EXIT.ok);
      for (const kept of ['node_modules/root-dep', 'apps/web/node_modules/web-dep', 'apps/[id]/node_modules/web-dep']) expect(fs.existsSync(path.join(repo.work, kept, 'index.js'))).toBe(true);
      expect(repo.git('worktree', 'list').split('\n')).toHaveLength(1);

      // With the install in place, a real difference is still stale and names only the output.
      commit(repo, { 'apps/web/out/api.md': '# stale\n' });
      const stale = runBin(repo, 'gstack-regen', ['check', '--base', 'main', '--allow-repo-commands', '--only', 'web']);
      expect(stale.out).toMatch(/^regen web: stale \(\d+ ms\) — stale: apps\/web\/out\/api\.md — /m);
    }
  });

  test('missing nested install: a generator that fails or differs without it is REGEN_DEPS_MISSING naming its folder; other packages and hoisted installs are not blamed', () => {
    const repo = fixture(nestedFixture());
    write(repo.work, 'node_modules/root-dep/index.js', "exports.style = 'fancy';\n");
    write(repo.work, 'apps/[id]/node_modules/web-dep/index.js', "exports.style = 'fancy';\n");
    const check = (...extra: string[]) => runBin(repo, 'gstack-regen', ['check', '--base', 'main', '--allow-repo-commands', ...extra]);
    const failed = check('--only', 'web');
    expect(failed.status).toBe(EXIT.fail);
    expect(failed.out).toMatch(/^regen web: deps-missing \(\d+ ms\) — dependencies missing \(no apps\/web\/node_modules\); run cd apps\/web && yarn install, then rerun the check — fails without them: exit 1: .*\(REGEN_DEPS_MISSING\)$/m);
    expect(failed.out).not.toContain('REGEN_COMMAND_FAILED');

    commit(repo, { 'apps/web/gen.js': "let style='plain';try{style=require('web-dep').style;}catch{}require('fs').writeFileSync('out/api.md',`# api (${style})\\n`);\n" });
    expect(check('--only', 'web').out).toContain('differs without them: apps/web/out/api.md (REGEN_DEPS_MISSING)');

    // Not named by the entry: the root generator's own difference stays stale.
    commit(repo, { 'root-out.md': '# stale\n' });
    expect(check('--only', 'root').out).toMatch(/^regen root: stale /m);

    // Hoisted into the root install: the package has no node_modules of its own and needs none.
    write(repo.work, 'node_modules/web-dep/index.js', "exports.style = 'other';\n");
    const hoisted = check('--only', 'web');
    expect(hoisted.out).toMatch(/^regen web: stale /m);
    expect(hoisted.out).not.toContain('REGEN_DEPS_MISSING');
  });

  test('missing dependencies: the install command follows the lockfile', () => {
    const repo = fixture(DEPS_FIXTURE);
    expect(missingDependencies(repo.work)).toBe('bun install');
    fs.rmSync(path.join(repo.work, 'bun.lock'));
    write(repo.work, 'package-lock.json', '{}\n');
    expect(missingDependencies(repo.work)).toBe('npm install');
    fs.mkdirSync(path.join(repo.work, 'node_modules'));
    expect(missingDependencies(repo.work)).toBeNull();
    expect(missingDependencies(fixture().work)).toBeNull();
  });

  test('validate, list and init: an invalid working-tree registry is REGEN_REGISTRY_INVALID; init refuses to overwrite', () => {
    const repo = fixture();
    expect(runBin(repo, 'gstack-regen', ['validate']).out).toContain('REGISTRY_VALID: .gstack/generated.json');
    expect(runBin(repo, 'gstack-regen', ['list']).out).toContain('digest: command="node gen.js" outputs=generated/** inputs=src/version.js,gen.js');
    write(repo.work, '.gstack/generated.json', '{"entries": [{"id": "x", "command": "y", "outputs": ["../z"]}]}\n');
    const v = runBin(repo, 'gstack-regen', ['validate']);
    expect(v.status).toBe(EXIT.fail);
    expect(v.err).toContain('(REGEN_CONTAINMENT)');
    expect(runBin(repo, 'gstack-regen', ['init']).status).toBe(EXIT.refused);
    fs.rmSync(path.join(repo.work, '.gstack/generated.json'));
    expect(runBin(repo, 'gstack-regen', ['init']).out).toContain('REGISTRY_WRITTEN: .gstack/generated.json');
    expect(runBin(repo, 'gstack-regen', ['validate']).status).toBe(EXIT.ok);
    // A branch registry that fails validation refuses before any command runs.
    const bad = fixture({ registry: { entries: [{ id: 'x', command: 'y', outputs: ['../z'] }] } });
    const r = runBin(bad, 'gstack-regen', ['check', '--base', 'main', '--allow-repo-commands']);
    expect(r.status).toBe(EXIT.refused);
    expect(r.err).toContain('(REGEN_CONTAINMENT)');
  });
});

describe("gstack's own registry", () => {
  test('.gstack/generated.json validates and names the renders, the doctor table, the digest and the ship goldens', () => {
    const { registry, errors } = parseRegistry(fs.readFileSync(path.join(path.resolve(import.meta.dir, '..'), '.gstack/generated.json'), 'utf8'));
    expect(errors).toEqual([]);
    const skill = registry.entries.find(e => e.id === 'skill-docs')!;
    expect(skill.command).toBe('bun run gen:skill-docs --host all');
    for (const out of ['bin/gstack-doctor-components.sh', 'agents-digest/gstack-AGENTS.md', 'gstack/llms.txt', '*/SKILL.md']) expect(skill.outputs).toContain(out);
    expect(registry.entries.find(e => e.id === 'ship-goldens')!.outputs).toEqual(['test/fixtures/golden/*-ship-SKILL.md']);
  });
});
