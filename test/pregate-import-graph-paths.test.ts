/**
 * Lane mapping for paths a framework puts punctuation in, and for imports
 * written through a tsconfig `paths` alias. Both were `no lane` false
 * negatives in a Next.js App Router repo whose tests did name the files:
 *   - `app/(app)/recipes/page.tsx` named in a string (readFileSync) — the
 *     QUOTED literal pattern stopped at `(`, so the literal never matched;
 *   - `app/(app)/recipes/[id]/page.tsx` imported as `@/app/(app)/recipes/[id]/page`
 *     — `@/…` was resolved as a repo path, so it never matched a file.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { MAX_SOURCE_FILE_BYTES, MAX_TSCONFIG_EXTENDS, buildGraph, readRepoFile, testsFor } from '../lib/pregate/import-graph';
import { cleanup, commit, makeFixtureRepo, type FixtureRepo } from './helpers/pregate-fixture';

const repos: FixtureRepo[] = [];
const fixture = () => { const r = makeFixtureRepo(); repos.push(r); return r; };
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

describe('import graph: route-group / dynamic-segment paths and tsconfig path aliases', () => {
  test('a repo-path literal containing ( ) [ ] maps to the file it names', () => {
    const repo = fixture();
    commit(repo, {
      'app/(app)/recipes/page.tsx': 'export default function P() { return null }\n',
      'app/(app)/recipes/[id]/page.tsx': 'export default function D() { return null }\n',
      'app/[[...slug]]/page.tsx': 'export default function C() { return null }\n',
      'test/pages.test.ts': "import { readFileSync } from 'node:fs';\nfor (const f of ['app/(app)/recipes/page.tsx', 'app/(app)/recipes/[id]/page.tsx', 'app/[[...slug]]/page.tsx']) readFileSync(f, 'utf8');\n",
    });
    const g = buildGraph(repo.work);
    expect(testsFor(g, 'app/(app)/recipes/page.tsx').tests).toEqual(['test/pages.test.ts']);
    expect(testsFor(g, 'app/(app)/recipes/[id]/page.tsx').tests).toEqual(['test/pages.test.ts']);
    expect(testsFor(g, 'app/[[...slug]]/page.tsx').tests).toEqual(['test/pages.test.ts']);
  });

  test('a relative literal a test reads through new URL or readFileSync maps from the file that names it', () => {
    const repo = fixture();
    commit(repo, {
      'ship/sections/pr-body.md.tmpl': '## Summary\n',
      'ship/sections/other.md.tmpl': '## Other\n',
      'docs/guide.md': '# guide\n',
      'test/publication.test.ts': "import { readFileSync } from 'node:fs';\nreadFileSync(new URL('../ship/sections/pr-body.md.tmpl', import.meta.url), 'utf8');\nreadFileSync('./../docs/guide.md', 'utf8');\n",
      'test/nested/deep.test.ts': "import { readFileSync } from 'node:fs';\nreadFileSync('../../ship/sections/other.md.tmpl', 'utf8');\n",
    });
    const g = buildGraph(repo.work);
    expect(testsFor(g, 'ship/sections/pr-body.md.tmpl').tests).toEqual(['test/publication.test.ts']);
    expect(testsFor(g, 'docs/guide.md').tests).toEqual(['test/publication.test.ts']);
    expect(testsFor(g, 'ship/sections/other.md.tmpl').tests).toEqual(['test/nested/deep.test.ts']);
    // A relative literal that climbs out of the repository names nothing.
    commit(repo, { 'test/escape.test.ts': "import { readFileSync } from 'node:fs';\nreadFileSync('../../../ship/sections/pr-body.md.tmpl', 'utf8');\n" });
    expect(testsFor(buildGraph(repo.work), 'ship/sections/pr-body.md.tmpl').tests).toEqual(['test/publication.test.ts']);
  });

  test('a dotfile named by a quoted literal or a join() maps, relative or from the repo root', () => {
    const repo = fixture();
    commit(repo, {
      '.gitleaks.toml': 'title = "x"\n',
      '.github/workflows/ci.yml': 'on: push\n',
      'test/relative.test.ts': "import { readFileSync } from 'node:fs';\nreadFileSync(new URL('../.gitleaks.toml', import.meta.url), 'utf8');\n",
      'test/rooted.test.ts': "import { readFileSync } from 'node:fs';\nreadFileSync('.gitleaks.toml', 'utf8');\n",
      'test/joined.test.ts': "import { join } from 'node:path';\nimport { readFileSync } from 'node:fs';\nreadFileSync(join('.github', 'workflows', 'ci.yml'), 'utf8');\n",
    });
    const g = buildGraph(repo.work);
    expect(testsFor(g, '.gitleaks.toml').tests).toEqual(['test/relative.test.ts', 'test/rooted.test.ts']);
    expect(testsFor(g, '.github/workflows/ci.yml').tests).toEqual(['test/joined.test.ts']);
  });

  test('a dot-led literal keeps the edges the base found: no swallowed quote, fixture dotfiles still map', () => {
    const repo = fixture();
    commit(repo, {
      'test/fixtures/x.md': 'x\n',
      '.github/workflows/ci.yml': 'on: push\n',
      'test/.github/workflows/ci.yml': 'on: push\n',
      'test/method.test.ts': "const d = 'a';\nexport const hit = `${d}`.includes('test/fixtures/x.md');\n",
      'test/config.test.ts': "import { join } from 'node:path';\nimport { readFileSync } from 'node:fs';\nreadFileSync(join(__dirname, '.github', 'workflows', 'ci.yml'), 'utf8');\n",
    });
    const g = buildGraph(repo.work);
    expect(testsFor(g, 'test/fixtures/x.md').tests).toEqual(['test/method.test.ts']);
    expect(testsFor(g, 'test/.github/workflows/ci.yml').tests).toEqual(['test/config.test.ts']);
    expect(testsFor(g, '.github/workflows/ci.yml').tests).toEqual(['test/config.test.ts']);
  });

  test('a dot-led literal that names no repo file adds no edge (extensions, missing dotfiles)', () => {
    const repo = fixture();
    commit(repo, {
      'lib/plan.ts': 'export const plan = 1;\n',
      'test/ext.test.ts': "const exts = ['.ts', '.md', '.env', '../.missing.toml', '.github'];\nexport { exts };\n",
    });
    const g = buildGraph(repo.work);
    expect(testsFor(g, 'lib/plan.ts').tests).toEqual([]);
    expect([...g.reverse.values()].flat().filter(e => e.from === 'test/ext.test.ts')).toEqual([]);
  });

  test('a relative import of a bracketed path already maps (control: the import scanner is not the bug)', () => {
    const repo = fixture();
    commit(repo, {
      'app/(app)/recipes/[id]/page.tsx': 'export default function D() { return null }\n',
      'test/detail.test.tsx': "import D from '../app/(app)/recipes/[id]/page';\nD();\n",
    });
    expect(testsFor(buildGraph(repo.work), 'app/(app)/recipes/[id]/page.tsx').tests).toEqual(['test/detail.test.tsx']);
  });

  test('an import through a tsconfig paths alias (JSONC, with comments and a trailing comma) maps; so does a vi.mock of it', () => {
    const repo = fixture();
    commit(repo, {
      'tsconfig.json': '{\n  // Next.js default\n  "compilerOptions": {\n    "baseUrl": ".",\n    "paths": { "@/*": ["./*"], "~lib/*": ["lib/*"], },\n  },\n}\n',
      'app/(app)/recipes/[id]/page.tsx': 'export default function D() { return null }\n',
      'lib/plan.ts': 'export const plan = 1;\n',
      'lib/mocked.ts': 'export const m = 1;\n',
      'test/detail.test.tsx': "import D from '@/app/(app)/recipes/[id]/page';\nimport { plan } from '~lib/plan';\nvi.mock('@/lib/mocked', () => ({}));\nD(); plan;\n",
    });
    const g = buildGraph(repo.work);
    expect(testsFor(g, 'app/(app)/recipes/[id]/page.tsx').tests).toEqual(['test/detail.test.tsx']);
    expect(testsFor(g, 'lib/plan.ts').tests).toEqual(['test/detail.test.tsx']);
    expect(testsFor(g, 'lib/mocked.ts').tests).toEqual(['test/detail.test.tsx']);
  });

  test('without a tsconfig an @scope/pkg import still resolves to nothing (no new false edges)', () => {
    const repo = fixture();
    commit(repo, {
      'lib/plan.ts': 'export const plan = 1;\n',
      'test/scoped.test.ts': "import { x } from '@scope/plan';\nx;\n",
    });
    expect(testsFor(buildGraph(repo.work), 'lib/plan.ts').tests).toEqual([]);
  });
});

describe('import graph: a nested tsconfig governs the files under it', () => {
  // Value: protects=an `@/` import inside a monorepo app resolves through that app's own tsconfig `paths`, so its source maps to
  //   its tests; fails_when=only the root config is read again (every touched app file PREGATE_NO_LANE) or a nested extends leaves
  //   the repo; why_new=only root configs were tested (gstack#4462); seam=none; no_claim=TS project references, symlinked configs
  test('an alias in a nested tsconfig maps a source file under it to the test that imports it', () => {
    const repo = fixture();
    commit(repo, {
      'apps/mobile/tsconfig.json': '{ "extends": "expo/tsconfig.base", "compilerOptions": { "strict": true, "paths": { "@/*": ["./src/*"] } } }\n',
      'apps/mobile/src/media/close-bar.tsx': 'export const CloseBar = () => null;\n',
      'apps/mobile/src/media/close-bar.test.tsx': "import { CloseBar } from '@/media/close-bar';\nCloseBar;\n",
    });
    const g = buildGraph(repo.work);
    expect(testsFor(g, 'apps/mobile/src/media/close-bar.tsx').tests).toEqual(['apps/mobile/src/media/close-bar.test.tsx']);
    expect(g.aliasNotes).toContain('apps/mobile/tsconfig.json extends expo/tsconfig.base: not a relative path, not followed');
  });

  test('a nested config without paths or baseUrl defers to the root; a sibling app keeps its own alias', () => {
    const repo = fixture();
    commit(repo, {
      'tsconfig.json': '{ "compilerOptions": { "paths": { "@/*": ["src/*"] } } }\n',
      'src/x.ts': 'export const x = "root";\n',
      'test/x.test.ts': "import { x } from '@/x';\nx;\n",
      'packages/core/tsconfig.json': '{ "compilerOptions": { "strict": true } }\n',
      'packages/core/test/x.test.ts': "import { x } from '@/x';\nx;\n",
      'apps/web/tsconfig.json': '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["lib/*"] } } }\n',
      'apps/web/lib/x.ts': 'export const x = "web";\n',
      'apps/web/test/x.test.ts': "import { x } from '@/x';\nx;\n",
    });
    const g = buildGraph(repo.work);
    expect(testsFor(g, 'src/x.ts').tests).toEqual(['packages/core/test/x.test.ts', 'test/x.test.ts']);
    expect(testsFor(g, 'apps/web/lib/x.ts').tests).toEqual(['apps/web/test/x.test.ts']);
  });

  test('a nested config takes paths through a relative extends, joined relative to the config that declares them', () => {
    const repo = fixture();
    commit(repo, {
      'tsconfig.base.json': '{ "compilerOptions": { "paths": { "#core/*": ["packages/core/src/*"] } } }\n',
      'apps/api/tsconfig.json': '{ "extends": "../../tsconfig.base.json" }\n',
      'packages/core/src/plan.ts': 'export const plan = 1;\n',
      'apps/api/test/plan.test.ts': "import { plan } from '#core/plan';\nplan;\n",
    });
    expect(testsFor(buildGraph(repo.work), 'packages/core/src/plan.ts').tests).toEqual(['apps/api/test/plan.test.ts']);
  });

  test('a repo whose only config is at the root resolves every file through the root config, as before', () => {
    const repo = fixture();
    commit(repo, {
      'tsconfig.json': '{ "extends": "@tsconfig/node22", "compilerOptions": { "baseUrl": ".", "paths": { "~lib/*": ["lib/*"] } } }\n',
      'lib/plan.ts': 'export const plan = 1;\n',
      'apps/api/test/plan.test.ts': "import { plan } from '~lib/plan';\nplan;\n",
    });
    const g = buildGraph(repo.work);
    expect(g.aliasNotes).toEqual(['tsconfig.json extends @tsconfig/node22: not a relative path, not followed']);
    expect(testsFor(g, 'lib/plan.ts').tests).toEqual(['apps/api/test/plan.test.ts']);
  });

  test('a nested extends that climbs out of the repository is not followed, even when the file exists there', () => {
    const repo = fixture();
    fs.writeFileSync(path.join(repo.root, 'outside.json'), '{ "compilerOptions": { "paths": { "#core/*": ["packages/core/src/*"] } } }\n');
    commit(repo, {
      'apps/api/tsconfig.json': '{ "extends": "../../../outside.json" }\n',
      'packages/core/src/plan.ts': 'export const plan = 1;\n',
      'apps/api/test/plan.test.ts': "import { plan } from '#core/plan';\nplan;\n",
    });
    const g = buildGraph(repo.work);
    expect(testsFor(g, 'packages/core/src/plan.ts').tests).toEqual([]);
    expect(g.aliasNotes).toEqual(['apps/api/tsconfig.json extends ../../../outside.json: outside the repo or a cycle, not followed']);
  });

  test.skipIf(process.platform === 'win32')('a nested tsconfig that is a symlink to a file outside the repository is not read', () => {
    const repo = fixture();
    fs.writeFileSync(path.join(repo.root, 'outside.json'), '{ "compilerOptions": { "paths": { "#core/*": ["../../packages/core/src/*"] } } }\n');
    fs.mkdirSync(path.join(repo.work, 'apps', 'api'), { recursive: true });
    fs.symlinkSync(path.join(repo.root, 'outside.json'), path.join(repo.work, 'apps', 'api', 'tsconfig.json'));
    commit(repo, {
      'packages/core/src/plan.ts': 'export const plan = 1;\n',
      'apps/api/test/plan.test.ts': "import { plan } from '#core/plan';\nplan;\n",
    });
    expect(testsFor(buildGraph(repo.work), 'packages/core/src/plan.ts').tests).toEqual([]);
  });
});

describe('import graph: alias precedence, extends and the no-lane explanation', () => {
  const twoAliases = (specificFirst: boolean) => {
    const specific = '"@/lib/*": ["src/lib/*"]';
    const broad = '"@/*": ["./*"]';
    return `{ "compilerOptions": { "paths": { ${specificFirst ? `${specific}, ${broad}` : `${broad}, ${specific}`} } } }\n`;
  };

  for (const specificFirst of [true, false]) {
    test(`overlapping aliases pick the most specific pattern when both targets exist (${specificFirst ? 'specific' : 'broad'} key first)`, () => {
      const repo = fixture();
      commit(repo, {
        'tsconfig.json': twoAliases(specificFirst),
        'lib/x.ts': 'export const x = "root";\n',
        'src/lib/x.ts': 'export const x = "src";\n',
        'test/x.test.ts': "import { x } from '@/lib/x';\nx;\n",
      });
      const g = buildGraph(repo.work);
      expect(testsFor(g, 'src/lib/x.ts').tests).toEqual(['test/x.test.ts']);
      expect(testsFor(g, 'lib/x.ts').tests).toEqual([]);
    });
  }

  test('an exact alias wins over a wildcard that also matches', () => {
    const repo = fixture();
    commit(repo, {
      'tsconfig.json': '{ "compilerOptions": { "paths": { "@/*": ["./*"], "@/env": ["src/env.ts"] } } }\n',
      'env.ts': 'export const env = 1;\n',
      'src/env.ts': 'export const env = 2;\n',
      'test/env.test.ts': "import { env } from '@/env';\nenv;\n",
    });
    const g = buildGraph(repo.work);
    expect(testsFor(g, 'src/env.ts').tests).toEqual(['test/env.test.ts']);
    expect(testsFor(g, 'env.ts').tests).toEqual([]);
  });

  test('a later target is the fallback when the first target does not exist', () => {
    const repo = fixture();
    commit(repo, {
      'tsconfig.json': '{ "compilerOptions": { "paths": { "@/*": ["src/*", "generated/*"] } } }\n',
      'generated/api.ts': 'export const api = 1;\n',
      'test/api.test.ts': "import { api } from '@/api';\napi;\n",
    });
    expect(testsFor(buildGraph(repo.work), 'generated/api.ts').tests).toEqual(['test/api.test.ts']);
  });

  test('when the chosen alias resolves nothing, every plausible reading gains the edge (uncertainty selects more)', () => {
    const repo = fixture();
    commit(repo, {
      'tsconfig.json': '{ "compilerOptions": { "paths": { "@/ui/*": ["packages/ui/*"], "@/*": ["src/*"] } } }\n',
      'src/ui/button.ts': 'export const b = 1;\n',
      'test/button.test.ts': "import { b } from '@/ui/button';\nb;\n",
    });
    expect(testsFor(buildGraph(repo.work), 'src/ui/button.ts').tests).toEqual(['test/button.test.ts']);
  });

  test('a relative extends chain supplies paths and baseUrl relative to the config that declares them', () => {
    const repo = fixture();
    commit(repo, {
      'tsconfig.json': '{ "extends": "./config/tsconfig.base", "compilerOptions": { "strict": true } }\n',
      'config/tsconfig.base.json': '{ "extends": "./tsconfig.paths.json" }\n',
      'config/tsconfig.paths.json': '{ "compilerOptions": { "baseUrl": "..", "paths": { "#lib/*": ["lib/*"] } } }\n',
      'lib/plan.ts': 'export const plan = 1;\n',
      'test/plan.test.ts': "import { plan } from '#lib/plan';\nplan;\n",
    });
    expect(testsFor(buildGraph(repo.work), 'lib/plan.ts').tests).toEqual(['test/plan.test.ts']);
  });

  test('trailing commas are dropped by the tokenizer, never inside a string', () => {
    const repo = fixture();
    commit(repo, {
      'tsconfig.json': '{ "compilerOptions": { "paths": { "~a,]/*": ["lib/*",], }, }, }\n',
      'lib/plan.ts': 'export const plan = 1;\n',
      'test/plan.test.ts': "import { plan } from '~a,]/plan';\nplan;\n",
    });
    expect(testsFor(buildGraph(repo.work), 'lib/plan.ts').tests).toEqual(['test/plan.test.ts']);
  });

  test('an extends chain past the depth limit is named in the no-lane explanation, with the unresolved specifiers', () => {
    const repo = fixture();
    const files: Record<string, string> = {
      'tsconfig.json': '{ "extends": "./c1.json" }\n',
      'lib/plan.ts': 'export const plan = 1;\n',
      'test/plan.test.ts': "import { plan } from '#lib/plan';\nimport { gone } from '../lib/gone';\nimport { expect } from 'bun:test';\nimport React from 'react';\nplan; gone; expect; React;\n",
    };
    for (let i = 1; i <= MAX_TSCONFIG_EXTENDS; i++) files[`c${i}.json`] = `{ "extends": "./c${i + 1}.json" }\n`;
    files[`c${MAX_TSCONFIG_EXTENDS + 1}.json`] = '{ "compilerOptions": { "paths": { "#lib/*": ["lib/*"] } } }\n';
    commit(repo, files);
    const m = testsFor(buildGraph(repo.work), 'lib/plan.ts');
    expect(m.tests).toEqual([]);
    const text = m.provenance.join('\n');
    expect(text).toContain(`tsconfig extends depth limit ${MAX_TSCONFIG_EXTENDS}`);
    expect(text).toContain("test/plan.test.ts: '#lib/plan' '../lib/gone'");
    expect(text).not.toContain("'react'");
    expect(text).not.toContain("'bun:test'");
    expect(text).toContain('declare the file under dependencies in .gstack/pregate.json, or report the resolver gap');
  });
});

describe('import graph: NodeNext specifiers written with the emitted extension (#4398)', () => {
  // Value: protects=NodeNext `./x.js` specifiers map to x.ts or x.tsx (and .jsx→.tsx, .mjs→.mts), directly and transitively, the
  //   import resolves to the .ts source over a .js twin as in tsc (the twin keeps its literal edge), and a filesystem literal naming
  //   a `.js` directory keeps that directory;
  //   fails_when=the .js→.ts rewrite is removed, runs after the as-written lookup, or applies to literals;
  //   why_new=no case covered emitted-extension imports; seam=none; no_claim=bundler-specific resolution beyond the TS rewrite
  test('a NodeNext import written with the emitted .js extension maps to its .ts source', () => {
    const repo = fixture();
    commit(repo, {
      'src/leaf.ts': 'export const leaf = 1;\n',
      'src/mid.ts': "import { leaf } from './leaf.js';\nexport const mid = leaf;\n",
      'src/view.tsx': 'export const View = () => null;\n',
      'src/esm.mts': 'export const esm = 1;\n',
      'src/both.js': 'export const both = 1;\n',
      'src/both.ts': 'export const both = 2;\n',
      'src/panel.tsx': 'export const Panel = () => null;\n',
      'tests/fixtures/config.js/a.json': '{}\n',
      'tests/fixtures/config.ts': 'export const config = 1;\n',
      'tests/fixture.ts': "export { mid } from '../src/mid.js';\n",
      'tests/app.test.ts': "import { readdirSync } from 'node:fs';\nimport { mid } from './fixture.js';\nimport { View } from '../src/view.jsx';\nimport { esm } from '../src/esm.mjs';\nimport { both } from '../src/both.js';\nimport { Panel } from '../src/panel.js';\nvoid [mid, View, esm, both, Panel, readdirSync('tests/fixtures/config.js')];\n",
    });
    const g = buildGraph(repo.work);
    for (const f of ['tests/fixture.ts', 'src/mid.ts', 'src/leaf.ts', 'src/view.tsx', 'src/esm.mts', 'src/both.ts', 'src/both.js', 'src/panel.tsx', 'tests/fixtures/config.js/a.json']) expect(testsFor(g, f).tests).toEqual(['tests/app.test.ts']);
    expect(testsFor(g, 'src/both.ts').provenance).toEqual(['tests/app.test.ts ← src/both.ts (import)']);
    expect(testsFor(g, 'tests/fixtures/config.ts').tests).toEqual([]);
  });
});

describe('import graph: bounded >1 MiB–4 MiB text sources and binary/oversize skip', () => {
  // Value: protects=legitimate >1 MiB–4 MiB TS modules still resolve forward and transitive reverse edges to their tests while files
  //   over MAX_SOURCE_FILE_BYTES (4 MiB) or containing binary NUL bytes are skipped cleanly;
  //   fails_when=readRepoFile drops back to 1 MiB or buildGraph drops back to 2 MiB or reads binary NUL files as text;
  //   why_new=no import-graph test exercised multi-MiB source files or NUL-byte rejection; seam=none; no_claim=files over 4 MiB
  test('a ~1.06 MiB and ~2.5 MiB TS module keeps test-lane selection while >4 MiB and binary files return null', () => {
    const repo = fixture();
    const makeBig = (target: number, header: string) => {
      const parts = [header];
      let len = Buffer.byteLength(header);
      for (let i = 0; len < target; i++) {
        const line = `export const entry_${String(i).padStart(5, '0')} = ${i}; // ${'a'.repeat(70)}\n`;
        parts.push(line);
        len += Buffer.byteLength(line);
      }
      return parts.join('');
    };
    const big106 = makeBig(1_055_000, "import { helperA } from './helper-a';\nexport const runA = () => helperA();\n");
    const big250 = makeBig(2_600_000, "import { helperB } from './helper-b';\nexport const runB = () => helperB();\n");
    commit(repo, {
      'src/helper-a.ts': 'export const helperA = () => 1;\n',
      'src/helper-b.ts': 'export const helperB = () => 2;\n',
      'src/large-module.ts': big106,
      'src/mid-large-module.ts': big250,
      'test/large-module.test.ts': "import { runA } from '../src/large-module';\nimport { runB } from '../src/mid-large-module';\nvoid [runA, runB];\n",
    });

    const g = buildGraph(repo.work);
    expect(testsFor(g, 'src/large-module.ts').tests).toEqual(['test/large-module.test.ts']);
    expect(testsFor(g, 'src/helper-a.ts').tests).toEqual(['test/large-module.test.ts']);
    expect(testsFor(g, 'src/mid-large-module.ts').tests).toEqual(['test/large-module.test.ts']);
    expect(testsFor(g, 'src/helper-b.ts').tests).toEqual(['test/large-module.test.ts']);

    expect(readRepoFile(repo.work, 'src/large-module.ts')).toContain('helperA');
    fs.writeFileSync(path.join(repo.work, 'src/too-big.ts'), '// ' + 'x'.repeat(MAX_SOURCE_FILE_BYTES) + '\n');
    expect(readRepoFile(repo.work, 'src/too-big.ts')).toBeNull();
    fs.writeFileSync(path.join(repo.work, 'src/binary.ts'), Buffer.concat([Buffer.from("import './helper-a';\n"), Buffer.from([0x00])]));
    expect(readRepoFile(repo.work, 'src/binary.ts')).toBeNull();
  });

  test.skipIf(process.platform === 'win32')('a source symlink resolving outside the repo is skipped by buildGraph', () => {
    const repo = fixture();
    commit(repo, {
      'src/helper-a.ts': 'export const helperA = () => 1;\n',
      'test/helper-a.test.ts': "import { helperA } from '../src/helper-a';\nvoid helperA;\n",
    });
    const outside = path.join(repo.root, 'outside-graph.ts');
    fs.writeFileSync(outside, "import './helper-a';\nexport const leaked = 1;\n");
    fs.symlinkSync(outside, path.join(repo.work, 'src/ext-link.ts'));
    commit(repo, { 'test/ext-link.test.ts': "import '../src/ext-link';\n" });
    const g = buildGraph(repo.work);
    expect(testsFor(g, 'src/helper-a.ts').tests).toEqual(['test/helper-a.test.ts']);
  });
});
