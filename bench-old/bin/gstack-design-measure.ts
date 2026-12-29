#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
/**
 * gstack-design-measure — weighted site, image, and fidelity measurement CLI.
 *
 * Clean-room TypeScript port of ibelick/skills (skills/extract-taste/measure.mjs
 * at aa3806d9, MIT, Copyright (c) 2026 Julien Thibeaut; see NOTICE.md and
 * licenses/MIT-ibelick.txt). Drives gstack's browser layer (Aside first, then
 * bundled browse) for `site`, sharp RGBA pixel math for `image`/`grid`/
 * `crop`/`pick`, and zero-dependency token fidelity verification for `check`.
 *
 * Usage:
 *   gstack-design-measure.ts site  <url> <out-dir> [--engine auto|aside|browse] [--browse-bin <path>] [--json] [--no-dismiss-consent] [--no-mobile] [--no-hover] [--timeout <ms>]
 *   gstack-design-measure.ts image <file> <out-dir> [--colors <n>] [--json]
 *   gstack-design-measure.ts grid  <file> <out.png> [--step <px>] [--json]
 *   gstack-design-measure.ts crop  <file> <x,y,w,h> <out.png> [--zoom <n>] [--json]
 *   gstack-design-measure.ts pick  <file> <x,y> [x,y ...] [--json]
 *   gstack-design-measure.ts check <artifact> [--digest <digest.json|palette.json>] [--max-delta-e <n>] [--exact-hex] [--min-font-coverage <0..1>] [--min-spacing-coverage <0..1>] [--min-radius-coverage <0..1>] [--strict-specimen] [--json]
 */
import { checkDesignArtifact, formatCheckText } from '../lib/design-measure-check';
import { UNTRUSTED_BEGIN, UNTRUSTED_END } from '../lib/design-measure-digest';

const USAGE = [
  'gstack-design-measure — weighted site, image, and fidelity design measurement',
  '',
  'Usage:',
  '  gstack-design-measure.ts site  <url> <out-dir> [--engine auto|aside|browse] [--browse-bin <path>] [--json] [--no-dismiss-consent] [--no-mobile] [--no-hover] [--timeout <ms>]',
  '  gstack-design-measure.ts image <file> <out-dir> [--colors <n>] [--json]',
  '  gstack-design-measure.ts grid  <file> <out.png> [--step <px>] [--json]',
  '  gstack-design-measure.ts crop  <file> <x,y,w,h> <out.png> [--zoom <n>] [--json]',
  '  gstack-design-measure.ts pick  <file> <x,y> [x,y ...] [--json]',
  '  gstack-design-measure.ts check <artifact> [--digest|--reference|--ref <digest.json|palette.json>] [--max-delta-e <n>] [--exact-hex] [--min-font-coverage <0..1>] [--min-spacing-coverage <0..1>] [--min-radius-coverage <0..1>] [--strict-specimen] [--json]',
].join('\n');

interface ParsedArgs {
  cmd: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

const VALUE_FLAGS = new Set([
  '--colors', '--step', '--zoom', '--timeout', '--settle', '--engine', '--browse-bin',
  '--digest', '--reference', '--ref', '--max-delta-e',
  '--min-font-coverage', '--min-spacing-coverage', '--min-radius-coverage',
]);
const BOOL_FLAGS = new Set([
  '--json', '--no-dismiss-consent', '--no-mobile', '--no-hover',
  '--exact-hex', '--strict-specimen', '--help', '-h',
]);

function parseArgs(argv: string[]): ParsedArgs {
  const cmd = argv[0] ?? '';
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (VALUE_FLAGS.has(token)) {
      const next = argv[++i];
      if (next === undefined) throw new Error('Missing value for ' + token);
      flags[token] = next;
    } else if (BOOL_FLAGS.has(token)) {
      flags[token] = true;
    } else if (token.startsWith('-') && !/^-\d/.test(token)) {
      throw new Error('Unknown option: ' + token);
    } else {
      positionals.push(token);
    }
  }
  return { cmd, positionals, flags };
}

