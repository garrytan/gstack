/**
 * The choice page and its choice id (lib/choice-page.ts, bin/gstack-choice-page): deterministic ids, a pasted
 * reply read only when its id is this ask's (another ask's id fails closed), labelled and blind pages, the
 * blind leak check, and in real Chromium the sticky Copy choices bar: picks, toggling off, Take all
 * recommendations, the clipboard and its select fallback, and no sideways scroll at 390 px.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { chromium, type Browser } from 'playwright';
import { extractChoiceReply, labelledKey, leakCheck, makeChoiceId, readPicks, renderChoicePage, specChoiceId, validChoiceId, type ChoiceSpec } from '../lib/choice-page';

const ROOT = path.resolve(import.meta.dir, '..');
const dirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'choice-page-')); dirs.push(d); return d; };
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });
const cli = (args: string[]) => {
  const r = spawnSync('bun', [path.join(ROOT, 'bin', 'gstack-choice-page'), ...args], { encoding: 'utf8', timeout: 60_000 });
  return { status: r.status ?? -1, out: r.stdout ?? '', err: r.stderr ?? '' };
};

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const SPEC: ChoiceSpec = {
  title: 'UI craft pass',
  captain: 'Design Captain',
  intro: 'Two choices for the **settings** screen.',
  decisions: [
    { title: 'Header font', context: 'Seen on every screen.', recommended: 1, options: [{ label: 'Serif', body: 'Warmer, *editorial*.', source: 'arm-one' }, { label: 'Sans', body: 'Plainer.', source: 'arm-two' }] },
    { title: 'Save button copy', recommended: 2, options: [{ label: 'Keep', before: 'Save', after: 'Save' }, { label: 'Rename', before: 'Save', after: 'Save changes' }, { label: 'Icon only', image: PNG }] },
  ],
};

describe('choice ids', () => {
  test('deterministic slug plus 4 hex; the same inputs give the same id, a changed input another', () => {
    const id = makeChoiceId('UI Craft', 'x');
    expect(id).toMatch(/^ui-craft-[0-9a-f]{4}$/);
    expect(makeChoiceId('UI Craft', 'x')).toBe(id);
    expect(makeChoiceId('UI Craft', 'y')).not.toBe(id);
    expect(makeChoiceId('A very long plan title that keeps going', 'x')).toMatch(/^a-very-long-plan-[0-9a-f]{4}$/);
    expect(makeChoiceId('!!!', 'x')).toMatch(/^choice-[0-9a-f]{4}$/);
    expect(specChoiceId(SPEC)).toBe(specChoiceId(structuredClone(SPEC)));
    const moved = structuredClone(SPEC);
    moved.decisions[0]!.recommended = 2;
    expect(specChoiceId(moved)).not.toBe(specChoiceId(SPEC));
  });

  test('only <words>-<4 hex> is an id, so gate tokens and words with colons never read as one', () => {
    for (const ok of ['ui-craft-7f2a', 'gst4409-a3b1']) expect(validChoiceId(ok)).toBe(true);
    for (const bad of ['p1b', 'Ui-Craft-7f2a', 'ui-craft', 'ui-craft-7f2', 'ui-craft-zzzz', '-ab12']) expect(validChoiceId(bad)).toBe(false);
    expect(() => renderChoicePage({ ...SPEC, choice_id: 'A1' })).toThrow('must look like ui-craft-7f2a');
  });
});

describe('extractChoiceReply', () => {
  const id = 'ui-craft-7f2a';
  test('a line with this id is read, its prefix stripped, through bold, quotes and backticks', () => {
    for (const text of [`${id}: A1 B2`, `**${id}: A1 B2**`, `> ${id}:A1 B2`, `\`${id}: A1 B2\``, `UI-CRAFT-7F2A: A1 B2`]) expect(extractChoiceReply(text, id)).toEqual({ ok: true, reply: 'A1 B2', choiceId: id });
  });
  test('several asks pasted at once: only this ask\'s lines are read', () => {
    expect(extractChoiceReply(`other-ask-1b2c: A2\n${id}: do it`, id)).toEqual({ ok: true, reply: 'do it', choiceId: id });
  });
  test('words beside the line are kept, so they reach the parser and fail it instead of being dropped', () => {
    expect(extractChoiceReply(`${id}: do it\nbut please drop the docs change`, id)).toEqual({ ok: true, reply: 'do it but please drop the docs change', choiceId: id });
  });
  test('a reply for another ask fails closed, naming expected and received', () => {
    expect(extractChoiceReply('gst4409-a3b1: A1 B1', id)).toEqual({ ok: false, expected: id, received: ['gst4409-a3b1'] });
  });
  test('an unprefixed reply passes through unchanged (backwards compatible); words with colons are not ids', () => {
    expect(extractChoiceReply('A1 B2', id)).toEqual({ ok: true, reply: 'A1 B2' });
    expect(extractChoiceReply('do it', id)).toEqual({ ok: true, reply: 'do it' });
    expect(extractChoiceReply('follow-up: d1b p1b', id)).toEqual({ ok: true, reply: 'follow-up: d1b p1b' });
  });
  test('readPicks: do it, one pick per letter, and anything else unparsed', () => {
    const key = labelledKey(SPEC);
    expect(readPicks('do it', key)).toEqual({ doIt: true, picks: [], unparsed: [] });
    expect(readPicks('a2 B3', key).picks).toEqual([{ letter: 'A', n: 2 }, { letter: 'B', n: 3 }]);
    expect(readPicks('A3 C1 A1 A2', key).unparsed).toEqual(['A3', 'C1', 'A2']);
  });
});

describe('renderChoicePage', () => {
  test('labelled: spec order, letters, the recommendation marked, diffs and images inline, no network', () => {
    const page = renderChoicePage(SPEC);
    const h = page.html;
    expect(page.choiceId).toBe(specChoiceId(SPEC));
    expect(h).toContain(`<code id="cid">${page.choiceId}</code>`);
    expect(h.indexOf('Serif')).toBeLessThan(h.indexOf('Sans'));
    expect(h).toContain('<span class="tag">B2</span><span class="name">Rename</span><span class="rec">Recommended</span>');
    expect(h).toContain('<span class="add">+ Save changes</span>');
    expect(h).toContain(`src="${PNG}"`);
    expect(h).toContain('id="take">Take all recommendations</button>');
    expect(h).toContain('id="copy" class="primary">Copy choices</button>');
    expect(h).not.toMatch(/(src|href)="https?:|<link |@import/);
    expect(page.leaks).toEqual([]);
  });

  test('an inline image must be a base64 data URI, so a quote cannot break out of src', () => {
    const spec = (image: string): ChoiceSpec => ({ title: 't', decisions: [{ title: 'd', options: [{ image }] }] });
    expect(() => renderChoicePage(spec('data:x" onerror="alert(1)'))).toThrow('base64 data URI');
    expect(renderChoicePage(spec(PNG)).html).toContain(`src="${PNG}"`);
  });

  test('no Take all button when a choice has no recommendation', () => {
    const page = renderChoicePage({ ...SPEC, decisions: [{ ...SPEC.decisions[0]!, recommended: undefined }] });
    expect(page.html).not.toContain('id="take"');
  });

  test('blind: options shuffled, names and recommendations hidden, order only in the key', () => {
    const page = renderChoicePage(SPEC, { blind: true, random: n => n - 1 });
    expect(page.key.decisions[0]!.order.map(o => o.source)).toEqual(['arm-one', 'arm-two']);
    const flipped = renderChoicePage(SPEC, { blind: true, random: () => 0 });
    expect(flipped.key.decisions[0]!.order.map(o => o.source)).toEqual(['arm-two', 'arm-one']);
    for (const p of [page, flipped]) {
      expect(p.html).not.toMatch(/Serif|Sans|arm-one|arm-two|Recommended|id="take"/);
      expect(p.leaks).toEqual([]);
    }
    expect(renderChoicePage({ ...SPEC, intro: 'arm-one wrote the first option' }, { blind: true }).leaks).toEqual(['arm-one']);
    const ids = new Set([page.choiceId, flipped.choiceId, specChoiceId(SPEC)]);
    expect(ids.size).toBe(3);
    expect(() => renderChoicePage({ ...SPEC, choice_id: 'voice-test-ab12' }, { blind: true })).toThrow('--blind makes a fresh choice id');
    expect(renderChoicePage({ ...SPEC, intro: 'by arm-<b>one</b>' }, { blind: true, random: () => 0 }).leaks).toEqual([]);
    expect(renderChoicePage({ ...SPEC, leak_terms: ['R&D'], intro: 'made in R&D' }, { blind: true }).leaks).toEqual(['R&D']);
    expect(leakCheck(`<p>x</p><img src="${PNG}">`, ['AAAA'])).toEqual([]);
  });
});

describe('bin/gstack-choice-page', () => {
  test('build and read a labelled page; a reply for another ask is refused', () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, 'spec.json'), JSON.stringify(SPEC));
    const built = cli(['build', '--spec', path.join(d, 'spec.json'), '--html', path.join(d, 'p.html'), '--choice-id', 'ui-craft-7f2a']);
    expect(built.status).toBe(0);
    expect(built.out).toContain('CHOICE_PAGE: choice_id=ui-craft-7f2a decisions=2 blind=no');
    expect(fs.readFileSync(path.join(d, 'p.html'), 'utf8')).toContain('ui-craft-7f2a');
    const doIt = cli(['read', '--spec', path.join(d, 'spec.json'), '--choice-id', 'ui-craft-7f2a', '--reply', 'ui-craft-7f2a: do it', '--json']);
    expect(JSON.parse(doIt.out).picks.map((p: any) => `${p.letter}${p.n}=${p.label}`)).toEqual(['A1=Serif', 'B2=Rename']);
    const partial = JSON.parse(cli(['read', '--spec', path.join(d, 'spec.json'), '--choice-id', 'ui-craft-7f2a', '--reply', 'ui-craft-7f2a: B3', '--json']).out);
    expect(partial.picks.map((p: any) => `${p.letter}${p.n}${p.defaulted ? '*' : ''}`)).toEqual(['A1*', 'B3']);
    const wrong = cli(['read', '--spec', path.join(d, 'spec.json'), '--choice-id', 'ui-craft-7f2a', '--reply', 'gst4409-a3b1: A1 B1']);
    expect(wrong.status).toBe(1);
    expect(wrong.err).toContain('(CHOICE_ID_MISMATCH)');
    expect(wrong.err).toContain('the reply is for gst4409-a3b1, but this ask\'s choice id is ui-craft-7f2a');
  });

  test('read refuses a reply with no choice id and one that names no pick', () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, 'spec.json'), JSON.stringify(SPEC));
    const read = (reply: string) => cli(['read', '--spec', path.join(d, 'spec.json'), '--choice-id', 'ui-craft-7f2a', '--reply', reply, '--json']);
    const bare = read('A2');
    expect(bare.status).toBe(1);
    expect(bare.out).toBe('');
    expect(bare.err).toContain('the reply has no choice id');
    expect(bare.err).toContain('(CHOICE_ID_MISMATCH)');
    for (const empty of ['ui-craft-7f2a:', 'ui-craft-7f2a: ', '']) {
      const r = read(empty);
      expect(r.status).not.toBe(0);
      expect(r.out).toBe('');
    }
    expect(read('ui-craft-7f2a:').err).toContain('empty reply');
  });

  test('blind build refuses an answer key path that is the page itself', () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, 'spec.json'), JSON.stringify(SPEC));
    fs.mkdirSync(path.join(d, 'sub'));
    const r = cli(['build', '--blind', '--spec', path.join(d, 'spec.json'), '--html', path.join(d, 'p.html'), '--key', path.join(d, 'sub', '..', 'p.html')]);
    expect(r.status).toBe(2);
    expect(r.err).toContain('--html and --key name the same file');
    expect(fs.existsSync(path.join(d, 'p.html'))).toBe(false);
  });

  test('blind build writes a 0600 key and unblinds through it; a leaking spec writes nothing', () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, 'spec.json'), JSON.stringify(SPEC));
    expect(cli(['build', '--blind', '--spec', path.join(d, 'spec.json'), '--html', path.join(d, 'p.html')]).status).toBe(2);
    const built = cli(['build', '--blind', '--spec', path.join(d, 'spec.json'), '--html', path.join(d, 'p.html'), '--key', path.join(d, 'key.json')]);
    expect(built.status).toBe(0);
    if (process.platform !== 'win32') expect(fs.statSync(path.join(d, 'key.json')).mode & 0o777).toBe(0o600);
    const key = JSON.parse(fs.readFileSync(path.join(d, 'key.json'), 'utf8'));
    const read = JSON.parse(cli(['read', '--key', path.join(d, 'key.json'), '--reply', `${key.choice_id}: A1 B1`, '--json']).out);
    expect(read.picks[0].source).toBe(key.decisions[0].order[0].source);
    fs.writeFileSync(path.join(d, 'leak.json'), JSON.stringify({ ...SPEC, leak_terms: ['settings'] }));
    const leak = cli(['build', '--blind', '--spec', path.join(d, 'leak.json'), '--html', path.join(d, 'leak.html'), '--key', path.join(d, 'k2.json')]);
    expect(leak.status).toBe(1);
    expect(leak.err).toContain('(CHOICE_PAGE_LEAK)');
    expect(fs.existsSync(path.join(d, 'leak.html'))).toBe(false);
  });

  test('choice-pages docs live in docs/choice-pages.md after removing bin/gstack-owner-answers and lib/owner-answers.ts', () => {
    expect(fs.existsSync(path.join(ROOT, 'bin/gstack-owner-answers'))).toBe(false);
    expect(fs.existsSync(path.join(ROOT, 'lib/owner-answers.ts'))).toBe(false);
    const doc = fs.readFileSync(path.join(ROOT, 'docs/choice-pages.md'), 'utf8');
    expect(doc).toContain('<a id="choice-pages"></a>');
    for (const caller of ['bin/gstack-choice-page', 'bin/gstack-owner-brief', 'crew/docs/captain.md']) {
      expect(fs.readFileSync(path.join(ROOT, caller), 'utf8')).toContain('docs/choice-pages.md#choice-pages');
    }
  });
});

const CHROMIUM = process.env.GSTACK_CHROMIUM_PATH || (() => { try { return chromium.executablePath(); } catch { return ''; } })();
const CHROMIUM_AVAILABLE = !!CHROMIUM && fs.existsSync(CHROMIUM);

describe.skipIf(!CHROMIUM_AVAILABLE)('the Copy choices bar in Chromium', () => {
  let browser: Browser;
  beforeAll(async () => { browser = await chromium.launch({ headless: true, executablePath: CHROMIUM, timeout: 90_000 }); }, 120_000);
  afterAll(async () => { await browser?.close(); });
  const page = renderChoicePage({ ...SPEC, choice_id: 'ui-craft-7f2a' });

  test('picks build the line, a second click unselects, Take all gives do it, Copy copies it', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'https://picker.test' });
    const p = await ctx.newPage();
    await p.route('https://picker.test/', r => r.fulfill({ body: page.html, contentType: 'text/html' }));
    await p.goto('https://picker.test/');
    const line = () => p.inputValue('#line');
    expect(await line()).toBe('ui-craft-7f2a: ');
    expect(await p.isDisabled('#copy')).toBe(true);
    await p.click('[data-letter=A][data-n="2"] .pick');
    expect(await line()).toBe('ui-craft-7f2a: A2');
    expect(await p.textContent('#note')).toBe('1 not picked: those take the recommendation.');
    await p.click('[data-letter=B][data-n="1"] header');
    expect(await line()).toBe('ui-craft-7f2a: A2 B1');
    await p.click('[data-letter=A][data-n="2"] .pick');
    expect(await line()).toBe('ui-craft-7f2a: B1');
    expect(await p.getAttribute('[data-letter=A][data-n="2"]', 'aria-pressed')).toBe('false');
    await p.click('#take');
    expect(await line()).toBe('ui-craft-7f2a: do it');
    expect(await p.textContent('#count')).toBe('2 of 2 picked');
    await p.click('#copy');
    expect(await p.evaluate(() => navigator.clipboard.readText())).toBe('ui-craft-7f2a: do it');
    await p.click('[data-letter=B][data-n="3"] .pick');
    expect(await line()).toBe('ui-craft-7f2a: A1 B3');
    const pasted = extractChoiceReply(await line(), 'ui-craft-7f2a');
    expect(pasted.ok && readPicks(pasted.reply, labelledKey(SPEC)).picks).toEqual([{ letter: 'A', n: 1 }, { letter: 'B', n: 3 }]);
    expect(extractChoiceReply(await line(), 'gst4409-a3b1').ok).toBe(false);
    await ctx.close();
  }, 60_000);

  test('a blocked clipboard selects the line instead; 390 px has no sideways scroll', async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const p = await ctx.newPage();
    await p.setContent(page.html);
    await p.evaluate(() => { Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('blocked')) } }); });
    await p.click('#take');
    await p.click('#copy');
    const sel = await p.evaluate(() => { const i = document.querySelector('#line') as HTMLInputElement; return { active: document.activeElement === i, text: i.value.slice(i.selectionStart!, i.selectionEnd!) }; });
    expect(sel).toEqual({ active: true, text: 'ui-craft-7f2a: do it' });
    expect(await p.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await ctx.close();
  }, 60_000);
});
