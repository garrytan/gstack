/**
 * Unit & CLI tests for lib/design-md-ops.ts, lib/design-md-export.ts, and
 * bin/gstack-design-md.ts (lint, export, diff subcommands).
 */
import { describe, test, expect } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { bunIsolationArgs } from '../lib/bun-isolation';
import {
  parseDesignMd,
  tokensFlat,
  lintDesignMd,
  exportDesignMd,
  diffDesignMd,
  extractDecisions,
  EXPORT_FORMATS,
  DTCG_EXTENSION_KEY,
  parseDtcgColor,
  parseDtcgDimension,
} from '../lib/design-md';

const ROOT = path.join(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin', 'gstack-design-md.ts');
const LEGACY = fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'design-md-legacy.md'), 'utf-8');
const REPO_DESIGN_MD = fs.readFileSync(path.join(ROOT, 'DESIGN.md'), 'utf-8');
const CONSULTATION_FIXTURE = fs.readFileSync(
  path.join(ROOT, 'test', 'fixtures', 'design-consultation-section-design-md.md'),
  'utf-8',
);

function runBin(args: string[], cwd: string) {
  const r = spawnSync(process.execPath, [...bunIsolationArgs(), 'run', BIN, ...args], {
    cwd,
    encoding: 'utf-8',
    timeout: 60_000,
  });
  return { code: r.status ?? -1, out: r.stdout ?? '', err: r.stderr ?? '' };
}

function withTmpDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-design-md-ops-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const FULL_SPEC = `---
# gstack: design-md-format=spec
name: Foundry Console
description: Crisp warm-paper dashboard for a shared todo list and operational metrics.
colors:
  primary: "#1A1C1E"
  on-primary: "#F4F4F1"
  surface: "#FFFFFF"
  accent: "#B8422E"
  cta: "{colors.accent}"
  overlay: "rgba(0, 0, 0, 0.5)"
  signal: "oklch(0.62 0.21 29.23)"
typography:
  display:
    fontFamily: Public Sans
    fontSize: 3rem
    fontWeight: 600
    lineHeight: 1.15
    letterSpacing: -0.02em
  body:
    fontFamily: "DM Sans, sans-serif"
    fontSize: 1rem
    lineHeight: 1.5
  mono:
    fontFamily: JetBrains Mono
    fontFeature: tnum
  caption:
    fontSize: 0.75rem
  emphasis:
    fontWeight: 700
    letterSpacing: 0.04em
    textTransform: uppercase
rounded:
  none: 0
  sm: 4px
  md: 8px
  full: 9999px
spacing:
  2xs: 2px
  sm: 8px
  md: 16px
  2xl: 48px
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    rounded: "{rounded.md}"
    paddingX: "{spacing.md}"
    height: 36px
  card:
    backgroundColor: "{colors.surface}"
    border: "1px solid #E5E7EB"
    shadow: none
---

# Foundry Console

## Overview

Operational dashboard built for speed and scannability.

## Colors

Restrained palette with one terracotta signal accent.

## Typography

Public Sans for headings, DM Sans for UI copy, JetBrains Mono for tabular metrics.

## Decisions Log

| Date | Decision | Rationale |
|------|----------|-----------|
| 2026-04-01 | Initial design system | Established warm-paper ground with terracotta accent. |
| 2026-04-05 | Keep DM Sans for UI body | Allowed body exception for dense operational tables. |
| 2026-04-10 | Zero-radius option for data cells | Added rounded.none for flush table edges. |
`;

const DTCG_ALLOWED_TYPES = new Set(['color', 'dimension', 'fontFamily', 'fontWeight', 'duration', 'number']);
const DTCG_COLOR_SPACES = new Set(['srgb', 'hsl', 'oklch', 'oklab', 'display-p3']);

/** Strictly validate a DTCG 2025.10 JSON document and count every exported leaf + extension token. */
function validateDtcg2025(doc: Record<string, unknown>): {
  tokenPaths: string[];
  extensionPaths: string[];
  types: Record<string, string>;
} {
  const tokenPaths: string[] = [];
  const extensionPaths: string[] = [];
  const types: Record<string, string> = {};
  const allTokenSet = new Set<string>();
  const pendingAliases: Array<{ path: string; target: string }> = [];

  const walk = (prefix: string, node: unknown) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return;
    const rec = node as Record<string, unknown>;
    if ('$value' in rec) {
      const t = rec.$type;
      expect(typeof t, `${prefix} must declare $type`).toBe('string');
      expect(DTCG_ALLOWED_TYPES.has(t as string), `${prefix} unsupported DTCG 2025.10 $type: ${t}`).toBe(true);
      tokenPaths.push(prefix);
      allTokenSet.add(prefix);
      types[prefix] = t as string;
      const v = rec.$value;
      if (typeof v === 'string' && /^\{[a-zA-Z0-9_.-]+\}$/.test(v)) {
        pendingAliases.push({ path: prefix, target: v.slice(1, -1) });
        return;
      }
      if (t === 'color') {
        expect(typeof v === 'object' && v !== null && !Array.isArray(v), `${prefix} color $value must be an object`).toBe(true);
        const c = v as Record<string, unknown>;
        expect(DTCG_COLOR_SPACES.has(String(c.colorSpace)), `${prefix} invalid colorSpace: ${c.colorSpace}`).toBe(true);
        expect(Array.isArray(c.components) && (c.components as unknown[]).length === 3, `${prefix} color components must have length 3`).toBe(true);
        if ('hex' in c) expect(String(c.hex)).toMatch(/^#[0-9a-f]{6}$/);
        if ('alpha' in c) {
          expect(typeof c.alpha).toBe('number');
          expect((c.alpha as number) >= 0 && (c.alpha as number) <= 1).toBe(true);
        }
      } else if (t === 'dimension') {
        expect(typeof v === 'object' && v !== null && !Array.isArray(v), `${prefix} dimension $value must be an object`).toBe(true);
        const d = v as Record<string, unknown>;
        expect(typeof d.value).toBe('number');
        expect(['px', 'rem']).toContain(String(d.unit));
      } else if (t === 'duration') {
        const d = v as Record<string, unknown>;
        expect(typeof d.value).toBe('number');
        expect(['ms', 's']).toContain(String(d.unit));
      } else if (t === 'fontWeight') {
        expect(typeof v === 'number' || typeof v === 'string').toBe(true);
      } else if (t === 'fontFamily') {
        expect(typeof v === 'string' || Array.isArray(v)).toBe(true);
      } else if (t === 'number') {
        expect(typeof v).toBe('number');
      }
      return;
    }
    for (const [k, v] of Object.entries(rec)) {
      if (k === '$extensions') {
        const ext = (v as Record<string, unknown>)?.[DTCG_EXTENSION_KEY];
        if (ext && typeof ext === 'object' && !Array.isArray(ext)) {
          for (const ek of Object.keys(ext as Record<string, unknown>)) {
            extensionPaths.push(prefix ? `${prefix}.${ek}` : ek);
          }
        }
        continue;
      }
      walk(prefix ? `${prefix}.${k}` : k, v);
    }
  };

  walk('', doc);
  for (const a of pendingAliases) {
    expect(allTokenSet.has(a.target), `alias ${a.path} -> {${a.target}} target missing`).toBe(true);
  }
  return { tokenPaths, extensionPaths, types };
}