function parseNumberFlag(flags: Record<string, string | boolean>, name: string): number | undefined {
  const raw = flags[name];
  if (raw === undefined || typeof raw === 'boolean') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(name + ' must be a finite number (got "' + raw + '").');
  return n;
}

function parseRatioFlag(flags: Record<string, string | boolean>, name: string): number | undefined {
  const n = parseNumberFlag(flags, name);
  if (n !== undefined && (n < 0 || n > 1)) {
    throw new Error(name + ' must be between 0 and 1 (got ' + n + ').');
  }
  return n;
}

async function runSite(positionals: string[], flags: Record<string, string | boolean>): Promise<number> {
  const [url, outDir] = positionals;
  if (!url || !outDir || positionals.length !== 2) {
    throw new Error('Usage: gstack-design-measure.ts site <url> <out-dir>');
  }
  const rawEngine = typeof flags['--engine'] === 'string' ? flags['--engine'] : undefined;
  if (rawEngine !== undefined && rawEngine !== 'auto' && rawEngine !== 'aside' && rawEngine !== 'browse') {
    throw new Error('--engine must be one of auto, aside, or browse (got "' + rawEngine + '").');
  }
  const { measureSite } = await import('../lib/design-measure-site');
  const res = await measureSite(url, outDir, {
    dismissConsent: !flags['--no-dismiss-consent'],
    mobile: !flags['--no-mobile'],
    hover: !flags['--no-hover'],
    timeoutMs: parseNumberFlag(flags, '--timeout'),
    settleMs: parseNumberFlag(flags, '--settle'),
    engine: rawEngine,
    browseBin: typeof flags['--browse-bin'] === 'string' ? flags['--browse-bin'] : undefined,
  });
  if (flags['--json']) {
    console.log(JSON.stringify(res, null, 2));
    return res.ok ? 0 : 1;
  }
  if (!res.ok) {
    console.error('ERROR: ' + (res.error ?? 'Site measurement failed'));
    return 1;
  }
  console.log('ENGINE=' + res.engine);
  console.log('DIGEST_JSON=' + res.digestJsonPath);
  console.log('DIGEST_MD=' + res.digestMdPath);
  for (const f of [...res.desktopSlices, ...res.phoneSlices]) console.log('SCREEN=' + f);
  for (const h of res.hovers) {
    if (h.restPath) console.log('HOVER_REST=' + h.restPath);
    if (h.hoverPath) console.log('HOVER_AFTER=' + h.hoverPath);
  }
  if (res.consentAction) console.log('CONSENT=' + res.consentAction);
  for (const w of res.warnings) console.error('WARN: ' + w);
  if (res.markdown) {
    console.log(UNTRUSTED_BEGIN);
    process.stdout.write(res.markdown);
    console.log(UNTRUSTED_END);
  }
  return 0;
}

