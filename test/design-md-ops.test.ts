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
description: Crisp warm-paper dashboard with high-contrast ink and amber signal accents.
colors:
  primary: "#1A1C1E"
  on-primary: "#F4F4F1"
  surface: "#FFFFFF"
  accent: "#B8422E"
  cta: "{colors.accent}"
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

/** Helper to flatten and resolve a W3C DTCG JSON document back into dotted primitive tokens. */
function resolveDtcg(doc: Record<string, unknown>): {
  resolved: Record<string, string>;
  types: Record<string, string>;
} {
  const raw: Record<string, unknown> = {};
  const types: Record<string, string> = {};
  const walk = (prefix: string, node: unknown) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return;
    const rec = node as Record<string, unknown>;
    if ('$value' in rec && '$type' in rec) {
      raw[prefix] = rec.$value;
      types[prefix] = String(rec.$type);
      return;
    }
    for (const [k, v] of Object.entries(rec)) walk(prefix ? `${prefix}.${k}` : k, v);
  };
  walk('', doc);

  const resolved: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    let cur: unknown = v;
    let hops = 0;
    while (typeof cur === 'string' && /^\{[a-zA-Z0-9_.-]+\}$/.test(cur) && hops < 8) {
      cur = raw[cur.slice(1, -1)];
      hops++;
    }
    resolved[k] = String(cur);
  }
  return { resolved, types };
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
    expect(scalarErr).toBeDefined();
    expect(scalarErr?.code).toBe('scalar-typography-role');
    expect(scalarErr?.message).toContain('typography.sans.fontFamily');
    expect(res.errors.find(e => e.path === 'typography.mono')?.code).toBe('invalid-typography-role');
    expect(res.errors.find(e => e.path === 'typography.empty')?.code).toBe('empty-mapping');
  });

  test('rejects non-flat, dotted, underscored, slash, and nested token keys', () => {
    const bad = `---
name: Bad Keys
colors:
  brand.primary: "#111111"
  brand_secondary: "#222222"
  "-leading": "#333333"
  nested:
    500: "#444444"
typography:
  body.sm:
    font.family: Inter
    extra:
      deep: nope
spacing:
  "lg/2": 16px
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
    expect(byPath.get('typography.body.sm')?.code).toBe('invalid-token-key');
    expect(byPath.get('typography.body.sm.font.family')?.code).toBe('invalid-token-key');
    expect(byPath.get('typography.body.sm.extra')?.code).toBe('nested-token-not-allowed');
    expect(byPath.get('spacing.lg/2')?.code).toBe('invalid-token-key');
    expect(byPath.get('components.button')?.code).toBe('scalar-component-entry');
  });

  test('detects placeholder and empty values without false-positiving on valid CSS values', () => {
    const bad = `---
name: "[Project Name]"
description: TBD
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
    // Unquoted hex in YAML parses as null comment -> empty-token-value with YAML quote guidance
    const unquotedHex = res.errors.find(e => e.path === 'colors.g');
    expect(unquotedHex?.code).toBe('empty-token-value');
    expect(unquotedHex?.message).toContain('quote hex colors');
    expect(res.errors.find(e => e.path === 'typography.display.fontFamily')?.code).toBe('placeholder-value');
    expect(res.errors.find(e => e.path === 'typography.display.fontSize')?.code).toBe('placeholder-value');
  });

  test('rejects broken {path} references, CSS-unsafe characters, and non-spec files', () => {
    const brokenRefs = `---
name: Refs
colors:
  a: "{colors.missing}"
  b: "{colors.missing}"
  c: "{colors.d}"
  d: "{colors.c}"
  unsafe: "#fff; } body { color: red"
---
## Overview
Text.
`;
    const res = lintDesignMd(parseDesignMd(brokenRefs));
    expect(res.valid).toBe(false);
    const refPaths = res.errors.filter(e => e.code === 'invalid-token-ref').map(e => e.path);
    expect(refPaths).toContain('colors.a');
    expect(refPaths).toContain('colors.b');
    expect(refPaths).toContain('colors.c');
    expect(refPaths).toContain('colors.d');
    expect(res.errors.find(e => e.path === 'colors.unsafe')?.code).toBe('invalid-token-value');

    const numericColor = lintDesignMd(parseDesignMd('---\nname: Num\ncolors:\n  black: 000000\n---\n## Overview\nX\n'));
    expect(numericColor.valid).toBe(false);
    expect(numericColor.errors.find(e => e.path === 'colors.black')?.code).toBe('invalid-token-value');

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

describe('exportDesignMd: Tailwind v4 CSS, Tailwind v3 JSON, and W3C DTCG', () => {
  test('css-tailwind emits valid @theme + :root properties with zero token drops', () => {
    const doc = parseDesignMd(FULL_SPEC);
    const flat = tokensFlat(doc.frontmatter).tokens;
    const res = exportDesignMd(doc, 'css-tailwind');
    expect(res.ok).toBe(true);
    expect(res.exportedCount).toBe(Object.keys(flat).length);
    expect(res.exportedGroups).toEqual(['colors', 'typography', 'rounded', 'spacing', 'components']);
    expect(res.unmapped).toEqual([]);

    expect(res.output).toContain('@theme {');
    expect(res.output).toContain(':root {');

    // Parse every emitted CSS custom property back and verify round-trip values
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
    expect(cssVars.get('--component-button-primary-background-color')).toBe('#1A1C1E');
    expect(cssVars.get('--component-button-primary-rounded')).toBe('8px');
    expect(cssVars.get('--component-button-primary-padding-x')).toBe('16px');
    expect(cssVars.get('--component-card-shadow')).toBe('none');
  });

  test('json-tailwind emits Tailwind v3 theme.extend JSON + extensions with zero token drops', () => {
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
    // Standalone typography metrics without fontSize do not drop
    expect(ext.fontWeight.emphasis).toBe('700');
    expect(ext.letterSpacing.emphasis).toBe('0.04em');
    expect(ext.borderRadius.md).toBe('8px');
    expect(ext.spacing['2xl']).toBe('48px');
    // Non-Tailwind typography props and components live under extensions (zero drops)
    expect(parsed.extensions.typography.mono.fontFeature).toBe('tnum');
    expect(parsed.extensions.typography.emphasis.textTransform).toBe('uppercase');
    expect(parsed.extensions.components['button-primary'].backgroundColor).toBe('#1A1C1E');
    expect(parsed.extensions.components['button-primary'].rounded).toBe('8px');
    expect(parsed.extensions.components.card.border).toBe('1px solid #E5E7EB');
  });

  test('dtcg emits W3C DTCG JSON ($value/$type) that round-trips 1-to-1 with tokensFlat', () => {
    const doc = parseDesignMd(FULL_SPEC);
    const flat = tokensFlat(doc.frontmatter).tokens;
    const res = exportDesignMd(doc, 'dtcg');
    expect(res.ok).toBe(true);
    expect(res.exportedCount).toBe(Object.keys(flat).length);

    const parsed = JSON.parse(res.output);
    // Preserves native DTCG alias syntax
    expect(parsed.colors.cta).toEqual({ $value: '{colors.accent}', $type: 'color' });
    expect(parsed.typography.display.fontWeight).toEqual({ $value: 600, $type: 'fontWeight' });
    expect(parsed.typography.display.lineHeight).toEqual({ $value: 1.15, $type: 'number' });
    expect(parsed.components['button-primary'].rounded).toEqual({ $value: '{rounded.md}', $type: 'dimension' });
    expect(parsed.components.card.shadow).toEqual({ $value: 'none', $type: 'shadow' });

    // Round-trip every single token back to resolved flat values
    const { resolved, types } = resolveDtcg(parsed);
    expect(resolved).toEqual(flat);
    expect(types['colors.primary']).toBe('color');
    expect(types['typography.display.fontFamily']).toBe('fontFamily');
    expect(types['typography.display.fontSize']).toBe('dimension');
    expect(types['rounded.md']).toBe('dimension');
    expect(types['spacing.md']).toBe('dimension');
    expect(types['components.button-primary.backgroundColor']).toBe('color');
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
      expect(res.warnings[0]).toContain('shadows');
      expect(res.warnings[1]).toContain('motion');
    }
  });

  test('exports repo DESIGN.md and consultation fixture across all 3 formats with zero errors', () => {
    for (const src of [REPO_DESIGN_MD, CONSULTATION_FIXTURE]) {
      const doc = parseDesignMd(src);
      const flat = tokensFlat(doc.frontmatter).tokens;
      for (const fmt of EXPORT_FORMATS) {
        const res = exportDesignMd(doc, fmt);
        expect(res.ok).toBe(true);
        expect(res.exportedCount).toBe(Object.keys(flat).length);
        expect(res.unmapped).toEqual([]);
      }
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
    expect(diff.tokens).toEqual({ added: [], changed: [], removed: [] });
    expect(diff.sections).toEqual({ added: [], changed: [], removed: [] });
    expect(diff.decisions).toEqual({ added: [], changed: [], removed: [] });
  });

  test('detects added, changed, and dropped tokens, sections, and Decisions Log rows', () => {
    const next = `---
# gstack: design-md-format=spec
name: Foundry Console
colors:
  primary: "#111111"
  on-primary: "#F4F4F1"
  surface: "#FFFFFF"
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

    // Tokens: info added, primary changed, accent/cta/others dropped
    expect(diff.tokens.added).toEqual([{ key: 'colors.info', value: '#2563EB' }]);
    expect(diff.tokens.changed).toEqual([{ key: 'colors.primary', previousValue: '#1A1C1E', value: '#111111' }]);
    const droppedTokenKeys = diff.tokens.removed.map(t => t.key);
    expect(droppedTokenKeys).toContain('colors.accent');
    expect(droppedTokenKeys).toContain('colors.cta');
    expect(droppedTokenKeys).toContain('typography.body.fontFamily');
    expect(droppedTokenKeys).toContain('components.button-primary.backgroundColor');

    // Sections: Brand & Style aliases to Overview (same body -> NOT dropped/added!), Motion added, Colors changed, Typography dropped
    expect(diff.sections.added).toEqual(['Motion']);
    expect(diff.sections.changed).toEqual(['Colors', 'Decisions Log']);
    expect(diff.sections.removed).toEqual(['Typography']);

    // Decisions: 1 added, 1 changed rationale, 2 silently dropped!
    expect(diff.decisions.added.map(d => d.decision)).toEqual(['Add info blue token']);
    expect(diff.decisions.changed.map(d => d.decision)).toEqual(['Initial design system']);
    expect(diff.decisions.removed.map(d => d.decision)).toEqual([
      'Keep DM Sans for UI body',
      'Zero-radius option for data cells',
    ]);
  });

  test('extractDecisions handles bullet lists, escaped pipes, code fences, and repo DESIGN.md', () => {
    const repoDecisions = extractDecisions(parseDesignMd(REPO_DESIGN_MD));
    expect(repoDecisions.length).toBeGreaterThanOrEqual(5);
    expect(repoDecisions.some(d => d.decision === 'Grain texture')).toBe(true);
    expect(repoDecisions.some(d => d.decision === 'JetBrains Mono data labels at 11px')).toBe(true);

    const bulletDoc = parseDesignMd(`---
name: Bullet Decisions
colors:
  primary: "#000"
---
## Decisions Log

- **2026-05-01 — Keep monospace labels:** Dense tables read faster.
- **No gradients:** Flat surfaces only.
- Plain fallback decision

~~~md
| Date | Decision | Rationale |
| 2026-01-01 | Ignored inside fence | Not a real row |
~~~
`);
    expect(extractDecisions(bulletDoc)).toEqual([
      { date: '2026-05-01', decision: 'Keep monospace labels', rationale: 'Dense tables read faster.' },
      { decision: 'No gradients', rationale: 'Flat surfaces only.' },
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
  test('lint CLI handles valid, invalid, --json, legacy preservation, and usage errors', () => {
    withTmpDir(dir => {
      const f = path.join(dir, 'DESIGN.md');
      fs.writeFileSync(f, FULL_SPEC);

      const ok = runBin(['lint', f], dir);
      expect(ok.code).toBe(0);
      expect(ok.out).toContain('OK:');

      const okJson = runBin(['lint', f, '--json'], dir);
      expect(okJson.code).toBe(0);
      const parsedOk = JSON.parse(okJson.out);
      expect(parsedOk.valid).toBe(true);
      expect(parsedOk.errorCount).toBe(0);

      fs.writeFileSync(f, '---\nname: Bad\ntypography:\n  sans: Geist\ncolors:\n  primary: TBD\n---\n## Overview\nX\n');
      const fail = runBin(['lint', f], dir);
      expect(fail.code).toBe(1);
      expect(fail.out).toContain('scalar-typography-role');
      expect(fail.out).toContain('placeholder-value');
      expect(fail.out).toContain('FAIL:');

      const failJson = runBin(['lint', f, '--json'], dir);
      expect(failJson.code).toBe(1);
      const parsedFail = JSON.parse(failJson.out);
      expect(parsedFail.valid).toBe(false);
      expect(parsedFail.errorCount).toBe(2);

      // Legacy file: lint rejects (exit 1), while check keeps legacy behavior (exit 0)
      fs.writeFileSync(f, LEGACY);
      expect(runBin(['lint', f], dir).code).toBe(1);
      const legacyCheck = runBin(['check', f], dir);
      expect(legacyCheck.code).toBe(0);
      expect(legacyCheck.out).toContain('DESIGN_MD_FORMAT: legacy');

      // Unknown flag -> usage exit 2
      expect(runBin(['lint', f, '--bogus'], dir).code).toBe(2);
    });
  });

  test('export CLI supports all 3 formats, --out atomic write, stderr warnings, and error exit codes', () => {
    withTmpDir(dir => {
      const f = path.join(dir, 'DESIGN.md');
      fs.writeFileSync(f, FULL_SPEC);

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
      expect(JSON.parse(fs.readFileSync(outPath, 'utf-8')).colors.primary.$value).toBe('#1A1C1E');
      expect(fs.readdirSync(path.join(dir, 'nested')).some(name => name.includes('.tmp-'))).toBe(false);

      // Unmapped category warns on stderr while stdout remains valid JSON
      fs.writeFileSync(f, '---\nname: Extra\ncolors:\n  primary: "#111"\nshadows:\n  sm: "0 1px 2px #000"\n---\n## Overview\nX\n');
      const warnExport = runBin(['export', f, '--format', 'dtcg'], dir);
      expect(warnExport.code).toBe(0);
      expect(warnExport.err).toContain('WARN: unmapped token category "shadows"');
      expect(JSON.parse(warnExport.out).colors.primary.$value).toBe('#111');

      // Missing / bad format -> exit 2
      expect(runBin(['export', f], dir).code).toBe(2);
      expect(runBin(['export', f, '--format', 'xml'], dir).code).toBe(2);

      // Invalid schema -> exit 1
      fs.writeFileSync(f, '---\nname: Bad\ntypography:\n  sans: Geist\n---\n## Overview\nX\n');
      const badExp = runBin(['export', f, '--format', 'css-tailwind'], dir);
      expect(badExp.code).toBe(1);
      expect(badExp.err).toContain('scalar-typography-role');
    });
  });

  test('diff CLI prints drops clearly, supports --json and --fail-on-drop, and validates args', () => {
    withTmpDir(dir => {
      const prev = path.join(dir, 'prev.md');
      const next = path.join(dir, 'next.md');
      fs.writeFileSync(prev, FULL_SPEC);
      fs.writeFileSync(next, FULL_SPEC);

      const same = runBin(['diff', prev, next], dir);
      expect(same.code).toBe(0);
      expect(same.out.trim()).toBe('NO CHANGES');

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
      const parsed = JSON.parse(json.out);
      expect(parsed.hasDrops).toBe(true);
      expect(parsed.tokens.removed.some((t: { key: string }) => t.key === 'colors.accent')).toBe(true);
      expect(parsed.decisions.removed.some((d: { decision: string }) => d.decision === 'Zero-radius option for data cells')).toBe(true);

      // --fail-on-drop exits 1 when drops exist, 0 when only additive
      expect(runBin(['diff', prev, next, '--fail-on-drop'], dir).code).toBe(1);
      const additive = FULL_SPEC.replace('  cta: "{colors.accent}"', '  cta: "{colors.accent}"\n  info: "#3B82F6"');
      fs.writeFileSync(next, additive);
      expect(runBin(['diff', prev, next, '--fail-on-drop'], dir).code).toBe(0);

      // Missing file -> exit 1; bad arg count -> exit 2
      expect(runBin(['diff', prev, path.join(dir, 'missing.md')], dir).code).toBe(1);
      expect(runBin(['diff', prev], dir).code).toBe(2);
    });
  });
});