describe('lintDesignMd: strict open-format schema validation', () => {
  test('valid open-format fixtures (FULL_SPEC, repo DESIGN.md, consultation fixture) pass cleanly', () => {
    for (const [label, text] of [
      ['FULL_SPEC', FULL_SPEC],
      ['DESIGN.md', REPO_DESIGN_MD],
      ['consultation-fixture', CONSULTATION_FIXTURE],
    ] as const) {
      const res = lintDesignMd(parseDesignMd(text));
      expect(res.valid, `${label}: ${JSON.stringify(res.errors)}`).toBe(true);
      expect(res.errors).toEqual([]);
      expect(res.warnings).toEqual([]);
      expect(res.format).toBe('spec');
    }
  });

  test('rejects scalar typography values with actionable mapping guidance', () => {
    const bad = `---
name: Broken Type
typography:
  sans: Geist
  mono:
    - JetBrains Mono
    - monospace
  empty: {}
colors:
  primary: "#111111"
---
## Overview
Text.
`;
    const res = lintDesignMd(parseDesignMd(bad));
    expect(res.valid).toBe(false);
    const scalarErr = res.errors.find(e => e.path === 'typography.sans');
    expect(scalarErr?.code).toBe('scalar-typography-role');
    expect(scalarErr?.message).toContain('typography.sans.fontFamily');
    expect(res.errors.find(e => e.path === 'typography.mono')?.code).toBe('invalid-typography-role');
    expect(res.errors.find(e => e.path === 'typography.empty')?.code).toBe('empty-mapping');
  });

  test('rejects non-flat, dotted, underscored, slash, nested, and duplicate YAML keys', () => {
    const bad = `---
name: Bad Keys
colors:
  brand.primary: "#111111"
  brand_secondary: "#222222"
  "-leading": "#333333"
  nested:
    500: "#444444"
  dup: "#ff0000"
  dup: "#0000ff"
typography:
  body.sm:
    font.family: Inter
    extra:
      deep: nope
spacing:
  "lg/2": 16px
  unitless: 8
rounded:
  bad-num: 4
components:
  button: "#111111"
---
## Overview
Text.
`;
    const res = lintDesignMd(parseDesignMd(bad));
    expect(res.valid).toBe(false);
    const byPath = new Map(res.errors.map(e => [e.path, e]));
    expect(byPath.get('colors.brand.primary')?.code).toBe('invalid-token-key');
    expect(byPath.get('colors.brand_secondary')?.code).toBe('invalid-token-key');
    expect(byPath.get('colors.-leading')?.code).toBe('invalid-token-key');
    expect(byPath.get('colors.nested')?.code).toBe('nested-token-not-allowed');
    expect(byPath.get('colors.nested')?.hint).toContain('nested-500');
    expect(byPath.get('colors.dup')?.code).toBe('duplicate-yaml-key');
    expect(byPath.get('typography.body.sm')?.code).toBe('invalid-token-key');
    expect(byPath.get('typography.body.sm.font.family')?.code).toBe('invalid-token-key');
    expect(byPath.get('typography.body.sm.extra')?.code).toBe('nested-token-not-allowed');
    expect(byPath.get('spacing.lg/2')?.code).toBe('invalid-token-key');
    expect(byPath.get('spacing.unitless')?.code).toBe('unitless-dimension');
    expect(byPath.get('rounded.bad-num')?.code).toBe('unitless-dimension');
    expect(byPath.get('components.button')?.code).toBe('scalar-component-entry');
  });

  test('detects placeholder and empty values without false-positiving on ordinary prose or valid CSS', () => {
    const bad = `---
name: "[Project Name]"
description: TODO
colors:
  a: TBD
  b: "TODO: pick later"
  c: "..."
  d: "#..."
  e: "#XXXXXX"
  f: ""
  g: #F59E0B
  h: "[hex]"
  i: "{{primary}}"
  j: pending
typography:
  display:
    fontFamily: "[face]"
    fontSize: "clamp(...)"
---
## Overview
Text.
`;
    const res = lintDesignMd(parseDesignMd(bad));
    expect(res.valid).toBe(false);
    expect(res.errors.find(e => e.path === 'name')?.code).toBe('placeholder-value');
    expect(res.errors.find(e => e.path === 'description')?.code).toBe('placeholder-value');
    for (const k of ['a', 'b', 'c', 'd', 'e', 'h', 'i', 'j']) {
      expect(res.errors.find(e => e.path === `colors.${k}`)?.code).toBe('placeholder-value');
    }
    expect(res.errors.find(e => e.path === 'colors.f')?.code).toBe('empty-token-value');
    const unquotedHex = res.errors.find(e => e.path === 'colors.g');
    expect(unquotedHex?.code).toBe('empty-token-value');
    expect(unquotedHex?.message).toContain('quote hex colors');

    // Negative control: lowercase "todo" in ordinary description prose passes
    const validProse = lintDesignMd(parseDesignMd(`---
name: Family Tasks
description: A shared todo list for families.
colors:
  primary: "#111111"
---
## Overview
Valid prose.
`));
    expect(validProse.valid).toBe(true);
  });

  test('rejects broken {path} references, malformed CSS syntax, numeric colors, and non-spec files', () => {
    const broken = `---
name: Refs
colors:
  a: "{colors.missing}"
  b: "{colors.missing}"
  c: "{colors.d}"
  d: "{colors.c}"
  unsafe: "#fff; } body { color: red"
  unclosed-paren: "rgb(1 2 3"
  comment-open: "red /*"
  unclosed-quote: '"Inter'
  black: 000000
spacing:
  calc-bad: "calc(1rem + 2px"
---
## Overview
Text.
`;
    const res = lintDesignMd(parseDesignMd(broken));
    expect(res.valid).toBe(false);
    const refPaths = res.errors.filter(e => e.code === 'invalid-token-ref').map(e => e.path);
    expect(refPaths).toContain('colors.a');
    expect(refPaths).toContain('colors.b');
    expect(refPaths).toContain('colors.c');
    expect(refPaths).toContain('colors.d');
    for (const p of ['colors.unsafe', 'colors.unclosed-paren', 'colors.comment-open', 'colors.unclosed-quote', 'colors.black', 'spacing.calc-bad']) {
      expect(res.errors.find(e => e.path === p)?.code, `expected invalid-token-value for ${p}`).toBe('invalid-token-value');
    }

    expect(lintDesignMd(null).errors[0]?.code).toBe('file-missing');
    expect(lintDesignMd(parseDesignMd(LEGACY)).errors[0]?.code).toBe('not-spec-format');
    expect(lintDesignMd(parseDesignMd('# Plain doc\n\nNo frontmatter.\n')).errors[0]?.code).toBe('missing-frontmatter');
    expect(lintDesignMd(parseDesignMd('---\n: bad: [\n---\n')).errors[0]?.code).toBe('frontmatter-unparsable');
    expect(lintDesignMd(parseDesignMd('---\nname: OnlyName\n---\n## Overview\nHi\n')).errors[0]?.code).toBe('no-token-groups');
  });

  test('reports warnings (unknown top-level keys, typo hints, missing name, duplicates) without failing valid files', () => {
    const doc = parseDesignMd(`---
colors:
  primary: "#111111"
radii:
  md: 8px
shadows:
  card: "0 2px 6px rgba(0,0,0,0.1)"
spacing: {}
---
## Overview
A
## Brand & Style
B
`);
    const res = lintDesignMd(doc);
    expect(res.valid).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.warnings.find(w => w.code === 'missing-name')).toBeDefined();
    expect(res.warnings.find(w => w.path === 'radii')?.hint).toContain('rounded');
    expect(res.warnings.find(w => w.path === 'shadows')?.code).toBe('unknown-top-level-key');
    expect(res.warnings.find(w => w.path === 'spacing')?.code).toBe('empty-token-group');
    expect(res.warnings.find(w => w.code === 'duplicate-section')).toBeDefined();
  });
});

