/**
 * Deterministic metadata, accessibility and motion-performance rules of the
 * design lint (lib/design-lint/rules/{ids,copy,assets,motion}.ts):
 * - meta (pageOnly): duplicate-meta-tag, relative-og-image, og-canonical-mismatch, invalid-json-ld
 * - a11y: unlabeled-icon-button, positive-tabindex, clickable-non-interactive, unlabeled-form-control
 * - motion: static-will-change, continuous-blur-animation
 *
 * Every rule carries planted positive fixtures (checking exact grade and line)
 * and negative controls at its edge cases, plus component-scope and clean
 * real-page checks.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { formatFinding, lint, type Finding } from '../lib/design-lint/index';
import { RULES } from '../lib/design-lint/rules/ids';

const tmpDirs: string[] = [];
afterAll(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const ROOT = path.resolve(import.meta.dir, '..');
const FIXTURES = path.join(ROOT, 'test', 'fixtures', 'design-lint');

const NEW_META = ['duplicate-meta-tag', 'relative-og-image', 'og-canonical-mismatch', 'invalid-json-ld'] as const;
const NEW_A11Y = ['unlabeled-icon-button', 'positive-tabindex', 'clickable-non-interactive', 'unlabeled-form-control'] as const;
const NEW_MOTION = ['static-will-change', 'continuous-blur-animation'] as const;
const ALL_NEW = [...NEW_META, ...NEW_A11Y, ...NEW_MOTION];

const TOKENS = ':root { --color-paper: oklch(97% 0.01 80); --color-ink: oklch(20% 0.02 250); --font-display: "Literata", serif; --font-body: "Public Sans", sans-serif; }';
const STATES = 'a:focus-visible, button:focus-visible, input:focus-visible { outline: 2px solid var(--color-ink); }\nbutton:active { opacity: 0.9; }\nbutton:disabled { opacity: 0.5; cursor: not-allowed; }';
const REDUCE = '@media (prefers-reduced-motion: reduce) { * { animation: none; transition: none; } }';

function page(opts: { head?: string; css?: string; body?: string } = {}): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Harbour Ledger</title>
<meta name="description" content="Close freight ledgers cleanly.">
<link rel="icon" href="/favicon.svg">
${opts.head ?? ''}
<style>
${TOKENS}
${STATES}
${REDUCE}
${opts.css ?? ''}
</style>
</head>
<body>
<a href="#main">Skip to content</a>
<main id="main">
${opts.body ?? '<p>Ready.</p>'}
</main>
</body>
</html>
`;
}

async function lintText(filename: string, content: string, scope: 'page' | 'component' = 'page'): Promise<Finding[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'design-lint-mam-'));
  tmpDirs.push(dir);
  const file = path.join(dir, filename);
  fs.writeFileSync(file, content);
  return (await lint([file], { cwd: dir, scope, warn: (l: string) => { throw new Error(l); } })).findings;
}

const only = (findings: Finding[], rule: string) => findings.filter((f) => f.rule === rule);
const lineOf = (src: string, needle: string): number => src.split('\n').findIndex((l) => l.includes(needle)) + 1;
const hits = (findings: Finding[], rule: string) => only(findings, rule).map((f) => [f.grade, f.line]);
const none = (findings: Finding[], rule: string) => expect(only(findings, rule).map(formatFinding)).toEqual([]);

describe('design-lint meta/a11y/motion: rule table & docs contract', () => {
  test('all 10 rules have expected tiers, gates, pageOnly flags, and docs/design-lint.md entries', () => {
    const docs = fs.readFileSync(path.join(ROOT, 'docs', 'design-lint.md'), 'utf8');
    const expected: Record<string, { tier: 'blocks' | 'ask'; gate: string; pageOnly?: boolean }> = {
      'duplicate-meta-tag': { tier: 'blocks', gate: 'meta', pageOnly: true },
      'relative-og-image': { tier: 'blocks', gate: 'meta', pageOnly: true },
      'og-canonical-mismatch': { tier: 'ask', gate: 'meta', pageOnly: true },
      'invalid-json-ld': { tier: 'blocks', gate: 'meta', pageOnly: true },
      'unlabeled-icon-button': { tier: 'blocks', gate: 'a11y' },
      'positive-tabindex': { tier: 'ask', gate: 'a11y' },
      'clickable-non-interactive': { tier: 'ask', gate: 'a11y' },
      'unlabeled-form-control': { tier: 'ask', gate: 'a11y' },
      'static-will-change': { tier: 'ask', gate: 'motion' },
      'continuous-blur-animation': { tier: 'ask', gate: 'motion' },
    };
    for (const [id, spec] of Object.entries(expected)) {
      expect(RULES[id]?.tier, id).toBe(spec.tier);
      expect(RULES[id]?.gate, id).toBe(spec.gate);
      expect(Boolean(RULES[id]?.pageOnly), id).toBe(Boolean(spec.pageOnly));
      expect(docs, id).toContain('`' + id + '`');
    }
  });
});

describe('design-lint meta: duplicate-meta-tag', () => {
  test('blocks on duplicate title, description, canonical, and robots tags', async () => {
    const html = page({
      head: [
        '<title>Second title</title>',
        '<meta name="description" content="Second description.">',
        '<link rel="canonical" href="https://harbour.example/">',
        '<link rel="canonical" href="https://harbour.example/alt">',
        '<meta name="robots" content="index,follow">',
        '<meta name="robots" content="noindex">',
      ].join('\n'),
    });
    const res = await lintText('index.html', html);
    expect(hits(res, 'duplicate-meta-tag')).toEqual([
      ['blocks', lineOf(html, 'Second title')],
      ['blocks', lineOf(html, 'Second description')],
      ['blocks', lineOf(html, 'harbour.example/alt')],
      ['blocks', lineOf(html, 'content="noindex"')],
    ]);
  });

  test('clean on single head tags, inline SVG <title>, og:description, googlebot, alternate links, comments, and templates', async () => {
    const html = page({
      head: [
        '<link rel="canonical" href="https://harbour.example/">',
        '<link rel="alternate" hreflang="fr" href="https://harbour.example/fr">',
        '<link rel="alternate" hreflang="de" href="https://harbour.example/de">',
        '<meta property="og:description" content="Social summary.">',
        '<meta name="robots" content="index,follow">',
        '<meta name="googlebot" content="index,follow">',
        '<!-- <title>Commented out</title><meta name="description" content="old"> -->',
        '<template><title>Template</title><meta name="robots" content="noindex"></template>',
      ].join('\n'),
      body: '<svg viewBox="0 0 24 24"><title>Harbour mark</title><circle cx="12" cy="12" r="10"/></svg>',
    });
    none(await lintText('index.html', html), 'duplicate-meta-tag');
  });

  test('skipped under --scope component', async () => {
    const html = page({ head: '<title>Second title</title>' });
    none(await lintText('index.html', html, 'component'), 'duplicate-meta-tag');
  });
});

describe('design-lint meta: relative-og-image', () => {
  test('blocks on relative and protocol-relative og:image and twitter:image URLs', async () => {
    const html = page({
      head: [
        '<meta property="og:image" content="/og.png">',
        '<meta name="twitter:image" content="./cards/home.jpg">',
        '<meta property="og:image:url" content="//cdn.harbour.example/card.png">',
      ].join('\n'),
    });
    const res = await lintText('index.html', html);
    expect(hits(res, 'relative-og-image')).toEqual([
      ['blocks', lineOf(html, '/og.png')],
      ['blocks', lineOf(html, './cards/home.jpg')],
      ['blocks', lineOf(html, '//cdn.harbour.example/card.png')],
    ]);
  });

  test('clean on absolute https:// and http:// URLs and non-URL image metadata (alt, width, height)', async () => {
    const html = page({
      head: [
        '<meta property="og:image" content="https://harbour.example/og.png">',
        '<meta property="og:image:alt" content="Ledger dashboard screenshot">',
        '<meta property="og:image:width" content="1200">',
        '<meta property="og:image:height" content="630">',
        '<meta name="twitter:image" content="http://harbour.example/card.png">',
        '<meta name="twitter:image:alt" content="Card preview">',
      ].join('\n'),
    });
    none(await lintText('index.html', html), 'relative-og-image');
  });

  test('skipped under --scope component', async () => {
    const html = page({ head: '<meta property="og:image" content="/og.png">' });
    none(await lintText('index.html', html, 'component'), 'relative-og-image');
  });
});

describe('design-lint meta: og-canonical-mismatch', () => {
  test('asks when og:url disagrees with link[rel="canonical"]', async () => {
    const html = page({
      head: [
        '<link rel="canonical" href="https://harbour.example/pricing">',
        '<meta property="og:url" content="https://harbour.example/plans">',
      ].join('\n'),
    });
    const res = await lintText('index.html', html);
    expect(hits(res, 'og-canonical-mismatch')).toEqual([['ask', lineOf(html, 'og:url')]]);
  });

  test('clean when URLs match (including bare origin slash and host casing) or when only one is present', async () => {
    const rootMatch = page({
      head: [
        '<link rel="canonical" href="https://HARBOUR.EXAMPLE">',
        '<meta property="og:url" content="https://harbour.example/">',
      ].join('\n'),
    });
    const exactMatch = page({
      head: [
        '<link rel="canonical" href="https://harbour.example/pricing">',
        '<meta property="og:url" content="https://harbour.example/pricing">',
      ].join('\n'),
    });
    const onlyCanonical = page({ head: '<link rel="canonical" href="https://harbour.example/pricing">' });
    const onlyOg = page({ head: '<meta property="og:url" content="https://harbour.example/pricing">' });
    for (const doc of [rootMatch, exactMatch, onlyCanonical, onlyOg]) {
      none(await lintText('index.html', doc), 'og-canonical-mismatch');
    }
  });

  test('skipped under --scope component', async () => {
    const html = page({
      head: '<link rel="canonical" href="https://harbour.example/a">\n<meta property="og:url" content="https://harbour.example/b">',
    });
    none(await lintText('index.html', html, 'component'), 'og-canonical-mismatch');
  });
});

describe('design-lint meta: invalid-json-ld', () => {
  test('blocks on malformed JSON and empty JSON-LD blocks anywhere in the document', async () => {
    const html = page({
      head: '<script type="application/ld+json">{ "@context": "https://schema.org", }</script>',
      body: '<script type="application/ld+json"></script>',
    });
    const res = await lintText('index.html', html);
    expect(hits(res, 'invalid-json-ld')).toEqual([
      ['blocks', lineOf(html, '@context')],
      ['blocks', lineOf(html, '<script type="application/ld+json"></script>')],
    ]);
  });

  test('clean on valid JSON-LD object/array, charset param, non-ld scripts, and commented-out blocks', async () => {
    const html = page({
      head: [
        '<script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Harbour"}</script>',
        '<script type="application/ld+json; charset=utf-8">[{"@context":"https://schema.org","@type":"WebSite"}]</script>',
        '<script type="application/json">not-checked-as-ld-json</script>',
        '<!-- <script type="application/ld+json">{ invalid }</script> -->',
      ].join('\n'),
      body: '<script>const x = { a: 1, };</script>',
    });
    none(await lintText('index.html', html), 'invalid-json-ld');
  });

  test('skipped under --scope component', async () => {
    const html = page({ head: '<script type="application/ld+json">{ bad }</script>' });
    none(await lintText('index.html', html, 'component'), 'invalid-json-ld');
  });
});

describe('design-lint a11y: unlabeled-icon-button', () => {
  test('blocks on icon-only buttons with bare svg, aria-hidden svg, icon class, empty aria-label, or JSX icon component', async () => {
    const html = page({
      body: [
        '<button type="button"><svg aria-hidden="true" viewBox="0 0 16 16"><path d="M0 0"/></svg></button>',
        '<button type="button" aria-label=""><i class="fa-solid fa-xmark"></i></button>',
        '<button type="button"><span class="icon-menu"></span></button>',
        '<button type="button"><svg aria-hidden="true"><title>Hidden</title></svg></button>',
      ].join('\n'),
    });
    const res = await lintText('index.html', html);
    expect(hits(res, 'unlabeled-icon-button')).toEqual([
      ['blocks', lineOf(html, 'viewBox="0 0 16 16"')],
      ['blocks', lineOf(html, 'fa-xmark')],
      ['blocks', lineOf(html, 'icon-menu')],
      ['blocks', lineOf(html, '<title>Hidden</title>')],
    ]);

    const jsx = 'export const Bar = () => (\n  <button type="button"><CloseIcon /></button>\n);\n';
    expect(hits(await lintText('Bar.tsx', jsx, 'component'), 'unlabeled-icon-button')).toEqual([['blocks', 2]]);
  });

  test('clean when button has text, sr-only span, aria-label, aria-labelledby, title, non-hidden svg title, alt img, or JSX dynamic text/spread', async () => {
    const html = page({
      body: [
        '<button type="button" aria-label="Close dialog"><svg aria-hidden="true"><path d="M0 0"/></svg></button>',
        '<button type="button" aria-labelledby="dlg-title"><svg aria-hidden="true"><path d="M0 0"/></svg></button>',
        '<button type="button" title="Copy command"><svg aria-hidden="true"><path d="M0 0"/></svg></button>',
        '<button type="button"><svg aria-hidden="true"><path d="M0 0"/></svg><span class="sr-only">Close</span></button>',
        '<button type="button"><svg viewBox="0 0 16 16"><title>Search</title></svg></button>',
        '<button type="button"><svg aria-hidden="true"><path d="M0 0"/></svg> Save</button>',
        '<button type="button"><img src="/x.svg" alt="Dismiss"></button>',
        '<button type="button" aria-hidden="true" tabindex="-1"><svg aria-hidden="true"></svg></button>',
      ].join('\n'),
    });
    none(await lintText('index.html', html), 'unlabeled-icon-button');

    const jsx = [
      'export const Bar = ({ label, ...props }: any) => (',
      '  <div>',
      '    <button type="button"><CloseIcon />{label}</button>',
      '    <button type="button" {...props}><CloseIcon /></button>',
      '    <button type="button"><ButtonLabel /></button>',
      '    <button type="button" aria-label={label}><CloseIcon /></button>',
      '  </div>',
      ');',
    ].join('\n');
    none(await lintText('Bar.tsx', jsx, 'component'), 'unlabeled-icon-button');
  });
});

describe('design-lint a11y: positive-tabindex', () => {
  test('asks on tabindex > 0 in HTML and JSX', async () => {
    const html = page({
      body: '<a href="/a" tabindex="1">First</a>\n<button type="button" tabindex="3">Third</button>',
    });
    const res = await lintText('index.html', html);
    expect(hits(res, 'positive-tabindex')).toEqual([
      ['ask', lineOf(html, 'tabindex="1"')],
      ['ask', lineOf(html, 'tabindex="3"')],
    ]);

    const jsx = 'export const Item = () => <div tabIndex={2}>Jump</div>;\n';
    expect(hits(await lintText('Item.tsx', jsx, 'component'), 'positive-tabindex')).toEqual([['ask', 1]]);
  });

  test('clean on tabindex 0, -1, dynamic expressions, comments, and templates', async () => {
    const html = page({
      body: [
        '<div tabindex="0">Focusable</div>',
        '<div tabindex="-1">Programmatic</div>',
        '<!-- <div tabindex="5">Commented</div> -->',
        '<template><div tabindex="2">Template</div></template>',
      ].join('\n'),
    });
    none(await lintText('index.html', html), 'positive-tabindex');

    const jsx = 'export const Item = ({ active }: any) => <div tabIndex={active ? 0 : -1}>Tab</div>;\n';
    none(await lintText('Item.tsx', jsx, 'component'), 'positive-tabindex');
  });
});

describe('design-lint a11y: clickable-non-interactive', () => {
  test('asks on div/span with onclick/onClick/@click lacking role, keyboard handler, or both', async () => {
    const html = page({
      body: [
        '<div onclick="openMenu()">Menu</div>',
        '<span role="button" onclick="toggle()">Toggle</span>',
        '<div onclick="save()" onkeydown="onKey(event)">Save</div>',
      ].join('\n'),
    });
    const res = await lintText('index.html', html);
    expect(hits(res, 'clickable-non-interactive')).toEqual([
      ['ask', lineOf(html, 'openMenu')],
      ['ask', lineOf(html, 'toggle')],
      ['ask', lineOf(html, 'save()')],
    ]);

    const jsx = 'export const Row = ({ onSelect }: any) => <div onClick={onSelect}>Row</div>;\n';
    expect(hits(await lintText('Row.tsx', jsx, 'component'), 'clickable-non-interactive')).toEqual([['ask', 1]]);

    const vue = '<template><span @click="pick">Pick</span></template>\n';
    expect(hits(await lintText('Pick.vue', vue, 'component'), 'clickable-non-interactive')).toEqual([['ask', 1]]);
  });

  test('clean on native buttons, div/span with role + keyboard handler, presentation/aria-hidden backdrops, and spread props', async () => {
    const html = page({
      body: [
        '<button type="button" onclick="openMenu()">Menu</button>',
        '<div role="button" tabindex="0" onclick="openMenu()" onkeydown="onKey(event)">Menu</div>',
        '<span role="link" tabindex="0" onclick="go()" onkeyup="onKey(event)">Docs</span>',
        '<div role="presentation" onclick="closeBackdrop()"></div>',
        '<div aria-hidden="true" onclick="closeBackdrop()"></div>',
      ].join('\n'),
    });
    none(await lintText('index.html', html), 'clickable-non-interactive');

    const jsx = [
      'export const Row = ({ onSelect, onKeyDown, ...props }: any) => (',
      '  <div>',
      '    <div role="button" tabIndex={0} onClick={onSelect} onKeyDown={onKeyDown}>Row</div>',
      '    <div onClick={onSelect} {...props}>Spread</div>',
      '  </div>',
      ');',
    ].join('\n');
    none(await lintText('Row.tsx', jsx, 'component'), 'clickable-non-interactive');

    const vue = '<template><div role="button" tabindex="0" @click="pick" @keydown.enter="pick">Pick</div></template>\n';
    none(await lintText('Pick.vue', vue, 'component'), 'clickable-non-interactive');
  });
});

describe('design-lint a11y: unlabeled-form-control', () => {
  test('asks on unlabeled input (even with placeholder), mismatched label for, select, and textarea', async () => {
    const html = page({
      body: [
        '<input type="email" placeholder="you@example.com">',
        '<label for="wrong-id">Name</label><input id="name" type="text">',
        '<select><option>Newest</option></select>',
        '<textarea rows="3"></textarea>',
        '<input type="checkbox" aria-label="">',
      ].join('\n'),
    });
    const res = await lintText('index.html', html);
    expect(hits(res, 'unlabeled-form-control')).toEqual([
      ['ask', lineOf(html, 'placeholder="you@example.com"')],
      ['ask', lineOf(html, 'id="name"')],
      ['ask', lineOf(html, '<select>')],
      ['ask', lineOf(html, '<textarea')],
      ['ask', lineOf(html, 'type="checkbox"')],
    ]);
  });

  test('clean with label[for], wrapping label, aria-label, aria-labelledby, exempt input types, and JSX htmlFor', async () => {
    const html = page({
      body: [
        '<label for="email">Email</label><input id="email" type="email">',
        '<label>Full name <input type="text"></label>',
        '<label><span>Notes</span><textarea rows="3"></textarea></label>',
        '<input type="search" aria-label="Search docs">',
        '<select aria-labelledby="sort-lbl"><option>Newest</option></select>',
        '<input type="hidden" name="csrf" value="tok">',
        '<input type="submit" value="Send">',
        '<input type="button" value="Cancel">',
        '<input type="reset" value="Reset">',
        '<input type="image" src="/go.png" alt="Go">',
      ].join('\n'),
    });
    none(await lintText('index.html', html), 'unlabeled-form-control');

    const jsx = [
      'export const Form = ({ id, ...props }: any) => (',
      '  <form>',
      '    <label htmlFor={id}>Email</label>',
      '    <input id={id} type="email" />',
      '    <input type="text" {...props} />',
      '  </form>',
      ');',
    ].join('\n');
    none(await lintText('Form.tsx', jsx, 'component'), 'unlabeled-form-control');
  });
});

describe('design-lint motion: static-will-change', () => {
  test('asks on unconditional will-change and broad selectors (even when pseudo-gated)', async () => {
    const html = page({
      css: [
        '.card { will-change: transform; transition: transform 200ms ease-out; }',
        '* { will-change: transform; }',
        '.panel *:hover { will-change: opacity; }',
        'div { will-change: scroll-position; }',
        '.box:not(:hover) { will-change: transform; }',
      ].join('\n'),
    });
    const res = await lintText('index.html', html);
    expect(hits(res, 'static-will-change')).toEqual([
      ['ask', lineOf(html, '.card { will-change')],
      ['ask', lineOf(html, '* { will-change')],
      ['ask', lineOf(html, '.panel *:hover')],
      ['ask', lineOf(html, 'div { will-change')],
      ['ask', lineOf(html, '.box:not(:hover)')],
    ]);
  });

  test('clean on :hover/:active/:focus, active state classes/attributes, active animation rules, will-change: auto, and reduced-motion blocks', async () => {
    const html = page({
      css: [
        '.card:hover { will-change: transform; }',
        '.btn:focus-visible { will-change: transform; }',
        '.btn:active { will-change: transform; }',
        '.drawer.is-animating { will-change: transform; }',
        '.sheet[data-state="open"] { will-change: transform; }',
        '.spinner { animation: spin 1s linear infinite; will-change: transform; }',
        '.reset { will-change: auto; }',
        '.overridden { will-change: transform; will-change: auto; }',
        '@media (prefers-reduced-motion: reduce) { .card { will-change: transform; } }',
      ].join('\n'),
    });
    none(await lintText('index.html', html), 'static-will-change');
  });
});

describe('design-lint motion: continuous-blur-animation', () => {
  test('asks on infinite filter: blur() and backdrop-filter animations (shorthand and split longhand)', async () => {
    const html = page({
      css: [
        '@keyframes pulse-blur { 0%, 100% { filter: blur(4px); } 50% { filter: blur(14px); } }',
        '@keyframes glass-breathe { from { backdrop-filter: blur(4px); } to { backdrop-filter: blur(16px); } }',
        '.orb { animation: pulse-blur 4s ease-in-out infinite; }',
        '.pane { animation-name: glass-breathe; animation-duration: 5s; animation-iteration-count: infinite; }',
      ].join('\n'),
    });
    const res = await lintText('index.html', html);
    expect(hits(res, 'continuous-blur-animation')).toEqual([
      ['ask', lineOf(html, 'animation: pulse-blur')],
      ['ask', lineOf(html, 'animation-name: glass-breathe')],
    ]);
  });

  test('clean on finite blur entrances, static backdrop-filter, infinite transform-only loops, multi-layer non-infinite blur, and overridden iteration counts', async () => {
    const html = page({
      css: [
        '@keyframes unblur { from { filter: blur(6px); opacity: 0; } to { filter: blur(0); opacity: 1; } }',
        '@keyframes float { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-4px); } }',
        '.hero { animation: unblur 300ms ease-out forwards; }',
        '.nav { backdrop-filter: blur(12px); }',
        '.badge { backdrop-filter: blur(8px); animation: float 3s ease-in-out infinite; }',
        '.combo { animation: float 3s ease-in-out infinite, unblur 250ms ease-out 1; }',
        '.once { animation: unblur 300ms infinite; animation-iteration-count: 1; }',
        '@media (prefers-reduced-motion: reduce) { .orb { animation: unblur 3s infinite; } }',
      ].join('\n'),
    });
    none(await lintText('index.html', html), 'continuous-blur-animation');
  });
});

describe('design-lint meta/a11y/motion: waivers and Vue templates', () => {
  test('ask rules can be waived on the record while blocks rules refuse waivers', async () => {
    const html = page({
      head: [
        '<link rel="canonical" href="https://harbour.example/a">',
        '<!-- gstack-lint-disable og-canonical-mismatch: Harbour Ledger syndication mirror intentionally points og:url to the partner path -->',
        '<meta property="og:url" content="https://harbour.example/b">',
        '<!-- gstack-lint-disable relative-og-image: trying to waive a blocking metadata rule should be refused -->',
        '<meta property="og:image" content="/og.png">',
      ].join('\n'),
      css: [
        '/* gstack-lint-disable static-will-change: custom canvas layer benchmarked on target hardware for Harbour Ledger */',
        '.hero-stage { will-change: transform; }',
      ].join('\n'),
    });
    const res = await lintText('index.html', html);
    expect(only(res, 'og-canonical-mismatch').map((f) => f.grade)).toEqual(['waived']);
    expect(only(res, 'static-will-change').map((f) => f.grade)).toEqual(['waived']);
    expect(only(res, 'relative-og-image').map((f) => f.grade)).toEqual(['blocks']);
    expect(only(res, 'waiver').length).toBe(1);
  });

  test('Vue <template> markup is linted by all a11y rules (not skipped as an inert HTML template)', async () => {
    const vue = [
      '<template>',
      '  <button type="button"><svg aria-hidden="true"></svg></button>',
      '  <div tabindex="2">Jump</div>',
      '  <input type="text" placeholder="Search">',
      '</template>',
    ].join('\n');
    const res = await lintText('Widget.vue', vue, 'component');
    expect(hits(res, 'unlabeled-icon-button')).toEqual([['blocks', 2]]);
    expect(hits(res, 'positive-tabindex')).toEqual([['ask', 3]]);
    expect(hits(res, 'unlabeled-form-control')).toEqual([['ask', 4]]);
  });
});

