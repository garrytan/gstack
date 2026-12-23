/** A throwaway repository with one feature commit whose reviews, plan and receipt run through the real commands. Reader replies are canned; no model runs. */
import { afterEach, expect } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runScriptSync } from '../../lib/script-invocation';
import { seedRecordedReview, withRecordedReview } from './recorded-review-fixture';
import { saveReaderAnswers } from './reviewer-answer';
import { gitArgvIn } from './scratch-repo';

export const BIN = path.join(path.resolve(import.meta.dir, '../..'), 'bin');
export const tmps: string[] = [];
let own: Record<string, string> = {};
/** Call once at the top of a test file that uses branch(), with what its commands run under. */
export const removeBranches = (env: Record<string, string>) => (own = env, afterEach(() => { for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true }); }));

export type Finding = Record<string, unknown>;
export const PRIVACY = 'src/app.ts:3:privacy';
export const CORRECTNESS = 'src/app.ts:3:correctness';
export const raised = (id: string, severity: string, o: Finding = {}): Finding => {
  const [file, line, category] = id.split(':');
  return { fingerprint: id, path: file, line: Number(line), category, severity, summary: 'the total drops the last row', blocking: true, action: 'open', ...o };
};
export const critical = raised(PRIVACY, 'CRITICAL');
export const blockingHigh = raised(CORRECTNESS, 'HIGH');
export const note = (id: string, severity = 'MEDIUM'): Finding => raised(id, severity, { blocking: false, action: 'noted' });

