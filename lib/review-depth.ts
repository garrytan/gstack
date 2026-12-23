/**
 * review-depth — the one policy owner for how much review a /ship run dispatches
 * (docs/review-policy.md#review-depth). A pure function from the changed paths and
 * their line counts, gstack-diff-scope flags, the base registry's generated outputs,
 * the gate scan and the pass history to a diff class, a review depth (light,
 * standard, full), the next step of the loop and the reviewers that step
 * dispatches, each with its effort tier and the pathspecs it leaves out. Git reads
 * live in lib/review-collect.ts; bin/gstack-review-plan prints the plan; the
 * review-army resolver and the skills read the same definitions.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ResultCodeName } from './result-codes';
import { matchesAny } from './ship-policy';
import { RETIRED_SKIP } from './code-reviewers';
import { decodeCharRefs, DOC_SECRET_LINE, isLightReliabilityScope, matchRisk, RESULTS_TREE, RISK_CLASSES, RISK_RULES, SECRET_PATH, secretPath, SVG_PATH, svgActive, TOKEN_PATH, type RiskClass } from './review-risk';
export { isLightReliabilityScope };

export type DiffClass = 'docs' | 'tests' | 'code' | 'gate';
export type PathClass = 'docs' | 'tests' | 'code';
export type Depth = 'light' | 'standard' | 'full';
export type Effort = 'light' | 'medium' | 'full' | 'host';
export type Role = 'specialist' | 'red-team' | 'adversarial-native' | 'outside-voice' | 'fix-check' | 'targeted';
/** 'scoped' and 'fix-check' (with their Role) are replay-only: no table plans them since GST-3562, and planReview keeps their dispatch for the frozen no-loss replays (test/fixtures/review-depth-main). */
export type Step = 'full' | 'scoped' | 'fix-check' | 'voices' | 'platform' | 'targeted' | 'done' | 'stop';

export const SPECIALISTS = ['testing', 'maintainability', 'security', 'performance', 'data-migration', 'api-contract', 'design', 'simplification', 'state-machines'] as const;
export type Specialist = (typeof SPECIALISTS)[number];
/** The review rounds one /ship invocation runs (R51): a full step is a round (the scoped and fix-check steps are replay-only). */
export const FULL_PASS_CAP = 2;
export const SMALL_DIFF_LINES = 50;
export const RED_TEAM_LINES = 200;
export const LARGE_DIFF_LINES = 100;
/** The largest fix range, in runtime lines, whose full pass 2 after a blocking fix keeps the readers the retired scoped pass ran (GSTA-152 D6, GST-3562 part 3). */
export const SCOPED_RANGE_LINES = 150;
/** The checklists the batched specialist always reads on zero-risk light code diffs (reliability/correctness split). */
export const LIGHT_FIXED: readonly Specialist[] = ['testing'];
/** The checklists the batched specialist always reads on standard, full, gate, or risk-bearing code diffs. */
export const FULL_FIXED: readonly Specialist[] = ['testing', 'security'];
/** The checklists the batched specialist adds when scope asks; maintainability, performance and simplification are read only when forced. */
export const BATCH_SCOPED: readonly Specialist[] = ['data-migration', 'api-contract', 'design', 'state-machines'];
/**
 * Each blocking role's effort (GSTA-167 part 3, CREW 30c): specialists at medium, which is how the no-loss controls ran
 * them; the Red Team, the native adversarial pass and the fix-check at full (the lane's reasoning); the outside voice at
 * its own provider's. Light's batched specialist carries the Red Team prompt, so it stays full.
 */
export const ROLE_EFFORT = { specialist: 'medium', 'red-team': 'full', 'adversarial-native': 'full', 'fix-check': 'full', 'outside-voice': 'host', targeted: 'full' } as const satisfies Record<Role, Effort>;
/** Why light with runtime above 0 keeps the native adversarial pass as its own dispatch. */
export const LIGHT_ADVERSARIAL_REASON = 'backtest inconclusive (GSTA-147 D5)';
const CLASS_RANK: Record<DiffClass, number> = { docs: 0, tests: 1, code: 2, gate: 3 };
const DEPTH_RANK: Record<Depth, number> = { light: 0, standard: 1, full: 2 };

