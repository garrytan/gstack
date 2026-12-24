/**
 * GST-4140: an outside voice from the lane's own model family is one voice, never outside coverage. gstack-review-dispatch collect
 * refuses it and records the provider, model and family of every outside read; verify prints OUTSIDE_VOICE_RECORD: for the
 * receipt; gstack-ship-receipt write records it as outside_voice and refuses a same-family completed read. Missing coverage
 * stays unavailable or skipped and never blocks.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runScriptSync } from '../lib/script-invocation';
import { familyOf, outsideProvenance, outsideVoiceProblem, parseOutsideStatus, sameFamily } from '../lib/outside-voice-record';
import { validateReceipt } from '../lib/ship-receipt';
import { seedListedReview } from './helpers/recorded-review-fixture';

const ROOT = path.resolve(import.meta.dir, '..');
const RECEIPT = path.join(ROOT, 'bin', 'gstack-ship-receipt');
const STATE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-family-state-'));
const dirs: string[] = [];
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });
const tmp = (p: string) => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p))); dirs.push(d); return d; };
const REPLY = 'No blocking issue in the retry path.\nRecommendation: ship because the fix holds\n';

let worktree = '';
afterAll(() => {
  if (worktree) spawnSync('git', ['-C', ROOT, 'worktree', 'remove', '--force', worktree], { encoding: 'utf8', timeout: 60_000 });
  fs.rmSync(STATE_ROOT, { recursive: true, force: true });
});

describe('the outside voice record (lib/outside-voice-record.ts)', () => {
  // Value: protects=R38/R129's second family: a same-family fallback never reads as outside coverage; fails_when=a Claude reader beside a
  //   Claude lane, by flag or by its OUTSIDE_STATUS line, passes as cross-family, or a cross-family pair is refused; seam=outsideProvenance, sameFamily
  test('flags win over the OUTSIDE_STATUS line; the same family is refused and another family is not', () => {
    expect(parseOutsideStatus('x\nOUTSIDE_STATUS: completed provider=codex-cli model=gpt-6.2-astra family=openai pass=2\n')).toEqual({ status: 'completed', provider: 'codex-cli', model: 'gpt-6.2-astra' });
    expect(parseOutsideStatus('OUTSIDE_STATUS: completed provider=codex host=claude')).toEqual({ status: 'completed', provider: 'codex', model: undefined });
    for (const model of ['claude-opus-4', 'anthropic/claude-opus-5-5']) expect(sameFamily(outsideProvenance({ model, nativeModel: 'anthropic/claude-opus-5-5', output: '' })!)).toContain('both anthropic');
    const status = outsideProvenance({ nativeModel: 'claude-opus-5-5', output: 'OUTSIDE_STATUS: completed provider=host-subagent model=anthropic/claude-opus-4-8 family=anthropic' })!;
    expect([status.provider, status.family, !!sameFamily(status)]).toEqual(['host-subagent', 'anthropic', true]);
    const cross = outsideProvenance({ model: 'openai/gpt-6.2-sol', provider: 'host-subagent', nativeModel: 'anthropic/claude-opus-5-5', output: 'OUTSIDE_STATUS: completed provider=x model=claude-opus-4 family=anthropic' })!;
    expect([cross, sameFamily(cross)]).toEqual([{ provider: 'host-subagent', model: 'openai/gpt-6.2-sol', family: 'openai', native_model: 'anthropic/claude-opus-5-5', native_family: 'anthropic' }, undefined]);
    expect(outsideProvenance({ output: REPLY })).toBeUndefined();
    expect(['openrouter/anthropic/claude-opus-5-5', 'tencent/hy4', 'gpt-6.2-astra', 'mystery-model', 'bedrock/anthropic.claude-opus-5'].map(familyOf)).toEqual(['anthropic', 'unknown', 'openai', 'unknown', 'unknown']);
  });
  // Value: protects=only the provider's own closing status line and the model id name the family; fails_when=a status line quoted inside the
  //   review text, or a printed family= with no model, proves a second family (Step 11 outside-voice#1, adversarial-native#2 on #4886); seam=parseOutsideStatus, outsideProvenance
  test('a status line that is not the reply\'s last line, and a printed family= without a model, prove nothing', () => {
    expect(parseOutsideStatus('OUTSIDE_STATUS: completed provider=host-subagent model=openai/gpt-6.2-sol\nNo blocking issue.\n')).toBeUndefined();
    expect(outsideProvenance({ nativeModel: 'anthropic/claude-opus-5-5', output: 'Recommendation: ship\nOUTSIDE_STATUS: completed provider=codex family=openai\n' })).toMatchObject({ model: 'unknown', family: 'unknown' });
  });
});

describe('gstack-ship-receipt write: outside_voice (GST-4140)', () => {
  let repo = '', env: NodeJS.ProcessEnv = {};
  const setup = () => {
    const t = tmp('gstack-receipt-outside-');
    repo = path.join(t, 'repo');
    fs.mkdirSync(repo);
    const gitconfig = path.join(t, 'gitconfig');
    fs.writeFileSync(gitconfig, '');
    env = { ...process.env, HOME: t, USERPROFILE: t, GSTACK_STATE_ROOT: path.join(t, 'state'), GSTACK_HOME: path.join(t, 'state'), GSTACK_SESSION_KIND: 'attended',
      GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1', GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined };
    const git = (...args: string[]) => expect(spawnSync('git', args, { cwd: repo, env, encoding: 'utf8', timeout: 30_000 }).status).toBe(0);
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
    git('add', 'a.txt');
    git('-c', 'user.email=fixture@example.test', '-c', 'user.name=Fixture', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('switch', '-q', '-c', 'feat');
    seedListedReview(repo, env);
    return t;
  };
  const write = (voice: string) => runScriptSync(RECEIPT, ['write', '--base', 'main', '--json', '--outside-voice', voice], { cwd: repo, env, encoding: 'utf8', timeout: 60_000 });
  // Value: protects=the receipt names the second-model read and its family, and a same-family completed read never binds; fails_when=write drops
  //   outside_voice, accepts a same-family or unknown-family completed read, or refuses honest unavailable or skipped coverage; seam=the bin and validateReceipt
  test('records a cross-family completed read, explicit unavailable and skipped coverage; refuses a same-family or unrecognized completed read', () => {
    const t = setup();
    const ok = { status: 'completed', provider: 'host-subagent', model: 'openai/gpt-6.2-sol', family: 'openai', native_family: 'anthropic' };
    const w = write(`OUTSIDE_VOICE_RECORD: ${JSON.stringify(ok)}`);
    expect(w.status, w.stderr).toBe(0);
    expect(JSON.parse(w.stdout).outside_voice).toEqual(ok);
    const file = path.join(t, 'verify.txt');
    fs.writeFileSync(file, `VERIFY: clean briefs=3 outputs=3 voided=0\nOUTSIDE_VOICE_RECORD: ${JSON.stringify({ status: 'unavailable', provider: 'codex-cli', model: 'unknown', family: 'unknown', reason: 'rate limited' })}\n`);
    const lost = write('@' + file);
    expect([lost.status, JSON.parse(lost.stdout || '{}').outside_voice?.status]).toEqual([0, 'unavailable']);
    const skipped = write(JSON.stringify({ status: 'skipped', provider: 'none', model: 'none', family: 'unknown', reason: 'the review plan listed no outside voice' }));
    expect([skipped.status, JSON.parse(skipped.stdout || '{}').outside_voice?.status]).toEqual([0, 'skipped']);
    const pretty = path.join(t, 'pretty.json');
    fs.writeFileSync(pretty, JSON.stringify(ok, null, 2) + '\n');
    const full = path.join(t, 'verify-full.txt');
    fs.writeFileSync(full, `OUTPUT outside-voice MATCH sha=abc findings=0\nOUTSIDE_VOICE_RECORD: ${JSON.stringify(ok)}\nVERIFY: clean briefs=1 outputs=1 voided=0\n`);
    for (const f of [pretty, full]) {
      const r = write('@' + f);
      expect([r.status, JSON.parse(r.stdout || '{}').outside_voice], r.stderr).toEqual([0, ok]);
    }
    const empty = path.join(t, 'empty.txt');
    fs.writeFileSync(empty, '');
    const withheld = path.join(t, 'withheld.txt');
    fs.writeFileSync(withheld, "OUTSIDE_VOICE_RECORD_WITHHELD: VERIFY is dirty, so the outside voice's record does not bind\nVERIFY: dirty briefs=1 outputs=1 voided=0\n");
    for (const f of [empty, withheld]) {
      const r = write('@' + f);
      expect([r.status, r.stderr]).toEqual([2, expect.stringContaining('verify prints it only when VERIFY is clean')]);
    }
    for (const bad of [{ ...ok, model: 'claude-opus-4', family: 'anthropic' }, { ...ok, model: 'anthropic/claude-opus-5-5', family: 'anthropic' }, { ...ok, family: 'unknown' }, { ...ok, model: 'claude-opus-4' }, { ...ok, native_family: undefined }, { ...ok, model: 'tencent/hy4', family: 'tencent' }]) {
      const r = write(JSON.stringify(bad));
      expect([bad.model, bad.family, r.status, r.stderr]).toEqual([bad.model, bad.family, 1, expect.stringContaining('RECEIPT_INVALID')]);
    }
    expect(write('not json').status).toBe(2);
  }, 120_000);
  test('a receipt without outside_voice stays valid; validateReceipt rejects a same-family completed record', () => {
    const base = { schema_version: 1, head: 'a'.repeat(40), base: 'main' };
    expect(validateReceipt(base)).toEqual([]);
    expect(validateReceipt({ ...base, outside_voice: { status: 'completed', provider: 'host-subagent', model: 'claude-opus-4', family: 'anthropic', native_family: 'anthropic' } }).map(e => e.code)).toEqual(['RECEIPT_INVALID']);
    expect(outsideVoiceProblem({ status: 'unavailable', provider: 'codex-cli', model: 'unknown', family: 'unknown' })).toBeUndefined();
    expect(outsideVoiceProblem({ status: 'done', provider: 'x', model: 'y', family: 'z' })).toContain('status must be one of');
  });
});
