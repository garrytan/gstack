/**
 * /design-shotgun live mode: the switcher asset in a real browser (second describe), and
 * the free checks the skill prose relies on:
 *   - the switcher reaches the Codex render byte for byte under the generated banner
 *     setup's render prune recognizes (Claude installs it through
 *     setup's runtime-asset linker, covered in test/setup-claude-skill-assets.test.ts);
 *   - every attribute and paste-back form the section tells agents to use is one the
 *     switcher actually reads or writes;
 *   - the section's cleanup check reports a scratch folder, a switcher copy and a left
 *     import as file:line leftovers, ignores notes in Markdown, and prints
 *     CLEANUP_CLEAN once promote or abandon removed everything.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { chromium, type Browser, type Page } from 'playwright';
import { runGeneration } from '../scripts/gen-skill-docs';

const ROOT = path.resolve(import.meta.dir, '..');
const SWITCHER_PATH = path.join(ROOT, 'design-shotgun', 'assets', 'variant-switcher.js');
const SWITCHER = fs.readFileSync(SWITCHER_PATH, 'utf-8');
const SECTION = fs.readFileSync(path.join(ROOT, 'design-shotgun', 'sections', 'live-variants.md'), 'utf-8');
const SKILL = fs.readFileSync(path.join(ROOT, 'design-shotgun', 'SKILL.md'), 'utf-8');
const PICK_LINE = /^([a-z0-9]+(?:-[a-z0-9]+)*-[a-z0-9]{4}): ((?:[A-Za-z0-9_-]+:)?[A-Za-z0-9_-]+(?: [A-Za-z0-9_-]+:[A-Za-z0-9_-]+)*)(?: \((.*)\))?$/;

function cleanupBlock(): string {
  const m = SECTION.match(/```bash\n(# live-variants cleanup check\n[\s\S]*?)```/);
  if (!m) throw new Error('cleanup check block missing from sections/live-variants.md');
  return m[1];
}

function runCleanup(repo: string, scratch: string, choiceId: string, extra: Record<string, string> = {}): string {
  const r = spawnSync('bash', ['-c', cleanupBlock()], {
    cwd: repo, encoding: 'utf-8', timeout: 20_000,
    env: { ...process.env, _SCRATCH: scratch, _CHOICE_ID: choiceId, _DESIGN_DIR: repo + '-design', ...extra },
  });
  expect(r.status).toBe(0);
  return r.stdout;
}

describe('/design-shotgun live mode (free)', () => {
  test('routes the trigger phrase to live mode and keeps image mode the default', () => {
    expect(SKILL).toMatch(/^triggers:\n(?:  - .+\n)*  - build working versions\n/m);
    expect(SKILL).toContain('"build working versions" or `/design-shotgun live` means coded variants on one page, not images; skip Steps 0-6.');
    expect(SKILL).toContain('sections/live-variants.md');
    expect(SKILL).toContain('## Step 3: Generate Variants');
  });

  test('the Codex render carries the switcher byte for byte under the generated banner', async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-live-variants-codex-'));
    try {
      await runGeneration({ host: 'codex', outputRoot: out });
      const rendered = path.join(out, '.agents', 'skills', 'gstack-design-shotgun', 'assets', 'variant-switcher.js');
      const copy = fs.readFileSync(rendered, 'utf-8');
      expect(copy).toStartWith('// <!-- AUTO-GENERATED from design-shotgun/assets/variant-switcher.js');
      expect(copy.split('\n').slice(2).join('\n')).toBe(SWITCHER);
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  }, 120_000);

  test('every attribute the section names is one the switcher reads', () => {
    for (const attr of ['choice-id', 'placement', 'param', 'blind']) {
      expect(SECTION).toContain(attr);
      expect(SWITCHER).toMatch(new RegExp("(getAttribute|hasAttribute)\\('" + attr + "'\\)|:host\\(\\[" + attr + '='));
    }
    for (const attr of ['data-variant', 'data-variant-name', 'data-slot']) expect(SECTION).toContain(attr + '="');
    expect(SWITCHER).toContain("'data-variant'");
    expect(SWITCHER).toContain("attr + '-name'");
    expect(SWITCHER).toContain("'data-slot'");
    expect(SWITCHER.split('\n')[0]).toContain('gstack-variant-switcher');
  });

  test('every paste-back example in the section parses as one choice-id line', () => {
    const examples = [...SECTION.matchAll(/`([a-z0-9-]+-[a-z0-9]{4}: [^`]+)`/g)].map((m) => m[1]);
    expect(examples.length).toBeGreaterThanOrEqual(1);
    for (const ex of examples) expect(ex).toMatch(PICK_LINE);
    expect('share-menu-7k2m: V2 (use V3 header)'.match(PICK_LINE)?.slice(1)).toEqual(['share-menu-7k2m', 'V2', 'use V3 header']);
    expect('settings-ab12: 1:V2 2:V1'.match(PICK_LINE)?.slice(1, 3)).toEqual(['settings-ab12', '1:V2 2:V1']);
    for (const bare of ['A', 'B', 'A1 B1 C1', 'V2', ': V2', 'sharemenu: V2', 'share-menu-7k2m:', 'share-menu-7k2m V2']) expect(bare).not.toMatch(PICK_LINE);
  });

  test('promote backs up dirty files with their paths and runs project checks after cleanup', () => {
    const promote = SECTION.slice(SECTION.indexOf('### 7. Promote'), SECTION.indexOf('### 8.'));
    expect(promote).toContain('mkdir -p "${_DESIGN_DIR:?}/pre-promote/$(dirname <file>)"');
    expect(promote.indexOf('run the cleanup check')).toBeLessThan(promote.indexOf('Build and run'));
    expect(promote.indexOf('Back up each real file')).toBeLessThan(promote.indexOf('Remove each `registration` line by its exact recorded text'));
  });

  test.skipIf(process.platform === 'win32')('cleanup check lists leftovers as file:line and passes once promote removed them', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-live-variants-repo-'));
    try {
      const id = 'share-menu-7k2m';
      const write = (rel: string, body: string) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), body); };
      expect(spawnSync('git', ['init', '-q'], { cwd: repo, timeout: 10_000 }).status).toBe(0);
      write('src/App.tsx', "import { ShareMenu } from './ShareMenu';\nexport const App = () => <ShareMenu />;\n");
      write('.claude/skills/gstack/design-shotgun/assets/variant-switcher.js', SWITCHER);
      fs.mkdirSync(repo + '-design');
      expect(runCleanup(repo, '', id, { _SAVE_BASELINE: '1' }).trim()).toBe('CLEANUP_BASELINE: saved');
      write('src/router.tsx', "const routes = [];\nif (import.meta.env.DEV) routes.push({ path: '/__gstack_variants/share-menu-7k2m', load: () => import('./__gstack_variants/share-menu-7k2m/page') });\n");
      write('src/__gstack_variants/share-menu-7k2m/page.tsx', 'export default function Page() { return null; }\n');
      write('src/__gstack_variants/share-menu-7k2m/variant-switcher.js', SWITCHER);
      write('src/lib/copied-switcher.js', SWITCHER);
      write('NOTES.md', 'Picked V2 from share-menu-7k2m.\n');
      const scratch = 'src/__gstack_variants/share-menu-7k2m';

      const dirty = runCleanup(repo, scratch, id);
      expect(dirty).toContain('CLEANUP_LEFTOVERS:');
      expect(dirty).toContain('src/__gstack_variants/share-menu-7k2m: still exists');
      expect(dirty).toMatch(/^src\/router\.tsx:2:/m);
      expect(dirty).toMatch(/^src\/lib\/copied-switcher\.js:1:/m);
      expect(dirty).not.toContain('NOTES.md');
      expect(dirty).not.toContain('.claude/skills');

      write('static/share preview.html', 'scratch\n');
      expect(runCleanup(repo, scratch + '\nstatic/share preview.html', id)).toContain('static/share preview.html: still exists');

      fs.rmSync(path.join(repo, scratch), { recursive: true });
      fs.rmSync(path.join(repo, 'static'), { recursive: true });
      fs.rmSync(path.join(repo, 'src/lib/copied-switcher.js'));
      write('src/router.tsx', 'const routes = [];\n');
      expect(runCleanup(repo, scratch + '\nstatic/share preview.html', id).trim()).toBe('CLEANUP_CLEAN');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(repo + '-design', { recursive: true, force: true });
    }
  });
});

/*
 * design-shotgun/assets/variant-switcher.js in a real Chromium page. The switcher is
 * the chrome /design-shotgun's live-variants mode copies onto a scratch page so the
 * owner can click through working versions and paste one collision-free line back.
 * Driven through playwright directly (no browse daemon), served from a throwaway
 * 127.0.0.1 server. Self-skips when the Playwright Chromium bundle is missing
 * (`npx playwright install chromium`).
 *
 * Pins: one variant shown at a time, keys 1-N / arrows / R (ignored while typing,
 * with modifiers, or inside a composite widget), 44px targets with accessible names,
 * a URL parameter limited to known ids, no highlight on first paint and none under
 * reduced motion, chrome that ignores app styling, a clean 320px and 200% zoom
 * layout, and the "<choice-id>: ..." paste-back line with its clipboard fallback.
 */