describe('exportDesignMd: Tailwind v4 CSS, Tailwind v3 JSON, and W3C DTCG 2025.10', () => {
  test('css-tailwind emits valid @theme + :root properties with zero token drops and preserves CSS functions', () => {
    const doc = parseDesignMd(FULL_SPEC);
    const flat = tokensFlat(doc.frontmatter).tokens;
    const res = exportDesignMd(doc, 'css-tailwind');
    expect(res.ok).toBe(true);
    expect(res.exportedCount).toBe(Object.keys(flat).length);
    expect(res.exportedGroups).toEqual(['colors', 'typography', 'rounded', 'spacing', 'components']);
    expect(res.unmapped).toEqual([]);

    const cssVars = new Map<string, string>();
    for (const m of res.output.matchAll(/^\s*(--[a-zA-Z0-9-]+):\s*(.+);$/gm)) {
      cssVars.set(m[1], m[2]);
    }
    expect(cssVars.size).toBe(Object.keys(flat).length);
    expect(cssVars.get('--color-primary')).toBe('#1A1C1E');
    expect(cssVars.get('--color-cta')).toBe('#B8422E');
    expect(cssVars.get('--font-display')).toBe('"Public Sans"');
    expect(cssVars.get('--font-body')).toBe('"DM Sans", sans-serif');
    expect(cssVars.get('--font-mono')).toBe('"JetBrains Mono"');
    expect(cssVars.get('--text-display')).toBe('3rem');
    expect(cssVars.get('--text-display--font-weight')).toBe('600');
    expect(cssVars.get('--text-display--line-height')).toBe('1.15');
    expect(cssVars.get('--text-display--letter-spacing')).toBe('-0.02em');
    expect(cssVars.get('--text-mono--font-feature')).toBe('tnum');
    expect(cssVars.get('--text-emphasis--text-transform')).toBe('uppercase');
    expect(cssVars.get('--radius-none')).toBe('0');
    expect(cssVars.get('--radius-md')).toBe('8px');
    expect(cssVars.get('--spacing-2xs')).toBe('2px');
    expect(cssVars.get('--spacing-2xl')).toBe('48px');
    expect(cssVars.get('--component-button-primary--background-color')).toBe('#1A1C1E');
    expect(cssVars.get('--component-button-primary--rounded')).toBe('8px');
    expect(cssVars.get('--component-button-primary--padding-x')).toBe('16px');
    expect(cssVars.get('--component-card--shadow')).toBe('none');

    // CSS function var(--preferred, "Open Sans") stays intact without mangling commas inside parens
    const fnFont = parseDesignMd(`---
name: Fn Font
typography:
  body:
    fontFamily: 'var(--preferred, "Open Sans"), sans-serif'
---
## Overview
X
`);
    const fnCss = exportDesignMd(fnFont, 'css-tailwind');
    expect(fnCss.ok).toBe(true);
    expect(fnCss.output).toContain('--font-body: var(--preferred, "Open Sans"), sans-serif;');
  });

  test('css-tailwind rejects colliding variable names and separates component/property names cleanly', () => {
    // Disjoint component + property names do NOT collide thanks to -- separator
    const disjoint = parseDesignMd(`---
name: Disjoint
components:
  button-primary:
    bg: "#111111"
  button:
    primaryBg: "#222222"
---
## Overview
X
`);
    const ok = exportDesignMd(disjoint, 'css-tailwind');
    expect(ok.ok).toBe(true);
    expect(ok.output).toContain('--component-button-primary--bg: #111111;');
    expect(ok.output).toContain('--component-button--primary-bg: #222222;');

    // Intra-component camelCase/kebab-case collision fails cleanly naming both source paths
    const colliding = parseDesignMd(`---
name: Collision
components:
  card:
    borderColor: "#111111"
    border-color: "#222222"
---
## Overview
X
`);
    const bad = exportDesignMd(colliding, 'css-tailwind');
    expect(bad.ok).toBe(false);
    expect(bad.errors[0]?.code).toBe('css-var-collision');
    expect(bad.errors[0]?.message).toContain('components.card.borderColor');
    expect(bad.errors[0]?.message).toContain('components.card.border-color');
  });

  test('json-tailwind emits Tailwind v3 theme.extend JSON + extensions and handles prototype keys safely', () => {
    const doc = parseDesignMd(FULL_SPEC);
    const flat = tokensFlat(doc.frontmatter).tokens;
    const res = exportDesignMd(doc, 'json-tailwind');
    expect(res.ok).toBe(true);
    expect(res.exportedCount).toBe(Object.keys(flat).length);

    const parsed = JSON.parse(res.output);
    const ext = parsed.theme.extend;
    expect(ext.colors.primary).toBe('#1A1C1E');
    expect(ext.colors.cta).toBe('#B8422E');
    expect(ext.fontFamily.display).toEqual(['Public Sans']);
    expect(ext.fontFamily.body).toEqual(['DM Sans', 'sans-serif']);
    expect(ext.fontSize.display).toEqual(['3rem', { fontWeight: '600', lineHeight: '1.15', letterSpacing: '-0.02em' }]);
    expect(ext.fontSize.caption).toBe('0.75rem');
    expect(ext.fontWeight.emphasis).toBe('700');
    expect(ext.letterSpacing.emphasis).toBe('0.04em');
    expect(ext.borderRadius.md).toBe('8px');
    expect(ext.spacing['2xl']).toBe('48px');
    expect(parsed.extensions.typography.mono.fontFeature).toBe('tnum');
    expect(parsed.extensions.typography.emphasis.textTransform).toBe('uppercase');
    expect(parsed.extensions.components['button-primary'].backgroundColor).toBe('#1A1C1E');
    expect(parsed.extensions.components.card.border).toBe('1px solid #E5E7EB');

    // Role named "constructor" must not collide with Object.prototype.constructor
    const protoDoc = parseDesignMd(`---
name: Proto Safe
typography:
  constructor:
    fontFamily: Inter
    fontFeature: tnum
---
## Overview
X
`);
    const protoRes = exportDesignMd(protoDoc, 'json-tailwind');
    expect(protoRes.ok).toBe(true);
    const protoParsed = JSON.parse(protoRes.output);
    expect(protoParsed.theme.extend.fontFamily.constructor).toEqual(['Inter']);
    expect(protoParsed.extensions.typography.constructor.fontFeature).toBe('tnum');
  });

  test('dtcg emits conforming W3C DTCG 2025.10 structured values (colors, dimensions) and validates repo DESIGN.md', () => {
    expect(parseDtcgColor('#F59E0B')).toEqual({
      colorSpace: 'srgb',
      components: [0.960784, 0.619608, 0.043137],
      hex: '#f59e0b',
    });
    expect(parseDtcgColor('rgba(0, 0, 0, 0.5)')).toEqual({
      colorSpace: 'srgb',
      components: [0, 0, 0],
      alpha: 0.5,
      hex: '#000000',
    });
    expect(parseDtcgColor('oklch(62% 0.21 29.23)')).toEqual({
      colorSpace: 'oklch',
      components: [0.62, 0.21, 29.23],
    });
    expect(parseDtcgDimension('16px')).toEqual({ value: 16, unit: 'px' });
    expect(parseDtcgDimension('1.5rem')).toEqual({ value: 1.5, unit: 'rem' });
    expect(parseDtcgDimension('0')).toEqual({ value: 0, unit: 'px' });
    expect(parseDtcgDimension('2em')).toBeNull();

    for (const [label, src] of [
      ['FULL_SPEC', FULL_SPEC],
      ['DESIGN.md', REPO_DESIGN_MD],
      ['consultation-fixture', CONSULTATION_FIXTURE],
    ] as const) {
      const doc = parseDesignMd(src);
      const flat = tokensFlat(doc.frontmatter).tokens;
      const res = exportDesignMd(doc, 'dtcg');
      expect(res.ok, `${label}: ${JSON.stringify(res.errors)}`).toBe(true);
      expect(res.exportedCount).toBe(Object.keys(flat).length);
      const parsed = JSON.parse(res.output);
      const check = validateDtcg2025(parsed);
      expect(check.tokenPaths.length + check.extensionPaths.length).toBe(Object.keys(flat).length);
    }

    // Verify specific structured values on FULL_SPEC
    const parsedFull = JSON.parse(exportDesignMd(parseDesignMd(FULL_SPEC), 'dtcg').output);
    expect(parsedFull.colors.primary).toEqual({
      $type: 'color',
      $value: { colorSpace: 'srgb', components: [0.101961, 0.109804, 0.117647], hex: '#1a1c1e' },
    });
    expect(parsedFull.colors.cta).toEqual({ $value: '{colors.accent}', $type: 'color' });
    expect(parsedFull.colors.overlay.$value.alpha).toBe(0.5);
    expect(parsedFull.colors.signal.$value.colorSpace).toBe('oklch');
    expect(parsedFull.spacing.md).toEqual({ $value: { value: 16, unit: 'px' }, $type: 'dimension' });
    expect(parsedFull.rounded.none).toEqual({ $value: { value: 0, unit: 'px' }, $type: 'dimension' });
    expect(parsedFull.typography.display.fontWeight).toEqual({ $value: 600, $type: 'fontWeight' });
    expect(parsedFull.typography.display.lineHeight).toEqual({ $value: 1.15, $type: 'number' });
    expect(parsedFull.typography.display.$extensions[DTCG_EXTENSION_KEY].letterSpacing).toBe('-0.02em');
    expect(parsedFull.components['button-primary'].rounded).toEqual({ $value: '{rounded.md}', $type: 'dimension' });
    expect(parsedFull.components.card.$extensions[DTCG_EXTENSION_KEY].shadow).toBe('none');

    // Unrepresentable color or dimension in DTCG fails cleanly instead of emitting invalid tokens
    const badColor = parseDesignMd('---\nname: Bad\ncolors:\n  x: "color-mix(in oklch, red, blue)"\n---\n## Overview\nX\n');
    const badColorRes = exportDesignMd(badColor, 'dtcg');
    expect(badColorRes.ok).toBe(false);
    expect(badColorRes.errors[0]?.code).toBe('unsupported-dtcg-value');

    const badDim = parseDesignMd('---\nname: Bad\nspacing:\n  x: 2em\n---\n## Overview\nX\n');
    const badDimRes = exportDesignMd(badDim, 'dtcg');
    expect(badDimRes.ok).toBe(false);
    expect(badDimRes.errors[0]?.code).toBe('unsupported-dtcg-value');
  });

  test('reports unmapped top-level categories explicitly across all export formats', () => {
    const withExtra = `---
name: With Extras
colors:
  primary: "#1A1C1E"
shadows:
  sm: "0 1px 2px rgba(0,0,0,0.08)"
  lg: "0 12px 32px rgba(0,0,0,0.16)"
motion:
  fast: 150ms
---
## Overview
Has extra categories.
`;
    const doc = parseDesignMd(withExtra);
    for (const fmt of EXPORT_FORMATS) {
      const res = exportDesignMd(doc, fmt);
      expect(res.ok).toBe(true);
      expect(res.exportedCount).toBe(1);
      expect(res.unmapped).toEqual([
        { category: 'shadows', tokenCount: 2, keys: ['shadows.sm', 'shadows.lg'] },
        { category: 'motion', tokenCount: 1, keys: ['motion.fast'] },
      ]);
      expect(res.warnings.length).toBe(2);
    }
  });

  test('refuses to export invalid or non-spec files', () => {
    const scalarTypo = parseDesignMd('---\nname: Bad\ntypography:\n  sans: Geist\n---\n## Overview\nX\n');
    const res = exportDesignMd(scalarTypo, 'css-tailwind');
    expect(res.ok).toBe(false);
    expect(res.errors.some(e => e.code === 'scalar-typography-role')).toBe(true);
    expect(exportDesignMd(parseDesignMd(LEGACY), 'dtcg').ok).toBe(false);
    expect(exportDesignMd(null, 'json-tailwind').ok).toBe(false);
  });
});

