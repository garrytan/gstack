/**
 * The --full-house rules (GSTA-908, from JEOP-1): text-clipped and text-overlap, measured on a
 * crowded state at the app's declared limits. The replica is a public-safe score bar modelled on
 * the 8-player party-game bug (one flex cell per player, ellipsis names, an absolutely placed
 * badge over the score); the fixed copy and the negative controls (a clipped tail, a modal, hidden
 * text, a 1px touch, the rules off without --full-house) must stay clean. Skipped with a named
 * reason when no browser is available, except in CI, where a missing browser fails.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pickEngine, resolveBrowseBin, type EngineChoice } from '../lib/aside-render';
import { planApp } from '../lib/design-lint/app-cli';
import { AppUsageError, parseViewport } from '../lib/design-lint/app-input';
import { lintApp, type AppOptions } from '../lib/design-lint/render-app';
import { glAppMeasure, type AppProbes } from '../lib/design-lint/render-probe-app';
import { asideAvailable } from './helpers/aside-available';
import { browserAvailable, NO_BROWSER_REASON } from './helpers/browser-available';

const hasBrowser = browserAvailable();
if (!hasBrowser && process.env.CI) throw new Error('design-lint-full-house: CI needs a browser for the app profile tier: ' + NO_BROWSER_REASON);
if (!hasBrowser) process.stderr.write('design-lint-full-house: SKIPPED — ' + NO_BROWSER_REASON + '\n');

const engine = (): EngineChoice => {
  if (asideAvailable()) return pickEngine(true);
  const bin = resolveBrowseBin();
  return bin ? { engine: 'browse', bin } : { engine: null, probe: { ok: false, reason: 'NEEDS_ASIDE', detail: NO_BROWSER_REASON }, error: NO_BROWSER_REASON };
};

const gen = fs.mkdtempSync(path.join(os.tmpdir(), 'design-lint-full-house-'));
let base = '';
let server: ReturnType<typeof Bun.serve> | null = null;

beforeAll(() => {
  if (!hasBrowser) return;
  server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req) {
      const file = path.join(gen, decodeURIComponent(new URL(req.url).pathname).slice(1));
      if (!file.startsWith(gen + path.sep) || !fs.existsSync(file)) return new Response('not found', { status: 404 });
      return new Response(Bun.file(file));
    },
  });
  base = 'http://127.0.0.1:' + server.port;
});
afterAll(() => { server?.stop(true); fs.rmSync(gen, { recursive: true, force: true }); });

const page = (name: string, css: string, body: string): string => {
  fs.writeFileSync(path.join(gen, name), '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>' + name + '</title><style>* { box-sizing: border-box } body { margin: 0; font: 16px/20px sans-serif; background: #111; color: #eee } ' + css + '</style></head><body>' + body + '</body></html>');
  return name;
};

const NAMES = ['GENEVIEVE KO', 'UNCLE BOBBY', 'CHRISTOPHER', 'GRANDMA JUNE', 'MARGARET LEE', 'ALEXANDRA P', 'NICHOLAS VAN', 'ELIZABETH Q'];
const PADS_CSS = '.pads { position: absolute; left: 0; right: 0; bottom: 0; height: 48px; display: flex; gap: 4px; padding: 4px; background: #000 } '
  + '.pad { flex: 1; min-width: 0; position: relative; display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 0 12px; background: #151515; border: 0; color: #eee; font: inherit } '
  + '.pad-score { font: 700 20px/20px sans-serif } .pad-screw { position: absolute; top: 2px; right: 6px; font: 700 11px/12px sans-serif; color: #f40 } ';
const pads = (screw: string, nameClass = 'pad-name'): string => '<footer class="pads">' + NAMES.map((n) => '<button class="pad"><span class="' + nameClass + '">' + n + '</span><span class="pad-score">-$99,999</span>' + screw + '</button>').join('') + '</footer>';
const REPLICA_CSS = PADS_CSS + '.pad-name { font: 20px/20px sans-serif; white-space: nowrap; overflow: hidden; text-overflow: ellipsis }';
const VIEW = [parseViewport('1280x720')];

async function measure(name: string, more: Partial<AppOptions> = {}) {
  const r = await lintApp({ states: [{ name, url: base + '/' + name }], within: 'body', waitFor: '.probe-ready, footer, main', viewports: VIEW, engine, traceDir: gen, fullHouse: true, ...more });
  const open = r.findings.filter((f) => f.grade !== 'waived');
  return { r, open, ids: [...new Set(open.map((f) => f.rule))].sort() };
}

describe('--full-house input checks (no browser)', () => {
  test('--full-house without --wait-for is a usage error naming the fix', () => {
    let err: unknown;
    try { planApp({ paths: [], urls: ['http://127.0.0.1:1/x'], within: 'main', viewports: [], fullHouse: true, verbose: false, json: false }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(AppUsageError);
    expect((err as AppUsageError).code).toBe('FULL_HOUSE_NEEDS_WAIT');
  });

  test('the measure at a new viewport waits for the frame that runs the page\'s resize handlers before it checks --wait-for', async () => {
    let ready = true;
    const queued: FrameRequestCallback[] = [];
    const g = globalThis as { requestAnimationFrame?: (cb: FrameRequestCallback) => number };
    g.requestAnimationFrame = (cb) => {
      if (!queued.length) setTimeout(() => { ready = false; for (const f of queued.splice(0)) f(0); }, 0);
      queued.push(cb);
      return queued.length;
    };
    const main = {};
    const P = { lists: () => [], H: { qAll: (sel: string) => (sel === 'main' ? [main] : sel === '.probe-ready' && ready ? [{}] : []), inside: () => false, roots: () => [main], desc: () => [] } } as unknown as AppProbes;
    try {
      const r = await glAppMeasure(P, { within: 'main', expect: null, explicitWait: true, readyMs: 0, fullHouse: true, waitFor: '.probe-ready' });
      expect([r.status, r.code]).toEqual(['incomplete', 'NOT_READY']);
    } finally { delete g.requestAnimationFrame; }
  });
});

describe.skipIf(!hasBrowser)('--full-house: the 8-player score bar replica', () => {
  test('a horizontal row with no list is measured, and reports text-clipped on the names and text-overlap of the badge on the score', async () => {
    const { r, ids, open } = await measure(page('replica.html', REPLICA_CSS, pads('<span class="pad-screw">SCREW</span>')));
    expect([r.app.verdict, r.exitCode, r.app.states.map((s) => s.status)]).toEqual(['open', 1, ['measured']]);
    expect(ids).toEqual(['text-clipped', 'text-overlap']);
    const clipped = open.find((f) => f.rule === 'text-clipped')!;
    expect(clipped.evidence).toMatch(/span cuts off its text: \d+% of "[A-Z ]+" shows/);
    expect(clipped.app!.locator).toContain('span.pad-name');
    const overlap = open.find((f) => f.rule === 'text-overlap')!;
    expect(overlap.evidence).toMatch(/"-\$99,999" and "SCREW" are painted on top of each other|"SCREW" and "-\$99,999" are painted on top of each other/);
  }, 60_000);

  test('a badge with its own opaque background painted over part of the score is still an overlap', async () => {
    const css = PADS_CSS + '.pad-name { font: 13px/16px sans-serif; overflow-wrap: anywhere } .pad-screw { top: 14px; right: 30px; background: #e33; color: #fff; padding: 0 2px }';
    const { ids, open } = await measure(page('opaque-badge.html', css, pads('<span class="pad-screw">SCREW</span>')));
    expect(ids).toContain('text-overlap');
    expect(open.find((f) => f.rule === 'text-overlap')!.evidence).toContain('SCREW');
  }, 60_000);

  test('a positioned badge nested inside the score, a sticky opaque badge, and text spilling into the next opaque row are overlaps', async () => {
    const nested = PADS_CSS + '.pad-name { font: 13px/16px sans-serif; overflow-wrap: anywhere } .pad-score { position: relative } .pad-score .pad-screw { top: 4px; right: 20px }';
    const nestedPads = '<footer class="pads">' + NAMES.map((n) => '<button class="pad"><span class="pad-name">' + n + '</span><span class="pad-score">-$99,999<span class="pad-screw">MVP</span></span></button>').join('') + '</footer>';
    expect((await measure(page('nested-badge.html', nested, nestedPads))).ids).toContain('text-overlap');
    const sticky = PADS_CSS + '.pad-name { font: 13px/16px sans-serif; overflow-wrap: anywhere } .pad-screw { position: sticky; margin-left: -60px; background: #e33; color: #fff }';
    expect((await measure(page('sticky-badge.html', sticky, pads('<span class="pad-screw">SCREW</span>')))).ids).toContain('text-overlap');
    const rows = '.row { height: 40px; width: 400px; padding: 10px; background: #222 } .nm, .sc { display: block; font: 20px/20px sans-serif }';
    const body = '<main>' + ['ALEXANDRA<br>JR', 'BOB', 'CAROL'].map((n) => '<div class="row"><span class="nm">' + n + '</span><span class="sc">-$99,999</span></div>').join('') + '</main>';
    expect((await measure(page('overflow-opaque-row.html', rows, body))).ids).toContain('text-overlap');
  }, 60_000);

  test('waivers on the first three cut names cannot hide a fourth unwaived cut', async () => {
    const css = 'main { padding: 24px } .c { display: block; width: 80px; margin: 0 0 8px; white-space: nowrap; overflow: hidden; font: 20px/20px sans-serif }';
    const body = '<main>' + ['a', 'b', 'c', 'd'].map((k) => '<span class="c c-' + k + '">WIDE NAME NUMBER ' + k + '</span>').join('') + '</main>';
    const waivers = ['a', 'b', 'c'].map((k) => ({ rule: 'text-clipped', locator: 'span.c.c-' + k, reason: 'short form on purpose for this cell' }));
    const { r, open } = await measure(page('four-cuts.html', css, body), { waivers });
    expect([r.app.verdict, open.filter((f) => f.rule === 'text-clipped').map((f) => f.app!.locator)]).toEqual(['open', [expect.stringContaining('c-d')]]);
  }, 60_000);

  test('a screen that drops its crowded state at a later viewport is incomplete there, never measured empty', async () => {
    const body = '<main><div class="probe-ready">eight players</div></main><script>addEventListener("resize", () => { if (innerWidth < 600) document.querySelector(".probe-ready")?.remove(); });</script>';
    const { r } = await measure(page('shell-on-mobile.html', '', body), { waitFor: '.probe-ready', viewports: [parseViewport('1280x720'), parseViewport('375x812')] });
    expect(r.app.states.map((s) => [s.viewport, s.status, s.code])).toEqual([['1280x720', 'measured', 'OK'], ['375x812', 'incomplete', 'NOT_READY']]);
  }, 60_000);

  test('without --full-house the same page reports neither rule (the rules are opt-in)', async () => {
    const { ids } = await measure('replica.html', { fullHouse: false });
    expect(ids.filter((i) => i === 'text-clipped' || i === 'text-overlap')).toEqual([]);
  }, 60_000);

  test('the fixed copy (names wrap, the badge sits in the flow) is clean', async () => {
    const css = PADS_CSS + '.pads { height: auto } .pad { flex-direction: column; align-items: flex-start; padding: 4px 8px } .pad-name { font: 13px/16px sans-serif; overflow-wrap: anywhere } .pad-screw { position: static }';
    const { r, open } = await measure(page('fixed.html', css, pads('<span class="pad-screw">SCREW</span>')));
    expect([open, r.app.verdict]).toEqual([[], 'clean']);
  }, 60_000);

  test('a waiver answers an intended truncation', async () => {
    const { r, open } = await measure(page('waived.html', REPLICA_CSS, pads('')), { waivers: [{ rule: 'text-clipped', locator: 'span.pad-name', reason: 'names show in full on the phones; the bar shows a short form on purpose' }] });
    expect([open, r.app.verdict, r.app.waived > 0]).toEqual([[], 'clean', true]);
  }, 60_000);
});

describe.skipIf(!hasBrowser)('--full-house: negative controls for text-overlap', () => {
  test("a clipped name's hidden tail running under the score is text-clipped only, never an overlap", async () => {
    const css = PADS_CSS + '.pad { justify-content: flex-start } .pad-name { font: 20px/20px sans-serif; white-space: nowrap; overflow: hidden; flex: 0 0 60px } .pad-score { margin-left: 4px }';
    const { ids } = await measure(page('tail.html', css, pads('')));
    expect(ids).toEqual(['text-clipped']);
  }, 60_000);

  test('a modal with an opaque panel over a line of the content, hidden overlay text and a 1px touch are clean', async () => {
    const css = 'main { padding: 24px } p { margin: 0 0 8px } .modal { position: fixed; inset: 0; display: grid; place-items: center } .panel { background: #222; padding: 24px; width: 400px } '
      + '.ghost { position: absolute; top: 24px; left: 24px; opacity: 0 } .aria { position: absolute; top: 24px; left: 24px; visibility: hidden } .touch { position: absolute; top: 200px; left: 24px; font: 20px/20px sans-serif } .touch + .touch { left: 0; top: 219px } .behind { position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); white-space: nowrap }';
    const body = '<main><p>Score summary for the room</p><p>Round two starts in a moment</p><span class="ghost">Hidden label over the text</span><span class="aria">Invisible text over the text</span>'
      + '<span class="touch">first line</span><span class="touch">second line</span><span class="behind">Board under the dialog</span></main><div class="modal"><div class="panel"><p>Leave the game?</p><p>Your score is kept.</p></div></div>';
    const { r, open } = await measure(page('controls.html', css, body));
    expect([open, r.app.verdict]).toEqual([[], 'clean']);
  }, 60_000);
});

describe.skipIf(!hasBrowser)('--full-house: gaps found in review (GST-4159)', () => {
  const FOLD_CSS = 'main { padding: 24px } .spacer { height: 1500px } .near .spacer { height: 0 } .wrap { position: relative; width: 420px } .card { position: relative; z-index: 1; background: #222; height: 120px; padding: 10px; font: 20px/20px sans-serif } '
    + '.tag { position: absolute; top: 10px; left: 30px; font: 20px/20px sans-serif } .over { z-index: 2 } .under { z-index: 0 }';
  const fold = (where: string, layer: string): string => '<main class="' + where + '"><div class="spacer"></div><div class="wrap"><div class="card"><span class="t">CARD TITLE TEXT HERE</span></div><span class="tag ' + layer + '">PAINTED ON TOP</span></div></main>';

  test('a label painted over a solid card is an overlap below the fold as well as above it; the card painted over the label is clean in both places', async () => {
    expect((await measure(page('fold-near-over.html', FOLD_CSS, fold('near', 'over')))).ids).toContain('text-overlap');
    expect((await measure(page('fold-far-over.html', FOLD_CSS, fold('far', 'over')))).ids).toContain('text-overlap');
    expect((await measure(page('fold-near-under.html', FOLD_CSS, fold('near', 'under')))).ids).not.toContain('text-overlap');
    expect((await measure(page('fold-far-under.html', FOLD_CSS, fold('far', 'under')))).ids).not.toContain('text-overlap');
  }, 60_000);

  test('an outer box cutting its own text is reported even when an inner box inside it cuts its text too, and an inner cut alone is never blamed on the outer box', async () => {
    const css = 'main { padding: 24px } .outer { width: 200px; margin: 0 0 8px; white-space: nowrap; overflow: hidden; font: 20px/20px sans-serif } .o-narrow { width: 150px } '
      + '.inner { display: inline-block; width: 60px; overflow: hidden; vertical-align: top } .wide { display: inline-block; width: 400px; height: 4px } .o-inline { width: 80px } .truncate { overflow: hidden }';
    const body = '<main><div class="outer o-both"><span class="inner">INNER LONG NAME</span> OUTER TEXT THAT RUNS FAR PAST ITS EDGE</div>'
      + '<div class="outer o-narrow"><span class="inner">INNER LONG NAME</span><i class="wide"></i></div>'
      + '<div class="outer o-inline"><span class="truncate">A VERY LONG PLAYER NAME HERE</span></div></main>';
    const { open } = await measure(page('nested-cuts.html', css, body));
    const locs = open.filter((f) => f.rule === 'text-clipped').map((f) => f.app!.locator);
    expect(locs.filter((l) => /span\.inner/.test(l))).toHaveLength(2);
    expect(locs.filter((l) => !/span\.inner/.test(l))).toEqual([expect.stringContaining('o-both'), expect.stringContaining('o-inline')]);
  }, 60_000);

  test('an outer box still reports its cut of a scaled child, and of a label that escapes a clipping wrapper', async () => {
    const css = 'main { padding: 24px } .box { margin: 0 0 40px; white-space: nowrap; overflow: hidden; font: 20px/20px sans-serif } .b-scale { width: 100px } .b-escape { width: 200px; height: 40px; position: relative } '
      + '.sc { display: inline-block; overflow: hidden; transform: scale(2); transform-origin: 0 0 } .mid { width: 100px; overflow: hidden } .esc { position: absolute; left: 150px; top: 0 }';
    const body = '<main><div class="box b-scale"><span class="sc">SHORT NAME</span></div><div class="box b-escape"><div class="mid"><span class="esc">ESCAPING LONG LABEL TEXT</span></div></div></main>';
    const { open } = await measure(page('outer-geometry.html', css, body));
    const locs = open.filter((f) => f.rule === 'text-clipped').map((f) => f.app!.locator);
    expect([locs.some((l) => l.includes('b-scale')), locs.some((l) => l.includes('b-escape'))]).toEqual([true, true]);
  }, 60_000);

  test('a section with more line boxes than text-overlap checks is incomplete, never measured clean', async () => {
    const lines = Array.from({ length: 2100 }, (_, i) => 'line ' + i).join('\n');
    const { r } = await measure(page('too-much-text.html', '.log { margin: 0; white-space: pre-line; font: 10px/10px sans-serif }', '<main><p class="log">' + lines + '</p></main>'));
    expect([r.app.verdict, r.exitCode, r.app.states.map((s) => [s.status, s.code])]).toEqual(['incomplete', 4, [['incomplete', 'TOO_MUCH_TEXT']]]);
  }, 60_000);
});
