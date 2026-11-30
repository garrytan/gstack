/**
 * The Capy pass program writes its files through the shell, so it runs on Capy lanes whose model family has no
 * capy.write tool (OpenAI-model lanes expose apply.patch instead; #4899).
 * Shared fixtures live in test/helpers/review-pass-harness.ts.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { withWorkspace } from '../lib/review-brief';
import { repo, host, runPass } from './helpers/review-pass-harness';

const TRICKY = 'it\'s "quoted" $HOME ${PATH} `id` $(id) !! \\n %s %% ü 🚀\n\ttabbed line\r\nlast line without newline';
const big = (seed: string) => Array.from({ length: 3000 }, (_, i) => i + ': ' + seed).join('\n');

describe('the pass program writes its files without capy.write (#4899)', () => {
  const lanes = [
    ['an OpenAI-model lane, where capy.write is an unknown tool', 'unknown'],
    ['a lane with no capy.write property at all', 'absent'],
    ['a lane that has capy.write', 'present'],
  ] as const;
  // Value: protects=/gstack-ship's review pass runs on every Capy lane model family: the extras manifest, the sent brief and each reader's reply land byte-exact in directories that did not exist, whatever quotes, dollar signs, backticks, newlines or size they hold; fails_when=the program calls tools.capy.write (STOP: pass program error: Unknown tool: capy.write on an openai/gpt-6.2-astra lane), or its shell write expands, truncates or re-encodes the content;
  //   why_new=#4899; seam=lib/capy-review-pass.js file writes; no_claim=the other tools an OpenAI-model lane resolves, which #4899 lists by name only
  for (const [lane, write] of lanes) {
    test('Step 14.5 audit pass on ' + lane + ': extras, sent brief and reply are written byte-exact into new nested directories', async () => {
      const { dir, env } = repo();
      const out = path.join(dir, ".state/run/it's a $dir/`nested`/docs");
      const prompts = path.join(dir, '.state/prompts');
      fs.mkdirSync(prompts, { recursive: true });
      const promptText = 'Run Step 14.5 as written.\n' + TRICKY + '\n' + big(TRICKY) + '\n';
      fs.writeFileSync(path.join(prompts, 'docs.prompt.md'), promptText);
      const reply = 'DOCS: README updated\n' + TRICKY + '\n' + big('reply ' + TRICKY);
      const h = host(dir, env, { write, output: t => (t.endsWith('audit/docs') ? reply : 'NO FINDINGS') });
      const extras = [{ name: 'docs', prompt_file: path.join(prompts, 'docs.prompt.md'), first: true }];
      const res = await runPass(h, { base: 'main', out, pass: 'w1docs', step: '14.5', extras });
      expect(res).not.toContain('STOP:');
      expect(res).toContain('NEXT: apply the docs audit (Step 14.5)');
      expect(h.writes).toEqual([]);
      expect(JSON.parse(fs.readFileSync(path.join(out, 'extras.json'), 'utf8'))).toEqual(extras);
      const brief = withWorkspace(promptText, fs.realpathSync(dir));
      expect(Buffer.byteLength(brief)).toBeGreaterThan(200_000);
      expect(h.creates.map(c => c.prompt)).toEqual([brief]);
      const sent = fs.readdirSync(path.join(out, 'sent'));
      expect(sent.length).toBe(1);
      expect(fs.readFileSync(path.join(out, 'sent', sent[0]!), 'utf8')).toBe(brief);
      const replyFile = fs.readdirSync(path.join(out, 'out')).filter(f => f.endsWith('.txt'));
      expect(replyFile.length).toBe(1);
      expect(fs.readFileSync(path.join(out, 'out', replyFile[0]!), 'utf8')).toBe(h.creates[0]!.summary!);
      expect(h.creates[0]!.summary!.endsWith(reply)).toBe(true);
    }, 240_000);
  }

  const blockers = [
    ['a file where its directory belongs', (out: string) => fs.writeFileSync(path.join(out, 'sent'), 'kept'), 'sent'],
    ['a directory at its own path', (out: string) => fs.mkdirSync(path.join(out, 'sent', 'audit_docs.txt'), { recursive: true }), 'sent/audit_docs.txt'],
  ] as const;
  // Value: protects=a file the pass cannot write stops it before any reader starts, naming the file, and leaves what was in the way untouched; fails_when=put() ignores the shell's exit code, or moves the brief inside a directory at the file's path and exits 0, so a reader is created on a brief that was never recorded as sent;
  //   why_new=#4899 review (put's failure branch; the second-model review's directory-destination case); seam=lib/capy-review-pass.js file writes; no_claim=which disk errors a Capy machine reports
  for (const [what, block, blocked] of blockers) {
    test('a write the shell refuses (' + what + ') stops the pass before any reader is created', async () => {
      const { dir, env } = repo();
      const out = path.join(dir, '.state/run/blocked');
      fs.mkdirSync(out, { recursive: true });
      block(out);
      fs.writeFileSync(path.join(out, 'docs.prompt.md'), 'Run Step 14.5 as written.\n');
      const h = host(dir, env);
      const res = await runPass(h, { base: 'main', out, pass: 'w2docs', step: '14.5', extras: [{ name: 'docs', prompt_file: path.join(out, 'docs.prompt.md'), first: true }] });
      expect(res).toContain('STOP: pass program error: writing ' + out + '/sent/audit_docs.txt exited ');
      expect(h.creates).toEqual([]);
      if (blocked === 'sent') expect(fs.readFileSync(path.join(out, 'sent'), 'utf8')).toBe('kept');
      else expect(fs.readdirSync(path.join(out, blocked))).toEqual([]);
    }, 240_000);
  }
});
