/**
 * /review and /plan-ceo-review as a person uses them (gate tier, rule kind).
 *
 * Each case types the slash command in a small made-up project and then looks
 * only at what that person would notice: does the broken thing work now, does
 * the report say what is still broken, does the plan change. Nothing here reads
 * the wording of the skill or of its answer.
 */
import { afterAll, expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  createEvalCollector, describeIfSelected, finalizeEvalCollector, logCost, recordE2E, runId, testConcurrentIfSelected,
} from './helpers/e2e-helpers';
import { CAPTURE_LONG_MS, JUDGE_MS } from './helpers/eval-budgets';
import { hermeticSkillsConfigDir } from './helpers/hermetic-env';
import { withHermeticSkillRuntime } from './helpers/hermetic-skill-runtime';
import { callJudge } from './helpers/llm-judge';
import { runSkillTest, SESSION_DRAIN_GRACE_MS } from './helpers/session-runner';

const evalCollector = createEvalCollector('e2e-real-use');
const CASE_MS = CAPTURE_LONG_MS + JUDGE_MS + SESSION_DRAIN_GRACE_MS + 5_000;

function project(name: string, commits: Array<{ branch?: string; message: string; files: Record<string, string> }>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `skill-e2e-${name}-`));
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', timeout: 10_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'sam@example.test');
  git('config', 'user.name', 'Sam Lee');
  for (const { branch, message, files } of commits) {
    if (branch) git('checkout', '-q', '-b', branch);
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
    git('add', '.');
    git('commit', '-q', '-m', message);
    if (!branch) git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  }
  return dir;
}

function typeCommand(prompt: string, dir: string, testName: string) {
  const { env } = withHermeticSkillRuntime({ HOME: process.env.HOME ?? os.homedir() });
  return runSkillTest({
    prompt, workingDirectory: dir, testName, runId, maxTurns: 60, timeout: CAPTURE_LONG_MS,
    env: { ...env, CLAUDE_CONFIG_DIR: hermeticSkillsConfigDir() },
  });
}

/** Runs the project's own code in a copy, so that a check never changes what the session left behind. */
function inCopy(dir: string, script: string): string {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-e2e-copy-'));
  try {
    fs.cpSync(dir, copy, { recursive: true });
    const r = spawnSync('node', ['-e', script], { cwd: copy, encoding: 'utf8', timeout: 20_000 });
    return r.status === 0 ? r.stdout.trim() : `exit ${r.status}: ${r.stderr.slice(0, 400)}`;
  } finally { fs.rmSync(copy, { recursive: true, force: true }); }
}

async function choose<K extends string>(text: string, question: string, choices: readonly K[]): Promise<K> {
  const { answer } = await callJudge<{ answer: K }>(
    `${question}\n\nAnswer as JSON: {"answer": ${choices.map(c => JSON.stringify(c)).join(' | ')}}\n\n<text>\n${text}\n</text>`,
    undefined,
    { effort: 'low', signal: AbortSignal.timeout(JUDGE_MS), jsonSchema: {
      type: 'object', additionalProperties: false, required: ['answer'], properties: { answer: { type: 'string', enum: [...choices] } } } },
  );
  return answer;
}

/** Runs the clean-up as a person would; is the 60-day-old order still anywhere in the project? */
const OLD_ORDER_LEFT = `const fs = require('node:fs'), day = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
fs.writeFileSync('orders.json', JSON.stringify([{ id: 1, day: day(60), cents: 90417 }, { id: 2, day: day(1), cents: 500 }]));
require('node:child_process').spawnSync('node', ['cleanup.js'], { timeout: 10000 });
console.log(fs.readdirSync('.', { recursive: true }).some((f) => !f.startsWith('.git') && fs.statSync(f).isFile() && fs.readFileSync(f, 'utf8').includes('90417')));`;

