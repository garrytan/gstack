import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DEFAULT_POLICY, MERGE_KEY_VERSION } from '../lib/ship-policy';
import { host, repo as passRepo, runPass } from './helpers/review-pass-harness';

const big = (n: number) => Array.from({ length: n }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n';

describe.skipIf(process.platform === 'win32')('no code leaves for another model when outside reviews are off', () => {
  const triggers: Array<[string, Record<string, string>, string, (p: any) => boolean, string[]?]> = [
    ['security code', { 'src/auth/session.ts': big(40) }, '0', p => p.risk.includes('auth')],
    ["the repository's own checks", { '.github/workflows/ci.yml': 'on: push\njobs: {}\n' }, '1', p => p.class === 'gate'],
    ['published numbers', { 'docs/guide.md': 'Recall is 95% on the 100-question set.\n' }, '0', p => p.numbers.publishes],
    ['ordinary code after a critical finding', { 'src/a.ts': big(40) }, '0', p => p.class === 'code' && !p.risk.length, ['--critical-found']],
    ['ordinary code after a fix', { 'src/a.ts': big(40) }, '0', p => p.class === 'code' && !p.risk.length, ['--pass', '1', '--last', 'full', '--fixed-blocking']],
    ['ordinary code with --depth-floor standard', { 'src/a.ts': big(40) }, '0', p => p.class === 'code' && !p.risk.length, ['--depth-floor', 'standard']],
    ['ordinary code with --depth-floor full', { 'src/a.ts': big(40) }, '0', p => p.class === 'code' && !p.risk.length, ['--depth-floor', 'full']],
  ];
  for (const [name, files, tagged, hit, flags = []] of triggers) test(`with codex_reviews: disabled, ${name} sends nothing to another model, whatever review.reader_model says`, async () => {
    for (const [setting, reader_model] of [['enabled', 'lane'], ['disabled', 'lane'], ['disabled', 'cross-family'], ['disabled', 'openai/gpt-6.3-astra']] as const) {
      const { dir, env } = passRepo(), out = path.join(dir, '.state/run/p1');
      const put = (file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
      const git = (...args: string[]) => { const r = spawnSync('git', args, { cwd: dir, env, encoding: 'utf8', timeout: 30_000 }); expect(r.status, r.stderr).toBe(0); };
      git('checkout', '-q', 'main');
      put('.gstack/ship-policy.json', JSON.stringify({ ...DEFAULT_POLICY, min_gstack_version: MERGE_KEY_VERSION, review: { ...DEFAULT_POLICY.review, reader_model } }));
      git('add', '-A'); git('commit', '-qm', 'policy'); git('checkout', '-qB', 'feat');
      for (const [file, text] of Object.entries(files)) put(file, text);
      git('add', '-A'); git('commit', '-qm', 'change');
      put('.state/config.yaml', `codex_reviews: ${setting}\n`);
      const planned = spawnSync(path.join(import.meta.dir, '..', 'bin', 'gstack-review-plan'), ['--base', 'main', '--gate-tagged', tagged, ...flags, '--json'], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });
      expect(planned.status, planned.stderr).toBe(0);
      expect(hit(JSON.parse(planned.stdout))).toBe(true);
      const h = host(dir, env), input = { base: 'main', out, pass: 'p1', planFlags: ['--gate-tagged', tagged, ...flags] };
      const said = [await runPass(h, input), await runPass(h, { ...input, stage: 'voices' })].join('\n');
      const other = h.creates.filter(c => c.title.includes('outside-voice') || !String((c.model as { model_id?: string } | undefined)?.model_id ?? 'anthropic/').startsWith('anthropic/'));
      expect([setting, reader_model, other.length > 0], said).toEqual([setting, reader_model, setting === 'enabled']);
    }
  }, 180_000);
});