const CHROMIUM = process.env.GSTACK_CHROMIUM_PATH || (() => { try { return chromium.executablePath(); } catch { return ''; } })();
const CHROMIUM_AVAILABLE = Boolean(CHROMIUM) && fs.existsSync(CHROMIUM);

const APP_STYLE = '<style>* { font-family: "Comic Sans MS", cursive; color: rgb(255, 0, 0); } button { min-height: 0; padding: 0; } section { display: flex; }</style>';

function single(choiceId = 'share-menu-7k2m', extra = ''): string {
  return '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">' + APP_STYLE + '</head><body>' +
    '<input id="app-input" aria-label="app input"><div id="lb" role="listbox" tabindex="0" aria-label="list"><div role="option">a</div></div>' +
    '<section data-variant="V1" data-variant-name="Popover">one</section>' +
    '<section data-variant="V2" data-variant-name="Sheet">two</section>' +
    '<section data-variant="V3" data-variant-name="Inline panel">three</section>' +
    '<gstack-variant-switcher ' + (choiceId ? 'choice-id="' + choiceId + '"' : '') + ' ' + extra + '></gstack-variant-switcher>' +
    '<script src="/variant-switcher.js"></script></body></html>';
}

function slots(): string {
  return '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>' +
    '<div data-slot="1" data-variant="V1">header one</div><div data-slot="1" data-variant="V2">header two</div>' +
    '<div data-slot="2" data-variant="V1">body one</div><div data-slot="2" data-variant="V2">body two</div>' +
    '<gstack-variant-switcher choice-id="settings-ab12"></gstack-variant-switcher>' +
    '<script src="/variant-switcher.js"></script></body></html>';
}

