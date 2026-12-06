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
      parseCssColor: (s: string) => { r: number; g: number; b: number } | null;
      contrastRatio: (fg: string, bg: string) => number | null;
      wcagGrade: (r: number) => string;
      packSkyline: (items: { id: string; width: number; height: number }[], opts?: Record<string, number>) => {
        placements: { id: string; x: number; y: number; width: number; height: number }[];
        width: number;
        height: number;
      };
    };
    expect(api).toBeDefined();
    expect(api.parseCssColor('#0f172a')).toEqual({ r: 15, g: 23, b: 42 });
    expect(api.parseCssColor('rgb(255, 255, 255)')).toEqual({ r: 255, g: 255, b: 255 });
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

  test('lib/design-measure-check.ts and top-level bin/gstack-design-measure.ts have zero third-party imports and stay within size caps', () => {
    const transpiler = new Bun.Transpiler({ loader: 'ts' });
    for (const rel of ['lib/design-measure-check.ts', 'bin/gstack-design-measure.ts']) {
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
  });
});
