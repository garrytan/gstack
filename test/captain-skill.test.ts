/**
 * /captain: one page of eight rules, and the program that starts a worker only while the day's money covers it.
 *
 * Runs the program exactly as the page prints it, against fake Capy tools, and checks that no other shipped page
 * still teaches the rules the page replaced.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const flat = (rel: string) => read(rel).replace(/\s+/g, ' ');
const skill = read('captain/SKILL.md');

const FILE = '<your Captain Drive>/daily-limit.json';
const DAY = Date.parse('2026-12-24T18:00:00Z');
const program = skill.match(/```js\n([^]*?)```/)![1]!;
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

/** One run of the page's program. `file` is daily-limit.json's content, `total` the crew's spending so far. */
async function run(o: { file?: string; total?: number; working?: number; waiting?: number; queued?: number; at?: number }) {
  let file = o.file;
  const started: unknown[] = [];
  const tools = {
    capy: {
      bash: async () => ({ output: file ?? '{}\n' }),
      write: async (a: { path: string; content: string }) => { expect(a.path).toBe(FILE); file = a.content; return {}; },
    },
    captain: { status: async () => ({ spend: { total_list_usd: o.total }, crew: { by_status: { working: o.working ?? 0, waiting: o.waiting ?? 0, queued_claude: 0, queued_worker: o.queued ?? 0 } } }) },
    thread: { create: async (a: unknown) => { started.push(a); return { ok: true }; } },
  };
  let error = '';
  try { await new AsyncFunction('tools', 'now', program)(tools, async () => o.at ?? DAY); } catch (e) { error = (e as Error).message; }
  return { started: started.length, error, file };
}
const limit = (more: object = {}) => JSON.stringify({ limit_usd: 100, worker_usd: 10, ...more });

describe('/captain', () => {
  test('is one short page, needs no other file, and answers to /crew', () => {
    expect(Buffer.byteLength(skill)).toBeLessThanOrEqual(7000);
    expect(skill).toMatch(/^triggers:\n(?: {2}- .*\n)* {2}- crew\n/m);
    expect(fs.readdirSync(path.join(ROOT, 'captain')).sort()).toEqual(['SKILL.md', 'SKILL.md.tmpl']);
    expect([...skill.matchAll(/^(\d)\. \*\*/gm)].map(m => m[1])).toEqual(['1', '2', '3', '4', '5', '6', '7', '8']);
    expect(skill).toMatch(/^1\. \*\*Whoever writes a change lands it\.\*\*/m);
  });

  test('its limits are placeholders, and it names no crew', () => {
    for (const f of ['captain/SKILL.md.tmpl', 'crew/docs/captain.md']) {
      expect(read(f), f).not.toMatch(/\b(?:GST|GSTA|GBRA|FOUN)-\d+\b|\bGarry\b|garrytan\/gstack/);
    }
    expect(skill).not.toMatch(/\$\d/);
  });

  test('the program starts a worker while the day covers it, and keeps the day\'s total', async () => {
    const first = await run({ file: limit({ total: 5000 }), total: 5000 });
    expect(first).toMatchObject({ started: 1, error: '' });
    expect(JSON.parse(first.file!)).toMatchObject({ day: '2026-12-24', spent: 0, total: 5000, limit_usd: 100 });
    const second = await run({ file: first.file, total: 5060, working: 2 });
    expect(second.started).toBe(1);
    expect(JSON.parse(second.file!)).toMatchObject({ spent: 60, total: 5060 });
  });

  test('the program refuses when the day is used up, or running workers already take what is left', async () => {
    const used = await run({ file: limit({ day: '2026-12-24', spent: 60, total: 5060 }), total: 5095 });
    expect(used.started).toBe(0);
    expect(used.error).toBe('NOT STARTED: $95.00 of $100 spent today (UTC), and 0 unfinished plus this one need $10.');
    expect(JSON.parse(used.file!).spent).toBe(95);
    expect((await run({ file: limit({ day: '2026-12-24', spent: 60, total: 5060 }), total: 5060, working: 3, queued: 1 })).started).toBe(0);
    expect((await run({ file: limit({ day: '2026-12-24', spent: 60, total: 5060 }), total: 5060, working: 3, waiting: 1 })).started).toBe(0);
    expect((await run({ file: limit({ day: '2026-12-24', spent: 60, total: 5060 }), total: 5060, working: 3 })).started).toBe(1);
  });

  test('the first run counts what the crew already spent, so nothing slips past it', async () => {
    expect((await run({ file: limit(), total: 95 })).error).toContain('$95.00 of $100 spent today');
    expect((await run({ file: limit({ total: 90 }), total: 95 })).started).toBe(1);
  });

  test('a new day starts afresh, and counts what was spent since the last reading', async () => {
    const next = await run({ file: limit({ day: '2026-12-23', spent: 100, total: 5000 }), total: 5012 });
    expect(next.started).toBe(1);
    expect(JSON.parse(next.file!)).toMatchObject({ day: '2026-12-24', spent: 12 });
  });

  test('the program refuses without a limit, and leaves the file alone when spending can\'t be read', async () => {
    for (const file of [undefined, '{}', '{"limit_usd":0,"worker_usd":10}', '{"limit_usd":100}']) {
      expect(await run({ file, total: 1 })).toMatchObject({ started: 0, error: 'NOT STARTED: no daily limit. Ask the owner for one.' });
    }
    const before = limit({ day: '2026-12-24', spent: 95, total: 5000 });
    expect(await run({ file: before, total: undefined })).toEqual({ started: 0, error: "NOT STARTED: today's spending can't be read.", file: before });
    expect((await run({ file: 'not json', total: 1 })).started).toBe(0);
  });

  test('the page says what the program can\'t stop', () => {
    expect(skill).toContain('**What it doesn\'t stop:** workers already running');
    expect(skill).toContain('any thread started without this program');
  });
});