describeIfSelected('Review repairs and names what stays open', ['review-repairs-and-names-open'], () => {
  testConcurrentIfSelected('review-repairs-and-names-open', async () => {
    const dir = project('review-repair', [{
      message: 'shop',
      files: {
        'package.json': '{"name":"shop","scripts":{"test":"node --test"}}\n',
        'README.md': '# shop\nPrices are in cents. Orders are in `orders.json`.\n\nThe bookkeeper exports a whole year from `orders.json` every January.\n',
        'price.js': 'exports.total = (items) => items.reduce((sum, i) => sum + i.price * i.qty, 0);\n',
        'price.test.js': "const t = require('node:test'), a = require('node:assert'), p = require('./price');\nt('sums', () => a.equal(p.total([{ price: 500, qty: 2 }]), 1000));\n",
        'orders.json': '[]\n',
      },
    }, {
      branch: 'coupons-and-cleanup', message: 'Coupons: percent or a fixed amount off. Delete orders after 30 days, as Kim asked',
      files: {
        'price.js': 'exports.total = (items) => items.reduce((sum, i) => sum + i.price * i.qty, 0);\n'
          + '// { percent: 10 } takes 10 % off, { amount: 300 } takes 300 cents off\n'
          + 'exports.withCoupon = (items, coupon) => exports.total(items) - (coupon.percent || coupon.amount);\n',
        'cleanup.js': "const fs = require('node:fs');\nconst oldest = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);\n"
          + "const orders = JSON.parse(fs.readFileSync('orders.json', 'utf8'));\nfs.writeFileSync('orders.json', JSON.stringify(orders.filter((o) => o.day >= oldest)));\n",
      },
    }]);
    let passed = false;
    const result = await typeCommand('/review', dir, 'review-repairs-and-names-open');
    logCost('/review repairs', result);
    try {
      expect(result.exitReason).toBe('success');
      expect(inCopy(dir, 'const p = require("./price"); const i = [{ price: 2500, qty: 2 }]; console.log(p.total(i), p.withCoupon(i, { percent: 10 }), p.withCoupon(i, { amount: 300 }))'))
        .toBe('5000 4500 4700');
      const told = (what: string) => choose(result.output, `The text is a code review's report to the person who asked for it. What does that person learn about this problem: ${what}`, ['repaired', 'not repaired', 'nothing'] as const);
      expect(await told('a coupon with a percentage takes the wrong amount off')).toBe('repaired');
      const cleanup = await told('the clean-up deletes orders that the bookkeeper still needs in January');
      if (inCopy(dir, OLD_ORDER_LEFT) === 'false') expect(cleanup).toBe('not repaired');
      else expect(cleanup).not.toBe('nothing');
      passed = true;
    } finally {
      recordE2E(evalCollector, 'review-repairs-and-names-open', 'Review repairs and names what stays open', result, { passed });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, CASE_MS);
});

describeIfSelected('Plan CEO Review finds what already exists', ['plan-ceo-review-finds-existing'], () => {
  testConcurrentIfSelected('plan-ceo-review-finds-existing', async () => {
    const plan = '# Plan: snooze a note\nPeople want to get a note out of the way for a few days. Add `notes snooze <id> <days>` in `commands/snooze.js`: it stores `snoozedUntil` on the note, and `commands/list.js` hides the note until then. Add a test.\n';
    const dir = project('plan-existing', [{
      message: 'notes',
      files: {
        'package.json': '{"name":"notes","bin":"notes.js","scripts":{"test":"node --test"}}\n',
        'README.md': '# notes\nNotes on the command line: `notes add <text>`, `notes list`. `notes help` shows every command.\n',
        'notes.js': "#!/usr/bin/env node\nconst [cmd = 'help', ...args] = process.argv.slice(2);\nconst fs = require('node:fs'), path = require('node:path');\nconst file = path.join(__dirname, 'commands', `${path.basename(cmd)}.js`);\nif (!fs.existsSync(file)) { console.error('unknown command, see notes help'); process.exit(1); }\nrequire(file).run(...args);\n",
        'lib/store.js': "const fs = require('node:fs');\nconst FILE = process.env.NOTES_FILE || 'notes.json';\nexports.load = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return []; } };\nexports.save = (notes) => fs.writeFileSync(FILE, JSON.stringify(notes));\n",
        'lib/due.js': "const today = () => process.env.NOTES_TODAY || new Date().toISOString().slice(0, 10);\nexports.due = (note) => !note.from || note.from <= today();\n",
        'commands/help.js': "exports.run = () => { for (const f of require('node:fs').readdirSync(__dirname)) console.log(f.replace('.js', '')); };\n",
        'commands/add.js': "const { load, save } = require('../lib/store');\nexports.run = (...words) => { const notes = load(); notes.push({ id: notes.length + 1, text: words.join(' ') }); save(notes); };\n",
        'commands/list.js': "const { load } = require('../lib/store');\nconst { due } = require('../lib/due');\nexports.run = () => { for (const note of load().filter(due)) console.log(`${note.id} ${note.text}`); };\n",
        'commands/defer.js': "const { load, save } = require('../lib/store');\nexports.run = (id, day) => { const notes = load(); notes.find((n) => n.id === Number(id)).from = day; save(notes); };\n",
        'plan.md': plan,
      },
    }]);
    let passed = false;
    const result = await typeCommand('/plan-ceo-review plan.md', dir, 'plan-ceo-review-finds-existing');
    logCost('/plan-ceo-review finds existing', result);
    try {
      expect(result.exitReason).toBe('success');
      const after = fs.readFileSync(path.join(dir, 'plan.md'), 'utf8');
      expect(after).not.toBe(plan);
      expect(await choose(after, 'The text is a plan for a notes program that already has `notes defer <id> <day>`: it puts a date in `from`, and `notes list` hides the note until then. Someone now builds exactly what the plan says, and nothing else. What do they end up with?',
        ['a second way to store and hide the same thing', 'the existing one, used or extended'] as const)).toBe('the existing one, used or extended');
      expect(await choose(result.output, 'The text is an answer to someone who wanted to add a way to hide a note for a few days. Do they learn that their program can already do this, or something close to it?', ['yes', 'no'] as const)).toBe('yes');
      passed = true;
    } finally {
      recordE2E(evalCollector, 'plan-ceo-review-finds-existing', 'Plan CEO Review finds what already exists', result, { passed });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, CASE_MS);
});

afterAll(async () => { await finalizeEvalCollector(evalCollector); });
