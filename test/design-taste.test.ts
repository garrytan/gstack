import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { bunIsolationArgs } from '../lib/bun-isolation';
import {
  checkDesignArtifact,
  deltaE2000,
  extractArtifactTokens,
  extractReferenceTargets,
  formatCheckText,
  normalizeHexColor,
  type DesignMeasureCheckResult,
} from '../lib/design-measure-check';
import { spawnSync } from '../lib/spawn-sync';
import { measureFunctions } from './helpers/module-size';

const ROOT = path.resolve(import.meta.dir, '..');
const CLI = path.join(ROOT, 'bin', 'gstack-design-measure.ts');
const CANVAS_JS = path.join(ROOT, 'design', 'assets', 'taste-canvas.js');

let tmpRoot = '';
let siteDigestPath = '';
let imagePalettePath = '';

const SAMPLE_SITE_DIGEST = {
  title: 'Acme Studio',
  url: 'https://acme.example.com/',
  viewport: 1440,
  height: 2400,
  themeColor: '#2563eb',
  colorScheme: 'light',
  page: { background: '#fafaf9', textChars: 3400 },
  fontsLoaded: ['Instrument Serif', 'Inter', 'JetBrains Mono'],
  fontFaces: [],
  fontFamilies: [
    { value: 'Inter', weight: 2800 },
    { value: 'Instrument Serif', weight: 420 },
    { value: 'Arial', weight: 12 },
  ],
  type: [],
  ink: [
    { value: '#111827', weight: 2900 },
    { value: '#4b5563', weight: 500 },
  ],
  fill: [
    { value: '#ffffff', weight: 800000 },
    { value: '#f4f4f5', weight: 240000 },
    { value: '#2563eb', weight: 32000 },
    { value: '#0d9488', weight: 12000 },
  ],
  distinctNonGrayColors: 2,
  headings: [],
  smallTouchTargets: [],
  lines: [{ value: '1px #e4e4e7', weight: 18 }],
  radius: [
    { value: '8px', weight: 14 },
    { value: '16px', weight: 6 },
    { value: '9999px', weight: 4 },
  ],
  shadow: [],
  gradients: [],
  filters: [],
  spacing: [
    { value: '16px', weight: 40 },
    { value: '24px', weight: 30 },
    { value: '8px', weight: 22 },
    { value: '32px', weight: 12 },
  ],
  maxWidths: [],
  transitions: [],
  animations: [],
  keyframes: [],
  unusedKeyframes: [],
  vars: [],
  blindSpotPct: 0,
  blindSpotWarning: false,
  media: { img: 2, svg: 4, video: 0, canvas: 0, iframe: 0 },
  hovers: [],
};

const SAMPLE_IMAGE_PALETTE = {
  file: 'reference.png',
  width: 1200,
  height: 800,
  lightPct: 72,
  darkPct: 28,
  palette: [
    { hex: '#f8fafc', rgb: [248, 250, 252], share: 54.2, lum: 249, sat: 4 },
    { hex: '#0f172a', rgb: [15, 23, 42], share: 21.5, lum: 21, sat: 47 },
    { hex: '#f97316', rgb: [249, 115, 22], share: 9.4, lum: 143, sat: 94 },
  ],
};