describe('diffDesignMd & extractDecisions: update-mode decision preservation', () => {
  test('identical documents produce hasChanges=false and hasDrops=false', () => {
    const doc = parseDesignMd(FULL_SPEC);
    const diff = diffDesignMd(doc, doc);
    expect(diff.hasChanges).toBe(false);
    expect(diff.hasDrops).toBe(false);
    expect(diff.errors).toEqual([]);
  });

  test('detects added, changed (including alias-to-literal), and dropped tokens, sections, duplicate sections, and Decisions Log rows', () => {
    const next = `---
# gstack: design-md-format=spec
name: Foundry Console
colors:
  primary: "#111111"
  on-primary: "#F4F4F1"
  surface: "#FFFFFF"
  accent: "#B8422E"
  cta: "#B8422E"
  info: "#2563EB"
typography:
  display:
    fontFamily: Public Sans
    fontSize: 3rem
    fontWeight: 600
    lineHeight: 1.15
    letterSpacing: -0.02em
rounded:
  md: 8px
spacing:
  md: 16px
---

# Foundry Console

## Brand & Style

Operational dashboard built for speed and scannability.

## Colors

Updated palette notes with blue info tone.

## Motion

Subtle 150ms hover transitions.

## Decisions Log

| Date | Decision | Rationale |
|------|----------|-----------|
| 2026-04-01 | Initial design system | Established warm-paper ground with refreshed ink primary. |
| 2026-04-12 | Add info blue token | Needed dedicated status color for informational banners. |
`;
    const diff = diffDesignMd(parseDesignMd(FULL_SPEC), parseDesignMd(next));
    expect(diff.hasChanges).toBe(true);
    expect(diff.hasDrops).toBe(true);

    expect(diff.tokens.added).toEqual([{ key: 'colors.info', value: '#2563EB' }]);
    // Alias {colors.accent} replaced by literal #B8422E is surfaced as changed!
    const ctaChange = diff.tokens.changed.find(t => t.key === 'colors.cta');
    expect(ctaChange).toEqual({
      key: 'colors.cta',
      previousValue: '#B8422E',
      value: '#B8422E',
      previousRaw: '{colors.accent}',
      raw: '#B8422E',
    });
    expect(diff.tokens.changed.find(t => t.key === 'colors.primary')).toMatchObject({
      previousValue: '#1A1C1E',
      value: '#111111',
    });
    expect(diff.tokens.removed.map(t => t.key)).toContain('typography.body.fontFamily');
    expect(diff.sections.added).toEqual(['Motion']);
    expect(diff.sections.changed).toEqual(['Colors', 'Decisions Log']);
    expect(diff.sections.removed).toEqual(['Typography']);
    expect(diff.decisions.removed.map(d => d.decision)).toEqual([
      'Keep DM Sans for UI body',
      'Zero-radius option for data cells',
    ]);

    // Deleting one of two duplicate ## Layout sections trips hasDrops
    const twoLayouts = parseDesignMd('## Layout\n\nFirst\n\n## Layout\n\nSecond\n');
    const oneLayout = parseDesignMd('## Layout\n\nFirst\n');
    const dupDiff = diffDesignMd(twoLayouts, oneLayout);
    expect(dupDiff.hasDrops).toBe(true);
    expect(dupDiff.sections.removed).toEqual(['Layout']);

    // Malformed front matter populates diff.errors instead of pretending empty token map
    const badFm = parseDesignMd('---\n: bad: [\n---\n## Overview\nX\n');
    const plain = parseDesignMd('## Overview\nX\n');
    expect(diffDesignMd(badFm, plain).errors.length).toBe(1);
  });

  test('extractDecisions handles heading variants, pipeless tables, reversed header columns, bullets, and code fences', () => {
    const repoDecisions = extractDecisions(parseDesignMd(REPO_DESIGN_MD));
    expect(repoDecisions.length).toBeGreaterThanOrEqual(5);

    // Singular "Decision Log" + pipeless Markdown table + reversed column order
    const variants = parseDesignMd(`## Decision Log (newest first)

Rationale | Decision
--- | ---
Dense tables read faster | Keep tabular figures
Prevent template sameness | Keep subtle grain

## Design Decisions

- **2026-05-01 — No gradients:** Flat surfaces only.
- Plain fallback decision

~~~md
| Date | Decision | Rationale |
| 2026-01-01 | Ignored inside fence | Not a real row |
~~~
`);
    expect(extractDecisions(variants)).toEqual([
      { decision: 'Keep tabular figures', rationale: 'Dense tables read faster' },
      { decision: 'Keep subtle grain', rationale: 'Prevent template sameness' },
      { date: '2026-05-01', decision: 'No gradients', rationale: 'Flat surfaces only.' },
      { decision: 'Plain fallback decision', rationale: '' },
    ]);

    const escapedPipe = parseDesignMd(`## Decisions Log
| Date | Decision | Rationale |
|------|----------|-----------|
| 2026-05-02 | Keep A \\| B split | Uses A \\| B columns |
`);
    expect(extractDecisions(escapedPipe)).toEqual([
      { date: '2026-05-02', decision: 'Keep A | B split', rationale: 'Uses A | B columns' },
    ]);
  });
});