function native(): string {
  return '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>' +
    '<section data-variant="V1"><input type="range" id="rng" value="50" aria-label="size">' +
    '<input type="radio" name="g" id="ra" aria-label="a" checked><input type="radio" name="g" id="rb" aria-label="b">' +
    '<dialog id="dlg"><button id="inner">close</button></dialog></section>' +
    '<section data-variant="V2"><button id="v2btn">two</button></section>' +
    '<gstack-variant-switcher choice-id="share-menu-7k2m"></gstack-variant-switcher>' +
    '<script src="/variant-switcher.js"></script></body></html>';
}

function late(): string {
  return '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><main id="app"></main>' +
    '<gstack-variant-switcher choice-id="share-menu-7k2m"></gstack-variant-switcher><script src="/variant-switcher.js"></script>' +
    '<script>setTimeout(() => { document.getElementById("app").innerHTML = \'<section data-variant="V1">one</section><section data-variant="V2">two</section>\'; }, 300);</script></body></html>';
}

const pages: Record<string, string> = {
  '/native': native(),
  '/late': late(),
  '/single': single(),
  '/no-id': single(''),
  '/top': single('share-menu-7k2m', 'placement="top"'),
  '/slots': slots(),
  '/blind': '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>' +
    '<section data-variant="k3x9">one</section><section data-variant="p7qa">two</section><section data-variant="z2mw">three</section>' +
    '<gstack-variant-switcher choice-id="share-menu-7k2m" blind></gstack-variant-switcher><script src="/variant-switcher.js"></script></body></html>',
};