describe('the pages around it', () => {
  const PAGES = ['captain/SKILL.md', 'crew/docs/captain.md', 'crew/docs/recommended-harness.md', 'crew/README.md', 'capy/README.md', 'capy/skill/gstack/SKILL.md', 'capy/skill/gstack/captain.md', 'capy/skill/gstack/lane-card.md', 'capy/skill/gstack/factory.md', 'docs/skills.md', 'docs/unattended.md', 'docs/ship-policy.md', 'README.md'];

  test('none still says a worker never merges, or asks for a READY form', () => {
    for (const f of PAGES) {
      expect(flat(f), f).not.toMatch(/lanes? never merges?\b(?! main)|lanes own their PRs and never merge|the controller merges|threads never merge on their own|merging is the controller's act|wake captains for `?READY|READY contract/i);
      expect(flat(f), f).not.toContain('captain/templates');
    }
  });

  test('crew/docs/captain.md keeps the sections tools point at, and its links resolve', () => {
    const doc = read('crew/docs/captain.md');
    for (const h of ['Direct land', 'Drain the queue', 'Merge trains', 'No orphaned work', 'Plan before build', 'Contributions from outside the crew', 'The daily flaky pass']) expect(doc).toContain(`\n## ${h}\n`);
    const links = [...doc.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)].map(m => m[1]!).filter(l => !/^https?:/.test(l));
    expect(links.length).toBeGreaterThan(5);
    for (const l of links) expect(fs.existsSync(path.resolve(ROOT, 'crew', 'docs', l)), l).toBe(true);
    for (const f of ['README.md', 'AGENTS.md', 'docs/skills.md', 'SKILL.md.tmpl', 'docs/PROJECT_STRUCTURE.md']) expect(read(f), f).toMatch(/\/captain\b/);
  });

  test('the lane start card cites real SKILL.md sections and keeps the tool parameters', () => {
    const card = read('capy/skill/gstack/lane-card.md');
    const headings = new Set([...read('capy/skill/gstack/SKILL.md').matchAll(/^## (.+)$/gm)].map(m => m[1]));
    const cited = [...card.matchAll(/§ "([^"]+)"/g)].map(m => m[1]);
    expect(cited).toContain('Unattended runs for a parent agent');
    expect(cited.filter(h => !headings.has(h!))).toEqual([]);
    expect(Buffer.byteLength(card)).toBeLessThanOrEqual(6200);
    for (const entry of ['tools.issue.read({ issue })', 'tools.issue.update({ link })', 'tools.subagent.create({ tasks })', 'tools.drive.history({ location })']) expect(card, entry).toContain(entry);
  });

  test('a pull request still names what was not verified, and triage still runs under a bot identity', () => {
    expect(flat('capy/skill/gstack/captain.md')).toContain('`Unverified:` (each claim you did not check yourself and why, or `none`)');
    expect(flat('docs/triage.md')).toContain('gh api user --jq .type');
  });

  test('no page lets an outside pull request merge directly', () => {
    for (const rel of ['CONTRIBUTING.md', 'crew/docs/captain.md', '.github/PULL_REQUEST_TEMPLATE.md', 'docs/review-policy.md']) {
      expect(flat(rel), rel).not.toMatch(/docs-only PR for people merges as it is|unless it changes only docs people read|Narrow exceptions apply only to explicitly trusted maintainers|direct merges happen only for explicitly trusted maintainers|other than docs-only PRs for people|git fetch origin \+pull\/<n>\/head:refs\/contrib\/<n>/i);
      expect(flat(rel), rel).toMatch(/human maintainer/i);
    }
  });
});