describe('bin/gstack-design-md.ts CLI: lint, export, diff', () => {
  test('lint CLI handles valid, invalid, --json, directory read error, legacy preservation, and usage errors', () => {
    withTmpDir(dir => {
      const f = path.join(dir, 'DESIGN.md');
      fs.writeFileSync(f, FULL_SPEC);

      expect(runBin(['lint', f], dir).code).toBe(0);
      const okJson = runBin(['lint', f, '--json'], dir);
      expect(okJson.code).toBe(0);
      expect(JSON.parse(okJson.out).valid).toBe(true);

      fs.writeFileSync(f, '---\nname: Bad\ntypography:\n  sans: Geist\ncolors:\n  primary: TBD\n---\n## Overview\nX\n');
      const fail = runBin(['lint', f], dir);
      expect(fail.code).toBe(1);
      expect(fail.out).toContain('scalar-typography-role');
      expect(fail.out).toContain('placeholder-value');

      // Directory path reports file-unreadable instead of file-missing
      const dirErr = runBin(['lint', dir, '--json'], dir);
      expect(dirErr.code).toBe(1);
      expect(JSON.parse(dirErr.out).errors[0]?.code).toBe('file-unreadable');

      // Legacy file: lint rejects (exit 1), while check keeps legacy behavior (exit 0)
      fs.writeFileSync(f, LEGACY);
      expect(runBin(['lint', f], dir).code).toBe(1);
      const legacyCheck = runBin(['check', f], dir);
      expect(legacyCheck.code).toBe(0);
      expect(legacyCheck.out).toContain('DESIGN_MD_FORMAT: legacy');

      expect(runBin(['lint', f, '--bogus'], dir).code).toBe(2);
    });
  });

  test('export CLI supports all 3 formats, --out atomic write, refuses overwriting input file, and reports warnings', () => {
    withTmpDir(dir => {
      const f = path.join(dir, 'DESIGN.md');
      fs.writeFileSync(f, FULL_SPEC);

      // Refuses --out pointing to the source DESIGN.md (directly or via symlink)
      const sameErr = runBin(['export', f, '--format', 'css-tailwind', '--out', f], dir);
      expect(sameErr.code).toBe(2);
      expect(sameErr.err).toContain('refusing to overwrite');
      expect(fs.readFileSync(f, 'utf-8')).toBe(FULL_SPEC);

      const link = path.join(dir, 'link.md');
      fs.symlinkSync(f, link);
      const symErr = runBin(['export', link, '--format', 'dtcg', '--out', f], dir);
      expect(symErr.code).toBe(2);
      expect(fs.readFileSync(f, 'utf-8')).toBe(FULL_SPEC);

      const css = runBin(['export', f, '--format', 'css-tailwind'], dir);
      expect(css.code).toBe(0);
      expect(css.out).toContain('@theme {');
      expect(css.out).toContain('--color-primary: #1A1C1E;');
      expect(css.err).toBe('');

      const twJson = runBin(['export', f, '--format=json-tailwind'], dir);
      expect(twJson.code).toBe(0);
      expect(JSON.parse(twJson.out).theme.extend.colors.primary).toBe('#1A1C1E');

      const outPath = path.join(dir, 'nested', 'tokens.dtcg.json');
      const dtcg = runBin(['export', f, '--format', 'dtcg', '--out', outPath], dir);
      expect(dtcg.code).toBe(0);
      expect(dtcg.out).toContain('WROTE:');
      const writtenDtcg = JSON.parse(fs.readFileSync(outPath, 'utf-8'));
      expect(writtenDtcg.colors.primary.$value.hex).toBe('#1a1c1e');
      expect(fs.readdirSync(path.join(dir, 'nested')).some(name => name.includes('.tmp-'))).toBe(false);

      // Unmapped category warns on stderr while stdout remains valid JSON
      fs.writeFileSync(f, '---\nname: Extra\ncolors:\n  primary: "#111"\nshadows:\n  sm: "0 1px 2px #000"\n---\n## Overview\nX\n');
      const warnExport = runBin(['export', f, '--format', 'dtcg'], dir);
      expect(warnExport.code).toBe(0);
      expect(warnExport.err).toContain('WARN: unmapped token category "shadows"');
      expect(JSON.parse(warnExport.out).colors.primary.$value.hex).toBe('#111111');

      expect(runBin(['export', f], dir).code).toBe(2);
      expect(runBin(['export', f, '--format', 'xml'], dir).code).toBe(2);
    });
  });

  test('diff CLI prints drops & alias changes, refuses malformed front matter, and supports --json and --fail-on-drop', () => {
    withTmpDir(dir => {
      const prev = path.join(dir, 'prev.md');
      const next = path.join(dir, 'next.md');
      fs.writeFileSync(prev, FULL_SPEC);
      fs.writeFileSync(next, FULL_SPEC);

      expect(runBin(['diff', prev, next], dir).out.trim()).toBe('NO CHANGES');

      // Alias-to-literal edit is surfaced clearly
      fs.writeFileSync(next, FULL_SPEC.replace('  cta: "{colors.accent}"', '  cta: "#B8422E"'));
      const aliasDiff = runBin(['diff', prev, next], dir);
      expect(aliasDiff.code).toBe(0);
      expect(aliasDiff.out).toContain('{colors.accent} -> #B8422E');

      const dropped = FULL_SPEC
        .replace('  accent: "#B8422E"\n  cta: "{colors.accent}"\n', '')
        .replace('| 2026-04-10 | Zero-radius option for data cells | Added rounded.none for flush table edges. |\n', '');
      fs.writeFileSync(next, dropped);

      const txt = runBin(['diff', prev, next], dir);
      expect(txt.code).toBe(0);
      expect(txt.out).toContain('colors.accent');
      expect(txt.out).toContain('[DROPPED]');
      expect(txt.out).toContain('Zero-radius option for data cells');
      expect(txt.out).toContain('WARNING:');

      const json = runBin(['diff', prev, next, '--json'], dir);
      expect(json.code).toBe(0);
      expect(JSON.parse(json.out).hasDrops).toBe(true);
      expect(runBin(['diff', prev, next, '--fail-on-drop'], dir).code).toBe(1);

      // Malformed front matter refuses diff (exit 1) instead of saying NO CHANGES
      fs.writeFileSync(prev, '---\n: bad: [\n---\n## Overview\nSame\n');
      fs.writeFileSync(next, '## Overview\nSame\n');
      const badDiff = runBin(['diff', prev, next], dir);
      expect(badDiff.code).toBe(1);
      expect(badDiff.err).toContain('cannot diff');

      expect(runBin(['diff', prev, path.join(dir, 'missing.md')], dir).code).toBe(1);
      expect(runBin(['diff', prev], dir).code).toBe(2);
    });
  });
});