async function visible(page: Page): Promise<string[]> {
  return page.$$eval('[data-variant]', (ns) => ns.filter((n) => getComputedStyle(n).display !== 'none').map((n) => (n.getAttribute('data-slot') ? n.getAttribute('data-slot') + ':' : '') + n.getAttribute('data-variant')));
}
function shadow<T>(page: Page, fn: string): Promise<T> {
  return page.evaluate('(() => { const r = document.querySelector("gstack-variant-switcher").shadowRoot; ' + fn + ' })()') as Promise<T>;
}
async function line(page: Page): Promise<string> {
  return shadow<string>(page, 'return r.querySelector(".line").value;');
}
async function blur(page: Page): Promise<void> {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
}
async function clickIn(page: Page, selector: string): Promise<void> {
  await page.locator('gstack-variant-switcher').locator(selector).click();
}

describe.skipIf(!CHROMIUM_AVAILABLE)('design-shotgun variant switcher (Playwright Chromium)', () => {
  let browser: Browser;
  let server: ReturnType<typeof Bun.serve>;
  let base = '';

  beforeAll(async () => {
    server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === '/favicon.ico') return new Response(null, { status: 204 });
        if (p === '/variant-switcher.js') return new Response(SWITCHER, { headers: { 'content-type': 'text/javascript' } });
        const html = pages[p];
        return html ? new Response(html, { headers: { 'content-type': 'text/html' } }) : new Response('nope', { status: 404 });
      },
    });
    base = 'http://127.0.0.1:' + server.port;
    browser = await chromium.launch({ executablePath: CHROMIUM });
  });
  afterAll(async () => {
    await browser?.close();
    server?.stop(true);
  });

  async function open(url: string, opts: Parameters<Browser['newContext']>[0] = {}): Promise<{ page: Page; warnings: string[]; errors: string[] }> {
    const ctx = await browser.newContext(opts);
    const page = await ctx.newPage();
    const warnings: string[] = [];
    const errors: string[] = [];
    page.on('console', (m) => { if (m.type() === 'warning') warnings.push(m.text()); if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(base + url);
    await page.waitForFunction(() => document.querySelector('gstack-variant-switcher')?.shadowRoot?.querySelector('.variants'));
    return { page, warnings, errors };
  }

  test('shows one variant, labels it consistently, and swaps on keys 1-N, arrows and clicks', async () => {
    const { page, errors } = await open('/single');
    expect(await visible(page)).toEqual(['V1']);
    const labels = await shadow<string[]>(page, 'return [...r.querySelectorAll(".variants button")].map(b => b.textContent);');
    expect(labels).toEqual(['V1 Popover', 'V2 Sheet', 'V3 Inline panel']);
    await page.keyboard.press('2');
    expect(await visible(page)).toEqual(['V2']);
    expect(new URL(page.url()).searchParams.get('variant')).toBe('V2');
    await page.keyboard.press('ArrowRight');
    expect(await visible(page)).toEqual(['V3']);
    await page.keyboard.press('ArrowRight');
    expect(await visible(page)).toEqual(['V1']);
    await page.keyboard.press('ArrowLeft');
    expect(await visible(page)).toEqual(['V3']);
    await page.keyboard.press('9');
    expect(await visible(page)).toEqual(['V3']);
    await clickIn(page, '.variants button >> nth=1');
    expect(await visible(page)).toEqual(['V2']);
    expect(errors).toEqual([]);
    await page.context().close();
  });

  test('ignores keys while typing, with modifier keys, and inside composite widgets', async () => {
    const { page } = await open('/single');
    await page.focus('#app-input');
    await page.keyboard.press('2');
    await page.keyboard.press('r');
    expect(await visible(page)).toEqual(['V1']);
    expect(await page.inputValue('#app-input')).toBe('2r');
    await blur(page);
    for (const k of ['Control+2', 'Alt+2', 'Meta+2', 'Shift+ArrowRight']) await page.keyboard.press(k);
    expect(await visible(page)).toEqual(['V1']);
    await page.focus('#lb');
    await page.keyboard.press('ArrowRight');
    expect(await visible(page)).toEqual(['V1']);
    await page.locator('gstack-variant-switcher').locator('.note').focus();
    await page.keyboard.press('3');
    expect(await visible(page)).toEqual(['V1']);
    await page.context().close();
  });

  test('arrow keys stay with native radios and sliders, and switching closes an open modal dialog', async () => {
    const { page } = await open('/native');
    await page.focus('#rng');
    await page.keyboard.press('ArrowRight');
    expect(await visible(page)).toEqual(['V1']);
    expect(await page.inputValue('#rng')).toBe('51');
    await page.focus('#ra');
    await page.keyboard.press('ArrowRight');
    expect(await visible(page)).toEqual(['V1']);
    expect(await page.isChecked('#rb')).toBe(true);
    await page.evaluate(() => (document.getElementById('dlg') as HTMLDialogElement).showModal());
    await page.keyboard.press('2');
    expect(await visible(page)).toEqual(['V2']);
    expect(await page.evaluate(() => document.querySelector(':modal') === null)).toBe(true);
    await page.focus('#v2btn');
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('v2btn');
    await page.context().close();
  });

  test('keeps working after it is detached and reattached, and finds versions that render late', async () => {
    const { page } = await open('/single');
    await page.evaluate(() => { const s = document.querySelector('gstack-variant-switcher')!; s.remove(); document.body.append(s); });
    await page.keyboard.press('2');
    expect(await visible(page)).toEqual(['V2']);
    await page.context().close();
    const lazy = await open('/late');
    expect(await visible(lazy.page)).toEqual(['V1']);
    await lazy.page.keyboard.press('2');
    expect(await visible(lazy.page)).toEqual(['V2']);
    await lazy.page.context().close();
  });

  test('placement top reserves its space at the top of the page', async () => {
    const { page } = await open('/top');
    await page.waitForFunction(() => parseFloat(getComputedStyle(document.body).paddingTop) > 40);
    expect(await page.evaluate(() => (document.querySelector('gstack-variant-switcher') as HTMLElement).offsetHeight)).toBe(0);
    await page.context().close();
  });

  test('R replays the shown variant without changing the pick', async () => {
    const { page } = await open('/single');
    await page.evaluate(() => { (window as any).__replays = []; document.addEventListener('gstack-variant-replay', (e: any) => (window as any).__replays.push(e.detail.id)); });
    await page.keyboard.press('2');
    await page.keyboard.press('r');
    expect(await page.evaluate(() => (window as any).__replays)).toEqual(['V2']);
    expect(await visible(page)).toEqual(['V2']);
    await page.context().close();
  });

  test('URL parameter selects only known ids; unknown values fall back to the first with a warning naming valid ids', async () => {
    const ok = await open('/single?variant=V3');
    expect(await visible(ok.page)).toEqual(['V3']);
    await ok.page.context().close();
    const bad = await open('/single?variant=%3Cimg%20src%3Dx%3E');
    expect(await visible(bad.page)).toEqual(['V1']);
    expect(bad.warnings.join('\n')).toContain('Valid ids: V1, V2, V3');
    expect(new URL(bad.page.url()).searchParams.get('variant')).toBe('V1');
    expect(await bad.page.$('img')).toBeNull();
    await bad.page.context().close();
  });

  test('every control is at least 44px, named, and keeps a visible focus ring', async () => {
    const { page } = await open('/single');
    const controls = await shadow<Array<{ w: number; h: number; name: string }>>(page,
      'return [...r.querySelectorAll("button, input")].map(b => { const x = b.getBoundingClientRect(); return { w: x.width, h: x.height, name: b.getAttribute("aria-label") || b.textContent }; });');
    expect(controls.length).toBe(7);
    for (const c of controls) {
      expect(c.h).toBeGreaterThanOrEqual(44);
      expect(c.w).toBeGreaterThanOrEqual(44);
      expect(c.name.trim().length).toBeGreaterThan(0);
    }
    expect(controls[1].name).toBe('V2 Sheet, 2 of 3');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    const ring = await shadow<string>(page, 'const a = r.activeElement; return a ? getComputedStyle(a).outlineStyle + " " + getComputedStyle(a).outlineWidth : "none";');
    expect(ring).toBe('solid 3px');
    await page.context().close();
  });

  test('chrome ignores app styling', async () => {
    const { page } = await open('/single');
    const s = await shadow<{ font: string; color: string; minH: string }>(page,
      'const b = r.querySelector(".variants button"); const cs = getComputedStyle(b); return { font: cs.fontFamily, color: cs.color, minH: cs.minHeight };');
    expect(s.font).not.toContain('Comic');
    expect(s.color).not.toBe('rgb(255, 0, 0)');
    expect(s.minH).toBe('44px');
    await page.context().close();
  });

  test('no highlight on first paint, a highlight after a switch, and none under reduced motion', async () => {
    const { page } = await open('/single');
    expect(await shadow<number>(page, 'return r.querySelectorAll(".flash").length + r.getAnimations().length;')).toBe(0);
    await page.waitForTimeout(100);
    await page.keyboard.press('2');
    expect(await shadow<number>(page, 'return r.querySelectorAll(".flash").length;')).toBe(1);
    await page.context().close();

    const reduced = await open('/single', { reducedMotion: 'reduce' });
    await reduced.page.waitForTimeout(100);
    await reduced.page.keyboard.press('2');
    expect(await visible(reduced.page)).toEqual(['V2']);
    expect(await shadow<number>(reduced.page, 'return r.querySelectorAll(".flash").length + r.getAnimations().length;')).toBe(0);
    await reduced.page.context().close();
  });

  test('pick fills a choice-id line, with the note cleaned, and Copy choice writes it to the clipboard', async () => {
    const { page } = await open('/single', { permissions: ['clipboard-read', 'clipboard-write'] });
    expect(await line(page)).toBe('');
    expect(await shadow<boolean>(page, 'return r.querySelector(".copy").disabled;')).toBe(true);
    await page.keyboard.press('2');
    await clickIn(page, '.pick');
    expect(await line(page)).toBe('share-menu-7k2m: V2');
    await page.locator('gstack-variant-switcher').locator('.note').fill('use V3 (header)\nplease');
    expect(await line(page)).toBe('share-menu-7k2m: V2 (use V3 header please)');
    await page.keyboard.press('3');
    expect(await visible(page)).toEqual(['V2']);
    expect(await line(page)).toBe('share-menu-7k2m: V2 (use V3 header please3)');
    await blur(page);
    await page.keyboard.press('3');
    expect(await visible(page)).toEqual(['V3']);
    expect(await line(page)).toBe('share-menu-7k2m: V2 (use V3 header please3)');
    await clickIn(page, '.variants button >> nth=2');
    expect(await line(page)).toBe('share-menu-7k2m: V3 (use V3 header please3)');
    await clickIn(page, '.copy');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('share-menu-7k2m: V3 (use V3 header please3)');
    expect(await shadow<string>(page, 'return r.querySelector(".status").textContent;')).toContain('Copied');
    await page.context().close();
  });

  test('when the clipboard API is blocked, Copy choice selects the whole line', async () => {
    const { page } = await open('/single');
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.reject(new Error('blocked')) } });
      document.execCommand = () => false;
    });
    await clickIn(page, '.pick');
    await clickIn(page, '.copy');
    const sel = await shadow<{ focused: boolean; start: number; end: number; len: number; status: string }>(page,
      'const l = r.querySelector(".line"); return { focused: r.activeElement === l, start: l.selectionStart, end: l.selectionEnd, len: l.value.length, status: r.querySelector(".status").textContent };');
    expect(sel.focused).toBe(true);
    expect(sel.start).toBe(0);
    expect(sel.end).toBe(sel.len);
    expect(sel.len).toBe('share-menu-7k2m: V1'.length);
    expect(sel.status).toContain('Press Ctrl+C');
    await page.context().close();
  });

  test('a page without a valid choice-id refuses to build a pick line', async () => {
    const { page, errors } = await open('/no-id');
    expect(await shadow<boolean>(page, 'return r.querySelector(".pick").disabled && r.querySelector(".copy").disabled;')).toBe(true);
    expect(await shadow<string>(page, 'return r.querySelector(".status").textContent;')).toContain('no valid choice-id');
    expect(errors.join('\n')).toContain('choice-id');
    await clickIn(page, '.variants button >> nth=0');
    await page.locator('gstack-variant-switcher').locator('.note').fill('use V3 header');
    expect(await line(page)).toBe('');
    expect(await shadow<boolean>(page, 'return r.querySelector(".copy").disabled;')).toBe(true);
    await page.context().close();
  });

  test('blind mode labels options by position only and copies the opaque id', async () => {
    const { page } = await open('/blind');
    const labels = await shadow<string[]>(page, 'return [...r.querySelectorAll(".variants button")].map(b => b.textContent + "|" + b.getAttribute("aria-label"));');
    expect(labels).toEqual(['Option 1|Option 1, 1 of 3', 'Option 2|Option 2, 2 of 3', 'Option 3|Option 3, 3 of 3']);
    await page.keyboard.press('2');
    const shown = await visible(page);
    expect(shown.length).toBe(1);
    expect(['k3x9', 'p7qa', 'z2mw']).toContain(shown[0]);
    await clickIn(page, '.pick');
    expect(await line(page)).toBe('share-menu-7k2m: ' + shown[0]);
    await page.context().close();
  });

  test('slot groups produce one numbered line and a round-trippable URL', async () => {
    const { page } = await open('/slots');
    expect(await visible(page)).toEqual(['1:V1', '2:V1']);
    await page.keyboard.press('2');
    await clickIn(page, '.pick');
    expect(await line(page)).toBe('');
    expect(await shadow<boolean>(page, 'return r.querySelector(".copy").disabled;')).toBe(true);
    await clickIn(page, '.slots button >> nth=1');
    await clickIn(page, '.pick');
    expect(await line(page)).toBe('settings-ab12: 1:V2 2:V1');
    expect(new URL(page.url()).searchParams.get('variant')).toBe('1:V2,2:V1');
    await page.context().close();
    const again = await open('/slots?variant=1:V2,2:V2');
    expect(await visible(again.page)).toEqual(['1:V2', '2:V2']);
    await again.page.context().close();
  });

  for (const [name, viewport] of [['320px', { width: 320, height: 640 }], ['200% zoom of a 1280px window', { width: 640, height: 400 }]] as const) {
    test('fits without horizontal overflow at ' + name, async () => {
      for (const url of ['/single', '/top']) {
        const { page } = await open(url, { viewport });
        await clickIn(page, '.pick');
        const m = await shadow<{ docW: number; barW: number; barScroll: number; right: number }>(page,
          'const bar = r.querySelector(".bar"); const rects = [...r.querySelectorAll("button, input")].map(b => b.getBoundingClientRect().right); return { docW: document.documentElement.scrollWidth, barW: bar.clientWidth, barScroll: bar.scrollWidth, right: Math.max(...rects) };');
        expect(m.docW).toBeLessThanOrEqual(viewport.width);
        expect(m.barScroll).toBeLessThanOrEqual(m.barW);
        expect(m.right).toBeLessThanOrEqual(viewport.width);
        await page.context().close();
      }
    });
  }
});