describe('design-lint meta/a11y/motion: Pass 1 review edge-case regressions', () => {
  test('unquoted HTML attributes with slashes parse completely (og:image URLs and application/ld+json)', async () => {
    const cleanHtml = page({
      head: [
        '<meta property=og:image content=https://harbour.example/cover.png>',
        '<script type=application/ld+json>{"@context":"https://schema.org","@type":"WebPage"}</script>',
      ].join('\n'),
    });
    none(await lintText('index.html', cleanHtml), 'relative-og-image');
    none(await lintText('index.html', cleanHtml), 'invalid-json-ld');

    const badHtml = page({
      head: [
        '<meta property=og:image content=/cover.png>',
        '<script type=application/ld+json>{ bad }</script>',
      ].join('\n'),
    });
    const res = await lintText('index.html', badHtml);
    expect(hits(res, 'relative-og-image')).toEqual([['blocks', lineOf(badHtml, 'content=/cover.png')]]);
    expect(hits(res, 'invalid-json-ld')).toEqual([['blocks', lineOf(badHtml, '{ bad }')]]);
  });

  test('textarea raw text is not counted as duplicate meta, and JSON-LD containing <!-- parses cleanly', async () => {
    const html = page({
      head: '<script type="application/ld+json">{"@context":"https://schema.org","description":"Open an HTML comment with <!--"}</script>',
      body: '<label for="snip">Snippet</label><textarea id="snip"><title>Example</title></textarea>',
    });
    const res = await lintText('index.html', html);
    none(res, 'duplicate-meta-tag');
    none(res, 'invalid-json-ld');
  });

  test('og-canonical-mismatch resolves relative URLs against <base href>', async () => {
    const html = page({
      head: [
        '<base href="https://harbour.example/">',
        '<link rel="canonical" href="/about">',
        '<meta property="og:url" content="https://harbour.example/about">',
      ].join('\n'),
    });
    none(await lintText('index.html', html), 'og-canonical-mismatch');
  });

  test('unlabeled-icon-button honors native <label> and child component labels, catches decorative img-only and hidden text', async () => {
    const cleanHtml = page({
      body: [
        '<label for="copy-btn">Copy link</label><button id="copy-btn" type="button"><svg aria-hidden="true"></svg></button>',
        '<label>Copy code <button type="button"><svg aria-hidden="true"></svg></button></label>',
      ].join('\n'),
    });
    none(await lintText('index.html', cleanHtml), 'unlabeled-icon-button');

    const cleanJsx = [
      'export const Bar = () => (',
      '  <div>',
      '    <button type="button"><CloseIcon aria-label="Close" /></button>',
      '    <button type="button"><AccessibleIcon label="Dismiss"><Cross1Icon /></AccessibleIcon></button>',
      '  </div>',
      ');',
    ].join('\n');
    none(await lintText('Bar.tsx', cleanJsx, 'component'), 'unlabeled-icon-button');

    const badHtml = page({
      body: [
        '<button type="button"><img src="/close.svg" alt=""></button>',
        '<button type="button"><svg aria-hidden="true"></svg><span hidden>Close</span></button>',
      ].join('\n'),
    });
    const res = await lintText('index.html', badHtml);
    expect(hits(res, 'unlabeled-icon-button')).toEqual([
      ['blocks', lineOf(badHtml, 'close.svg')],
      ['blocks', lineOf(badHtml, '<span hidden>Close</span>')],
    ]);
  });

  test('clickable-non-interactive requires an interactive role and keyboard reachability (tabindex), allowing roving widget roles', async () => {
    const badHtml = page({
      body: [
        '<div role="heading" onclick="open()" onkeydown="onKey(event)">Heading</div>',
        '<div role="button" onclick="open()" onkeydown="onKey(event)">No tabindex</div>',
        '<div role="button" tabindex="-1" onclick="open()" onkeydown="onKey(event)">Negative tabindex</div>',
      ].join('\n'),
    });
    const res = await lintText('index.html', badHtml);
    expect(hits(res, 'clickable-non-interactive')).toEqual([
      ['ask', lineOf(badHtml, 'Heading')],
      ['ask', lineOf(badHtml, 'No tabindex')],
      ['ask', lineOf(badHtml, 'Negative tabindex')],
    ]);

    const rovingHtml = page({
      body: '<div role="tab" tabindex="-1" onclick="selectTab()" onkeydown="onKey(event)">Tab 2</div>',
    });
    none(await lintText('index.html', rovingHtml), 'clickable-non-interactive');
  });

  test('unlabeled-form-control ignores ancestor <label for="other"> that targets a different control', async () => {
    const html = page({
      body: '<label for="other">Other: <input id="unrelated" type="text"></label><input id="other" type="text">',
    });
    const res = await lintText('index.html', html);
    expect(hits(res, 'unlabeled-form-control')).toEqual([['ask', lineOf(html, 'id="unrelated"')]]);
  });

  test('continuous-blur-animation skips constant blur and overridden keyframes, and catches media-query infinite loops', async () => {
    const cleanHtml = page({
      css: [
        '@keyframes constant-blur { from { filter: blur(2px); transform: translateY(0); } to { filter: blur(2px); transform: translateY(-4px); } }',
        '@keyframes constant-single { 0%, 100% { filter: blur(2px); } }',
        '@keyframes replaced { from { filter: blur(2px); } to { filter: blur(12px); } }',
        '@keyframes replaced { from { opacity: 0.4; } to { opacity: 1; } }',
        '.a { animation: constant-blur 3s ease-in-out infinite; }',
        '.b { animation: constant-single 3s linear infinite; }',
        '.c { animation: replaced 3s ease-in-out infinite; }',
      ].join('\n'),
    });
    none(await lintText('index.html', cleanHtml), 'continuous-blur-animation');

    const mediaHtml = page({
      css: [
        '@keyframes breathe { from { filter: blur(2px); } to { filter: blur(12px); } }',
        '.orb { animation: breathe 1s ease-in-out; }',
        '@media (min-width: 768px) { .orb { animation-iteration-count: infinite; } }',
      ].join('\n'),
    });
    expect(hits(await lintText('index.html', mediaHtml), 'continuous-blur-animation')).toEqual([
      ['ask', lineOf(mediaHtml, '.orb { animation: breathe')],
    ]);
  });
});

describe('design-lint meta/a11y/motion: zero false positives on clean fixtures', () => {
  test('existing clean design-lint fixture and real finalized page raise none of the 10 new rules', async () => {
    const set = new Set<string>(ALL_NEW);
    for (const target of [path.join(FIXTURES, 'clean'), path.join(ROOT, 'test', 'fixtures', 'design-motion-finalized.html')]) {
      const res = await lint([target], { cwd: ROOT });
      expect(res.findings.filter((f) => set.has(f.rule)).map(formatFinding), target).toEqual([]);
    }
  });
});
