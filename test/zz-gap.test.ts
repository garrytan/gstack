/**
 * A HIGH or CRITICAL finding is logged under the category its review recorded (docs/review-policy.md#the-blocking-floor).
 *
 * Every case drives the real commands in a throwaway repository: gstack-review-dispatch, gstack-review-log and gstack-review-scope
 * summary. Reader replies are canned; no model runs.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { checkoutTree } from '../lib/review-brief';
import { readManifest } from '../lib/review-pass';
import { runScriptSync } from '../lib/script-invocation';
import { gitArgvIn } from './helpers/scratch-repo';
import { saveReaderAnswers } from './helpers/reviewer-answer';

const BIN = path.join(path.resolve(import.meta.dir, '..'), 'bin');
const onPosix = process.platform === 'win32' ? describe.skip : describe;
const tmps: string[] = [];
afterEach(() => { for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

type Finding = Record<string, unknown>;

function branch() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lfc-'));
  tmps.push(root);
  const work = path.join(root, 'w'), state = path.join(root, 's'), origin = path.join(root, 'o.git'), config = path.join(root, 'gitconfig');
  for (const d of [work, state, origin]) fs.mkdirSync(d);
  fs.writeFileSync(config, '[user]\n\tname = Test Author\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n');
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>), HOME: state, GSTACK_HOME: state, GSTACK_STATE_ROOT: state, GSTACK_STATE_DIR: state,
    GSTACK_APPROVALS_MIRROR: '0', GSTACK_CAPY: '', GSTACK_SESSION_KIND: 'unattended', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: config,
  };
  const git = (...args: string[]): void => {
    const r = gitArgvIn(work, args, 30_000, env);
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  };
  const put = (file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(work, file)), { recursive: true }); fs.writeFileSync(path.join(work, file), text); };
  gitArgvIn(origin, ['init', '-q', '--bare', '-b', 'main'], 30_000, env);
  git('init', '-q', '-b', 'main');
  put('src/app.ts', 'export const one = 1;\nexport const two = 2;\nexport const three = 3;\n');
  put('src/other.ts', 'export const other = 1;\n');
  put('src/third.ts', 'export const third = 1;\n');
  git('add', '-A'); git('commit', '-qm', 'base'); git('remote', 'add', 'origin', origin); git('push', '-q', 'origin', 'main');
  git('checkout', '-qb', 'feat');
  put('src/app.ts', "export const one = 1;\nexport const two = 2;\nexport const three = 'three';\n");
  git('commit', '-qam', 'feature');
  const bin = (name: string, ...args: string[]) => {
    const r = runScriptSync(path.join(BIN, name), args, { cwd: work, env, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
    return { status: r.status, out: String(r.stdout ?? ''), err: String(r.stderr ?? '') };
  };
  const ok = (name: string, ...args: string[]) => { const r = bin(name, ...args); expect(r.status, `${name} ${args[0]}: ${r.err}${r.out}`).toBe(0); return r; };
  return { root, work, env, bin, ok };
}
type Branch = ReturnType<typeof branch>;

onPosix('a serious finding is logged under the category its review recorded', () => {
  /** One recorded pass whose first reader replies with `finding`, judged with `judged`; the other readers find nothing. */
  function recordPass(b: Branch, finding: string, judged: Finding = {}, name = 'merged.jsonl') {
    const out = path.join(b.root, 'run', 'p1'), merged = path.join(out, name), judgedFile = path.join(out, 'judged.jsonl');
    b.ok('gstack-review-dispatch', 'pass', '--base', 'main', '--out', out, '--pass', 'p1', '--', '--gate-tagged', '0');
    const mf = path.join(out, 'pass-manifest.json'), m = readManifest(mf);
    for (const [i, r] of m.readers.filter(x => x.file).entries()) {
      const who = ['--ledger', m.ledger, '--role', r.role ?? 'specialist', ...(r.name ? ['--name', r.name] : [])], reply = path.join(out, `reply-${i}.txt`);
      fs.writeFileSync(reply, `REVIEWED_TREE: ${checkoutTree(b.work)}\n\n${i ? 'NO FINDINGS' : finding}\nRecommendation: ship because nothing blocks\n`);
      b.ok('gstack-review-dispatch', 'sent', ...who, '--sent', r.file!);
      b.ok('gstack-review-dispatch', 'collect', ...who, '--output', reply, '--merged', merged, '--manifest', mf);
    }
    const found = fs.readFileSync(merged, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(found).toHaveLength(finding.split('\n').length);
    const judge = (extra: Finding, file = judgedFile) => {
      fs.writeFileSync(file, `${JSON.stringify({ id: found[0].id, severity: 'HIGH', ...extra })}\n`);
      const r = b.ok('gstack-review-dispatch', 'judge', '--ledger', m.ledger, '--merged', merged, '--judged', file);
      return r.out + r.err;
    };
    return { id: `p1/${found[0].id}`, ledger: m.ledger, judged: judgedFile, judge, said: judge(judged) };
  }
  const start = (b: Branch) => b.ok('gstack-review-log', '--start', 'review').out.trim().split('\n')[0]!;
  const log = (b: Branch, token: string, f: Finding, pass = 1) => b.bin('gstack-review-log', '--finish', token, JSON.stringify({
    skill: 'review', via: 'ship', pass, review_scope: 'frozen', status: 'clean', issues_found: 0, critical: 0, informational: 0, completed: true, converged: true, findings: [f],
  }));
  const noted = (id: string, o: Finding): Finding => ({ ledger_id: id, severity: 'HIGH', action: 'noted', blocking: false, ...o });
  const summary = (b: Branch, ...flags: string[]) => b.bin('gstack-review-scope', 'summary', ...flags, '--since', new Date(Date.now() - 60_000).toISOString(), '--run', path.join(b.root, 'run'), '--base', 'main').out;
  const PROSE = 'The projection discloses a private field. Severity: High';
  const specialist = (category: string) => JSON.stringify({ severity: 'HIGH', confidence: 9, path: 'src/app.ts', line: 3, category, summary: 'the projection discloses a private field', specialist: 'core' });

  for (const answer of [false, true]) test('gap '+answer, () => {
    const b = branch();
    const out = path.join(b.root, 'run', 'p1');
    const pass = recordPass(b, '1. src/app.ts:3: The total drops the last row. Severity: Critical\n2. src/app.ts:3: The total is slow on long lists. Severity: High');
    console.log(answer, pass.said, fs.readFileSync(path.join(out,'merged.jsonl'),'utf8').slice(0,1500));
    const r = log(b, start(b), { path: 'src/app.ts', line: 3, fingerprint: 'src/app.ts:3:performance', category: 'performance', severity: 'HIGH', action: 'fixed' });
    console.log(r.status, r.err);
    if (answer) saveReaderAnswers(b, ['src/app.ts:3:performance']);
    console.log(summary(b));
  }, 60000);
});