const AGENT_PROSE = [/(^|\/)SKILL\.md(\.tmpl)?$/, /(^|\/)sections\//, /^scripts\/resolvers\//, /^docs\/[^/]*-policy\.md$/, /^(crew\/)?docs\/(captain|unattended|pregate)\.md$/, /(^|\/)DRIVER\.md(\.tmpl)?$/, /(^|\/)templates\//, /(^|\/)(AGENTS|CLAUDE|ETHOS)\.md$/, /(^|\/)specialists\//, /(^|\/)checklist\.md$/, /^\.gstack\//];
/** gstack-diff-scope's TEST_PATH_RE (the test-bootstrap rule), plus fixture directories. */
const TEST_PATH = [/(^|\/)(tests?|spec|__tests__)\/|(^|\/)tests?\.py$|(^|\/)test_[^/]+\.py$|_test\.(go|py|rb|ts|js|exs|dart)$|\.(test|spec)\.[jt]sx?$|_spec\.rb$|Test\.(java|kt)$/, /(^|\/)fixtures?\//];
const DOC_PATH = /\.(md|mdx|markdown|rst|txt|adoc)$/i;
/** Release metadata a version stamp writes: never a reason for review depth on its own. */
const RELEASE_METADATA = [/^CHANGELOG\.md$/, /^VERSION$/, /^agents-digest\//];
/** The harness pins scripts/bump-harness-version.ts writes per harness file: code, though their paths repeat a test/ segment. */
const HARNESS_PINS = /^scripts\/harness-pins\//;
/** Gate paths, the review-depth machinery included: an edit to how much review runs gets the most review. */
const GATE_PATH = [
  /(^|\/)\.github\/workflows\//, SECRET_PATH, /state-root/, /(^|\/)(pregate|gate|ship-receipt|ship-policy)[^/]*\.(ts|sh|json)$/, /(^|\/)bin\/gstack-(pregate|gate|ship-receipt|verify-gate|ci-gate)$/,
  /^lib\/review-(depth|collect|scope|targeted|risk|exclude)\.ts$/, /^lib\/redact-(engine|patterns)\.ts$/, /^lib\/default-base\.ts$/, /^review\/specialists\/targeted\.md$/, /^bin\/gstack-review-plan$/, /^(crew\/)?lib\/ship-queue[^/]*\.ts$/, /^lib\/regen\.ts$/, /^\.gstack\/(generated|always-run)\.json$/, /^ship\/sections\/(review-army|adversarial)\.md\.tmpl$/, /^scripts\/resolvers\/review-army\.ts$/,
];

/** The path rules lib/review-exclude.ts keeps a matched file for: a gate path, agent prose, or a data-shaped config file. */
export const isGatePath = (p: string) => GATE_PATH.some(r => r.test(p));
export const isAgentProse = (p: string) => AGENT_PROSE.some(r => r.test(p));
export const isDataConfig = (p: string) => DATA_CONFIG.some(r => r.test(p));

/** Binary data, media and run logs (HARN-1: committed sqlite ledgers, trial logs): data by path wherever they sit, never code, consumed or not. */
export const BINARY_DATA_PATH = /\.(sqlite3?|db|duckdb|parquet|arrow|feather|avro|orc|npy|npz|h5|hdf5|pdf|mp3|mp4|mov|wav|webm|log|out)$|(^|\/)logs\/[^/.]+$/i;
/** Data files: JSON, CSV, TSV and raster images. YAML and TOML are never data here: deploy configs and API specs stay code. An SVG is data only as a drawing (svgDrawing); executable SVG stays code. */
export const DATA_PATH = /\.(json|jsonl|ndjson|csv|tsv|png|jpe?g|gif|webp|bmp|ico|avif)$/i;
/** Row data, never runtime lines whether code names it or not (harness-evals#432 counted its results rows as code); JSON counts too in a docs, results or preregistration tree. */
export const DATA_ROWS = /\.(jsonl|ndjson|csv|tsv)$/i;
/** A preregistration's own directory or file (R114): a path segment named prereg or preregistration (wiki/plans/<id>-prereg/, prereg-harbor.json, lanes/<x>/prereg2.md). */
export const PREREG_PATH = /(^|\/|[-_.])(prereg|preregistration)s?\d*([-_./]|$)/i;
/** Data-shaped files tools read by convention, with no code naming them: always code. */
const DATA_CONFIG = [
  /(^|\/)\.github\//, /(^|\/)config\//, /(^|\/)\.[^/]+$/, /(^|\/)[^/]+\.config\.[^/]+$/, HARNESS_PINS,
  /(^|\/)(package|package-lock|npm-shrinkwrap|composer|deno|jsr|tsconfig[^/]*|jsconfig[^/]*|manifest|app|vercel|netlify|firebase|renovate|turbo|nx|lerna|biome|angular|nest-cli|lint-staged|components|pyrightconfig|cdk|serverless|appsettings[^/]*)\.json$/i,
];

/**
 * The SVG elements a chart is drawn with, lowercased, under any namespace prefix: shapes, text, paint servers, clip paths,
 * filters (feImage loads a document, so it is left out), CSS, and the RDF metadata plotting libraries write. No script,
 * foreignObject, link, animation or embedded document.
 */
const SVG_ELEMENTS = new Set([
  'svg', 'g', 'defs', 'symbol', 'use', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'tspan', 'textpath', 'title', 'desc',
  'metadata', 'clippath', 'mask', 'pattern', 'marker', 'lineargradient', 'radialgradient', 'stop', 'style', 'image', 'filter',
  'feblend', 'fecolormatrix', 'fecomponenttransfer', 'fecomposite', 'feconvolvematrix', 'fediffuselighting', 'fedisplacementmap', 'fedistantlight',
  'fedropshadow', 'feflood', 'fefunca', 'fefuncb', 'fefuncg', 'fefuncr', 'fegaussianblur', 'femerge', 'femergenode', 'femorphology', 'feoffset',
  'fepointlight', 'fespecularlighting', 'fespotlight', 'fetile', 'feturbulence',
  'rdf', 'work', 'agent', 'type', 'date', 'format', 'creator', 'description', 'license',
]);
/** Markup a drawing may hold besides elements: comments, CDATA, the XML declaration, and a DOCTYPE that names no document but W3C's SVG DTD. */
const SVG_MARKUP = /^<(?:!--|!\[CDATA\[|\?xml\s|!DOCTYPE\s+svg(?:\s+PUBLIC\s+(["'])-\/\/W3C\/\/DTD SVG [\w .]+\/\/EN\1\s+(["'])https?:\/\/www\.w3\.org\/[\w.\/-]+\.dtd\2)?\s*>)/i;
/**
 * What a drawing never holds: a named entity beyond the five XML ones, a backslash (a CSS escape such as @\69mport), a CSS
 * import, a url() to another document, a CSS expression or binding.
 */
export const SVG_REFUSED = [/&(?!(?:amp|lt|gt|quot|apos);)/, /\\/, /@import/i, /url\((?!\s*#|['"]\s*#)/i, /expression\s*\(/i, /-moz-binding|\bbehavior\s*:/i];
/** A drawing's CSS, a style element's text or a style attribute's value, holds declarations only: no @ rule and no function but url(#id). */
const SVG_STYLE_OPEN = /<(?:[A-Za-z_][\w.-]*:)?style\b/gi;
const SVG_STYLE_CLOSE = /^<\/(?:[A-Za-z_][\w.-]*:)?style[ \t\n\r]*>/i;
/**
 * A style element's opening tag, read as quoted name="value" pairs separated by the ASCII whitespace XML and HTML share: any
 * other shape (a value holding < or >, an unquoted or valueless attribute, />, another space) refuses, so it cannot hide a closing tag.
 */
const SVG_STYLE_TAG = /^<(?:[A-Za-z_][\w.-]*:)?style(?:[ \t\n\r]+[\w.:-]+[ \t\n\r]*=[ \t\n\r]*(?:"[^"<>]*"|'[^'<>]*'))*[ \t\n\r]*>/i;
/** An element name, ended by ASCII whitespace, / or >: a non-ASCII character in the name (a prefix such as gé:) refuses rather than reading as its ASCII start. */
const SVG_TAG_NAME = /^<\/?(?:[A-Za-z_][\w.-]*:)?([A-Za-z_][\w.-]*)(?=[ \t\n\r/>]|$)/;
/** Every name= in the text, non-ASCII letters included so a prefix such as xé:href is read whole and refused. */
const SVG_ATTR = /(?<![\w.:\-\u0080-\uffff])([A-Za-z_\u0080-\uffff][\w.:\-\u0080-\uffff]*)\s*=\s*(?=(?:"([^"]*)"|'([^']*)'|([^\s"'<>=]+)))/g;
const SVG_CSS_REF = /url\(\s*(['"]?)#[\w.:-]*\1\s*\)/gi;
const SVG_CSS_REFUSED = /[@(]/;
/** An href or src value a drawing may hold: a same-document reference, or a raster image inline. */
const SVG_HREF = /^\s*(?:#|data:image\/(?:png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=\s]*$)/i;

/**
 * Whether an SVG's whole text is a drawing (GST-911): every element in SVG_ELEMENTS, no event handler, every href or src a
 * same-document reference or an inline raster image, CSS of declarations only, and nothing SVG_REFUSED names, read after character references are
 * decoded. Every name= in the text is read (SVG_ATTR), so a stray quote cannot hide a later attribute inside its value, and a name
 * holding a non-ASCII character refuses, like an element name (SVG_TAG_NAME); an unquoted value
 * stops at the next =, which keeps the scan linear. A style element's opening tag is read quote by quote (SVG_STYLE_TAG), and its CSS is walked with indexOf to its closing tag over the raw
 * text, so a character reference cannot fake a closing tag or a comment, and any & in it refuses (GST-940). Comments and CDATA are
 * read as CSS, so neither can hide a closing tag and an HTML-only comment end (<!--> or --!>) exposes nothing unread; any other
 * markup inside it, or a style element that never closes, refuses. Anything else, an SVG that can run code included, stays code.
 */
export function svgDrawing(text: string): boolean {
  const t = decodeCharRefs(text);
  if (SVG_REFUSED.some(r => r.test(t)) || svgActive(t)) return false;
  const cssDrawing = (css: string) => !SVG_CSS_REFUSED.test(css.replace(SVG_CSS_REF, ''));
  for (let at = 0; ;) {
    SVG_STYLE_OPEN.lastIndex = at;
    const open = SVG_STYLE_OPEN.exec(text);
    if (!open) break;
    const tag = SVG_STYLE_TAG.exec(text.slice(open.index, open.index + 4096));
    if (!tag) return false;
    let i = open.index + tag[0].length;
    let css = '';
    for (;;) {
      const lt = text.indexOf('<', i);
      if (lt === -1) return false;
      css += text.slice(i, lt);
      const [start, close] = text.startsWith('<!--', lt) ? [lt + 4, '-->'] : text.startsWith('<![CDATA[', lt) ? [lt + 9, ']]>'] : [-1, ''];
      if (start !== -1) {
        const end = text.indexOf(close, start);
        if (end === -1) return false;
        css += ' ' + text.slice(start, end) + ' ';
        i = end + 3;
      } else if (SVG_STYLE_CLOSE.test(text.slice(lt, lt + 256))) {
        at = lt + 1;
        break;
      } else return false;
    }
    if (css.includes('&') || !cssDrawing(css)) return false;
  }
  for (let at = t.indexOf('<'); at !== -1; at = t.indexOf('<', at + 1)) {
    if (SVG_MARKUP.test(t.slice(at, at + 512))) continue;
    const tag = SVG_TAG_NAME.exec(t.slice(at, at + 256));
    if (!tag || !SVG_ELEMENTS.has(tag[1]!.toLowerCase())) return false;
  }
  for (const m of t.matchAll(SVG_ATTR)) {
    if (/[^\x00-\x7f]/.test(m[1]!)) return false;
    const local = m[1]!.slice(m[1]!.lastIndexOf(':') + 1).toLowerCase();
    const value = m[2] ?? m[3] ?? m[4] ?? '';
    if (local.startsWith('on') || ((local === 'href' || local === 'src') && !SVG_HREF.test(value)) || (local === 'style' && !cssDrawing(value))) return false;
  }
  return true;
}

/** A hash of the constants and patterns that decide a depth, not of this file's bytes: a comment edit keeps it, a threshold edit changes it. */
export const DEPTH_RULES = createHash('sha256').update(JSON.stringify({
  RISK_RULES, SMALL_DIFF_LINES, RED_TEAM_LINES, LARGE_DIFF_LINES, FULL_PASS_CAP, LIGHT_FIXED, FULL_FIXED, BATCH_SCOPED, SCOPED_RANGE_LINES, ROLE_EFFORT, SVG_ELEMENTS: [...SVG_ELEMENTS],
  patterns: Object.entries({ BINARY_DATA_PATH: [BINARY_DATA_PATH], DATA_ROWS: [DATA_ROWS], PREREG_PATH: [PREREG_PATH], GATE_PATH, AGENT_PROSE, TEST_PATH, RELEASE_METADATA, DOC_PATH: [DOC_PATH], DATA_PATH: [DATA_PATH], DATA_CONFIG, SVG_MARKUP: [SVG_MARKUP], SVG_REFUSED, SVG_HREF: [SVG_HREF], SVG_STYLE_OPEN: [SVG_STYLE_OPEN], SVG_STYLE_CLOSE: [SVG_STYLE_CLOSE], SVG_STYLE_TAG: [SVG_STYLE_TAG], SVG_TAG_NAME: [SVG_TAG_NAME], SVG_ATTR: [SVG_ATTR], SVG_CSS_REF: [SVG_CSS_REF], SVG_CSS_REFUSED: [SVG_CSS_REFUSED] }).map(([k, v]) => [k, v.map(r => `/${r.source}/${r.flags}`)]),
})).digest('hex').slice(0, 16);

/**
 * One changed path's class. Markdown an agent or a gate reads (skills, sections, resolvers, policy and rule docs,
 * templates, any markdown in a skill directory) is code: it is gstack's product. `root` is the repository root
 * (skill directories probed on disk) or the top-level skill directory names read from a commit.
 */
export function classifyPath(p: string, root?: string | readonly string[]): PathClass {
  if (RELEASE_METADATA.some(r => r.test(p))) return 'docs';
  if (AGENT_PROSE.some(r => r.test(p)) || HARNESS_PINS.test(p)) return 'code';
  if (TEST_PATH.some(r => r.test(p))) return 'tests';
  if (!DOC_PATH.test(p)) return 'code';
  const top = p.includes('/') ? p.split('/')[0]! : '';
  if (!top || !root) return 'docs';
  if (typeof root === 'string') return ['SKILL.md', 'SKILL.md.tmpl'].some(f => fs.existsSync(path.join(root, top, f))) ? 'code' : 'docs';
  return root.includes(top) ? 'code' : 'docs';
}

/**
 * A code-class path the data rule may move to docs: a data extension, and not agent prose, a gate path or a config file.
 * Only classifyDiff applies the rule, and only to a candidate its collector found no consumer for (ClassInput.consumed);
 * classifyPath and every path-only caller keep data files code.
 */
export function dataCandidate(p: string, root?: string | readonly string[]): boolean {
  return DATA_PATH.test(p) && classifyPath(p, root) === 'code' && ![...AGENT_PROSE, ...GATE_PATH, TOKEN_PATH, ...DATA_CONFIG].some(r => r.test(p));
}

/** An SVG the data rule may move to docs once the collector reads its whole text as a drawing (ClassInput.drawings); never a data file another file is named through. */
export function svgCandidate(p: string, root?: string | readonly string[]): boolean {
  return SVG_PATH.test(p) && classifyPath(p, root) === 'code' && ![...AGENT_PROSE, ...GATE_PATH, TOKEN_PATH, ...DATA_CONFIG].some(r => r.test(p));
}

/** Whether a range needs the gate scan: any path that is not docs by the path-only rule. The data rule never skips it. */
export function gateScanNeeded(paths: readonly string[], root?: string | readonly string[]): boolean {
  return paths.some(p => classifyPath(p, root) !== 'docs');
}

export type DepthErrorCode = 'scope_error' | 'gate_scan_unavailable' | 'registry_unavailable' | 'registry_invalid' | 'numstat_failed' | 'binary_code_path' | 'consumer_scan_failed';
/** Why a depth failed closed to full: the input it could not read, a sanitized cause and the repair; `result` is the result code behind it when one exists. */
export interface DepthError { code: DepthErrorCode; detail: string; input: string; repair: string; result?: ResultCodeName }
export interface PathLines { path: string; lines: number; binary: boolean }
/** The base commit's `.gstack/generated.json`: outputs of entries with a command only; `error` when it could not be read or validated. */
export interface RegistryInfo { sha: string | null; outputs: readonly string[]; error?: DepthError }

export interface ClassInput {
  paths: readonly string[];
  /** gstack-diff-scope output (SCOPE_* keys). */
  scope?: Record<string, string>;
  /** Gate hunks the gate scan tagged (an RH rule: a relaxed threshold, a skipped test, a loosened check); null when the scan did not run or failed. Plain test edits are listed, never tagged, and do not count. */
  gateTagged: number | null;
  /** Paths the diff deletes or renames away. */
  deleted?: readonly string[];
  /** Paths whose whole change is a version stamp (package.json's version key): classified as docs. */
  stampOnly?: readonly string[];
  /** The repository root, or the skill directory names at the reviewed commit: markdown inside a skill directory is code. */
  root?: string | readonly string[];
  /** Changed lines per path; without it a code diff counts every line as runtime. */
  perPath?: readonly PathLines[];
  registry?: RegistryInfo;
  /** Collector failures (a diff git could not list): each fails the depth closed. */
  errors?: readonly DepthError[];
  /**
   * The data candidates (dataCandidate) a non-docs file names at the head, the merge base or in the working tree
   * (lib/review-collect.ts). A candidate not listed counts as docs; 'all' or no scan keeps every data file code.
   */
  consumed?: readonly string[] | 'all';
  /** Paths the diff creates (untracked files included): their added lines are the whole file. */
  created?: readonly string[];
  /** The SVG candidates (svgCandidate) whose whole text the collector read as a drawing (svgDrawing); any other SVG stays code. */
  drawings?: readonly string[];
  /** Docs-, data- or log-named paths the collector found executable (exec bit, a symlink or a "#!" first line): code whatever their name or directory, never judged by path alone. */
  executables?: readonly string[];
  /** Added and deleted lines per path (lib/review-collect.ts): the risk classes read them; without them no line signal applies. */
  added?: Record<string, readonly string[]>;
  removed?: Record<string, readonly string[]>;
  /** Paths the base policy's review_exclude_paths leave out of every reader's diff (lib/review-exclude.ts): classified as docs. */
  excluded?: ReadonlySet<string>;
  /** The base policy's review.risk_paths: a code path they match is risk class `policy`; data and binary files under them never are. */
  riskPaths?: readonly string[];
  /** Risk classes the lane declares for the diff (GST-1129, --declare-risk): they join the detected ones and can only raise the depth. */
  declared?: readonly RiskClass[];
}
/** risk is detected plus declared; `detected` is what the matchers found, `declared` what the lane added. */
export interface ClassResult { class: DiffClass; reasons: string[]; errors: DepthError[]; runtimeLines: number | null; risk: RiskClass[]; detected: RiskClass[]; declared: RiskClass[] }

const sanitize = (s: string) => s.replace(/[\0-\x1f]+/g, ' ').slice(0, 200);
const isOutput = (i: ClassInput, p: string) => !!i.registry?.outputs.length && matchesAny(i.registry.outputs, p);
export const unconsumedData = (i: Pick<ClassInput, 'consumed' | 'drawings' | 'root' | 'executables'>, p: string) => !i.executables?.includes(p) && Array.isArray(i.consumed) && !i.consumed.includes(p) && (dataCandidate(p, i.root) || (!!i.drawings?.includes(p) && svgCandidate(p, i.root)));
const binaryData = (i: ClassInput, p: string) => !i.executables?.includes(p) && BINARY_DATA_PATH.test(p) && classifyPath(p, i.root) === 'code' && ![...AGENT_PROSE, ...GATE_PATH, TOKEN_PATH, ...DATA_CONFIG].some(r => r.test(p));
/** A preregistration's plain data (R114): a data candidate under PREREG_PATH, docs even when code names it; its guard and risk checks still run (classifyDiff). */
const preregData = (i: ClassInput, p: string) => !i.executables?.includes(p) && PREREG_PATH.test(p) && dataCandidate(p, i.root);
/** A data file whose lines are rows, not runtime lines (DATA_ROWS): a JSON elsewhere, such as a guard's allowlist, can be config and keeps counting. */
const dataRows = (i: ClassInput, e: PathLines) => !e.binary && !i.executables?.includes(e.path) && dataCandidate(e.path, i.root) && (DATA_ROWS.test(e.path) || (/\.json$/i.test(e.path) && (RESULTS_TREE.test(e.path) || PREREG_PATH.test(e.path))));
const pathClass = (i: ClassInput, p: string): PathClass => i.executables?.includes(p) && !i.excluded?.has(p) ? 'code' : (i.excluded?.has(p) || (i.stampOnly ?? []).includes(p) || unconsumedData(i, p) || binaryData(i, p) || preregData(i, p) ? 'docs' : classifyPath(p, i.root));
/** Single authoritative predicate for docs/output paths excluded from specialist-batched diffs and disqualified from narrow recheck. */
export const isDocsOrOutputExcluded = (i: ClassInput, p: string, numbersPublishes = false): boolean =>
  !i.excluded?.has(p) && ((pathClass(i, p) === 'docs' && !(numbersPublishes && DOC_PATH.test(p))) || isOutput(i, p));
/** Paths specialist-batched excludes from its diff (or unruled docs/output edits): narrow recheck must escalate these to full. */
export const isNarrowExcludedPath = (i: ClassInput, p: string): boolean => isDocsOrOutputExcluded(i, p, false);

/** The diff's class, raised to gate by any gate signal; `errors` lists every input that fails the depth closed; `runtimeLines` counts code-class lines outside the base registry's outputs. */
export function classifyDiff(i: ClassInput): ClassResult {
  const reasons: string[] = [];
  const errors: DepthError[] = [...(i.errors ?? [])];
  let cls: DiffClass = 'docs';
  const raise = (c: DiffClass, why: string) => { if (CLASS_RANK[c] > CLASS_RANK[cls]) cls = c; reasons.push(why); };
  if (!i.paths.length) raise('docs', 'no changed paths');
  for (const p of i.paths) { const c = pathClass(i, p); if (CLASS_RANK[c] > CLASS_RANK[cls]) raise(c, `${c}: ${p}`); }
  const data = i.paths.filter(p => unconsumedData(i, p));
  if (data.length) reasons.push(`docs: ${data.length} data path(s) no code names`);
  const prereg = i.paths.filter(p => !i.excluded?.has(p) && preregData(i, p) && !unconsumedData(i, p));
  if (prereg.length) reasons.push(`docs: ${prereg.length} preregistration data path(s) (R114)`);
  const s = i.scope ?? {};
  if (s.SCOPE_ERROR) {
    raise('code', `scope error: ${s.SCOPE_ERROR}`);
    errors.push({ code: 'scope_error', detail: sanitize(s.SCOPE_ERROR), input: 'gstack-diff-scope <base>', repair: 'run gstack-diff-scope <base> by hand and fix what it reports' });
  }
  if (CLASS_RANK[cls] >= CLASS_RANK.tests || prereg.length) {
    if (i.gateTagged === null) {
      raise('gate', 'gate scan unavailable');
      errors.push({ code: 'gate_scan_unavailable', detail: 'gstack-gate-diff reported no GATE_SUMMARY', input: 'gstack-gate-diff <base>', repair: 'run gstack-gate-diff <base> and read its GATE_ERROR line, or pass the recorded scan as --gate-tagged <n>' });
    } else if (i.gateTagged > 0) raise('gate', `gate scan tagged ${i.gateTagged} hunk(s)`);
    const deletedGuarded = (i.deleted ?? []).filter(p => !i.excluded?.has(p) && classifyPath(p, i.root) !== 'docs');
    if (deletedGuarded.length) raise('gate', `deletes ${deletedGuarded.length} code or test path(s)`);
  }
  if (CLASS_RANK[cls] >= CLASS_RANK.code) {
    if (s.SCOPE_AUTH === 'true') raise('gate', 'auth paths');
    if (s.SCOPE_MIGRATIONS === 'true') raise('gate', 'migrations');
    for (const p of i.paths) if (GATE_PATH.some(r => r.test(p)) || secretPath(p, i.executables?.includes(p) ? [] : [...(i.added?.[p] ?? []), ...(i.removed?.[p] ?? [])])) { raise('gate', `gate path: ${p}`); break; }
    if (i.registry?.error) errors.push(i.registry.error);
  }
  const riskHits = CLASS_RANK[cls] >= CLASS_RANK.code || prereg.length ? matchRisk({ codePaths: i.paths.filter(p => pathClass(i, p) === 'code' || prereg.includes(p)), executables: i.executables, added: i.added, removed: i.removed, scopeAuth: s.SCOPE_AUTH === 'true', ...(i.riskPaths?.length ? { isRiskPath: (p: string) => matchesAny(i.riskPaths!, p) && !DATA_PATH.test(p) } : {}) }) : new Map<RiskClass, string>();
  const docSecret = i.paths.find(p => DOC_PATH.test(p) && (i.added?.[p] ?? []).some(l => DOC_SECRET_LINE.some(r => r.test(l))));
  if (docSecret && !riskHits.has('security')) riskHits.set('security', `docs that can print a credential: ${docSecret}`);
  const byRank = (a: RiskClass, b: RiskClass) => RISK_CLASSES.indexOf(a) - RISK_CLASSES.indexOf(b);
  const detected = [...riskHits.keys()].sort(byRank);
  const declared = [...new Set(i.declared ?? [])].sort(byRank);
  for (const d of declared) if (!riskHits.has(d)) riskHits.set(d, `declared: ${d}`);
  const risk = [...riskHits.keys()].sort(byRank);
  reasons.push(...[...riskHits.values()].map(r => `risk: ${r}`));
  if (!i.perPath) return { class: cls, reasons, errors, runtimeLines: null, risk, detected, declared };
  let runtimeLines = 0;
  for (const e of i.perPath) {
    if (pathClass(i, e.path) !== 'code' || isOutput(i, e.path) || dataRows(i, e)) continue;
    if (e.binary) errors.push({ code: 'binary_code_path', detail: 'git reports a binary change, so its lines cannot be counted', input: e.path, repair: "register it as an output of an entry with a command in the base branch's .gstack/generated.json, or accept the full review" });
    else runtimeLines += e.lines;
  }
  return { class: cls, reasons, errors, runtimeLines, risk, detected, declared };
}

/** Risk, not size (R51): any classifier error, gate class or risk class is full; everything else is light. A floor only raises; a fixed blocker or a CRITICAL raises light to standard for the next step (planReview). */
export function depthFor(o: { cls: DiffClass; runtimeLines: number; errors: readonly DepthError[]; risk?: readonly RiskClass[]; floor?: Depth }): Depth {
  const d: Depth = o.errors.length || o.cls === 'gate' || o.risk?.length ? 'full' : 'light';
  return o.floor && DEPTH_RANK[o.floor] > DEPTH_RANK[d] ? o.floor : d;
}

export interface DepthResult { depth: Depth; class: DiffClass; runtimeLines: number; reasons: string[]; errors: DepthError[]; codes: ResultCodeName[]; rules: string; risk: RiskClass[]; detected: RiskClass[]; declared: RiskClass[] }

function decideDepth(c: ClassResult, runtimeLines: number, floor?: Depth): DepthResult {
  const unfloored = depthFor({ cls: c.class, runtimeLines, errors: c.errors, risk: c.risk });
  const reasons = [...c.errors.map(e => `error:${e.code}`), ...(c.class === 'gate' ? ['gate-class'] : []), ...c.risk.map(r => `risk:${r}`), `runtime=${runtimeLines}`];
  if (floor && DEPTH_RANK[floor] > DEPTH_RANK[unfloored]) reasons.push(`floor:${floor}`);
  const codes = [...new Set(c.errors.flatMap(e => (e.result ? [e.result] : [])))];
  return { depth: depthFor({ cls: c.class, runtimeLines, errors: c.errors, risk: c.risk, floor }), class: c.class, runtimeLines, reasons, errors: c.errors, codes, rules: DEPTH_RULES, risk: c.risk, detected: c.detected, declared: c.declared };
}

/** The depth of a collected range (lib/review-collect.ts) plus a recorded gate-scan result: what the queue recomputes at a head. */
export function depthOfCommitInput(input: ClassInput & { floor?: Depth }): DepthResult {
  const c = classifyDiff(input);
  return decideDepth(c, c.runtimeLines ?? 0, input.floor);
}

// ---------------------------------------------------------------------------
// numeric claims: the outside voice's trigger on docs and tests diffs
// ---------------------------------------------------------------------------
const CLAIM = new RegExp([
  String.raw`(?<!\d)\d+(?:\.\d+)?\s?%`, String.raw`[$€£]\s?\d`, String.raw`\b\d+(?:\.\d+)?\s?x\b`,
  String.raw`\b\d+(?:\.\d+)?\s?(?:ms|s|seconds?|minutes?|hours?|tokens?|credits?|[kKmM]tok)\b`,
  String.raw`(?<![\d.])\d+\.\d+(?![\d.])`,
  String.raw`[=≈<>≤≥]\s*-?\d`, String.raw`\b\d+\s*/\s*\d+\b`, String.raw`\b\d+(?:\.\d+)?e-?\d+\b`,
  String.raw`\b(?:p|n|median|mean|average|rate|score|accuracy|recall|precision|speedup|faster|slower|cheaper|cost|hits?|misses)\b[^\n]{0,40}\d`,
].join('|'), 'i');
/** Not claims: dates, versions, issue numbers, step numbers. Stripped before the scan. */
const NOT_CLAIM = /\b\d{4}-\d{2}-\d{2}\b|\bv?\d+(?:\.\d+){2,}\b|#\d+\b|\b(?:step|phase|pass|rule|item|round)\s+\d+(?:\.\d+)?\b/gi;
/** One contiguous `-` / `+` change block within a unified diff hunk (lib/review-collect.ts). */
export interface DiffBlock { readonly added: readonly string[]; readonly removed: readonly string[] }
export interface NumbersResult { publishes: boolean; claims: number; fingerprint: string }

/** Where a number is published: prose and data files. Code and test source are not publications. */
const PUBLISHED = /\.(md|mdx|markdown|rst|txt|adoc|json|csv|tsv)$/i;

type LexTok = { kind: 'num' | 'op' | 'word' | 'punct' | 'paren'; text: string; start: number; end: number };
/** Non-greedy keyword-window clone of CLAIM for cross-sentence span discovery without greedy bridging past a claim sentence's own digit. */
const CLAIM_G = new RegExp(CLAIM.source.replace(String.raw`[^\n]{0,40}\d`, String.raw`[^\n]{0,40}?\d`), 'gi');
const CLAUSE_CURRENCY_RE = /(?:[€£¥₩₹¢]|\$(?![A-Za-z_{]))/;
/** Extra numeric-claim shapes caught inside backticked code spans on claim-bearing blocks (unquoted prose digits always count as claims). */
const EXTENDED_CLAIM_RE = new RegExp([
  String.raw`(?<![\d.,_])\d+(?:[,_]\d+)*(?:\.\d+)?\s?[*_]?(?:[KMGTPE]i?B|bytes?|bits?|[kMGT]?bps|[kMGT]?Hz|fps|ns|µs|μs|secs?|mins?|hrs?|days?|weeks?|months?|years?|px|dp|pt|rem|vh|vw|deg|rpm|ops|qps|rps|tps)\b`,
  String.raw`\b(?:USD|EUR|GBP|CAD|AUD|JPY|CHF|CNY|INR|KRW|BRL|MXN|BTC|ETH|USDC|USDT)\s?[*_]?(?:\d|\.\d)`,
  String.raw`(?<![\d.,_])\d+(?:[.,_]\d+)*\s?[*_]?(?:USD|EUR|GBP|CAD|AUD|JPY|CHF|CNY|INR|KRW|BRL|MXN|BTC|ETH|USDC|USDT|dollars?|euros?|pounds?|cents?|yen|rupees?|yuan|francs?)\b`,
  String.raw`(?<![\d.,_])\d+(?:\.\d+)?(?:(?:\*\*|\^)[+\-\u2212]?\d+|e[+\-]?\d+\b|:\d+\b|°)`,
  String.raw`(?:!==|===|!=|==|~=|≠|≡|≢|≪|≫|≮|≯|±)\s?[*_]?[+\-\u2212]?(?:\d|\.\d)`,
  String.raw`(?<=^|[\s([{:;,=≈<>≤≥+\-\u2212$€£¥₩₹¢])\.\d+`,
  String.raw`(?<=^|[\s([{:;,])[+\-\u2212](?:\d|\.\d)`,
  String.raw`(?<![\d.,_])\d+(?:[.,_]\d+)*\s?[*_]?(?:hundred|thousand|million|billion|trillion)\b`,
  String.raw`(?<![\d.,_])\d+(?:\.\d+)?[kKmMbBtT]\b`,
  String.raw`(?<![\d.,_])\d+(?:[.,_]\d+)*\s?(?:\/|per\s)\s?[*_]?[A-Za-z]`,
  String.raw`(?<![\d.,_])\d{1,3}(?:,\d{3})+\b`,
  String.raw`(?<![\d.,_])\d+(?:_\d+)+\b`,
  String.raw`\b(?:under|over|below|above|within|exceeds?|at\s+least|at\s+most|up\s+to|more\s+than|less\s+than|fewer\s+than|greater\s+than|higher\s+than|lower\s+than|better\s+than|worse\s+than|faster\s+than|slower\s+than|equal\s+to|min|minimum|max|maximum)(?:\s?:\s?|\s)[*_]?(?:\d|\.\d)`,
].join('|'), 'i');
const EXTENDED_CLAIM_CS_RE = /(?<![\d.,_])\d+(?:[,_]\d+)*(?:\.\d+)?\s?[*_]?(?:dB|mW|kW|mV|mA|us)\b/;
const PURE_NUMERIC_SPAN_RE = /^[+\-\u2212]?(?:\d[\d.,_]*|\.\d+)$/;
const PREFIX_ABBREV = new Set(['approx', 'min', 'max', 'avg', 'est', 'e.g', 'i.e', 'vs', 'ca']);
const MULTI_OP = ['===', '!==', '<=', '>=', '!=', '==', '~='];
const STOP_OP = new Set(['=', '≈', '~', '<', '>', '≤', '≥', '≠', '≡', '≢', '≪', '≫', '≮', '≯', '±', '×', '÷']);
const SINGLE_OP = new Set([...STOP_OP, '*', '^', '+', '-', '\u2212', '/', '$', '€', '£', '¥', '₩', '₹', '¢', '%', '!']);
const HARD_PUNCT = new Set(['[', ']', '{', '}', '"', '\u201c', '\u201d', '\u2018', '|', ';', '?', '—', '–']);
const isLetter = (c: string | undefined) => !!c && ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'));
const isWordChar = (c: string | undefined) => !!c && (isLetter(c) || (c >= '0' && c <= '9') || c === '_');
const TRAIL_PUNCT = new Set(['.', ',', ':', ';', '!', '?']);
const CLOSING_WRAP = new Set([']', '"', '\u201d', "'", '\u2019']);
const CURRENCY_SYM = new Set(['$', '€', '£', '¥', '₩', '₹', '¢']);
const SIGN_CHAR = new Set(['+', '-', '\u2212']);
const RIGHT_UNIT_OPS = new Set(['%', '$', '€', '£', '¥', '₩', '₹', '¢', '°']);
const SCALE_WORDS = new Set(['hundred', 'thousand', 'million', 'billion', 'trillion', 'k', 'm', 'b', 't', 'x']);
const PERIOD_WORDS = new Set(['second', 'seconds', 'sec', 'secs', 'minute', 'minutes', 'min', 'mins', 'hour', 'hours', 'hr', 'hrs', 'day', 'days', 'week', 'weeks', 'month', 'months', 'year', 'years', 'yr', 'yrs', 'call', 'calls', 'run', 'runs', 'request', 'requests', 'req', 'op', 'ops', 'query', 'queries', 'token', 'tokens', 'user', 'users', 'seat', 'seats']);
const NEUTRAL_AFTER_PCT_X = new Set(['of', 'on', 'in', 'at', 'to', 'for', 'with', 'by', 'from', 'across', 'when', 'while', 'that', 'which', 'and', 'or', 'the', 'a', 'an', 'is', 'are', 'was', 'were']);
const LEFT_BOUND_WORDS = new Set(['under', 'over', 'below', 'above', 'least', 'most', 'within', 'exceed', 'exceeds', 'min', 'minimum', 'max', 'maximum', 'not', 'no', 'never', 'only', 'without', 'approx', 'approximately', 'about', 'nearly', 'around', 'exactly', 'roughly', 'plus', 'minus', 'per', 'up', 'down', 'usd', 'eur', 'gbp', 'cad', 'aud', 'jpy', 'chf', 'btc', 'eth', 'usdc', 'usdt']);
const LEFT_TWO_WORD_SECOND = new Set(['to', 'at', 'than', 'of']);
const LEFT_TWO_WORD_FIRST = new Set(['up', 'down', 'starting', 'at', 'more', 'less', 'fewer', 'greater', 'higher', 'lower', 'better', 'worse', 'faster', 'slower', 'out', 'close', 'equal', 'prior']);
const SEGMENT_STOPWORDS = new Set(['the', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'for', 'with', 'by', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'as', 'that', 'which', 'it', 'its', 'this', 'these', 'those', 'from', 'into', 'during', 'while', 'once', 'when']);
const CLAIM_KEYWORDS = new Set([
  'p', 'n', 'median', 'mean', 'average', 'avg', 'total', 'sum', 'min', 'minimum', 'max', 'maximum',
  'rate', 'score', 'accuracy', 'error', 'errors', 'precision', 'recall', 'speedup', 'slowdown', 'regression',
  'improvement', 'overhead', 'gain', 'loss', 'increase', 'increases', 'increased', 'increasing', 'decrease', 'decreases', 'decreased', 'decreasing',
  'improved', 'improves', 'improving', 'regressed', 'regresses', 'regressing', 'degraded', 'degrades', 'degradation',
  'reduction', 'reduced', 'reduces', 'reducing', 'drop', 'dropped', 'drops', 'dropping', 'rose', 'rises', 'rising', 'grew', 'grows', 'growing', 'shrank', 'shrinks', 'shrinking',
  'faster', 'fastest', 'slower', 'slowest', 'cheaper', 'cheapest', 'pricier', 'expensive', 'higher', 'highest', 'lower', 'lowest',
  'more', 'less', 'fewer', 'greater', 'smaller', 'smallest', 'larger', 'largest', 'best', 'worst', 'better', 'worse',
  'up', 'down', 'starting', 'under', 'over', 'below', 'above', 'least', 'most', 'within', 'exceed', 'exceeds',
  'pass', 'passes', 'passed', 'passing', 'fail', 'fails', 'failed', 'failing', 'failure', 'failures', 'success', 'succeed', 'succeeds', 'succeeded',
  'true', 'false', 'positive', 'negative', 'cost', 'hit', 'hits', 'misses',
  'not', 'no', 'never', 'always', 'only', 'without', 'none', 'neither', 'nor',
  'cannot', "can't", "doesn't", "don't", "didn't", "isn't", "aren't", "wasn't", "weren't", "won't", "wouldn't", "shouldn't", "couldn't", "hasn't", "haven't", "hadn't",
]);
const isDigit = (c: string | undefined) => !!c && c >= '0' && c <= '9';
const startsNumAfterPrefix = (s: string, idx: number, allowCurrency: boolean): boolean => {
  const c = s[idx];
  if (isDigit(c)) return true;
  if (c === '.' && isDigit(s[idx + 1])) return true;
  if (allowCurrency && c && CURRENCY_SYM.has(c)) return startsNumAfterPrefix(s, idx + 1, false);
  if (!allowCurrency && c && SIGN_CHAR.has(c)) return isDigit(s[idx + 1]) || (s[idx + 1] === '.' && isDigit(s[idx + 2]));
  return false;
};
const matchMultiOp = (s: string, i: number) => MULTI_OP.find(op => s.startsWith(op, i));
const trimWordEmphasis = (w: string): string => {
  let a = 0, b = w.length;
  while (a < b && (w[a] === '*' || w[a] === '_')) a += 1;
  while (b > a && (w[b - 1] === '*' || w[b - 1] === '_')) b -= 1;
  return w.slice(a, b);
};

/**
 * Strict O(N) inline-formatting normalizer that tracks matched CommonMark backtick code spans (excluding bare numbers
 * like `10` so only multi-word non-claim UI literals can stay non-claim), prevents gluing adjacent word/digit tokens,
 * and preserves numeric exponentiation such as 2**10 and 2**-3.
 */
function normalizeClaimLine(s: string): { norm: string; inCode: Uint8Array } {
  const runs: Array<{ pos: number; len: number }> = [];
  const byLen = new Map<number, number[]>();
  for (let i = 0; i < s.length; ) {
    if (s[i] !== '`') { i += 1; continue; }
    let j = i;
    while (j < s.length && s[j] === '`') j += 1;
    const len = j - i;
    const idx = runs.length;
    runs.push({ pos: i, len });
    const list = byLen.get(len);
    if (list) list.push(idx); else byLen.set(len, [idx]);
    i = j;
  }
  const cursors = new Map<number, number>();
  const chars: string[] = [];
  const flags: number[] = [];
  const pushText = (text: string, codeFlag: number) => {
    for (let k = 0; k < text.length; k++) { chars.push(text[k]!); flags.push(codeFlag); }
  };
  const emitProse = (start: number, end: number) => {
    for (let i = start; i < end; ) {
      if (s[i] === '_' && i + 1 < end && s[i + 1] === '_') {
        if (isWordChar(chars[chars.length - 1]) && isWordChar(s[i + 2])) { chars.push(' '); flags.push(0); }
        i += 2;
        continue;
      }
      if (s[i] === '*' && i + 1 < end && s[i + 1] === '*') {
        const prevDigit = i > start && isDigit(s[i - 1]);
        const nextIdx = i + 2;
        const nextDigit = nextIdx < end && (isDigit(s[nextIdx]) || (SIGN_CHAR.has(s[nextIdx]!) && nextIdx + 1 < end && isDigit(s[nextIdx + 1])));
        if (!(prevDigit && nextDigit)) {
          if (isWordChar(chars[chars.length - 1]) && isWordChar(s[nextIdx])) { chars.push(' '); flags.push(0); }
          i += 2;
          continue;
        }
      }
      chars.push(s[i]!);
      flags.push(0);
      i += 1;
    }
  };
  let pos = 0;
  for (let r = 0; r < runs.length; ) {
    const run = runs[r]!;
    emitProse(pos, run.pos);
    const list = byLen.get(run.len)!;
    let cur = cursors.get(run.len) ?? 0;
    while (cur < list.length && list[cur]! <= r) cur += 1;
    cursors.set(run.len, cur);
    if (cur < list.length) {
      const closeIdx = list[cur]!;
      const closeRun = runs[closeIdx]!;
      const inner = s.slice(run.pos + run.len, closeRun.pos);
      const codeFlag = PURE_NUMERIC_SPAN_RE.test(inner.trim()) ? 0 : 1;
      if (inner.length > 0 && isWordChar(chars[chars.length - 1]) && isWordChar(inner[0])) { chars.push(' '); flags.push(0); }
      pushText(inner, codeFlag);
      const afterPos = closeRun.pos + closeRun.len;
      if (inner.length > 0 && isWordChar(chars[chars.length - 1]) && isWordChar(s[afterPos])) { chars.push(' '); flags.push(0); }
      pos = afterPos;
      r = closeIdx + 1;
    } else {
      // Unmatched backticks stay non-code prose (fail closed).
      pos = run.pos + run.len;
      r += 1;
    }
  }
  emitProse(pos, s.length);
  return { norm: chars.join(''), inCode: Uint8Array.from(flags) };
}

/** Strict O(N) linear-time lexer for numeric-claim spans: never splits numeric atoms and never uses backtracking regexes. */
function lexClaimLine(s: string): LexTok[] {
  const out: LexTok[] = [];
  for (let i = 0; i < s.length; ) {
    const ch = s[i]!;
    if (ch <= ' ' && /\s/.test(ch)) { i += 1; continue; }
    if (ch > ' ' && /\s/.test(ch)) { i += 1; continue; }
    const mop = matchMultiOp(s, i);
    if (mop) { out.push({ kind: 'op', text: mop, start: i, end: i + mop.length }); i += mop.length; continue; }
    if (ch === '(' || ch === ')') { out.push({ kind: 'paren', text: ch, start: i, end: i + 1 }); i += 1; continue; }
    if (ch === '!') { out.push({ kind: s[i + 1] === '(' ? 'op' : 'punct', text: '!', start: i, end: i + 1 }); i += 1; continue; }
    if (HARD_PUNCT.has(ch) || ch === ',' || ch === ':' || ch === "'" || ch === '\u2019') { out.push({ kind: 'punct', text: ch, start: i, end: i + 1 }); i += 1; continue; }
    if (ch === '.' && !isDigit(s[i + 1])) { out.push({ kind: 'punct', text: '.', start: i, end: i + 1 }); i += 1; continue; }
    if (ch === '*' && (i === 0 || !isDigit(s[i - 1]))) {
      let k = i;
      while (k < s.length && s[k] === '*') k += 1;
      if (k < s.length && (isLetter(s[k]) || CURRENCY_SYM.has(s[k]!))) { i = k; continue; }
    }
    if (SINGLE_OP.has(ch)) {
      const startsAtom = (SIGN_CHAR.has(ch) && startsNumAfterPrefix(s, i + 1, true))
        || (CURRENCY_SYM.has(ch) && startsNumAfterPrefix(s, i + 1, false));
      if (!startsAtom) { out.push({ kind: 'op', text: ch, start: i, end: i + 1 }); i += 1; continue; }
    }
    let j = i;
    while (j < s.length) {
      const c = s[j]!;
      if (/\s/.test(c) || c === '(' || c === ')' || c === '!' || HARD_PUNCT.has(c) || STOP_OP.has(c) || matchMultiOp(s, j)) break;
      if ((c === ',' || c === ':') && !(j > i && isDigit(s[j - 1]) && isDigit(s[j + 1]))) break;
      if ((c === "'" || c === '\u2019') && !(j > i && isLetter(s[j - 1]) && isLetter(s[j + 1]))) break;
      j += 1;
    }
    let end = j;
    while (end > i && TRAIL_PUNCT.has(s[end - 1]!)) end -= 1;
    const core = s.slice(i, end);
    const trail = s.slice(end, j);
    if (core) {
      if (/\d/.test(core)) {
        out.push({ kind: 'num', text: core, start: i, end });
      } else if ([...core].every(c => SINGLE_OP.has(c))) {
        out.push({ kind: 'op', text: core, start: i, end });
      } else {
        const w = trimWordEmphasis(core);
        if (w) out.push({ kind: 'word', text: w, start: i, end });
      }
    }
    if (trail) out.push({ kind: 'punct', text: trail, start: end, end: j });
    i = j;
  }
  return out;
}

function pushKeywordHits(word: string, out: string[]) {
  const lw = word.toLowerCase().replaceAll('\u2019', "'");
  if (CLAIM_KEYWORDS.has(lw)) { out.push(`kw:${lw}`); return; }
  if (lw.includes('-')) {
    for (const part of lw.split('-')) if (CLAIM_KEYWORDS.has(part)) out.push(`kw:${part}`);
  }
}

/** Ordered claim signature for one claim-bearing sentence/clause: captures every numeric span (left op/bound/prefix, right unit/scale/period), interior breaks, and polarity/statistic keywords. */
function extractClaimSignature(toks: readonly LexTok[], fallbackText?: string): string[] {
  const out: string[] = [];
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k]!;
    if (t.kind === 'word') { pushKeywordHits(t.text, out); continue; }
    if (t.kind === 'punct' && k < toks.length - 1 && /^[.;!?]+$/.test(t.text)) { out.push('sep:.'); continue; }
    if (t.kind !== 'num') continue;
    const parts: string[] = [];
    let l = k;
    while (l > 0) {
      const prev = toks[l - 1]!;
      if (prev.kind === 'op') { l -= 1; continue; }
      if (prev.kind === 'paren' && prev.text === '(' && l >= 2 && toks[l - 2]!.kind === 'op') { l -= 2; continue; }
      break;
    }
    if (l < k) {
      if (l > 0 && toks[l - 1]!.kind === 'word') {
        if (l >= 2 && toks[l - 2]!.kind === 'paren' && toks[l - 2]!.text === '(' && l >= 3 && toks[l - 3]!.kind === 'op') parts.push(toks[l - 3]!.text, '(');
        parts.push(toks[l - 1]!.text);
      }
      for (let m = l; m < k; m++) parts.push(toks[m]!.text);
    } else if (k > 0 && toks[k - 1]!.kind === 'word') {
      const w1 = toks[k - 1]!.text.toLowerCase();
      if (k >= 2 && toks[k - 2]!.kind === 'word' && LEFT_TWO_WORD_SECOND.has(w1) && LEFT_TWO_WORD_FIRST.has(toks[k - 2]!.text.toLowerCase())) {
        parts.push(toks[k - 2]!.text.toLowerCase(), w1);
      } else if (LEFT_BOUND_WORDS.has(w1)) {
        parts.push(w1);
      }
    }
    parts.push(t.text);
    let r = k + 1;
    let hasPctOrX = /[%x]$/i.test(t.text);
    if (r < toks.length && toks[r]!.kind === 'op' && RIGHT_UNIT_OPS.has(toks[r]!.text)) {
      if (toks[r]!.text === '%') hasPctOrX = true;
      parts.push(toks[r]!.text);
      r += 1;
    }
    if (r < toks.length && toks[r]!.kind === 'word') {
      const rw = toks[r]!.text.toLowerCase();
      const isRateIntro = rw === 'per' || ((rw === 'a' || rw === 'an') && r + 1 < toks.length && toks[r + 1]!.kind === 'word' && PERIOD_WORDS.has(toks[r + 1]!.text.toLowerCase()));
      if (!isRateIntro && (!hasPctOrX || !NEUTRAL_AFTER_PCT_X.has(rw))) {
        parts.push(toks[r]!.text);
        r += 1;
        if (SCALE_WORDS.has(rw) && r < toks.length && (toks[r]!.kind === 'word' || (toks[r]!.kind === 'op' && RIGHT_UNIT_OPS.has(toks[r]!.text)))) {
          parts.push(toks[r]!.text);
          r += 1;
        }
      }
    }
    let rRate = r;
    while (rRate < toks.length && toks[rRate]!.kind === 'paren' && toks[rRate]!.text === ')') rRate += 1;
    if (rRate + 1 < toks.length && toks[rRate]!.kind === 'op' && toks[rRate]!.text === '/' && toks[rRate + 1]!.kind === 'word') {
      parts.push('/', toks[rRate + 1]!.text);
    } else if (rRate + 1 < toks.length && toks[rRate]!.kind === 'word' && toks[rRate]!.text.toLowerCase() === 'per' && toks[rRate + 1]!.kind === 'word') {
      parts.push('per', toks[rRate + 1]!.text);
    } else if (rRate + 1 < toks.length && toks[rRate]!.kind === 'word' && (toks[rRate]!.text.toLowerCase() === 'a' || toks[rRate]!.text.toLowerCase() === 'an') && toks[rRate + 1]!.kind === 'word' && PERIOD_WORDS.has(toks[rRate + 1]!.text.toLowerCase())) {
      parts.push(toks[rRate]!.text.toLowerCase(), toks[rRate + 1]!.text);
    }
    out.push(`num:${parts.join(' ')}`);
  }
  if (!out.length && fallbackText !== undefined) out.push(`line:${fallbackText.trim()}`);
  return out;
}

interface ClauseSpan { tokStart: number; tokEnd: number; start: number; end: number }
interface ClaimClause { sig: string[]; segs: Set<string>[] }
interface LineAnalysis { claimClauses: ClaimClause[]; allWords: Set<string> }

function isSentenceBreakTok(toks: readonly LexTok[], i: number): boolean {
  const t = toks[i]!;
  if (t.kind !== 'punct' || !/^[.!?]+$/.test(t.text)) return false;
  if (t.text.length >= 2 && /^\.+$/.test(t.text)) return false;
  if (t.text === '.' && i > 0 && toks[i - 1]!.kind === 'word' && PREFIX_ABBREV.has(toks[i - 1]!.text.toLowerCase())) return false;
  return true;
}

/** O(N) sentence splitter over lexed prose tokens; keeps semicolons and parentheticals inside the same sentence while ignoring unmatched closing `)` list markers. */
function splitClauses(toks: readonly LexTok[]): ClauseSpan[] {
  const clauses: ClauseSpan[] = [];
  let depth = 0;
  let tokStart = 0;
  const flush = (endExclusive: number) => {
    if (endExclusive > tokStart) {
      clauses.push({ tokStart, tokEnd: endExclusive, start: toks[tokStart]!.start, end: toks[endExclusive - 1]!.end });
    }
  };
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.kind === 'paren') {
      if (t.text === '(') depth += 1;
      else if (depth > 0) depth -= 1;
    }
    if (depth === 0 && isSentenceBreakTok(toks, i)) {
      flush(i);
      let next = i + 1;
      let prevEnd = t.end;
      while (next < toks.length) {
        const nt = toks[next]!;
        if (nt.start === prevEnd && ((nt.kind === 'punct' && CLOSING_WRAP.has(nt.text)) || (nt.kind === 'paren' && nt.text === ')'))) {
          prevEnd = nt.end;
          next += 1;
        } else break;
      }
      tokStart = next;
      i = next - 1;
    }
  }
  flush(toks.length);
  return clauses;
}

/** A sentence counts as claim-bearing whenever it has any unquoted prose digit (after NOT_CLAIM stripping) or any backticked numeric/currency claim. */
function clauseHasClaim(norm: string, inCode: Uint8Array, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    if (inCode[i] === 0 && isDigit(norm[i])) return true;
  }
  const text = norm.slice(start, end);
  return CLAIM.test(text)
    || (CLAUSE_CURRENCY_RE.test(text) && /\d/.test(text))
    || EXTENDED_CLAIM_RE.test(text)
    || EXTENDED_CLAIM_CS_RE.test(text);
}

function contentWordKey(t: LexTok): string | null {
  if (t.kind !== 'word' || t.text === 'a') return null;
  const lw = t.text.toLowerCase();
  if (SEGMENT_STOPWORDS.has(lw)) return null;
  return t.text.length === 1 ? t.text : lw;
}

function segmentContentWords(toks: readonly LexTok[]): Set<string>[] {
  const segs: Set<string>[] = [new Set()];
  for (const t of toks) {
    if (t.kind === 'num') { segs.push(new Set()); continue; }
    const key = contentWordKey(t);
    if (key) segs[segs.length - 1]!.add(key);
  }
  return segs;
}

/** Analyze one line into ordered claim-bearing sentences (or the whole line for data files and Markdown tables) plus all content words for swap/reattribution detection. */
function analyzeClaimLine(line: string, isProsePath: boolean): LineAnalysis {
  const stripped = line.replace(NOT_CLAIM, ' ');
  const { norm, inCode } = normalizeClaimLine(stripped);
  const toks = lexClaimLine(norm);
  const allWords = new Set<string>();
  for (const t of toks) {
    const key = contentWordKey(t);
    if (key) allWords.add(key);
  }
  const splitSentences = isProsePath && !/[|\t]/.test(line);
  const rawClauses: ClauseSpan[] = splitSentences
    ? splitClauses(toks)
    : (toks.length ? [{ tokStart: 0, tokEnd: toks.length, start: toks[0]!.start, end: toks[toks.length - 1]!.end }] : []);
  const rawRanges: Array<[number, number]> = [];
  for (let i = 0; i < rawClauses.length; i++) {
    const c = rawClauses[i]!;
    if (clauseHasClaim(norm, inCode, c.start, c.end)) rawRanges.push([i, i]);
  }
  if (splitSentences && rawClauses.length > 1 && rawRanges.length < rawClauses.length && CLAIM.test(norm)) {
    let ci = 0;
    for (const m of norm.matchAll(CLAIM_G)) {
      const mStart = m.index!;
      const mEnd = mStart + m[0]!.length;
      while (ci < rawClauses.length && rawClauses[ci]!.end <= mStart) ci += 1;
      if (ci >= rawClauses.length) break;
      if (rawClauses[ci]!.start >= mEnd) continue;
      const first = ci;
      let last = ci;
      while (last + 1 < rawClauses.length && rawClauses[last + 1]!.start < mEnd) last += 1;
      rawRanges.push([first, last]);
    }
  }
  rawRanges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const claimRanges: Array<[number, number]> = [];
  for (const [first, last] of rawRanges) {
    if (claimRanges.length && first <= claimRanges[claimRanges.length - 1]![1]) {
      claimRanges[claimRanges.length - 1]![1] = Math.max(claimRanges[claimRanges.length - 1]![1], last);
    } else {
      claimRanges.push([first, last]);
    }
  }
  const claimClauses: ClaimClause[] = [];
  for (const [first, last] of claimRanges) {
    const sliceToks = toks.slice(rawClauses[first]!.tokStart, rawClauses[last]!.tokEnd);
    const clauseText = norm.slice(rawClauses[first]!.start, rawClauses[last]!.end);
    claimClauses.push({ sig: extractClaimSignature(sliceToks, clauseText), segs: segmentContentWords(sliceToks) });
  }
  if (!claimClauses.length && CLAIM.test(stripped)) {
    claimClauses.push({ sig: extractClaimSignature(toks, stripped), segs: segmentContentWords(toks) });
  }
  return { claimClauses, allWords };
}

function hasCrossSegmentWordSwap(remClauses: readonly ClaimClause[], addClauses: readonly ClaimClause[], remAllWords: ReadonlySet<string>): boolean {
  if (remClauses.length !== addClauses.length) return true;
  for (let c = 0; c < addClauses.length; c++) {
    const remSegs = remClauses[c]!.segs;
    const addSegs = addClauses[c]!.segs;
    if (remSegs.length !== addSegs.length) return true;
    for (let j = 0; j < addSegs.length; j++) {
      for (const w of addSegs[j]!) if (!remSegs[j]!.has(w) && remAllWords.has(w)) return true;
    }
  }
  return false;
}

const sameSeq = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((v, i) => v === b[i]);
function lineAnalysesUnchanged(rem: LineAnalysis, add: LineAnalysis): boolean {
  if (rem.claimClauses.length !== add.claimClauses.length) return false;
  for (let c = 0; c < add.claimClauses.length; c++) {
    if (!sameSeq(add.claimClauses[c]!.sig, rem.claimClauses[c]!.sig)) return false;
  }
  if (add.claimClauses.length > 0 && hasCrossSegmentWordSwap(rem.claimClauses, add.claimClauses, rem.allWords)) return false;
  return true;
}

function linePairUnchanged(remLine: string, addLine: string, isProsePath: boolean): boolean {
  return lineAnalysesUnchanged(analyzeClaimLine(remLine, isProsePath), analyzeClaimLine(addLine, isProsePath));
}

const isSingleProseParagraph = (lines: readonly string[]): boolean => {
  if (!lines.length) return false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (!/\S/.test(l) || /[|\t]/.test(l)) return false;
    if (/^\s*(?:#|>|```|~~~)/.test(l)) return false;
    if (i > 0 && /^\s*(?:(?:[-*+]|\d+[.)])\s|[*_`A-Za-z0-9][^:]{0,40}:\s|[*_`A-Za-z0-9][^—–]{0,40}\s[—–]\s)/.test(l)) return false;
    if (i < lines.length - 1 && /[.!?]["'`\])]*\s*$/.test(l)) return false;
  }
  return true;
};

function blockClaimsUnchanged(block: DiffBlock, isProsePath: boolean): boolean {
  if (!block.removed.length) return false;
  if (block.removed.length <= block.added.length) {
    const remAnalyses = block.removed.map(l => analyzeClaimLine(l, isProsePath));
    const addAnalyses = block.added.slice(0, block.removed.length).map(l => analyzeClaimLine(l, isProsePath));
    const aligned = remAnalyses.every((rem, i) => lineAnalysesUnchanged(rem, addAnalyses[i]!))
      && block.added.slice(block.removed.length).every(extra => !CLAIM.test(extra.replace(NOT_CLAIM, ' ')) && analyzeClaimLine(extra, isProsePath).claimClauses.length === 0);
    if (aligned) {
      if (block.removed.length > 1) {
        const remBlockWords = new Set<string>();
        for (const r of remAnalyses) for (const w of r.allWords) remBlockWords.add(w);
        for (let i = 0; i < remAnalyses.length; i++) {
          if (addAnalyses[i]!.claimClauses.length > 0 && hasCrossSegmentWordSwap(remAnalyses[i]!.claimClauses, addAnalyses[i]!.claimClauses, remBlockWords)) return false;
        }
      }
      return true;
    }
  }
  if (isProsePath && isSingleProseParagraph(block.removed) && isSingleProseParagraph(block.added)) {
    return linePairUnchanged(block.removed.join(' '), block.added.join(' '), true);
  }
  return false;
}

function blocksMatch(addedLines: readonly string[], fileBlocks: readonly DiffBlock[] | undefined): fileBlocks is readonly DiffBlock[] {
  if (!fileBlocks) return false;
  let idx = 0;
  for (const b of fileBlocks) {
    for (const l of b.added) {
      if (idx >= addedLines.length || addedLines[idx] !== l) return false;
      idx += 1;
    }
  }
  return idx === addedLines.length;
}

/**
 * Added lines (path → lines) → whether the diff publishes numeric claims in prose or data files, and a fingerprint of
 * those claims and their files. When per-hunk change `blocks` are supplied, each block's added lines stay plain only
 * when every claim-bearing sentence/clause's ordered signature (numeric spans with operators, bounds, units, scale/rate,
 * and polarity/statistic keywords) matches the block's removed lines in exact order without same-sentence or cross-clause
 * subject swaps — line-by-line or across a single reflowed prose paragraph — while unrelated non-claim prose sentences on
 * the same line do not invalidate an untouched claim sentence. New, modified, duplicated, swapped, reattributed, or
 * cross-hunk-moved claims, as well as missing or mismatched `blocks`, fail closed.
 */
export function scanNumbers(added: Record<string, readonly string[]>, blocks?: Record<string, readonly DiffBlock[]>): NumbersResult {
  const hits: string[] = [];
  const paths = blocks
    ? [...new Set([...Object.keys(added), ...Object.keys(blocks)])].filter(f => PUBLISHED.test(f)).sort()
    : Object.keys(added).filter(f => PUBLISHED.test(f)).sort();
  for (const p of paths) {
    const addedLines = added[p] ?? [];
    const fileBlocks = blocks?.[p];
    if (!blocksMatch(addedLines, fileBlocks)) {
      for (const line of addedLines) if (CLAIM.test(line.replace(NOT_CLAIM, ' '))) hits.push(`${p}\t${line.trim()}`);
      continue;
    }
    const isProsePath = DOC_PATH.test(p);
    for (const block of fileBlocks) {
      const claimAdded = block.added.filter(line => CLAIM.test(line.replace(NOT_CLAIM, ' ')));
      if (!claimAdded.length) continue;
      if (blockClaimsUnchanged(block, isProsePath)) continue;
      for (const line of claimAdded) hits.push(`${p}\t${line.trim()}`);
    }
  }
  const fingerprint = hits.length ? createHash('sha256').update(hits.join('\n')).digest('hex').slice(0, 16) : 'none';
  return { publishes: hits.length > 0, claims: hits.length, fingerprint };
}

// ---------------------------------------------------------------------------
// the loop: which step comes next
// ---------------------------------------------------------------------------
export interface History {
  /** Full review passes already run in this invocation (0 before pass 1). */
  fullPasses: number;
  /** The step that just finished; none before pass 1. 'fix-check' is replay-only, like the fields at the end. */
  last: 'none' | 'full' | 'fix-check';
  /** The finished step fixed at least one blocking finding. */
  fixedBlocking?: boolean;
  /** The finished step fixed findings below the floor (pass 1 only fixes those). */
  fixedBelow?: boolean;
  /** A blocking finding is still open in fix scope (unfixed). */
  blockingOpen?: boolean;
  /** A fix in the finished step touched a gate-class path. */
  touchedGate?: boolean;
  /** Runtime lines of the fix range (RANGE_BASE..HEAD) as classifyDiff counts them, 0 when it touches none; undefined or null when the range was not read. */
  rangeRuntimeLines?: number | null;
  pass1Depth?: Depth;
  /** The diff is gate class (planReview sets it): Step 11's voices run before any stop. */
  gate?: boolean;
  /** Step 11's native adversarial pass already ran (planReview sets it from PlanInput.adversarialRan). */
  adversarialRan?: boolean;
  /** R65's lean table (planReview sets it from the base policy's review.panel): one reviewer, then at most one full round 2. */
  lean?: boolean;
  /** The Step 9 /ship Step 16 stage 2.1 inserted for edits after the review bound (gstack-review-plan --post-review). */
  postReview?: boolean;
  /** R51 rounds earlier /ship runs on this PR already spent, earlier scoped passes and fix-checks included (--prior-rounds; GST-2673): printed as pr_rounds=. */
  priorRounds?: number;
  /** The full review rounds among them (--prior-full): the PR cap compares these plus this run's full passes with FULL_PASS_CAP, so a run's own fix rounds stay as the in-run table plans them. */
  priorFull?: number;
  /** True only when the CLI verified the follow-up commit since --range-base is a narrow repair over previously reviewed scope. */
  narrowRepair?: boolean;
  /**
   * Replay-only (GST-3562 part 4): the fix-check and grant history main's frozen table at 0408128 reads
   * (test/fixtures/review-depth-main) for the no-loss replays. gstack-review-plan refuses the flags that set them and nextStep
   * ignores them.
   */
  granted?: string;
  fixChecks?: number;
  chained?: boolean;
  roundGrant?: string;
  grantedStop?: string;
}
/**
 * keepReader (GST-3562 A): this step stands where main's table planned a fix-check, or is the read-only final review, so its
 * dispatch keeps one full-effort reader that excludes nothing (the reader the fix-check was). The table sets it; prCapped's
 * spreads carry it; the dispatch reads it, never the reason text. readOnly marks the read-only final review: the dispatcher
 * stages it on the PR's merge base whatever --diff-base the driver passes, and Step 3's edit guard applies no fix on it. On
 * code and gate class it lists both Step 11 voices again, and every later full pass lists the outside voice again, after
 * Step 11 ran (GST-4140): the final head is never shipped without a second-model read of it.
 * rangeReaders (GST-3562 part 3): this full pass stands where main planned a scoped pass after a small blocking fix, so it
 * also dispatches the readers that pass ran: the Red Team, and the native adversarial when the fix range has runtime lines,
 * even after Step 11 ran it.
 * thenDone (HARN-92): these voices stand where the loop was done on gate class before Step 11 ran, so once they ran the loop is
 * done; gstack-review-plan still refuses it as done when the PR has unreviewed runtime commits (review_required_no_readers).
 */
export interface NextStep { step: Step; reason: string; keepReader?: true; readOnly?: true; rangeReaders?: true; thenDone?: true; narrowRecheck?: true }

/**
 * The transition table (docs/review-policy.md#transitions). Pass 1 is full. A fixed
 * blocking finding earns a second full pass on the range, never a scoped pass (GST-3562 part 3); below full depth with at
 * most SCOPED_RANGE_LINES runtime lines in the fix range it keeps the readers main's scoped pass ran (keepReader,
 * rangeReaders); any other fix earns a full second pass on the range too, except a light pass whose fix range
 * changes no runtime lines (GST-3562 A: no fix-check is planned, and the step's keepReader keeps the full-effort reader
 * the fix-check was); two rounds is the cap (R51), and capStep says what a fix after the cap gets.
 * The cap limits fix rounds, not Step 11's voices: on gate class any stop waits for them (GST-967), and so does done, so the
 * plan, Step 11's voices pass and the receipt agree that the head still owes them (HARN-92). Round grants and
 * fix-check grants are gone (GST-3562 part 4): at the cap a blocker goes to the lane's Captain.
 */
export function nextStep(h: History, depth?: Depth): NextStep {
  const n = prCapped(h, h.lean ? leanStep(h, depth) : loopStep(h, depth));
  if (!h.gate || h.adversarialRan || (n.step !== 'stop' && n.step !== 'done')) return n;
  const voices = `gate class: Step 11's outside voice runs`;
  if (n.step === 'done') return { step: 'voices', reason: `${voices} before the loop is done, then ask again with --adversarial-ran (${n.reason})`, thenDone: true };
  return { step: 'voices', reason: `${voices} before the owner's exit, then ask again with --adversarial-ran (${n.reason})` };
}

/**
 * R51 per pull request (GST-2673, docs/review-policy.md#rounds-per-pull-request): the rounds earlier /ship runs on this
 * PR spent count against FULL_PASS_CAP with this run's. At the cap a
 * below-floor fix ships as notes and anything else stops with PR_ROUND_CAP for the lane or its Captain, never the owner.
 * A PR already at the cap gets one read-only full review of this head: no fix round, the count does not reopen, and a
 * blocker stops with PR_ROUND_CAP as the lane's Captain's decision.
 */
const NARROW_RECHECK_REASON = 'narrow follow-up repair on previously reviewed scope: scoped recheck of changed behavior and direct dependencies';

function canNarrowRecheck(h: History): boolean {
  return h.narrowRepair === true
    && !h.blockingOpen
    && !h.fixedBlocking
    && !h.touchedGate
    && !h.postReview
    && typeof h.rangeRuntimeLines === 'number'
    && Number.isFinite(h.rangeRuntimeLines)
    && h.rangeRuntimeLines >= 0
    && h.rangeRuntimeLines <= SCOPED_RANGE_LINES;
}

function prCapped(h: History, n: NextStep): NextStep {
  const prior = h.priorFull ?? 0;
  const cap = FULL_PASS_CAP;
  if (n.step === 'scoped' && n.narrowRecheck && !h.blockingOpen && !h.touchedGate) return n;
  if (prior >= cap) {
    if (h.last === 'none') return n.step === 'full' || n.step === 'scoped' ? { step: 'full', reason: `read-only final review (R51): this PR already had ${prior} full review rounds on earlier heads, so this head gets one full review with no fix round; a blocker goes to the lane's Captain as a decision and the count does not reopen`, keepReader: true, readOnly: true } : n;
    if (n.step === 'done') return n;
    if (h.fixedBelow && !h.fixedBlocking && !h.blockingOpen && !h.touchedGate && n.step !== 'stop') return { step: 'stop', reason: `a fix followed the read-only final review: ${CAPTAIN_DECIDES}` };
    if (!h.fixedBlocking && !h.blockingOpen && !h.touchedGate && n.step !== 'stop') return { step: 'done', reason: `read-only final review done (R51): its below-floor findings ship as notes in the PR body and receipt, with no fix round` };
    return { step: 'stop', reason: `PR_ROUND_CAP: the read-only final review of a PR that already had ${prior} full review rounds found a blocker; the lane's Captain decides (ship with the note, or park), not an owner ask` };
  }
  if (!prior || (n.step !== 'full' && n.step !== 'scoped')) return n;
  const used = prior + h.fullPasses;
  if (used < cap) return { ...n, reason: `${n.reason}; this PR already had ${prior} full review round${prior === 1 ? '' : 's'} on earlier heads, so this is its full round ${used + 1} of ${cap}${used + 1 === cap ? ', the last' : ''}` };
  if (h.last !== 'none' && !h.blockingOpen) return used === cap
    ? { step: 'full', reason: `${READ_ONLY_REVIEW}; this PR already had ${prior} full review round${prior === 1 ? '' : 's'} on earlier heads`, keepReader: true, readOnly: true }
    : { step: 'stop', reason: `a fix followed the read-only final review: ${CAPTAIN_DECIDES}` };
  return { step: 'stop', reason: `PR_ROUND_CAP: this PR already had ${used} full review round${used === 1 ? '' : 's'} across its heads and /ship runs; a blocker goes to the lane's Captain (ship with it as a ruled note, or park), not an owner ask` };
}

const READ_ONLY_REVIEW = 'read-only final review (R51): fixes changed code after the last round, so the final head gets one full review of the whole PR diff (the dispatcher stages it on the merge base) with no fix round (GST-3562 A)';
const CAPTAIN_DECIDES = "the lane's Captain decides (R51): ship with it as a ruled note, or park";

/**
 * A step that applied fixes in the last allowed round (GST-3562 A, R51): the final head gets one read-only full review, unless
 * the fixes are below-floor and change no runtime lines on a light diff; a fix after that read-only review stops for the lane's
 * Captain. Code a fix changed never ships unread now that the fix-check is gone.
 */
function capStep(h: History, depth?: Depth): NextStep {
  if (h.fullPasses > FULL_PASS_CAP) return { step: 'stop', reason: `a fix followed the read-only final review: ${CAPTAIN_DECIDES}` };
  if (!h.fixedBlocking && !h.touchedGate && depth === 'light' && h.rangeRuntimeLines === 0) return { step: 'done', reason: `round cap ${FULL_PASS_CAP} reached: the below-floor fixes change no runtime lines and ship as notes in the PR body and receipt` };
  return { step: 'full', reason: READ_ONLY_REVIEW, keepReader: true, readOnly: true };
}

/**
 * R65's lean table (GSTA-258): pass 1 is the one reviewer; any fix on a risk-class diff, and a fixed blocker or a gate-class
 * edit on any diff, earns the one reviewer's full pass on the range (round 2, the cap; GST-3562 A); below-floor fixes on a
 * light diff ship as notes; capStep says what a fix after round 2 gets.
 */
function leanStep(h: History, depth?: Depth): NextStep {
  if (h.last === 'none') {
    if ((h.priorFull ?? 0) > 0 && canNarrowRecheck(h)) return { step: 'scoped', reason: NARROW_RECHECK_REASON, narrowRecheck: true };
    return { step: 'full', reason: 'pass 1: one reviewer reads the whole diff (R65)' };
  }
  if (h.blockingOpen) return { step: 'stop', reason: 'a blocking finding is still open in fix scope: name it for the owner' };
  if (!h.fixedBlocking && !h.fixedBelow && !h.touchedGate) return { step: 'done', reason: 'the step applied no edits' };
  if (depth === 'light' && !h.fixedBlocking && !h.touchedGate && h.rangeRuntimeLines === 0) return { step: 'done', reason: 'light depth: the below-floor fixes change no runtime lines, so they ship as notes in the PR body and receipt (R65)' };
  if (canNarrowRecheck(h)) return { step: 'scoped', reason: NARROW_RECHECK_REASON, narrowRecheck: true };
  if (h.fullPasses >= FULL_PASS_CAP) return capStep(h, depth);
  return { step: 'full', reason: `${h.fixedBlocking ? 'a blocking finding was fixed' : h.touchedGate ? 'a fix touched a gate-class path' : depth === 'light' ? 'below-floor fixes changed runtime lines' : 'below-floor fixes on a risk-class diff'}: round 2 is the one reviewer's full pass on the range, never a fix-check (R51, GST-3562 A)`, keepReader: true };
}

function loopStep(h: History, depth?: Depth): NextStep {
  if (h.last === 'none') {
    if ((h.priorFull ?? 0) > 0 && canNarrowRecheck(h)) return { step: 'scoped', reason: NARROW_RECHECK_REASON, narrowRecheck: true };
    return { step: 'full', reason: 'pass 1 reviews the whole diff' };
  }
  const fixed = !!(h.fixedBlocking || h.fixedBelow || h.touchedGate);
  if (h.blockingOpen && h.fullPasses >= FULL_PASS_CAP) return { step: 'stop', reason: `a blocking finding is open after ${FULL_PASS_CAP} rounds: name it for the owner` };
  if (h.blockingOpen) return { step: 'stop', reason: 'a blocking finding is still open in fix scope: name it for the owner' };
  if (!fixed) return { step: 'done', reason: 'the step applied no edits' };
  if (h.fullPasses >= FULL_PASS_CAP && !canNarrowRecheck(h)) return capStep(h, depth);
  if (!h.fixedBlocking && !h.touchedGate && depth === 'light' && h.rangeRuntimeLines === 0) return { step: 'done', reason: 'light depth: the below-floor fixes change no runtime lines, so they ship as notes without a fix-check' };
  if (canNarrowRecheck(h)) return { step: 'scoped', reason: NARROW_RECHECK_REASON, narrowRecheck: true };
  if (h.fixedBlocking || h.touchedGate) {
    if (!h.fixedBlocking) return { step: 'full', reason: 'a fix touched a gate-class path: full pass on the range' };
    const n = h.rangeRuntimeLines;
    const keep = h.touchedGate ? 'a fix touched a gate-class path' : depth === undefined ? 'the depth is unknown' : h.pass1Depth === 'full' ? 'pass 1 ran at full depth' : depth === 'full' ? 'the diff is at full depth'
      : typeof n !== 'number' || !Number.isFinite(n) || n < 0 ? 'the fix range was not read' : n > SCOPED_RANGE_LINES ? `the fix range has ${n} runtime lines (> ${SCOPED_RANGE_LINES})` : null;
    if (keep) return { step: 'full', reason: `a blocking finding was fixed and ${keep}: full pass on the range` };
    return { step: 'full', reason: `a blocking finding was fixed on a ${depth} diff with ${n} runtime lines in the fix range: full pass on the range, never a scoped pass, so every reader is in the pass record (GST-3562)`, keepReader: true, rangeReaders: true };
  }
  return { step: 'full', reason: 'below-floor fixes changed code after round 1: round 2 is a full pass on the range, never a fix-check (R51, GST-3562 A)', keepReader: true };
}

// ---------------------------------------------------------------------------
// the dispatch plan of one step
// ---------------------------------------------------------------------------
export interface PlanInput extends ClassInput {
  diffLines: number;
  history: History;
  numbers: NumbersResult;
  /** Specialists force-included by prompt flags; 'all' for --all-specialists. */
  force?: readonly string[] | 'all';
  /** Specialists the hit-rate stats tag GATE_CANDIDATE. */
  gated?: readonly string[];
  /** A specialist produced a CRITICAL finding (Red Team activation on code class; raises light to standard). */
  criticalFound?: boolean;
  /** Step 11's native adversarial pass already ran in this invocation. */
  adversarialRan?: boolean;
  /** The numeric-claim fingerprint the outside voice last reviewed; a change reruns it. */
  reviewedNumbers?: string;
  /** Why the user's settings keep the outside voice from running, such as codex_reviews=disabled. */
  outsideOff?: string;
  /** --depth-floor: raises the depth, never lowers it. */
  floor?: Depth;
  /** false under --no-tiers or review_effort_tiers off: specialists run at the host's default effort. */
  tiers?: boolean;
  /** The targeted classes (lib/review-targeted.ts) and whether the targeted reader already read this product patch. */
  targeted?: { classes: readonly string[]; ran?: boolean };
  /** The base policy's exclusion: one `:(top,exclude,glob)` pathspec per applied pattern, added to every reader, and the kept files under them as `:(top,literal)` pathspecs. */
  exclusion?: { specs: readonly string[]; keep: readonly string[] };
  /** The base policy's review key and the platform evidence at HEAD; absent plans today's panel (review.panel all). */
  shape?: ReviewShape;
}
/** How much review a repo runs (lib/ship-policy-review.ts) plus HEAD and the platform review found at it (lib/review-platform.ts). */
export interface ReviewShape { panel: 'off' | 'risk' | 'all'; readerModel: string; platform: 'off' | 'on'; head: string; platformReview: { id: string; head: string; reviewer: string } | null }
export type BriefProfile = 'light-reliability';
/** One reviewer. `exclude` holds git pathspec argv items the reviewer's diff leaves out; `checklists` names what the batched specialist reads. */
export interface Dispatch { role: Role; name: string; effort: Effort; exclude: string[]; checklists?: string[]; reason?: string; keep?: string[]; model?: string; classes?: string[]; brief_profile?: BriefProfile }
/** lean: R65's one reviewer; panel: today's panel (review.panel); platform: the platform review at HEAD stands in for every reader. */
export type ReviewMode = 'lean' | 'panel' | 'platform';
export interface ReviewPlan extends DepthResult {
  /** The depth this step runs at: light raised to standard by a fixed blocker, a CRITICAL or an open blocker. */
  stepDepth: Depth;
  depthReasons: string[];
  next: NextStep; numbers: NumbersResult; dispatches: Dispatch[]; skipped: string[]; mode: ReviewMode;
}

const scopeWants: Partial<Record<Specialist, (s: Record<string, string>) => boolean>> = {
  performance: s => s.SCOPE_BACKEND === 'true' || s.SCOPE_FRONTEND === 'true',
  'data-migration': s => s.SCOPE_MIGRATIONS === 'true',
  'api-contract': s => s.SCOPE_API === 'true',
  design: s => s.SCOPE_FRONTEND === 'true',
  'state-machines': s => s.SCOPE_STATE_MACHINE === 'true' || s.SCOPE_STATE_MACHINE === 'unknown' || s.SCOPE_STATE_MACHINE === undefined,
};
const forcedBy = (i: PlanInput) => (n: string) => i.force === 'all' || (Array.isArray(i.force) && i.force.includes(n));

/** The specialists a full pass selects for a class: class sets the eligible set, hit-rate gating applies inside it, gate class ignores gating. */
export function specialistsFor(cls: DiffClass, i: PlanInput, skipped: string[] = []): Specialist[] {
  const s = i.scope ?? {};
  const forced = forcedBy(i);
  if (cls === 'docs') { skipped.push('specialists (docs class)'); return SPECIALISTS.filter(forced); }
  if (cls === 'tests') { skipped.push('specialists except testing (tests class)'); return SPECIALISTS.filter(n => n === 'testing' || forced(n)); }
  const want = (n: Specialist): boolean => {
    if (forced(n)) return true;
    if (n === 'state-machines') return scopeWants[n]!(s);
    if (i.diffLines < SMALL_DIFF_LINES) return false;
    switch (n) {
      case 'testing': case 'maintainability': return true;
      case 'security': return s.SCOPE_AUTH === 'true' || (s.SCOPE_BACKEND === 'true' && i.diffLines > LARGE_DIFF_LINES);
      case 'simplification': return i.diffLines > LARGE_DIFF_LINES;
      default: return scopeWants[n]!(s);
    }
  };
  return SPECIALISTS.filter(n => {
    if (!want(n)) return false;
    if (cls !== 'gate' && !forced(n) && (i.gated ?? []).includes(n)) { skipped.push(`${n} (gated by hit rate)`); return false; }
    return true;
  });
}

/**
 * The checklists the one batched specialist reads (the lean ensemble, GSTA-167 part 2): the class sets the base (none for docs,
 * testing for tests, LIGHT_FIXED for zero-risk light code diffs, FULL_FIXED for standard/full/gate/risk code diffs),
 * BATCH_SCOPED joins when scope asks and hit-rate gating allows (gate class ignores gating), and a forced checklist always joins.
 */
export function batchChecklists(cls: DiffClass, i: PlanInput, skipped: string[] = [], opts?: { lightReliability?: boolean }): Specialist[] {
  const forced = forcedBy(i);
  const codeLike = cls === 'code' || cls === 'gate';
  const base: readonly Specialist[] = codeLike ? (opts?.lightReliability ? LIGHT_FIXED : FULL_FIXED) : cls === 'tests' ? ['testing'] : [];
  if (cls === 'docs') skipped.push('specialists (docs class)');
  if (cls === 'tests') skipped.push('specialists except testing (tests class)');
  const extra = SPECIALISTS.filter(n => {
    if (base.includes(n)) return false;
    if (forced(n)) return true;
    if (!codeLike || !BATCH_SCOPED.includes(n) || !scopeWants[n]!(i.scope ?? {})) return false;
    if (cls !== 'gate' && (i.gated ?? []).includes(n)) { skipped.push(`${n} (gated by hit rate)`); return false; }
    return true;
  });
  const dropped = SPECIALISTS.filter(n => codeLike && !BATCH_SCOPED.includes(n) && !base.includes(n) && !extra.includes(n) && !(opts?.lightReliability && n === 'security'));
  if (dropped.length) skipped.push(`${dropped.join(', ')} (lean ensemble: read only when forced)`);
  return [...base, ...extra];
}

/** A path as one git exclude pathspec; a glob character or a leading colon makes it literal. */
const excludeSpec = (p: string) => `:(exclude${/[*?[\]\\]/.test(p) || p.startsWith(':') ? ',literal' : ''})${p}`;
const shellQuote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

/** The diff command a dispatched reviewer runs; `<diff-base>` is the literal sha the parent writes in. */
export function diffCommand(d: Dispatch): string {
  return d.exclude.length ? `git diff <diff-base> -- . ${d.exclude.map(shellQuote).join(' ')}` : 'git diff <diff-base>';
}

/** The second command a reader runs when the base policy's exclusion keeps files its patterns match (a git exclude beats any positive pathspec); null otherwise. */
export function keepCommand(d: Dispatch): string | null {
  return d.keep?.length ? `git diff <diff-base> -- ${d.keep.map(shellQuote).join(' ')}` : null;
}

/** The reviewers the next step dispatches at its depth, with each role's effort tier and excluded pathspecs. */
export function planReview(i: PlanInput): ReviewPlan {
  const { narrowRepair: _, ...history } = i.history;
  return twoReaders(i, planReviewAt({ ...i, history, targeted: undefined, adversarialRan: i.adversarialRan || !!i.outsideOff }, (h, d) => nextStep(h, d)));
}

/**
 * Who reviews: the red team and the outside voice, whatever the change's size, risk or review.panel. After a fix the red team reads
 * the range and answers every open finding; the outside voice joins when it never ran or nothing shows it read the published numbers. A docs
 * diff below full depth keeps only the outside voice its numbers ask for, and the reader its fix needs.
 */
function twoReaders(i: PlanInput, plan: ReviewPlan): ReviewPlan {
  const numbersUnread = i.numbers.publishes && i.history.fullPasses > 0 && i.reviewedNumbers !== i.numbers.fingerprint;
  const numbersChanged = numbersUnread && i.reviewedNumbers !== undefined;
  const next: NextStep = plan.next.step === 'done' && numbersChanged && !i.outsideOff
    ? { step: 'voices', reason: `the published numbers changed after the outside voice read them, so it reads them again before the loop is done (${plan.next.reason})`, thenDone: true } : plan.next;
  const { step } = next;
  if (step === 'done' || step === 'stop' || step === 'platform') return { ...plan, dispatches: [] };
  const x = i.exclusion;
  const reader = (role: 'red-team' | 'outside-voice', name: string = role): Dispatch => ({ role, name, effort: ROLE_EFFORT[role], exclude: [...(x?.specs ?? [])], ...(x?.keep.length ? { keep: [...x.keep] } : {}) });
  const planned = (role: Role) => plan.dispatches.find(d => d.role === role)?.name;
  const docs = plan.class === 'docs' && plan.depth !== 'full';
  const answers = i.history.fullPasses > 0 && !!(i.history.fixedBlocking || i.history.touchedGate || i.history.blockingOpen || i.criticalFound);
  const redTeam = step !== 'voices' && (!docs || answers || !!planned('red-team'));
  const outside = !i.outsideOff && (docs ? !!planned('outside-voice') || numbersUnread : i.history.fullPasses === 0 || !i.adversarialRan || numbersUnread);
  return {
    ...plan,
    next,
    dispatches: [...(redTeam ? [reader('red-team')] : []), ...(outside ? [reader('outside-voice', numbersChanged ? 'outside-voice (numbers changed)' : 'outside-voice')] : [])],
    skipped: [RETIRED_SKIP, ...(outside ? [] : [i.outsideOff ? `outside-voice (${i.outsideOff}: no code is sent to another model, and the pull request must say this review is missing)` : docs ? 'outside-voice (docs class, no numeric claims)' : 'outside-voice (it already read this change; the red team reads the fix and answers what is open)'])],
  };
}

/** planReview with the transition table passed in, so a no-loss replay can plan the step an earlier table chose. */
export function planReviewAt(i: PlanInput, table: (h: History, depth: Depth) => NextStep): ReviewPlan {
  const c = classifyDiff(i);
  const depth = decideDepth(c, c.runtimeLines ?? (CLASS_RANK[c.class] >= CLASS_RANK.code ? i.diffLines : 0), i.floor);
  const { class: cls, runtimeLines } = depth;
  const sh = i.shape;
  const platformNow = !!sh && sh.platform === 'on' && sh.platformReview?.head === sh.head && i.history.fullPasses === 0 && !riskClass(c, depth) && platformFits(c.class, i.paths, depth.runtimeLines, i.numbers);
  const panel = !platformNow && (!sh || sh.panel === 'all' || (sh.panel === 'risk' && riskClass(c, depth)));
  const hasForce = i.force === 'all' || (Array.isArray(i.force) && i.force.length > 0);
  const wholePrNonRisk = c.errors.length === 0
    && cls !== 'gate'
    && c.risk.length === 0
    && depth.depth !== 'full'
    && i.history.pass1Depth !== 'full'
    && !(i.targeted?.classes.length);
  const narrowAllowed = !!i.history.narrowRepair && wholePrNonRisk && !(i.declared?.length) && i.floor !== 'full' && !hasForce && !i.criticalFound;
  const next = table({ ...i.history, narrowRepair: narrowAllowed, gate: cls === 'gate', adversarialRan: !!i.adversarialRan, lean: !panel }, depth.depth);
  if (!panel) return leanPlan(i, c, depth, next);
  const h = i.history;
  const raise = depth.depth === 'light' && (h.fixedBlocking || h.blockingOpen || i.criticalFound);
  const stepDepth: Depth = raise ? 'standard' : depth.depth;
  const depthReasons = [...depth.reasons, ...(raise ? [`history:${h.fixedBlocking ? 'fixed-blocking' : h.blockingOpen ? 'blocking-open' : 'critical-found'}`] : [])];
  const skipped: string[] = [];
  const dispatches: Dispatch[] = [];
  const x = i.exclusion;
  const add = (role: Role, name: string, effort: Effort, exclude: string[] = [], extra: Partial<Dispatch> = {}) =>
    dispatches.push({ role, name, effort, exclude: x ? [...exclude, ...x.specs] : exclude, ...extra, ...(x?.keep.length ? { keep: [...x.keep] } : {}) });
  const docsAndOutputs = i.paths.filter(p => isDocsOrOutputExcluded(i, p, i.numbers.publishes)).map(excludeSpec);
  const numbersChanged = i.numbers.publishes && i.reviewedNumbers !== undefined && i.reviewedNumbers !== i.numbers.fingerprint;
  const firstVoices = h.fullPasses === 0 || !i.adversarialRan;
  let finalAdversarial = false;
  const specialist: Effort = i.tiers === false ? 'host' : ROLE_EFFORT.specialist;
  if (next.step === 'full' && stepDepth === 'light') {
    const forced = forcedBy(i);
    const lightRel = isLightReliabilityScope({ reviewClass: cls, depth: depth.depth, stepDepth, risk: c.risk, errors: c.errors }) && !forced('security') && !i.targeted?.classes.length;
    const profile = lightRel ? { brief_profile: 'light-reliability' as const } : {};
    if (runtimeLines > 0) {
      const trailing = lightRel ? 'reliability' : 'red-team';
      add('specialist', 'batched', ROLE_EFFORT['red-team'], docsAndOutputs, { checklists: [...batchChecklists('code', i, skipped, { lightReliability: lightRel }), trailing], ...profile });
      skipped.push(lightRel ? 'red-team (light depth, zero risk signals: the batched specialist carries the reliability checklist)' : 'red-team (light depth: the batched specialist carries the Red Team prompt)');
      if (firstVoices) add('adversarial-native', 'adversarial', 'full', [], { reason: LIGHT_ADVERSARIAL_REASON, ...profile });
    } else {
      for (const n of SPECIALISTS.filter(forced)) add('specialist', n, specialist, [], lightRel && n !== 'security' ? profile : {});
      if (cls === 'docs' || dispatches.length) skipped.push('specialists, red-team and adversarial-native (light depth, runtime 0)');
      else {
        add('specialist', 'batched', specialist, cls === 'tests' ? docsAndOutputs : [], { checklists: batchChecklists(cls, i, skipped, { lightReliability: lightRel }), ...profile });
        skipped.push(`red-team and adversarial-native (light depth, runtime 0: one batched reader reads the ${cls} diff, R51)`);
      }
    }
    if (h.fullPasses === 0 && i.numbers.publishes) add('outside-voice', 'outside-voice', 'host', [], profile);
    else if (numbersChanged) add('outside-voice', 'outside-voice (numbers changed)', 'host', [], profile);
    else skipped.push(`outside-voice (${cls} class, no numeric claims)`);
  } else if (next.step === 'full') {
    const full = stepDepth === 'full';
    const dcls: DiffClass = full ? 'gate' : cls;
    const raised = !full && (raise || runtimeLines <= SMALL_DIFF_LINES);
    const lines = full ? i.diffLines : Math.max(runtimeLines, raised ? SMALL_DIFF_LINES : 0);
    const checklists = batchChecklists(dcls, i, skipped);
    if (checklists.length) add('specialist', 'batched', specialist, full || (next.rangeReaders && SPECIALISTS.some(forcedBy(i))) ? [] : docsAndOutputs, { checklists });
    const redTeam = dcls === 'gate' || !!next.rangeReaders || (dcls === 'code' && (lines > RED_TEAM_LINES || !!i.criticalFound || raised));
    if (redTeam) add('red-team', 'red-team', 'full');
    else skipped.push(`red-team (${dcls} class${dcls === 'code' ? `, ${lines} runtime lines, no critical` : ''})`);
    const codeLike = dcls === 'code' || dcls === 'gate';
    const rangeAdversarial = !!next.rangeReaders && (h.rangeRuntimeLines ?? 0) > 0;
    if (h.fullPasses === 0 || (!i.adversarialRan && codeLike)) {
      if (codeLike || rangeAdversarial) add('adversarial-native', 'adversarial', 'full');
      else skipped.push(`adversarial-native (${dcls} class)`);
      if (codeLike || i.numbers.publishes) add('outside-voice', 'outside-voice', 'host');
      else skipped.push(`outside-voice (${dcls} class, no numeric claims)`);
    } else if (codeLike) {
      if (rangeAdversarial) add('adversarial-native', 'adversarial', 'full');
      else if (next.readOnly) finalAdversarial = true;
      else skipped.push('adversarial-native (run once per invocation)');
      if (next.readOnly || h.rangeRuntimeLines !== 0) add('outside-voice', 'outside-voice', 'host');
      else if (numbersChanged) add('outside-voice', 'outside-voice (numbers changed)', 'host');
      else skipped.push('outside-voice (run once per invocation: the fix range changes no runtime lines)');
    } else {
      if (rangeAdversarial) add('adversarial-native', 'adversarial', 'full');
      skipped.push(rangeAdversarial ? 'outside-voice (run once per invocation)' : 'adversarial-native and outside-voice (run once per invocation)');
      if (numbersChanged) add('outside-voice', 'outside-voice (numbers changed)', 'host');
    }
  } else if (next.step === 'scoped' && next.narrowRecheck) {
    const checklists = (h.rangeRuntimeLines ?? 0) > 0 ? ['testing', 'reliability'] : ['testing'];
    const narrowLightRel = isLightReliabilityScope({ reviewClass: cls, depth: depth.depth, stepDepth, risk: c.risk, errors: c.errors }) && !forcedBy(i)('security') && !i.targeted?.classes.length;
    const narrowProfile = narrowLightRel ? { brief_profile: 'light-reliability' as const } : {};
    add('specialist', 'batched', ROLE_EFFORT['red-team'], docsAndOutputs, { checklists, ...narrowProfile });
    skipped.push('specialists beyond testing/reliability (narrow follow-up repair: scoped recheck of changed behavior and direct dependencies)');
    skipped.push('red-team (narrow follow-up repair: scoped recheck carries testing and reliability checklists)');
    const numbersUncovered = i.numbers.publishes && (i.reviewedNumbers === undefined || i.reviewedNumbers !== i.numbers.fingerprint);
    const stepElevenPending = !i.adversarialRan && (cls === 'code' || cls === 'gate');
    if (stepElevenPending) {
      add('adversarial-native', 'adversarial', 'full');
      add('outside-voice', 'outside-voice', 'host');
    } else {
      skipped.push('adversarial-native (narrow follow-up repair: voices already covered)');
      if (numbersUncovered) add('outside-voice', 'outside-voice (numbers changed)', 'host');
      else skipped.push('outside-voice (narrow follow-up repair: voices already covered, no numeric claim changes)');
    }
  } else if (next.step === 'scoped') {
    add('fix-check', 'fix-check', 'full');
    const forced = SPECIALISTS.filter(forcedBy(i));
    for (const n of forced) add('specialist', n, specialist);
    skipped.push(forced.length ? 'specialists (scoped pass; forced ones dispatched)' : 'specialists (scoped pass)');
    add('red-team', 'red-team', 'full');
    const stepElevenPending = !i.adversarialRan && cls === 'code';
    if ((h.rangeRuntimeLines ?? 0) > 0 || stepElevenPending) add('adversarial-native', 'adversarial', 'full');
    else skipped.push('adversarial-native (scoped pass: the fix range changes no runtime lines)');
    if (stepElevenPending) add('outside-voice', 'outside-voice', 'host');
    else if (numbersChanged) add('outside-voice', 'outside-voice (numbers changed)', 'host');
    else skipped.push('outside-voice (scoped pass)');
  } else if (next.step === 'fix-check') {
    add('fix-check', 'fix-check', 'full');
    if (numbersChanged) add('outside-voice', 'outside-voice (numbers changed)', 'host');
  } else if (next.step === 'voices') {
    add('adversarial-native', 'adversarial', 'full');
    add('outside-voice', 'outside-voice', 'host');
  }
  if (next.keepReader && !dispatches.some(d => d.effort === 'full' && d.exclude.length === (x?.specs.length ?? 0))) add('red-team', 'red-team', 'full');
  if (finalAdversarial) add('adversarial-native', 'adversarial', 'full');
  if (i.targeted?.classes.length && ['full', 'scoped', 'fix-check', 'voices'].includes(next.step)) {
    if (i.targeted.ran) skipped.push('targeted (already read this product patch)');
    else add('targeted', 'targeted', ROLE_EFFORT.targeted);
  }
  return { ...depth, stepDepth, depthReasons, reasons: c.reasons, next, numbers: i.numbers, dispatches, skipped, mode: 'panel' };
}

/**
 * R65's lean dispatch (docs/review-policy.md#review-depth): pass 1 runs one native adversarial reader at the lane's reasoning, on
 * review.reader_model (the lane's model by default: FOUN-32, ggstack#52). A risk-class diff under review.panel off gets the merged
 * reader: the gate-class checklists, the Red Team checklist and the targeted brief for its classes; a non-risk code diff gets the
 * code-class checklists and the Red Team. Docs keep the core read; a tests diff, or code with no runtime lines, gets one batched
 * reader on its class's checklists unless a forced specialist already reads it (R51: tests get one reviewer, so no non-docs pass 1
 * plans zero readers). A docs or tests diff with no numeric, results or prereg
 * claims, under review.platform on, with the platform review at HEAD, runs no reader at all (mode platform).
 */
/** Risk class read from the paths and lines (gate class, an R51 or review.risk_paths class, a classifier error), or a floor above light (FOUN-64 item 7: never the recorded review_depth). */
const riskClass = (c: ClassResult, depth: DepthResult) => c.class === 'gate' || c.risk.length > 0 || c.errors.length > 0 || depth.depth !== 'light';
/** Whether a light diff may take the platform depth (FOUN-64 item 2): docs or tests only, no numeric claims, no results, prereg, eval or checker path. The receipt and the queue ask the same. */
export const platformFits = (cls: DiffClass, paths: readonly string[], runtimeLines: number, numbers: NumbersResult) => (cls === 'docs' || cls === 'tests') && runtimeLines === 0 && !numbers.publishes && !paths.some(p => CLAIM_PATH.test(p) || PREREG_PATH.test(p));
/** Paths that carry results or preregistration claims: never the platform depth (FOUN-64 item 2). */
const CLAIM_PATH = /(^|\/|[-_.])(results?|prereg|preregistration|benchmarks?|evals?|scorers?|checkers?)([-_./]|$)/i;

function leanPlan(i: PlanInput, c: ClassResult, depth: DepthResult, next: NextStep): ReviewPlan {
  const sh = i.shape!;
  const risky = riskClass(c, depth);
  const skipped: string[] = [];
  const dispatches: Dispatch[] = [];
  const x = i.exclusion;
  const add = (role: Role, name: string, effort: Effort, exclude: string[] = [], extra: Partial<Dispatch> = {}) =>
    dispatches.push({ role, name, effort, exclude: x ? [...exclude, ...x.specs] : exclude, ...extra, ...(x?.keep.length ? { keep: [...x.keep] } : {}) });
  const plan = (n: NextStep, mode: ReviewMode): ReviewPlan => ({ ...depth, stepDepth: depth.depth, depthReasons: depth.reasons, reasons: c.reasons, next: n, numbers: i.numbers, dispatches, skipped, mode });
  const pr = sh.platformReview;
  const platformFit = !risky && platformFits(c.class, i.paths, depth.runtimeLines, i.numbers);
  if (next.step === 'full' && i.history.last === 'none' && platformFit && sh.platform === 'on' && pr && pr.head === sh.head) {
    const why = `planned skip: platform review ${pr.id} by ${pr.reviewer} at ${pr.head.slice(0, 12)}`;
    for (const r of ['core checklist', 'specialists', 'red-team', 'adversarial-native', 'outside-voice', 'targeted']) skipped.push(`${r} (${why})`);
    return plan({ step: 'platform', reason: `review.platform on: the platform review ${pr.id} read HEAD ${pr.head.slice(0, 12)}, so /ship runs no reader (Step 11.5 binds the planned skip)` }, 'platform');
  }
  if (sh.platform === 'on' && next.step === 'full' && !risky) skipped.push(`platform depth (${depth.runtimeLines > 0 ? 'runtime code' : i.numbers.publishes ? 'the diff publishes numbers' : !platformFit ? 'a results, prereg, eval or checker path' : pr ? `the platform review read ${pr.head.slice(0, 12)}, not HEAD` : 'no platform review at HEAD'}: the light read runs)`);
  const forced = forcedBy(i);
  const lightRel = !risky && isLightReliabilityScope({ reviewClass: c.class, depth: depth.depth, stepDepth: depth.depth, risk: c.risk, errors: c.errors }) && !forced('security') && !i.targeted?.classes.length;
  const profile = lightRel ? { brief_profile: 'light-reliability' as const } : {};
  const classes = i.targeted?.classes.length && !i.targeted.ran ? { classes: [...i.targeted.classes] } : {};
  const docsAndOutputs = i.paths.filter(p => isDocsOrOutputExcluded(i, p, i.numbers.publishes)).map(excludeSpec);
  const reader = () => risky
    ? add('adversarial-native', 'merged', 'full', [], { checklists: [...batchChecklists('gate', i, skipped), 'red-team'], model: sh.readerModel, ...classes })
    : add('adversarial-native', 'single', 'full', docsAndOutputs, { checklists: [...batchChecklists('code', i, skipped, { lightReliability: lightRel }), lightRel ? 'reliability' : 'red-team'], model: sh.readerModel, ...classes, ...profile });
  if (next.step === 'full' && (risky || depth.runtimeLines > 0)) {
    reader();
    if (i.history.fullPasses > 0 && i.numbers.publishes && i.reviewedNumbers !== undefined && i.reviewedNumbers !== i.numbers.fingerprint) add('outside-voice', 'outside-voice (numbers changed)', 'host', [], profile);
    skipped.push(`specialists, red-team and outside-voice as their own readers (R65: the one ${risky ? 'risk-class' : 'light'} reader carries them)`);
  } else if (next.step === 'full') {
    const effort: Effort = i.tiers === false ? 'host' : ROLE_EFFORT.specialist;
    for (const n of SPECIALISTS.filter(forced)) add('specialist', n, effort, [], lightRel && n !== 'security' ? profile : {});
    if (depth.class !== 'docs' && !dispatches.length) add('specialist', 'batched', effort, depth.class === 'tests' ? docsAndOutputs : [], { checklists: batchChecklists(depth.class, i, skipped, { lightReliability: lightRel }), ...profile });
    if (i.numbers.publishes) add('outside-voice', 'outside-voice', 'host', [], profile);
    else skipped.push(`outside-voice (${depth.class} class, no numeric claims)`);
  } else if (next.step === 'scoped' && next.narrowRecheck) {
    const checklists = (i.history.rangeRuntimeLines ?? 0) > 0 ? ['testing', 'reliability'] : ['testing'];
    const stepElevenPending = !i.adversarialRan && (c.class === 'code' || c.class === 'gate');
    const numbersUncovered = i.numbers.publishes && (i.reviewedNumbers === undefined || i.reviewedNumbers !== i.numbers.fingerprint);
    if (stepElevenPending) {
      reader();
      skipped.push('specialists beyond lean reader (narrow follow-up repair: Step 11 voices not yet covered)');
      if (numbersUncovered) add('outside-voice', 'outside-voice (numbers changed)', 'host', [], profile);
    } else {
      add('specialist', 'batched', ROLE_EFFORT['red-team'], docsAndOutputs, { checklists, ...profile });
      skipped.push('specialists, red-team and voices as full-panel readers (narrow follow-up repair: scoped recheck of changed behavior and direct dependencies)');
      if (numbersUncovered) add('outside-voice', 'outside-voice (numbers changed)', 'host', [], profile);
    }
  } else if (next.step === 'voices') reader();
  else if (next.step === 'fix-check') {
    add('fix-check', 'fix-check', 'full');
    if (i.numbers.publishes && i.reviewedNumbers !== undefined && i.reviewedNumbers !== i.numbers.fingerprint) add('outside-voice', 'outside-voice (numbers changed)', 'host', [], profile);
  }
  if (next.keepReader && !dispatches.some(d => d.effort === 'full' && d.exclude.length === (x?.specs.length ?? 0))) add('red-team', 'red-team', 'full');
  if ((next.step === 'fix-check' || next.step === 'scoped' || (next.keepReader && !dispatches.some(d => d.classes?.length))) && i.targeted?.classes.length) {
    if (i.targeted.ran) skipped.push('targeted (already read this product patch)');
    else add('targeted', 'targeted', ROLE_EFFORT.targeted);
  }
  return plan(next, 'lean');
}

export function reviewPlanLine(p: ReviewPlan, pass: number, priorRounds = 0): string {
  return `REVIEW_PLAN: class=${p.class} pass=${pass}${priorRounds ? ` pr_rounds=${priorRounds}` : ''} next=${p.next.step} dispatches=${p.dispatches.length} numbers=${p.numbers.publishes ? `yes(${p.numbers.claims})` : 'no'} fingerprint=${p.numbers.fingerprint} reason=${JSON.stringify(p.next.reason)}`;
}

export function reviewDepthLine(p: ReviewPlan): string {
  return `REVIEW_DEPTH: ${p.depth} runtime_lines=${p.runtimeLines} rules=${p.rules} reasons=${p.depthReasons.join(',')} codes=${p.codes.join(',') || 'none'}${p.stepDepth !== p.depth ? ` step=${p.stepDepth}` : ''}`;
}