describe('pass-2 review edge-case regressions', () => {
  test('prototype keys (## Constructor, top-level constructor/toString) never crash or emit Object.prototype hints', () => {
    const md = [
      '---',
      'name: Proto Safe',
      'colors:',
      '  primary: "#111111"',
      'constructor:',
      '  x: 1',
      'toString:',
      '  y: 2',
      '---',
      '',
      '## Constructor',
      '',
      'Component constructor guidance.',
      '',
      '## Overview',
      '',
      'Clean.',
      '',
    ].join('\n');
    const doc = parseDesignMd(md);
    const lint = lintDesignMd(doc);
    expect(lint.valid).toBe(true);
    for (const w of lint.warnings) {
      expect(w.hint ?? '').not.toContain('function');
    }
    const exp = exportDesignMd(doc, 'css-tailwind');
    expect(exp.ok).toBe(true);
    const diff = diffDesignMd(doc, doc);
    expect(diff.errors).toEqual([]);
    expect(diff.hasChanges).toBe(false);
  });

  test('CSS sanitizer catches unquoted backslash-quote escapes and trailing backslashes while allowing escaped pairs', () => {
    const breakout = '---\nname: X\ncolors:\n  evil: \'a\\"; } html { display: none } /* "\'\n---\n## Overview\nX\n';
    const lint1 = lintDesignMd(parseDesignMd(breakout));
    expect(lint1.valid).toBe(false);
    expect(lint1.errors.some(e => e.code === 'invalid-token-value')).toBe(true);

    const trailing = '---\nname: X\ncolors:\n  bad: "foo\\\\"\n---\n## Overview\nX\n';
    // YAML double-quoted "foo\\" decodes to foo (single trailing backslash)
    const lint2 = lintDesignMd(parseDesignMd(trailing));
    expect(lint2.valid).toBe(false);
    expect(lint2.errors.some(e => e.message.includes('backslash'))).toBe(true);

    const pairOk = '---\nname: X\ncolors:\n  ok: "foo\\\\\\\\"\n---\n## Overview\nX\n';
    // YAML decodes to foo\ (escaped pair)
    expect(lintDesignMd(parseDesignMd(pairOk)).valid).toBe(true);
  });

  test('YAML duplicate-key scanner detects flow mappings, numeric coercions, and indent-0 seqs without block/quote false positives', () => {
    const flowDup = '---\nname: X\ncolors: { accent: "#abc", accent: "#def" }\n---\n## Overview\nX\n';
    const r1 = lintDesignMd(parseDesignMd(flowDup));
    expect(r1.valid).toBe(false);
    expect(r1.errors.some(e => e.code === 'duplicate-yaml-key' && e.path === 'colors.accent')).toBe(true);

    const multilineFlow = '---\nname: X\ncolors: {\n  a: "#111",\n  a: "#222"\n}\n---\n## Overview\nX\n';
    expect(lintDesignMd(parseDesignMd(multilineFlow)).errors.some(e => e.code === 'duplicate-yaml-key')).toBe(true);

    const numCoerce = '---\nname: X\ncolors:\n  050: "#fff"\n  50: "#000"\n---\n## Overview\nX\n';
    expect(lintDesignMd(parseDesignMd(numCoerce)).errors.some(e => e.code === 'duplicate-yaml-key')).toBe(true);

    const indent0Seq = '---\nname: First\nitems:\n- a\nname: Second\ncolors:\n  bg: "#fff"\n---\n## Overview\nX\n';
    expect(lintDesignMd(parseDesignMd(indent0Seq)).errors.some(e => e.code === 'duplicate-yaml-key' && e.path === 'name')).toBe(true);

    // Valid YAML shapes that must NOT false-positive
    const validShapes = [
      '---',
      'name: Valid Shapes',
      'description: |2-',
      '  Primary: one',
      '  Primary: two',
      'author: !!str |',
      '  Key: a',
      '  Key: b',
      'license: "line one',
      '  Dup: a',
      '  Dup: b"',
      'notes:',
      '- |',
      '  Item: 1',
      '  Item: 2',
      '- text: |',
      '    Nested: 1',
      '    Nested: 2',
      'colors:',
      '  bg: "#ffffff"',
      '---',
      '## Overview',
      'Ok.',
      '',
    ].join('\n');
    const ok = lintDesignMd(parseDesignMd(validShapes));
    expect(ok.errors.filter(e => e.code === 'duplicate-yaml-key')).toEqual([]);
    expect(ok.valid).toBe(true);
  });

  test('unitless non-zero dimensions rejected for quoted strings, typography fontSize/letterSpacing, and resolved refs', () => {
    const md = [
      '---',
      'name: Unitless',
      'spacing:',
      '  quoted: "4"',
      '  via-ref: "{typography.body.lineHeight}"',
      '  zero-ok: "0"',
      'typography:',
      '  body:',
      '    fontSize: 16',
      '    letterSpacing: "2"',
      '    lineHeight: 1.5',
      '---',
      '## Overview',
      'X',
    ].join('\n');
    const lint = lintDesignMd(parseDesignMd(md));
    expect(lint.valid).toBe(false);
    const paths = lint.errors.filter(e => e.code === 'unitless-dimension').map(e => e.path);
    expect(paths).toContain('spacing.quoted');
    expect(paths).toContain('spacing.via-ref');
    expect(paths).toContain('typography.body.fontSize');
    expect(paths).toContain('typography.body.letterSpacing');
    expect(paths).not.toContain('spacing.zero-ok');
  });

  test('DTCG validates alias target presence and $type, supports forward aliases, and normalizes HSL/OKLCH hues to [0, 360)', () => {
    const extTarget = '---\nname: X\ncolors:\n  brand: "{components.card.background}"\ncomponents:\n  card:\n    background: "#abcdef"\n---\n## Overview\nX\n';
    const r1 = exportDesignMd(parseDesignMd(extTarget), 'dtcg');
    expect(r1.ok).toBe(false);
    expect(r1.errors[0]?.code).toBe('unsupported-dtcg-value');

    const wrongType = '---\nname: X\ncolors:\n  accent: "{spacing.md}"\nspacing:\n  md: 8px\n---\n## Overview\nX\n';
    expect(exportDesignMd(parseDesignMd(wrongType), 'dtcg').ok).toBe(false);

    const wrongTypoAlias = '---\nname: X\ncolors:\n  a: "#112233"\ntypography:\n  body:\n    fontWeight: "{colors.a}"\n---\n## Overview\nX\n';
    expect(exportDesignMd(parseDesignMd(wrongTypoAlias), 'dtcg').ok).toBe(false);

    const forwardAndHue = [
      '---',
      'name: Forward & Hue',
      'colors:',
      '  link: "{colors.accent}"',
      '  accent: "hsl(-30deg 100% 50%)"',
      '  wrapped: "hsl(390deg 50% 40%)"',
      '  oklch-neg: "oklch(0.6 0.15 -45deg)"',
      '---',
      '## Overview',
      'Ok.',
    ].join('\n');
    const rOk = exportDesignMd(parseDesignMd(forwardAndHue), 'dtcg');
    expect(rOk.ok).toBe(true);
    const dtcg = JSON.parse(rOk.output);
    expect(dtcg.colors.link).toEqual({ $value: '{colors.accent}', $type: 'color' });
    expect(dtcg.colors.accent.$value.components).toEqual([330, 100, 50]);
    expect(dtcg.colors.wrapped.$value.components).toEqual([30, 50, 40]);
    expect(dtcg.colors['oklch-neg'].$value.components).toEqual([0.6, 0.15, 315]);
  });

  test('Tailwind v4 emits standalone typography utility namespaces when fontSize is absent, and v3 preserves comma-quoted font names', () => {
    const md = [
      '---',
      'name: Typo Export',
      'typography:',
      '  brand:',
      '    fontFamily: \'"Brand, Sans", sans-serif\'',
      '    fontSize: 16px',
      '    fontWeight: 500',
      '  emphasis:',
      '    fontWeight: 700',
      '    lineHeight: 1.3',
      '    letterSpacing: -0.02em',
      '---',
      '## Overview',
      'Ok.',
    ].join('\n');
    const doc = parseDesignMd(md);
    const css = exportDesignMd(doc, 'css-tailwind');
    expect(css.ok).toBe(true);
    expect(css.output).toContain('--text-brand: 16px;');
    expect(css.output).toContain('--text-brand--font-weight: 500;');
    expect(css.output).toContain('--font-weight-emphasis: 700;');
    expect(css.output).toContain('--leading-emphasis: 1.3;');
    expect(css.output).toContain('--tracking-emphasis: -0.02em;');

    const tw = exportDesignMd(doc, 'json-tailwind');
    expect(tw.ok).toBe(true);
    expect(JSON.parse(tw.output).theme.extend.fontFamily.brand).toEqual(['"Brand, Sans"', 'sans-serif']);

    const dtcg = exportDesignMd(doc, 'dtcg');
    expect(dtcg.ok).toBe(true);
    expect(JSON.parse(dtcg.output).typography.brand.fontFamily.$value).toEqual(['Brand, Sans', 'sans-serif']);
  });

  test('diff catches dropped unmapped groups, unterminated front matter, +/1. decisions, 4-col table edits, and Layout#2 collisions', () => {
    // Dropped unmapped group
    const withShadows = '---\nname: X\ncolors:\n  bg: "#fff"\nshadows:\n  sm: "0 1px 2px #000"\n---\n## Overview\nX\n';
    const noShadows = '---\nname: X\ncolors:\n  bg: "#fff"\n---\n## Overview\nX\n';
    const dShadow = diffDesignMd(parseDesignMd(withShadows), parseDesignMd(noShadows));
    expect(dShadow.hasDrops).toBe(true);
    expect(dShadow.tokens.removed).toEqual([{ key: 'shadows.sm', previousValue: '0 1px 2px #000' }]);

    // Unterminated front matter refused by both lint and diff
    const unterminated = '---\ncolors:\n  bg: "#fff"\n\n## Layout\nBody\n';
    const bodyOnly = '## Layout\nBody\n';
    expect(lintDesignMd(parseDesignMd(unterminated)).valid).toBe(false);
    expect(diffDesignMd(parseDesignMd(unterminated), parseDesignMd(bodyOnly)).errors.length).toBeGreaterThan(0);

    // + bullets, 1. numbered lists, and 4-column Decisions Log trailing cells
    const decPrev = [
      '---',
      'name: Dec',
      'colors:',
      '  bg: "#fff"',
      '---',
      '## Decisions Log',
      '| Date | Decision | Rationale | Alternatives |',
      '|------|----------|-----------|--------------|',
      '| 2026-05-01 | Serif display | Editorial warmth | Geometric sans |',
      '',
      '+ **Plus bullet** — kept.',
      '1. **Numbered choice** — kept.',
    ].join('\n');
    const decNext = [
      '---',
      'name: Dec',
      'colors:',
      '  bg: "#fff"',
      '---',
      '## Decisions Log',
      '| Date | Decision | Rationale | Alternatives |',
      '|------|----------|-----------|--------------|',
      '| 2026-05-01 | Serif display | Editorial warmth | |',
    ].join('\n');
    const dDec = diffDesignMd(parseDesignMd(decPrev), parseDesignMd(decNext));
    expect(dDec.decisions.changed.map(c => c.decision)).toEqual(['Serif display']);
    expect(dDec.decisions.removed.map(r => r.decision)).toEqual(['Plus bullet', 'Numbered choice']);
    expect(dDec.hasDrops).toBe(true);

    // Duplicate heading vs literal ## Layout#2 collision
    const hPrev = '---\nname: H\ncolors:\n  bg: "#fff"\n---\n## Layout\nA\n## Layout\nB\n## Layout#2\nC\n';
    const hNext = '---\nname: H\ncolors:\n  bg: "#fff"\n---\n## Layout\nA\n## Layout\nB\n';
    const dHead = diffDesignMd(parseDesignMd(hPrev), parseDesignMd(hNext));
    expect(dHead.hasDrops).toBe(true);
    expect(dHead.sections.removed).toEqual(['Layout#2']);
  });

  test('CLI export guards hard-linked source identity, rejects directory --out with exit 2, and preserves existing 0600 mode', () => {
    withTmpDir(dir => {
      const f = path.join(dir, 'DESIGN.md');
      fs.writeFileSync(f, FULL_SPEC);

      // Hard link has distinct realpath string but identical (dev, ino)
      const hard = path.join(dir, 'hardlink.md');
      fs.linkSync(f, hard);
      const hardErr = runBin(['export', f, '--format', 'css-tailwind', '--out', hard], dir);
      expect(hardErr.code).toBe(2);
      expect(hardErr.err).toContain('refusing to overwrite');
      expect(fs.readFileSync(f, 'utf-8')).toBe(FULL_SPEC);

      // --out pointing to an existing directory exits 2 (user error), never 3 (internal bug)
      const outDir = path.join(dir, 'out-dir');
      fs.mkdirSync(outDir);
      const dirErr = runBin(['export', f, '--format', 'css-tailwind', '--out', outDir], dir);
      expect(dirErr.code).toBe(2);
      expect(dirErr.err).toContain('directory');

      // Preserves existing 0600 file permissions when regenerating
      if (process.platform !== 'win32') {
        const privOut = path.join(dir, 'tokens.css');
        fs.writeFileSync(privOut, '/* old */\n', { mode: 0o600 });
        fs.chmodSync(privOut, 0o600);
        const ok = runBin(['export', f, '--format', 'css-tailwind', '--out', privOut], dir);
        expect(ok.code).toBe(0);
        expect(fs.statSync(privOut).mode & 0o777).toBe(0o600);
      }
    });
  });
});