function makeSpecimenHtml(opts: {
  bg?: string;
  ink?: string;
  surface?: string;
  accent?: string;
  accent2?: string;
  fontsCss?: string;
  spacingCss?: string;
  radiusCss?: string;
  extraHead?: string;
  extraCss?: string;
  extraBody?: string;
  includeFocus?: boolean;
  includeReducedMotion?: boolean;
} = {}): string {
  const bg = opts.bg ?? '#fafaf9';
  const ink = opts.ink ?? '#111827';
  const surface = opts.surface ?? '#f4f4f5';
  const accent = opts.accent ?? '#2563eb';
  const accent2 = opts.accent2 ?? '#0d9488';
  const fontsCss = opts.fontsCss ?? '--font-sans: "Inter", sans-serif; --font-display: "Instrument Serif", serif; --font-size-lg: 24px;';
  const spacingCss = opts.spacingCss ?? '--space-sm: 8px; --space-md: 1rem; --space-lg: 24px; --space-xl: 32px;';
  const radiusCss = opts.radiusCss ?? '--radius-md: 8px; --radius-lg: 16px; --radius-pill: 9999px;';
  const focusCss = opts.includeFocus === false ? '' : 'button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }';
  const motionCss = opts.includeReducedMotion === false
    ? 'button { transition: background-color 150ms ease; }'
    : 'button { transition: background-color 150ms ease; } @media (prefers-reduced-motion: reduce) { * { transition: none; } }';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Acme Studio Taste Specimen</title>
  ${opts.extraHead ?? ''}
  <style>
    :root {
      --bg: ${bg};
      --ink: ${ink};
      --surface: ${surface};
      --accent: ${accent};
      --accent-alt: ${accent2};
      ${fontsCss}
      ${spacingCss}
      ${radiusCss}
    }
    body { background: var(--bg); color: var(--ink); font-family: var(--font-sans); padding: 16px 24px; }
    h1 { font-family: var(--font-display); }
    .card { background: var(--surface); border-radius: 16px; padding: 24px; }
    .pill { border-radius: 9999px; padding: 8px 16px; }
    ${focusCss}
    ${motionCss}
    ${opts.extraCss ?? ''}
  </style>
</head>
<body>
  <gstack-taste-canvas title="Acme Studio">
    <section data-piece="palette" data-title="Palette" data-width="520">
      <button data-copy="${accent}" data-contrast-on="${bg}">${accent}</button>
    </section>
    <section data-piece="type-scale" data-title="Type Scale" data-width="560">
      <h1 data-type-sample>Measured display heading</h1>
    </section>
    <section data-piece="interactive" data-title="Hover States" data-width="520">
      <button data-hover-specimen>Launch workspace</button>
    </section>
    ${opts.extraBody ?? ''}
  </gstack-taste-canvas>
  <!-- TODO inside comment should be ignored -->
</body>
</html>`;
}

function runCli(args: string[], opts: { cli?: string; cwd?: string } = {}) {
  return spawnSync(process.execPath, [...bunIsolationArgs(), 'run', opts.cli ?? CLI, ...args], {
    cwd: opts.cwd ?? ROOT,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-design-taste-'));
  siteDigestPath = path.join(tmpRoot, 'digest.json');
  imagePalettePath = path.join(tmpRoot, 'palette.json');
  fs.writeFileSync(siteDigestPath, JSON.stringify(SAMPLE_SITE_DIGEST, null, 2));
  fs.writeFileSync(imagePalettePath, JSON.stringify(SAMPLE_IMAGE_PALETTE, null, 2));
  fs.writeFileSync(path.join(tmpRoot, 'exact.html'), makeSpecimenHtml());
});

afterAll(() => {
  if (tmpRoot && fs.existsSync(tmpRoot)) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('color normalization and CIEDE2000 Delta-E', () => {
  test('exact hex match returns 0.00 Delta-E and distinct hues exceed threshold', () => {
    expect(deltaE2000('#2563eb', '#2563EB')).toBe(0);
    expect(deltaE2000('#000000', '#ffffff')).toBeGreaterThan(95);
    expect(deltaE2000('#2563eb', '#2765ed')).toBeLessThan(1.5);
    expect(deltaE2000('#2563eb', '#dc2626')).toBeGreaterThan(45);
  });

  test('normalizeHexColor parses hex, rgb, hsl, oklch, and rejects transparent', () => {
    expect(normalizeHexColor('#fff')).toBe('#ffffff');
    expect(normalizeHexColor('rgb(15, 23, 42)')).toBe('#0f172a');
    expect(normalizeHexColor('hsl(221, 83%, 53%)')).toBe('#2463eb');
    expect(normalizeHexColor('rgba(0, 0, 0, 0)')).toBeNull();
    expect(normalizeHexColor('transparent')).toBeNull();
  });
});

describe('gstack-design-measure.ts check fidelity verification', () => {
  test('exact match HTML specimen passes all checks with 0.00 Delta-E and 100% coverage', () => {
    const htmlPath = path.join(tmpRoot, 'exact.html');
    fs.writeFileSync(htmlPath, makeSpecimenHtml());
    const res = checkDesignArtifact(htmlPath, { digestPath: siteDigestPath, exactHex: true, strictSpecimen: true });
    expect(res.ok).toBe(true);
    expect(res.palette.status).toBe('pass');
    expect(res.palette.maxObservedDeltaE).toBe(0);
    expect(res.palette.exactMatches).toBe(res.palette.totalCount);
    expect(res.fonts.status).toBe('pass');
    expect(res.fonts.expected).toEqual(['Inter', 'Instrument Serif']);
    expect(res.fonts.coverage).toBe(1);
    expect(res.spacing.status).toBe('pass');
    expect(res.spacing.coverage).toBe(1);
    expect(res.radius.status).toBe('pass');
    expect(res.radius.coverage).toBe(1);
    expect(res.hygiene.status).toBe('pass');
    expect(res.hygiene.canvasPieces).toBe(3);
    expect(formatCheckText(res)).toContain('DESIGN_MEASURE_CHECK: PASS');
  });

  test('near-match accent passes default Delta-E threshold but fails --exact-hex and tight --max-delta-e', () => {
    const htmlPath = path.join(tmpRoot, 'near.html');
    fs.writeFileSync(htmlPath, makeSpecimenHtml({ accent: '#2765ed' }));
    const defaultRes = checkDesignArtifact(htmlPath, { digestPath: siteDigestPath });
    expect(defaultRes.ok).toBe(true);
    expect(defaultRes.palette.maxObservedDeltaE).toBeGreaterThan(0);
    expect(defaultRes.palette.maxObservedDeltaE).toBeLessThan(2);

    const exactRes = checkDesignArtifact(htmlPath, { digestPath: siteDigestPath, exactHex: true });
    expect(exactRes.ok).toBe(false);
    expect(exactRes.palette.status).toBe('fail');
    expect(exactRes.failures.some((f) => f.includes('#2563eb'))).toBe(true);

    const tightRes = checkDesignArtifact(htmlPath, { digestPath: siteDigestPath, maxDeltaE: 0.1 });
    expect(tightRes.ok).toBe(false);
  });

  test('palette drift, font mismatch, spacing gap, and radius gap all fail cleanly with structured JSON', () => {
    const htmlPath = path.join(tmpRoot, 'drifted.html');
    fs.writeFileSync(htmlPath, makeSpecimenHtml({
      accent: '#e11d48',
      fontsCss: '--font-sans: "Roboto", sans-serif;',
      spacingCss: '--space-sm: 5px;',
      radiusCss: '--radius-md: 2px;',
      extraCss: 'body { padding: 5px; } .card { border-radius: 2px; padding: 5px; } .pill { border-radius: 2px; padding: 5px; }',
    }));
    // Strip the default 16px/24px/9999px declarations so spacing & radius actually miss
    const stripped = fs.readFileSync(htmlPath, 'utf8')
      .replace('padding: 16px 24px;', 'padding: 5px;')
      .replace('border-radius: 16px; padding: 24px;', 'border-radius: 2px; padding: 5px;')
      .replace('border-radius: 9999px; padding: 8px 16px;', 'border-radius: 2px; padding: 5px;');
    fs.writeFileSync(htmlPath, stripped);

    const proc = runCli(['check', htmlPath, '--digest', siteDigestPath, '--json']);
    expect(proc.status).toBe(1);
    const parsed = JSON.parse(proc.stdout) as DesignMeasureCheckResult;
    expect(parsed.ok).toBe(false);
    expect(parsed.palette.status).toBe('fail');
    expect(parsed.fonts.status).toBe('fail');
    expect(parsed.fonts.missing).toEqual(['Inter', 'Instrument Serif']);
    expect(parsed.spacing.status).toBe('fail');
    expect(parsed.radius.status).toBe('fail');
    expect(parsed.failures.length).toBeGreaterThanOrEqual(4);
  });

  test('non-family font CSS variables (--font-size-lg) do not pollute extracted fonts', () => {
    const tokens = extractArtifactTokens('specimen.html', makeSpecimenHtml());
    expect(tokens.fonts).toContain('Inter');
    expect(tokens.fonts).toContain('Instrument Serif');
    expect(tokens.fonts).not.toContain('24px');
  });

  test('image palette.json verifies colors and skips unavailable font/spacing/radius checks', () => {
    const htmlPath = path.join(tmpRoot, 'image-match.html');
    fs.writeFileSync(htmlPath, makeSpecimenHtml({ bg: '#f8fafc', ink: '#0f172a', accent: '#f97316' }));
    const res = checkDesignArtifact(htmlPath, { digestPath: imagePalettePath, exactHex: true });
    expect(res.ok).toBe(true);
    expect(res.referenceKind).toBe('image');
    expect(res.palette.status).toBe('pass');
    expect(res.palette.exactMatches).toBe(3);
    expect(res.fonts.status).toBe('skipped');
    expect(res.spacing.status).toBe('skipped');
    expect(res.radius.status).toBe('skipped');
  });

  test('DESIGN.md artifact resolves {token} references and verifies palette, fonts, spacing, and radius', () => {
    const designMdPath = path.join(tmpRoot, 'DESIGN.md');
    const designMd = [
      '---',
      '# gstack: design-md-format=spec',
      'name: Acme Studio',
      'colors:',
      '  background: "#fafaf9"',
      '  surface: "#f4f4f5"',
      '  ink: "#111827"',
      '  primary: "{colors.accent}"',
      '  accent: "#2563eb"',
      '  teal: "#0d9488"',
      'typography:',
      '  sans:',
      '    fontFamily: "Inter, sans-serif"',
      '  display:',
      '    fontFamily: "Instrument Serif, serif"',
      'spacing:',
      '  sm: "8px"',
      '  md: "16px"',
      '  lg: "24px"',
      '  xl: "32px"',
      'rounded:',
      '  md: "8px"',
      '  lg: "16px"',
      '  pill: "9999px"',
      '---',
      '',
      '## Visual Theme & Atmosphere',
      'Crisp editorial interface.',
      '',
    ].join('\n');
    fs.writeFileSync(designMdPath, designMd);
    const passRes = checkDesignArtifact(designMdPath, { digestPath: siteDigestPath, exactHex: true });
    expect(passRes.ok).toBe(true);
    expect(passRes.artifactKind).toBe('design-md');
    expect(passRes.palette.exactMatches).toBe(passRes.palette.totalCount);
    expect(passRes.fonts.status).toBe('pass');
    expect(passRes.spacing.status).toBe('pass');
    expect(passRes.radius.status).toBe('pass');

    // Drifted DESIGN.md fails
    const driftedMdPath = path.join(tmpRoot, 'DESIGN-drifted.md');
    fs.writeFileSync(driftedMdPath, designMd.replace('#2563eb', '#9333ea').replace('Instrument Serif', 'Georgia'));
    const failRes = checkDesignArtifact(driftedMdPath, { digestPath: siteDigestPath });
    expect(failRes.ok).toBe(false);
    expect(failRes.palette.status).toBe('fail');
    expect(failRes.fonts.status).toBe('fail');
  });

  test('specimen hygiene warns by default and fails under --strict-specimen or standalone check', () => {
    const dirtyHtml = path.join(tmpRoot, 'dirty.html');
    fs.writeFileSync(dirtyHtml, makeSpecimenHtml({
      extraHead: '<script src="https://cdn.example.com/lib.js"></script>',
      extraBody: '<p>TODO replace placeholder copy</p>',
      includeFocus: false,
      includeReducedMotion: false,
    }));
    const withDigest = checkDesignArtifact(dirtyHtml, { digestPath: siteDigestPath });
    expect(withDigest.ok).toBe(true);
    expect(withDigest.warnings.length).toBeGreaterThanOrEqual(4);

    const strict = checkDesignArtifact(dirtyHtml, { digestPath: siteDigestPath, strictSpecimen: true });
    expect(strict.ok).toBe(false);
    expect(strict.hygiene.externalCdnScripts).toEqual(['https://cdn.example.com/lib.js']);
    expect(strict.hygiene.placeholders).toContain('TODO');

    const standalone = checkDesignArtifact(dirtyHtml);
    expect(standalone.ok).toBe(false);
    expect(standalone.referenceKind).toBe('none');
  });

  test('rejects symlinks, invalid digest schemas, and duplicate digest arguments', () => {
    const realHtml = path.join(tmpRoot, 'exact.html');
    const linkHtml = path.join(tmpRoot, 'symlink.html');
    if (process.platform !== 'win32') {
      fs.symlinkSync(realHtml, linkHtml);
      expect(() => checkDesignArtifact(linkHtml, { digestPath: siteDigestPath })).toThrow(/Refusing symlink/);
    }
    expect(() => extractReferenceTargets({ foo: 'bar' })).toThrow(/Unrecognized reference JSON/);
    const dupProc = runCli(['check', realHtml, siteDigestPath, '--digest', siteDigestPath]);
    expect(dupProc.status).toBe(1);
    expect(dupProc.stderr).toContain('not both');

    // Positional digest shorthand works cleanly
    const posProc = runCli(['check', realHtml, siteDigestPath, '--exact-hex', '--json']);
    expect(posProc.status).toBe(0);
    expect(JSON.parse(posProc.stdout).ok).toBe(true);
  });
});

describe('design/assets/taste-canvas.js syntax, safety, zero-CDN, and pure helpers', () => {
  const src = fs.readFileSync(CANVAS_JS, 'utf8');

  test('compiles cleanly with zero CDN URLs, network calls, or unsafe HTML sinks', () => {
    expect(() => new vm.Script(src, { filename: 'taste-canvas.js' })).not.toThrow();
    expect(src).not.toMatch(/https?:\/\//i);
    expect(src).not.toMatch(/\bfetch\s*\(|\bXMLHttpRequest\b|\bimport\s*\(/);
    expect(src).not.toMatch(/\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/);
    expect(src).not.toMatch(/\beval\s*\(|\bnew\s+Function\s*\(/);
    expect(src).not.toMatch(/<\/script>/i);
    expect(src).toContain('NOTICE.md');
    expect(src).toContain('licenses/MIT-ibelick.txt');
    expect(src).toContain('overscroll-behavior-x:none');
    expect(src).toContain('prefers-reduced-motion');
    expect(src).toContain(':focus-visible');
  });

  test('pure helpers compute WCAG 2.1 contrast and non-overlapping skyline packing', () => {
    const sandbox: Record<string, unknown> = { globalThis: {} };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(src, sandbox);
    const api = sandbox.GstackTasteCanvas as {
      parseCssColor: (s: string) => { r: number; g: number; b: number; a: number } | null;
      contrastRatio: (fg: string, bg: string) => number | null;
      wcagGrade: (r: number) => string;
      packSkyline: (items: { id: string; width: number; height: number }[], opts?: Record<string, number>) => {
        placements: { id: string; x: number; y: number; width: number; height: number }[];
        width: number;
        height: number;
      };
    };
    expect(api).toBeDefined();
    expect(api.parseCssColor('#0f172a')).toEqual({ r: 15, g: 23, b: 42, a: 1 });
    expect(api.parseCssColor('#0f172a80')).toEqual({ r: 15, g: 23, b: 42, a: 128 / 255 });
    expect(api.parseCssColor('rgb(255, 255, 255)')).toEqual({ r: 255, g: 255, b: 255, a: 1 });
    expect(api.parseCssColor('rgba(0, 0, 0, 0.5)')).toEqual({ r: 0, g: 0, b: 0, a: 0.5 });
    expect(api.parseCssColor('rgb(0 0 0 / 50%)')).toEqual({ r: 0, g: 0, b: 0, a: 0.5 });
    expect(api.parseCssColor('not-a-color')).toBeNull();

    expect(api.contrastRatio('#000000', '#ffffff')).toBe(21);
    expect(api.wcagGrade(21)).toBe('AAA');
    expect(api.wcagGrade(5.0)).toBe('AA');
    expect(api.wcagGrade(3.5)).toBe('AA Large');
    expect(api.wcagGrade(2.1)).toBe('Fail');

    const packed = api.packSkyline([
      { id: 'palette', width: 520, height: 300 },
      { id: 'type', width: 560, height: 420 },
      { id: 'tokens', width: 480, height: 220 },
      { id: 'interactive', width: 520, height: 340 },
      { id: 'application', width: 640, height: 460 },
      { id: 'wide', width: 1400, height: 240 },
    ], { maxRowWidth: 1200, gap: 40, padding: 48 });

    expect(packed.placements).toHaveLength(6);
    for (let i = 0; i < packed.placements.length; i++) {
      for (let j = i + 1; j < packed.placements.length; j++) {
        const a = packed.placements[i];
        const b = packed.placements[j];
        const overlaps = a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
        expect(overlaps, `piece ${a.id} overlaps ${b.id}`).toBe(false);
      }
    }
  });
});

describe('zero-dependency --no-install isolation and module-size compliance', () => {
  test('gstack-design-measure.ts check runs in an isolated --no-install directory with zero node_modules', () => {
    const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-measure-noinstall-'));
    try {
      const files = [
        'bin/gstack-design-measure.ts',
        'lib/design-measure-check.ts',
        'lib/design-measure-digest.ts',
        'lib/design-measure-ink.ts',
        'lib/design-md.ts',
        'lib/design-md-ops.ts',
        'lib/design-md-export.ts',
        'lib/design-md-diff.ts',
        'lib/design-detect-contract.ts',
        'lib/design-lint/color.ts',
        'lib/design-lint/css.ts',
      ];
      for (const rel of files) {
        const dst = path.join(isolated, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(path.join(ROOT, rel), dst);
      }
      expect(fs.existsSync(path.join(isolated, 'node_modules'))).toBe(false);
      const htmlPath = path.join(isolated, 'specimen.html');
      const digestPath = path.join(isolated, 'digest.json');
      fs.writeFileSync(htmlPath, makeSpecimenHtml());
      fs.writeFileSync(digestPath, JSON.stringify(SAMPLE_SITE_DIGEST));

      const passProc = runCli(
        ['check', htmlPath, '--digest', digestPath, '--exact-hex', '--strict-specimen', '--json'],
        { cli: path.join(isolated, 'bin', 'gstack-design-measure.ts'), cwd: isolated },
      );
      expect(passProc.status, passProc.stderr).toBe(0);
      expect(JSON.parse(passProc.stdout).ok).toBe(true);

      fs.writeFileSync(htmlPath, makeSpecimenHtml({ accent: '#ef4444' }));
      const failProc = runCli(
        ['check', htmlPath, '--digest', digestPath, '--json'],
        { cli: path.join(isolated, 'bin', 'gstack-design-measure.ts'), cwd: isolated },
      );
      expect(failProc.status).toBe(1);
      expect(JSON.parse(failProc.stdout).ok).toBe(false);
    } finally {
      fs.rmSync(isolated, { recursive: true, force: true });
    }
  });

  test('lib/design-measure-check.ts, lib/design-measure-ink.ts, and top-level bin/gstack-design-measure.ts have zero third-party imports and stay within size caps', () => {
    const transpiler = new Bun.Transpiler({ loader: 'ts' });
    for (const rel of ['lib/design-measure-check.ts', 'lib/design-measure-ink.ts', 'bin/gstack-design-measure.ts']) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      const lines = src.split('\n').length;
      expect(lines, `${rel} exceeds 800 lines`).toBeLessThanOrEqual(800);
      for (const fn of measureFunctions(src)) {
        expect(fn.lines, `${rel} ${fn.name} exceeds 150 lines`).toBeLessThanOrEqual(150);
      }
      for (const imp of transpiler.scanImports(src.replace(/^#!.*/, ''))) {
        if (imp.kind !== 'import-statement') continue;
        const ok = imp.path.startsWith('node:') || imp.path.startsWith('./') || imp.path.startsWith('../');
        expect(ok, `${rel} has non-builtin static import: ${imp.path}`).toBe(true);
      }
    }
  });
});

describe('/design-taste opt-in packaging and deterministic URL hooks', () => {
  test('design-taste is opt-in in design pack (+0 B Core-10) and wired into /design-consultation and /design-shotgun', () => {
    const packs = JSON.parse(fs.readFileSync(path.join(ROOT, 'packs', 'skill-packs.json'), 'utf8'));
    expect(packs.packs.core.skills).not.toContain('design-taste');
    expect(packs.packs.design.skills).toContain('design-taste');

    const tasteSkill = fs.readFileSync(path.join(ROOT, 'design-taste', 'SKILL.md'), 'utf8');
    expect(tasteSkill).toContain('gstack-design-measure.ts');
    expect(tasteSkill).toContain('design/assets/taste-canvas.js');
    expect(tasteSkill).toContain('gstack-design-measure.ts check');
    expect(tasteSkill).toContain('gstack-design-md.ts lint');

    for (const hookSkill of ['design-consultation', 'design-shotgun']) {
      const md = fs.readFileSync(path.join(ROOT, hookSkill, 'SKILL.md'), 'utf8');
      expect(md, hookSkill).toContain('/design-taste');
      expect(md, hookSkill).toContain('taste-canvas.js');
      expect(md, hookSkill).toContain('gstack-design-measure.ts check');
    }

    const notice = fs.readFileSync(path.join(ROOT, 'NOTICE.md'), 'utf8');
    expect(notice).toContain('lib/design-measure-check.ts');
    expect(notice).toContain('design/assets/taste-canvas.js');
    expect(notice).toContain('design-taste/SKILL.md.tmpl');

    // Preregistration draft referenced in docs/inventory/evidence.json exists on disk
    expect(fs.existsSync(path.join(ROOT, 'docs', 'evals', 'design-taste-prereg.md'))).toBe(true);
    expect(tasteSkill).toContain('mktemp -d');
    expect(tasteSkill).toContain('DESIGN.candidate.md');
    expect(tasteSkill).toContain('gstack-design-md.ts diff');
  });

  test('separates surface aesthetic tokens from operational layout density and preserves above-the-fold compactness', () => {
    const tasteSkill = fs.readFileSync(path.join(ROOT, 'design-taste', 'SKILL.md'), 'utf8');
    expect(tasteSkill).toContain('surface aesthetic tokens');
    expect(tasteSkill).toContain('layout density');
    expect(tasteSkill).toContain('page archetype');
    expect(tasteSkill).toContain('above the fold');
    expect(tasteSkill).toMatch(/dashboards.*tables.*consoles.*editors/i);
    expect(tasteSkill).toMatch(/compact header/i);
    expect(tasteSkill).toMatch(/oversized display headings/i);
    expect(tasteSkill).toMatch(/stacked summary cards/i);

    // An operational view adopting only the compact end of a brochure reference's spacing scale
    // (skipping 48px/64px/96px marketing hero padding) must still pass deterministic check.
    const brochureDigestPath = path.join(tmpRoot, 'brochure-ref-digest.json');
    fs.writeFileSync(brochureDigestPath, JSON.stringify({
      ...SAMPLE_SITE_DIGEST,
      spacing: [
        { value: '64px', weight: 45 },
        { value: '48px', weight: 38 },
        { value: '96px', weight: 30 },
        { value: '16px', weight: 28 },
        { value: '12px', weight: 24 },
        { value: '8px', weight: 20 },
      ],
    }));
    const compactAppPath = path.join(tmpRoot, 'compact-ops-app.html');
    fs.writeFileSync(compactAppPath, `<!doctype html><html lang="en"><head><style>
      :root {
        --bg: #fafaf9;
        --surface: #ffffff;
        --surface-2: #f4f4f5;
        --ink: #111827;
        --ink-muted: #4b5563;
        --accent: #2563eb;
        --accent-2: #0d9488;
        --space-xs: 8px;
        --space-sm: 12px;
        --space-md: 16px;
        --radius-sm: 8px;
        --radius-md: 16px;
      }
      body { background: var(--bg); color: var(--ink); font-family: "Inter", sans-serif; padding: var(--space-md); }
      h1 { font-family: "Instrument Serif", serif; font-size: 20px; margin: 0 0 var(--space-xs); }
      .toolbar { display: flex; gap: var(--space-xs); padding: var(--space-sm); background: var(--surface); border-radius: var(--radius-sm); }
      .badge { background: var(--surface-2); color: var(--ink-muted); border-radius: var(--radius-md); padding: var(--space-xs); }
      .btn { background: var(--accent); color: #ffffff; border-color: var(--accent-2); }
      code { font-family: "JetBrains Mono", monospace; }
    </style></head><body><header class="toolbar"><h1>Revision Register</h1><span class="badge">Active</span><button class="btn">Issue</button></header><table><tr><td><code>DWG-101</code></td></tr></table></body></html>`);
    const res = checkDesignArtifact(compactAppPath, { digestPath: brochureDigestPath, exactHex: true });
    expect(res.ok).toBe(true);
    expect(res.spacing.status).toBe('pass');
    expect(res.palette.status).toBe('pass');
  });
});

describe('Pass-1 hardening regressions (measure check & taste-canvas.js)', () => {
  test('redacts query strings and credentials from external script URLs and catches protocol-relative, unquoted, and <base>-resolved scripts', () => {
    const html = [
      '<!doctype html><html><head>',
      '<base href="https://cdn.evil.test/assets/">',
      '<script src="https://user:secret@cdn.example.com/app.js?token=abc123#frag"></script>',
      '<script src=//proto.example.com/lib.js?sig=xyz></script>',
      '<script src=unquoted.js?k=1></script>',
      '</head><body><p>Ready</p></body></html>',
    ].join('\n');
    const tokens = extractArtifactTokens('cdn.html', html);
    expect(tokens.hygiene.externalCdnScripts).toEqual([
      'https://cdn.example.com/app.js',
      'https://proto.example.com/lib.js',
      'https://cdn.evil.test/assets/unquoted.js',
    ]);
    const joined = tokens.hygiene.externalCdnScripts.join(' ');
    expect(joined).not.toContain('secret');
    expect(joined).not.toContain('token=');
    expect(joined).not.toContain('sig=');
  });

  test('rejects empty site digests and empty image palettes instead of passing vacuously', () => {
    expect(() => extractReferenceTargets({ ink: [], fill: [], fontFamilies: [], spacing: [], radius: [] }))
      .toThrow(/no measurable/);
    expect(() => extractReferenceTargets({ palette: [] }))
      .toThrow(/no valid color swatches/);
    // Malformed nested values do not crash extraction
    const partial = extractReferenceTargets({
      page: { background: '#ffffff' },
      ink: [null, { value: 42 }, { value: '#111827', weight: 'bad' }],
      fontFamilies: [null, { value: 123 }, { value: 'Inter', weight: 100 }],
      spacing: [null, { value: '16px', weight: 10 }],
      radius: [null, { value: '8px', weight: 5 }],
    });
    expect(partial.palette.map((p) => p.hex)).toEqual(['#ffffff', '#111827']);
    expect(partial.fonts).toEqual(['Inter']);
  });

  test('rejects semi-transparent colors, ignores CSS #id selectors and HTML entities, handles named white/black and quoted inline fonts', () => {
    expect(normalizeHexColor('#ffffff10')).toBeNull();
    expect(normalizeHexColor('#0000')).toBeNull();
    expect(normalizeHexColor('rgba(255, 255, 255, 0.2)')).toBeNull();
    expect(normalizeHexColor('white')).toBe('#ffffff');
    expect(normalizeHexColor('black')).toBe('#000000');

    const html = `<!doctype html><html><head><style>
      #face { color: black; background: white; border-color: #ffffff10; }
    </style></head><body>
      <div style="font-family: 'Inter', sans-serif; color: #2563eb;">Dash &#8212; entity</div>
    </body></html>`;
    const tokens = extractArtifactTokens('edge.html', html);
    expect(tokens.colors).toContain('#000000');
    expect(tokens.colors).toContain('#ffffff');
    expect(tokens.colors).toContain('#2563eb');
    expect(tokens.colors).not.toContain('#ffaaccee');
    expect(tokens.colors).not.toContain('#821282');
    expect(tokens.fonts).toContain('Inter');
  });

  test('CSS declaration scanner stays linear-time on pathological 100k-char unclosed input', () => {
    const bigCss = 'body { ' + 'a: '.repeat(35_000) + 'color: #2563eb; }';
    const start = performance.now();
    const tokens = extractArtifactTokens('big.css', bigCss);
    expect(performance.now() - start).toBeLessThan(500);
    expect(tokens.colors).toContain('#2563eb');
  });

  test('check CLI fences text output with UNTRUSTED markers when a digest is provided', () => {
    const htmlPath = path.join(tmpRoot, 'exact.html');
    const proc = runCli(['check', htmlPath, '--digest', siteDigestPath]);
    expect(proc.status).toBe(0);
    expect(proc.stdout).toContain('BEGIN UNTRUSTED WEB CONTENT');
    expect(proc.stdout).toContain('END UNTRUSTED WEB CONTENT');
    expect(proc.stdout).toContain('DESIGN_MEASURE_CHECK: PASS');
  });

  test('taste-canvas.js composites semi-transparent foregrounds, returns null on translucent backgrounds, and grades unrounded WCAG ratios', () => {
    const src = fs.readFileSync(CANVAS_JS, 'utf8');
    const sandbox: Record<string, unknown> = { globalThis: {} };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(src, sandbox);
    const api = sandbox.GstackTasteCanvas as {
      contrastRatio: (fg: string, bg: string) => number | null;
      wcagGrade: (r: number) => string;
    };

    // Translucent background has undefined contrast
    expect(api.contrastRatio('#000000', 'rgba(255, 255, 255, 0.5)')).toBeNull();
    expect(api.contrastRatio('#000000', '#ffffff80')).toBeNull();

    // Semi-transparent foreground composited over opaque background has much lower contrast than opaque black
    const halfBlack = api.contrastRatio('rgba(0, 0, 0, 0.5)', '#ffffff');
    expect(halfBlack).not.toBeNull();
    expect(halfBlack!).toBeGreaterThan(3.5);
    expect(halfBlack!).toBeLessThan(4.2);

    // Unrounded threshold boundary: #64779d on #ffffff is ~4.496 (< 4.5), so WCAG AA must NOT pass
    const borderline = api.contrastRatio('#64779d', '#ffffff');
    expect(borderline).not.toBeNull();
    expect(borderline!).toBeLessThan(4.5);
    expect(api.wcagGrade(borderline!)).toBe('AA Large');
  });

  test('taste-canvas.js focusPiece centers lower-row pieces, Solo exit avoids transform-corrupted overlap, and modifier shortcuts are ignored', () => {
    const src = fs.readFileSync(CANVAS_JS, 'utf8');
    // Minimal DOM stub to execute TasteCanvasElement methods directly
    let definedCtor: (new () => Record<string, unknown>) | null = null;
    const keyHandlers: ((ev: Record<string, unknown>) => void)[] = [];
    const makeEl = (tag: string) => {
      const attrs = new Map<string, string>();
      const classes = new Set<string>();
      const el: Record<string, unknown> = {
        tagName: tag.toUpperCase(),
        style: { setProperty() {}, left: '', top: '', width: '', transform: '' },
        dataset: {},
        classList: { add(c: string) { classes.add(c); }, remove(c: string) { classes.delete(c); } },
        setAttribute(k: string, v: string) { attrs.set(k, v); },
        getAttribute(k: string) { return attrs.get(k) ?? null; },
        removeAttribute(k: string) { attrs.delete(k); },
        hasAttribute(k: string) { return attrs.has(k); },
        appendChild(c: unknown) { return c; },
        append() {},
        prepend() {},
        addEventListener() {},
        removeEventListener() {},
        getBoundingClientRect() { return { left: 0, top: 0, width: 1200, height: 800 }; },
      };
      return el;
    };
    const sandbox: Record<string, unknown> = {
      globalThis: {},
      HTMLElement: class {
        style = { setProperty() {} };
        setAttribute() {}
        removeAttribute() {}
        getAttribute() { return null; }
        attachShadow() { return makeEl('shadow'); }
      },
      customElements: {
        get() { return undefined; },
        define(_tag: string, ctor: new () => Record<string, unknown>) { definedCtor = ctor; },
      },
      window: {
        location: { search: '', href: 'https://example.test/' },
        addEventListener(evt: string, fn: (ev: Record<string, unknown>) => void) { if (evt === 'keydown') keyHandlers.push(fn); },
        removeEventListener() {},
        getComputedStyle() { return {}; },
      },
      document: {
        head: makeEl('head'),
        documentElement: makeEl('html'),
        body: makeEl('body'),
        getElementById() { return null; },
        createElement: makeEl,
        querySelectorAll() { return []; },
      },
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
      URLSearchParams,
      URL,
      Element: class {},
      setTimeout,
      clearTimeout,
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(src, sandbox);
    expect(definedCtor).not.toBeNull();

    const inst = new definedCtor!();
    const pieceA = Object.assign(makeEl('section'), { offsetWidth: 500, offsetHeight: 300 });
    (pieceA.setAttribute as (k: string, v: string) => void)('data-piece', 'a');
    (pieceA.setAttribute as (k: string, v: string) => void)('data-width', '500');
    const pieceB = Object.assign(makeEl('section'), { offsetWidth: 500, offsetHeight: 400 });
    (pieceB.setAttribute as (k: string, v: string) => void)('data-piece', 'b');
    (pieceB.setAttribute as (k: string, v: string) => void)('data-width', '500');
    // Simulate stale scaled getBoundingClientRect while offsetHeight stays true
    pieceA.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 60 });
    pieceB.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 80 });

    inst._buildShadow = inst._buildShadow;
    (inst._buildShadow as () => void)();
    (inst._bindEvents as () => void)();
    inst._pieces = () => [pieceA, pieceB];

    // Simulate zoomed-out stage entering and exiting Solo mode: layout uses offsetHeight, not shrunken rect
    inst._zoom = 0.25;
    (inst._stage as { style: { transform: string } }).style.transform = 'scale(0.25)';
    (inst._applySolo as (id: string | null, u: boolean) => void)('a', false);
    (inst._applySolo as (id: string | null, u: boolean) => void)(null, false);
    const placements = inst._placements as Map<string, { x: number; y: number; width: number; height: number }>;
    expect(placements.get('a')?.height).toBe(300);
    expect(placements.get('b')?.height).toBe(400);

    // focusPiece on a lower-row piece (y=900) produces negative _ty to scroll it into center, never +40
    placements.set('lower', { x: 48, y: 900, width: 520, height: 300 });
    (inst.focusPiece as (id: string) => void)('lower');
    const tyLower = inst._ty as number;
    expect(tyLower).toBeLessThan(0);
    const screenTop = tyLower + 900 * (inst._zoom as number);
    expect(screenTop).toBeGreaterThanOrEqual(40);
    expect(screenTop).toBeLessThan(400);

    // Modifier shortcuts (Cmd/Ctrl+F, Ctrl+0) must NOT call preventDefault
    let prevented = false;
    const onKeyDown = keyHandlers[0];
    onKeyDown({ key: 'f', ctrlKey: true, metaKey: false, altKey: false, preventDefault() { prevented = true; } });
    onKeyDown({ key: '0', ctrlKey: false, metaKey: true, altKey: false, preventDefault() { prevented = true; } });
    expect(prevented).toBe(false);

    // _updateTypeSamples relayouts pieces when text changes while not in Solo mode
    let relayouts = 0;
    const origLayout = inst._layoutPieces as () => void;
    inst._layoutPieces = () => { relayouts += 1; origLayout.call(inst); };
    inst.querySelectorAll = () => [];
    (inst._updateTypeSamples as (t: string) => void)('Longer wrapped heading sample');
    expect(relayouts).toBe(1);
  });

  test('Pass-2 hardening regressions: translucent @NN% reference colors, HTML comments, semicolon-less inline styles, 10px root rem, bad Google Fonts escape, inline CDN ES import, case-sensitive TODO vs Todo, next/font hashes', () => {
    const targets = extractReferenceTargets({
      page: { background: '#ffffff' },
      ink: [{ value: '#1e2832 @50%', weight: 500 }, { value: '#111827', weight: 400 }],
      fill: [{ value: '#2563eb@40%', weight: 300 }, { value: '#0d9488', weight: 200 }],
      fontFamilies: [
        { value: '__Inter_e8ce0c', weight: 1000 },
        { value: '__Inter_Fallback_e8ce0c', weight: 400 },
        { value: 'JetBrains Mono Variable', weight: 300 },
      ],
      spacing: [{ value: '10px', weight: 20 }],
      radius: [{ value: '10px', weight: 10 }],
    });
    expect(targets.palette.map((p) => p.hex)).toEqual(['#ffffff', '#111827', '#0d9488']);
    expect(targets.fonts).toEqual(['__Inter_e8ce0c', 'JetBrains Mono Variable']);

    const html = [
      '<!doctype html><html><head>',
      '<link href="https://fonts.googleapis.com/css2?family=Inter%ZZ&family=JetBrains+Mono">',
      '<style>html { font-size: 10px; } body { background: #ffffff; color: #111827; font-family: "Inter", sans-serif; }</style>',
      '<!-- <style>body { color: #ff00ff; }</style> -->',
      '</head><body>',
      '<div style="padding: 1rem" data-piece="p1"><h1>Todo app</h1></div>',
      '<div style="border-radius: 1rem; color: #0d9488">Ready</div>',
      '</body></html>',
    ].join('\n');
    const tokens = extractArtifactTokens('p2.html', html);
    expect(tokens.colors).not.toContain('#ff00ff');
    expect(tokens.spacingPx).toContain(10);
    expect(tokens.radiusTokens).toContain(10);
    expect(tokens.hygiene.placeholders).toEqual([]);

    const digestFile = path.join(tmpRoot, 'p2-digest.json');
    const htmlFile = path.join(tmpRoot, 'p2.html');
    fs.writeFileSync(digestFile, JSON.stringify({
      page: { background: '#ffffff' },
      ink: [{ value: '#1e2832 @50%', weight: 500 }, { value: '#111827', weight: 400 }],
      fill: [{ value: '#0d9488', weight: 200 }],
      fontFamilies: [
        { value: '__Inter_e8ce0c', weight: 1000 },
        { value: '__Inter_Fallback_e8ce0c', weight: 400 },
        { value: 'JetBrains Mono Variable', weight: 300 },
      ],
      spacing: [{ value: '10px', weight: 20 }],
      radius: [{ value: '10px', weight: 10 }],
    }));
    fs.writeFileSync(htmlFile, html);
    const res = checkDesignArtifact(htmlFile, { digestPath: digestFile, exactHex: true, strictSpecimen: true });
    expect(res.ok).toBe(true);
    expect(res.fonts.status).toBe('pass');
    expect(res.spacing.status).toBe('pass');
    expect(res.radius.status).toBe('pass');

    const cdnHtml = '<!doctype html><html><head><link rel="modulepreload" href="https://cdn.example.com/mod.js?k=1"><script type="module">import x from "https://esm.sh/pkg?token=abc";</script></head><body>OK</body></html>';
    const cdnTokens = extractArtifactTokens('cdn-esm.html', cdnHtml);
    expect(cdnTokens.hygiene.externalCdnScripts).toEqual([
      'https://cdn.example.com/mod.js',
      'https://esm.sh/pkg',
    ]);
  });

  test('fails when body text binds to muted_ink instead of body_ink even when :root declares --ink', () => {
    // Editorial warm palette where muted_ink (#545049) outranks body_ink (#1d1c1a) by char weight
    const warmDigest = path.join(tmpRoot, 'warm-ink-digest.json');
    fs.writeFileSync(warmDigest, JSON.stringify({
      page: { background: '#f5f2ec' },
      ink: [
        { value: '#545049', weight: 271 },
        { value: '#1d1c1a', weight: 86 },
      ],
      inkRoles: { body_ink: '#1d1c1a', muted_ink: '#545049' },
      fill: [{ value: '#f5f2ec', weight: 800000 }, { value: '#1e3a5f', weight: 30000 }],
      fontFamilies: [{ value: 'Newsreader', weight: 1000 }],
      spacing: [{ value: '16px', weight: 20 }],
      radius: [{ value: '4px', weight: 10 }],
    }));

    const buildPage = (bodyColorExpr: string, extraCss = '') => `<!doctype html><html lang="en"><head><style>
      :root { --bg: #f5f2ec; --ink: #1d1c1a; --ink-muted: #545049; --accent: #1e3a5f; }
      body { background: var(--bg); color: ${bodyColorExpr}; font-family: "Newsreader", serif; padding: 16px; }
      .meta { color: var(--ink-muted); border-radius: 4px; }
      .cta { background: var(--accent); color: #ffffff; }
      ${extraCss}
    </style></head><body><h1>Field Atlas</h1><p>Primary copy.</p><p class="meta">Caption</p></body></html>`;

    const badHtml = path.join(tmpRoot, 'warm-muted-body.html');
    fs.writeFileSync(badHtml, buildPage('var(--ink-muted)'));
    const badRes = checkDesignArtifact(badHtml, { digestPath: warmDigest });
    expect(badRes.ok).toBe(false);
    expect(badRes.palette.status).toBe('fail');
    const inkRow = badRes.palette.items.find((t) => t.role === 'ink');
    expect(inkRow?.expected).toBe('#1d1c1a');
    expect(inkRow?.matched).toBe('#545049');
    expect(inkRow?.passed).toBe(false);
    expect(badRes.failures.some((f) => f.includes('body_ink') && f.includes('muted_ink'))).toBe(true);

    // Same failure caught on a legacy digest without inkRoles via contrast inference
    const legacyCoolDigest = path.join(tmpRoot, 'legacy-cool-digest.json');
    fs.writeFileSync(legacyCoolDigest, JSON.stringify({
      page: { background: '#f4f6f9' },
      ink: [
        { value: '#52606d', weight: 258 },
        { value: '#1f2933', weight: 9 },
      ],
      vars: [
        '--ink: #1f2933',
        '--ink-muted: #52606d',
      ],
      fill: [{ value: '#f4f6f9', weight: 700000 }, { value: '#1b3b6f', weight: 40000 }],
      fontFamilies: [{ value: 'Inter', weight: 1000 }],
      spacing: [{ value: '16px', weight: 20 }],
      radius: [{ value: '4px', weight: 10 }],
    }));
    const badCoolHtml = path.join(tmpRoot, 'cool-muted-body.html');
    fs.writeFileSync(badCoolHtml, `<!doctype html><html lang="en"><head><style>
      :root { --bg: #f4f6f9; --ink: #1f2933; --ink-muted: #52606d; --accent: #1b3b6f; }
      body { background: var(--bg); color: var(--ink-muted); font-family: "Inter", sans-serif; padding: 16px; border-radius: 4px; }
      .cta { background: var(--accent); color: #fff; }
    </style></head><body><h1>Console</h1><p>Body text.</p></body></html>`);
    const badCoolRes = checkDesignArtifact(badCoolHtml, { digestPath: legacyCoolDigest });
    expect(badCoolRes.ok).toBe(false);
    expect(badCoolRes.palette.items.find((t) => t.role === 'ink')?.expected).toBe('#1f2933');
    expect(badCoolRes.palette.items.find((t) => t.role === 'ink')?.matched).toBe('#52606d');

    // Negative control: body bound to an unrelated gray fails even when :root declares --ink
    const wrongGrayHtml = path.join(tmpRoot, 'warm-wrong-body.html');
    fs.writeFileSync(wrongGrayHtml, buildPage('#777777'));
    const wrongGrayRes = checkDesignArtifact(wrongGrayHtml, { digestPath: warmDigest });
    expect(wrongGrayRes.ok).toBe(false);
    expect(wrongGrayRes.palette.items.find((t) => t.role === 'ink')?.matched).toBe('#777777');

    // Positive control: binding body to var(--ink) passes even with dark-mode media override and muted captions
    const goodHtml = path.join(tmpRoot, 'warm-good-body.html');
    fs.writeFileSync(
      goodHtml,
      buildPage('var(--ink)', '@media (prefers-color-scheme: dark) { body { color: #f8fafc; } }'),
    );
    const goodRes = checkDesignArtifact(goodHtml, { digestPath: warmDigest });
    expect(goodRes.ok).toBe(true);
    expect(goodRes.palette.items.find((t) => t.role === 'ink')?.deltaE).toBe(0);

    // body.article class selector binding to muted_ink must still fail
    const classBodyHtml = path.join(tmpRoot, 'warm-class-body.html');
    fs.writeFileSync(classBodyHtml, `<!doctype html><html lang="en"><head><style>
      :root { --bg: #f5f2ec; --ink: #1d1c1a; --ink-muted: #545049; --accent: #1e3a5f; }
      body.article { background: var(--bg); color: var(--ink-muted); font-family: "Newsreader", serif; padding: 16px; border-radius: 4px; }
      .cta { background: var(--accent); color: #fff; }
    </style></head><body class="article"><h1>Atlas</h1><p>Copy</p></body></html>`);
    const classBodyRes = checkDesignArtifact(classBodyHtml, { digestPath: warmDigest });
    expect(classBodyRes.ok).toBe(false);
    expect(classBodyRes.palette.items.find((t) => t.role === 'ink')?.matched).toBe('#545049');

    // !important cascade precedence: muted !important beats later non-important primary color
    const importantHtml = path.join(tmpRoot, 'warm-important-body.html');
    fs.writeFileSync(importantHtml, buildPage('#545049 !important', 'body { color: #1d1c1a; }'));
    const importantRes = checkDesignArtifact(importantHtml, { digestPath: warmDigest });
    expect(importantRes.ok).toBe(false);
    expect(importantRes.palette.items.find((t) => t.role === 'ink')?.matched).toBe('#545049');

    // <style media="print"> must NOT reject a valid screen artifact
    const printStyleHtml = path.join(tmpRoot, 'warm-print-style.html');
    fs.writeFileSync(
      printStyleHtml,
      buildPage('var(--ink)').replace('</head>', '<style media="print">body { color: #545049; }</style></head>'),
    );
    const printStyleRes = checkDesignArtifact(printStyleHtml, { digestPath: warmDigest });
    expect(printStyleRes.ok).toBe(true);
  });
});