function runCheck(positionals: string[], flags: Record<string, string | boolean>, asJson: boolean): number {
  if (positionals.length < 1 || positionals.length > 2) {
    throw new Error('Usage: gstack-design-measure.ts check <artifact> [--digest|--reference|--ref <digest.json|palette.json>] [--max-delta-e <n>] [--exact-hex] [--min-font-coverage <0..1>] [--min-spacing-coverage <0..1>] [--min-radius-coverage <0..1>] [--strict-specimen] [--json]');
  }
  const [artifactPath, positionalDigest] = positionals;
  const flagDigest = [flags['--digest'], flags['--reference'], flags['--ref']].find((v): v is string => typeof v === 'string');
  if (positionalDigest && flagDigest) {
    throw new Error('Specify the reference digest either positionally or with --digest, not both.');
  }
  const maxDeltaE = parseNumberFlag(flags, '--max-delta-e');
  if (maxDeltaE !== undefined && maxDeltaE < 0) {
    throw new Error('--max-delta-e must be >= 0.');
  }
  const res = checkDesignArtifact(artifactPath, {
    digestPath: flagDigest ?? positionalDigest,
    maxDeltaE,
    exactHex: Boolean(flags['--exact-hex']),
    minFontCoverage: parseRatioFlag(flags, '--min-font-coverage'),
    minSpacingCoverage: parseRatioFlag(flags, '--min-spacing-coverage'),
    minRadiusCoverage: parseRatioFlag(flags, '--min-radius-coverage'),
    strictSpecimen: Boolean(flags['--strict-specimen']),
  });
  if (asJson) {
    console.log(JSON.stringify(res, null, 2));
  } else if (res.digestPath) {
    console.log(UNTRUSTED_BEGIN);
    console.log(formatCheckText(res));
    console.log(UNTRUSTED_END);
  } else {
    console.log(formatCheckText(res));
  }
  return res.ok ? 0 : 1;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    console.log(USAGE);
    return 0;
  }
  const { cmd, positionals, flags } = parseArgs(argv);
  if (flags['--help'] || flags['-h']) {
    console.log(USAGE);
    return 0;
  }
  const asJson = Boolean(flags['--json']);

  if (cmd === 'site') return runSite(positionals, flags);
  if (cmd === 'check') return runCheck(positionals, flags, asJson);

  if (cmd === 'image') {
    const [file, outDir] = positionals;
    if (!file || !outDir || positionals.length !== 2) throw new Error('Usage: gstack-design-measure.ts image <file> <out-dir>');
    const { measureImage, formatPaletteText } = await import('../lib/design-measure-image');
    const res = await measureImage(file, outDir, parseNumberFlag(flags, '--colors') ?? 10);
    console.log(asJson ? JSON.stringify(res, null, 2) : formatPaletteText(res));
    return 0;
  }

  if (cmd === 'grid') {
    const [file, outPath] = positionals;
    if (!file || !outPath || positionals.length !== 2) throw new Error('Usage: gstack-design-measure.ts grid <file> <out.png>');
    const { renderGridImage } = await import('../lib/design-measure-image');
    const res = await renderGridImage(file, outPath, parseNumberFlag(flags, '--step'));
    console.log(
      asJson
        ? JSON.stringify(res, null, 2)
        : res.outPath + '\n' + res.width + 'x' + res.height + ' px; grid line every ' + res.step + ' px' + (res.scale < 1 ? ' (scaled ' + Math.round(res.scale * 100) + '%)' : '') + '.',
    );
    return 0;
  }

  if (cmd === 'crop') {
    const [file, box, outPath] = positionals;
    if (!file || !box || !outPath || positionals.length !== 3) throw new Error('Usage: gstack-design-measure.ts crop <file> <x,y,w,h> <out.png> [--zoom <n>]');
    const { cropImage } = await import('../lib/design-measure-image');
    const res = await cropImage(file, box, outPath, parseNumberFlag(flags, '--zoom') ?? 4);
    console.log(
      asJson
        ? JSON.stringify(res, null, 2)
        : res.outPath + '\n' + res.box.w + 'x' + res.box.h + ' px at ' + (Math.round(res.zoom * 10) / 10) + 'x nearest-neighbor; grid every ' + res.step + ' px in source pixels.',
    );
    return 0;
  }

  if (cmd === 'pick') {
    const [file, ...points] = positionals;
    if (!file || points.length === 0) throw new Error('Usage: gstack-design-measure.ts pick <file> <x,y> [x,y ...]');
    const { pickColors } = await import('../lib/design-measure-image');
    const res = await pickColors(file, points);
    console.log(
      asJson
        ? JSON.stringify(res, null, 2)
        : res.map((p) => p.x + ',' + p.y + '  ' + p.hex + '  (rgb ' + p.rgb.join(' ') + ')').join('\n'),
    );
    return 0;
  }

  throw new Error('Unknown subcommand "' + cmd + '".\n\n' + USAGE);
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error('ERROR: ' + (err instanceof Error ? err.message : String(err)));
    process.exit(1);
  });