export function branch() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-'));
  tmps.push(root);
  const work = path.join(root, 'w'), state = path.join(root, 's'), origin = path.join(root, 'o.git'), config = path.join(root, 'gitconfig');
  for (const d of [work, state, origin]) fs.mkdirSync(d);
  fs.writeFileSync(config, '[user]\n\tname = Test Author\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n');
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>), HOME: state, GSTACK_HOME: state, GSTACK_STATE_ROOT: state, GSTACK_STATE_DIR: state,
    GSTACK_APPROVALS_MIRROR: '0', GSTACK_CAPY: '', ...own, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: config,
  };
  const git = (...args: string[]): string => {
    const r = gitArgvIn(work, args, 30_000, env);
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return String(r.stdout ?? '').trim();
  };
  const put = (file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(work, file)), { recursive: true }); fs.writeFileSync(path.join(work, file), text); };
  const app = (line3: string, line6 = 'six') => `export const one = 1;\nexport const two = 2;\nexport const three = '${line3}';\nexport const four = 4;\nexport const five = 5;\nexport const six = '${line6}';\n`;
  gitArgvIn(origin, ['init', '-q', '--bare', '-b', 'main'], 30_000, env);
  git('init', '-q', '-b', 'main');
  put('VERSION', '1.2.3.0\n');
  put('CHANGELOG.md', '# Changelog\n\n## [1.2.3.0] - 2026-10-01\n\n- base\n');
  put('.gstack/ship-policy.json', `${JSON.stringify({ bump: 'patch', queue_mode: 'stamp-at-merge', changelog: 'CHANGELOG.md', history: 'squash-ok' })}\n`);
  put('src/app.ts', app('base'));
  put('src/other.ts', 'export const other = 1;\n');
  put('src/kept.ts', 'export const kept = 1;\n');
  git('add', '-A'); git('commit', '-qm', 'base'); git('remote', 'add', 'origin', origin); git('push', '-q', 'origin', 'main');
  git('checkout', '-qb', 'feat');
  put('src/app.ts', app('broken')); put('src/other.ts', 'export const other = 2;\n');
  git('commit', '-qam', 'feature');
  const bin = (name: string, ...args: string[]) => {
    const r = runScriptSync(path.join(BIN, name), args, { cwd: work, env, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
    return { status: r.status, out: String(r.stdout ?? ''), err: String(r.stderr ?? '') };
  };
  const ok = (name: string, ...args: string[]) => { const r = bin(name, ...args); expect(r.status, `${name} ${args[0]}: ${r.err}${r.out}`).toBe(0); return r; };
  let since = new Date(Date.now() - 60_000).toISOString();
  const b = {
    root, work, env, git, bin, ok, app, put, log: () => path.join(state, 'projects', fs.readdirSync(path.join(state, 'projects'))[0]!, 'feat-reviews.jsonl'),
    head: () => git('rev-parse', 'HEAD'),
    commit: (file: string, text: string, message = 'change') => { put(file, text); git('commit', '-qam', message); },
    newRun: (at?: string) => { if (!at) Bun.sleepSync(1_100); since = at ?? new Date().toISOString(); },
    review: (findings: Finding[], o: { pass?: number; skill?: string; file?: boolean; recorded?: boolean; older?: boolean | string; asRead?: boolean } = {}) => {
      const answered = findings.filter(f => f.status === 'verified_closed').map(f => String(f.fingerprint));
      if (o.older) {
        b.review(findings.filter(f => f.status !== 'verified_closed'), { ...o, older: false });
        const rows = fs.readFileSync(b.log(), 'utf8').trim().split('\n'), last = JSON.parse(rows.pop()!), at = typeof o.older === 'string' ? o.older : '2026-12-22T12:00:00.000Z';
        fs.writeFileSync(b.log(), [...rows, JSON.stringify({ ...last, timestamp: at, review_binding: { ...last.review_binding, started_at: at }, closing_rule: undefined, findings })].map(r => `${r}\n`).join(''));
        return;
      }
      if (answered.length && !o.asRead) saveReaderAnswers({ work, env }, answered);
      const open = findings.filter(f => f.action === 'open'), skill = o.skill ?? 'review';
      if (o.recorded) seedRecordedReview({ work, env, root, pass: o.pass, row: null });
      const token = ok('gstack-review-log', '--start', skill).out.trim().split('\n')[0]!;
      if (o.file) {
        const file = path.join(state, `findings-${token}.jsonl`);
        fs.writeFileSync(file, findings.map(f => `${JSON.stringify(f)}\n`).join(''));
        ok('gstack-review-log', '--findings', file, JSON.stringify({ skill, via: 'ship', pass: o.pass ?? 1, review_scope: 'frozen', completed: true, converged: true }), '--finish', token);
        return;
      }
      ok('gstack-review-log', '--finish', token, JSON.stringify({
        skill, via: 'ship', pass: o.pass ?? 1, review_scope: 'frozen', status: open.length ? 'issues_found' : 'clean', issues_found: open.length,
        critical: open.filter(f => f.severity === 'CRITICAL').length, informational: 0, completed: true, converged: !open.length, findings,
      }));
    },
    closed: (finding: Finding, evidence: Finding = {}): Finding => ({
      ...finding, action: undefined, status: 'verified_closed',
      evidence: { revision_sha: git('rev-parse', 'HEAD'), reproducer_type: 'trace_or_diff_proof', reproducer_ref: 'src/app.ts:3', verification_receipt: 'reader: line 3 keeps every row', ...evidence },
    }),
    plan: () => JSON.parse(ok('gstack-review-plan', '--base', 'main', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--adversarial-ran', '--json').out),
    ship: (o: { ledgers?: string; body?: string; refused?: boolean } = {}) => {
      git('push', '-qf', 'origin', 'HEAD');
      const loop = path.join(root, 'loop.json'), body = path.join(root, 'body.md');
      fs.writeFileSync(body, `## Summary\n\nChange.\n${o.body ?? ''}`);
      const summary = (o.refused ? bin : ok)('gstack-review-scope', 'summary', '--since', since, ...(o.ledgers ? ['--run', o.ledgers] : ['--no-ledger']), '--base', 'main', '--out', loop);
      const write = ['write', '--base', 'main', '--session-kind', 'unattended', '--review-loop', `@${loop}`, '--body', body];
      const w = withRecordedReview({ root, env }, 'gstack-ship-receipt', write, {}, work, () => { const { err, ...x } = bin('gstack-ship-receipt', ...write); return { ...x, stderr: err }; });
      return { status: w.status, err: summary.err + w.stderr, written: fs.readFileSync(body, 'utf8').includes('```gstack-ship-receipt') };
    },
  };
  return b;
}
export type Branch = ReturnType<typeof branch>;

export function expectRefused(b: Branch, id: string): void {
  const r = b.ship();
  expect(r.written, r.err).toBe(false);
  expect(r.status).not.toBe(0);
  expect(r.err).toContain('RECEIPT_BLOCKER_OPEN');
  expect(r.err).toContain(id);
  expect(b.plan().next.step).not.toBe('done');
}
export function expectShips(b: Branch): void {
  expect(b.plan().next.step).toBe('done');
  const r = b.ship();
  expect(r.err).not.toContain('RECEIPT_BLOCKER_OPEN');
  expect(r.written, r.err).toBe(true);
}
