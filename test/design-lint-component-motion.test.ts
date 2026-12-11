/**
 * The gstack component-motion rules of the design lint (lib/design-lint/rules/motion.ts, gate `motion`): ease-in-ui,
 * scale-zero-entrance, ungated-hover-motion and slow-ui-duration. Each has a planted positive with its line and grade
 * (all ask: they never block) and negative controls at the edge of the rule: the exempt overlays, reduced-motion blocks,
 * gated hover, lines and bars growing from zero, delays that are not durations, a /design-motion capture page and
 * Tailwind utilities, which these rules do not read.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { formatFinding, lint, type Finding } from '../lib/design-lint/index';
import { RULES } from '../lib/design-lint/rules/ids';
import { catalogEntry } from '../lib/design-catalog';

const tmpDirs: string[] = [];
afterAll(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const ROOT = path.resolve(import.meta.dir, '..');
const FIXTURES = path.join(ROOT, 'test', 'fixtures', 'design-lint');
const NEW = ['ease-in-ui', 'scale-zero-entrance', 'ungated-hover-motion', 'slow-ui-duration'];

const TOKENS = ':root { --color-paper: oklch(97% 0.01 80); --color-ink: oklch(20% 0.02 250); --font-display: "Fraunces", serif; --font-body: "Source Serif 4", serif; }';
const STATES = 'a:focus-visible, .button:focus-visible { outline: 2px solid var(--color-ink); }\n.button:active { opacity: 0.9; }\n.button:disabled { opacity: 0.5; cursor: not-allowed; }';
const REDUCE = '@media (prefers-reduced-motion: reduce) { * { animation: none; transition: none; } }';
const BUTTON = '<a class="button" href="/book">Book the walkthrough</a>';

function page(css: string, body = BUTTON): string {
  return `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Fixture</title>\n<style>\n${TOKENS}\n${STATES}\n${REDUCE}\n${css}\n</style>\n</head>\n<body>\n<main>\n${body}\n</main>\n</body>\n</html>\n`;
}

async function lintPage(html: string): Promise<Finding[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'design-lint-cmotion-'));
  tmpDirs.push(dir);
  const file = path.join(dir, 'index.html');
  fs.writeFileSync(file, html);
  return (await lint([file], { cwd: dir, warn: (l: string) => { throw new Error(l); } })).findings;
}

const only = (findings: Finding[], rule: string) => findings.filter((f) => f.rule === rule);
const lineOf = (html: string, needle: string): number => html.split('\n').findIndex((l) => l.includes(needle)) + 1;
const hits = (findings: Finding[], rule: string) => only(findings, rule).map((f) => [f.grade, f.line]);
const none = (findings: Finding[], rule: string) => expect(only(findings, rule).map(formatFinding)).toEqual([]);

describe('design-lint component motion: the rule table and the catalog agree', () => {
  test('each rule is ask tier at gate motion, documented, and a grep-detectable polish slop entry in the catalog', () => {
    const docs = fs.readFileSync(path.join(ROOT, 'docs', 'design-lint.md'), 'utf8');
    for (const id of NEW) {
      expect(RULES[id]?.tier, id).toBe('ask');
      expect(RULES[id]?.gate, id).toBe('motion');
      expect(docs, id).toContain('`' + id + '`');
      const e = catalogEntry(id);
      expect(e?.kind, id).toBe('slop');
      expect(e?.category, id).toBe('motion');
      expect(e?.tier, id).toBe('ask');
      expect(e?.impact, id).toBe('polish');
      expect(e?.detect, id).toContain('grep');
      expect(e?.impeccableId, id).toBeUndefined();
    }
    for (const id of ['popover-center-origin', 'keyframes-rapid-trigger', 'motion-on-high-frequency']) {
      expect(catalogEntry(id)?.category, id).toBe('motion');
      expect(RULES[id], id).toBeUndefined();
    }
  });
});

describe('design-lint component motion: ease-in-ui', () => {
  test('ease-in on a menu transition and a button animation reports at ask', async () => {
    const html = page('.menu { transition: opacity 200ms ease-in; }\n.button { animation-timing-function: ease-in; }');
    expect(hits(await lintPage(html), 'ease-in-ui')).toEqual([['ask', lineOf(html, 'opacity 200ms ease-in')], ['ask', lineOf(html, 'animation-timing-function')]]);
  });
  test('ease-in-out on a menu, ease-in on a non-control section, and ease-in under reduced motion are clean', async () => {
    none(await lintPage(page('.menu { transition: transform 200ms ease-in-out; }\n.hero { transition: opacity 600ms ease-in; }\n@media (prefers-reduced-motion: reduce) { .menu { transition: opacity 150ms ease-in; } }')), 'ease-in-ui');
  });
  test('motion inside a no-preference block is still linted', async () => {
    const html = page('@media (prefers-reduced-motion: no-preference) {\n.menu { transition: opacity 400ms ease-in; }\n}');
    expect(hits(await lintPage(html), 'ease-in-ui')).toEqual([['ask', lineOf(html, 'opacity 400ms ease-in')]]);
    expect(hits(await lintPage(html), 'slow-ui-duration')).toEqual([['ask', lineOf(html, 'opacity 400ms ease-in')]]);
  });
});

describe('design-lint component motion: scale-zero-entrance', () => {
  test('a keyframe entrance from scale(0) and a closed popover state at scale(0) report at ask', async () => {
    const html = page('@keyframes pop {\n  from { transform: scale(0); opacity: 0; }\n  to { transform: scale(1); opacity: 1; }\n}\n.popover[data-state="closed"] { transform: scale(0, 0); }');
    expect(hits(await lintPage(html), 'scale-zero-entrance')).toEqual([['ask', lineOf(html, 'from { transform: scale(0)')], ['ask', lineOf(html, 'scale(0, 0)')]]);
  });
  test('a bar growing from scaleX(0), an entrance from scale(0.95), and a non-entering scale(0) are clean', async () => {
    none(await lintPage(page('@keyframes fill { from { transform: scaleX(0); } to { transform: scaleX(1); } }\n@keyframes rise { 0% { transform: scale(0.95); opacity: 0; } }\n.centered-dot { transform: scale(0); }')), 'scale-zero-entrance');
  });
});

describe('design-lint component motion: ungated-hover-motion', () => {
  test('ungated hover motion reports once per stylesheet at the first rule, counting the rest', async () => {
    const html = page('.button:hover { transform: translateY(-1px); }\n.tab:hover { scale: 1.02; }');
    const f = await lintPage(html);
    expect(hits(f, 'ungated-hover-motion')).toEqual([['ask', lineOf(html, 'translateY(-1px)')]]);
    expect(only(f, 'ungated-hover-motion')[0].evidence).toContain('and 1 more in this file');
  });
  test('hover motion under (hover: hover) and (pointer: fine), hover color only, and an image hover hover-tells already reports are clean', async () => {
    const f = await lintPage(page('@media (hover: hover) and (pointer: fine) { .button:hover { transform: translateY(-1px); } }\n.link:hover { color: var(--color-ink); }\n.card img:hover { transform: scale(1.05); }'));
    none(f, 'ungated-hover-motion');
    expect(only(f, 'hover-tells').length).toBe(1);
  });
});

describe('design-lint component motion: slow-ui-duration', () => {
  test('a 400ms dropdown transition and a 0.5s tab animation-duration report at ask', async () => {
    const html = page('.dropdown { transition: opacity 400ms ease-out, transform 200ms ease-out; }\n.tab { animation-duration: 0.5s; }');
    const f = await lintPage(html);
    expect(hits(f, 'slow-ui-duration')).toEqual([['ask', lineOf(html, 'opacity 400ms')], ['ask', lineOf(html, 'animation-duration')]]);
    expect(only(f, 'slow-ui-duration').map((x) => x.evidence)).toEqual(['400ms on .dropdown', '500ms on .tab']);
  });
  test('dialogs, drawers, toasts, role=dialog, a delay past 300ms, a page section, and reduced-motion blocks are clean', async () => {
    none(await lintPage(page('.dialog { transition: opacity 400ms; }\n.drawer-menu { transition: transform 500ms; }\n.toast { transition: transform 400ms ease; }\n[role="dialog"] .button { transition: opacity 350ms; }\n.button { transition: transform 150ms 500ms; }\n.hero { transition: opacity 700ms; }\n@media (prefers-reduced-motion: reduce) { .menu { transition: opacity 400ms; } }')), 'slow-ui-duration');
  });
  test('a /design-motion capture page (data-motion-clip) is exempt', async () => {
    none(await lintPage(page('.button { transition: transform 600ms; }', `<div data-motion-clip>${BUTTON}</div>`)), 'slow-ui-duration');
  });
});

describe('design-lint component motion: what these rules do not read', () => {
  test('Tailwind utilities (ease-in, duration-500, ungated hover:scale) raise none of the four', async () => {
    const f = await lintPage(page('', '<button class="button transition ease-in duration-500 hover:scale-105">Save</button>'));
    for (const id of NEW) none(f, id);
  });
  test('the shared clean fixture raises none of the four', async () => {
    const f = (await lint([path.join(FIXTURES, 'clean')], { cwd: ROOT, warn: (l: string) => { throw new Error(l); } })).findings;
    expect(f.filter((x) => NEW.includes(x.rule)).map(formatFinding)).toEqual([]);
  });
});
