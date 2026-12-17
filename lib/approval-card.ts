/**
 * approval-card — ELI10 Capy approval-card contract, overflow fallback,
 * wire-payload audit, and single-tap /autoplan p1 card projector.
 * Non-Capy preambles (generate-ask-user-format.ts) remain untouched.
 */
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseReply, recHash, type GateEli5, type GateItem, type GateList } from './gate-list';
import { letteredItems } from './owner-brief-choice';
import { scan, type Finding } from './redact-engine';

export const PRO_MARKER = '✅';
export const CON_MARKER = '❌';
export const HARD_STOP_ESCAPE = '✅ No cons — this is a hard-stop choice';
export const COMPLETENESS_ANCHORS = {
  complete: '10 = complete',
  happyPath: '7 = happy path',
  shortcut: '3 = shortcut',
  differInKind: 'options differ in kind, not coverage — no completeness score',
} as const;
export const CAPY_RUBRIC_DELTAS = {
  boilTheOceanNote: '10/10 can still be wrong when the last 30% costs 10x as much',
  mobileScannable: 'ELI10 plain English for mobile without opening tickets or transcripts',
  inlineFloor: 'cost, risk, reversibility, and consequence stay inline above the buttons',
} as const;
export const CAPY_CARD_ADAPTER = {
  maxTitleChars: 80, maxContextChars: 4000, softContextChars: 1950,
  minOptions: 2, maxOptions: 4, maxLabelChars: 32, maxLabelWords: 3, softDoesChars: 280, maxFiles: 10,
} as const;

export const SCOPE_TAGS = ['quick fix', 'balanced', 'boil the ocean', 'hold', 'direct'] as const;
export type ScopeTag = typeof SCOPE_TAGS[number];
export type ApprovalCardSurface = 'captain' | 'crew';
export type CardErrorCode = 'APPROVAL_CARD_INVALID' | 'APPROVAL_CARD_SECRET' | 'APPROVAL_CARD_OVERFLOW_UNBOUNDED';

export interface ApprovalCardOptionInput {
  label: string; completeness: number | 'N/A'; completeness_note?: string; scope_tag: ScopeTag;
  accomplishes: string; leaves_undone: string; pro: string; con: string;
  effort: string; cost: string; risk: string; reversible: string; token?: string;
}
export interface ApprovalCardInput {
  schema_version: 1; surface: ApprovalCardSurface; key?: string; title: string; eli10: string;
  if_we_wait: string; recommendation: { label: string; why: string }; risk_reversibility: string;
  net: string; supporting_detail?: string; recommended?: number; options: ApprovalCardOptionInput[];
}
export interface ApprovalCardWireOption { label: string; does: string; token?: string }
export type ApprovalCardWireFile = string | { path?: string; file_id?: string; title?: string };
export interface ApprovalCardWirePayload {
  title: string; context: string; options: ApprovalCardWireOption[];
  recommended: number; files?: ApprovalCardWireFile[]; key?: string; surface?: ApprovalCardSurface;
}
export interface ApprovalCardOutput {
  schema_version: 1; card_id: string; surface: ApprovalCardSurface; key?: string; title: string;
  context: string; options: ApprovalCardWireOption[]; recommended: number; files: string[];
  warnings: string[]; overflowed: boolean; overflow_content?: string; needs_write?: boolean;
}
export interface RunShorthandScope { runId?: string; choiceId?: string; findingIds?: string[]; itemTokens?: string[]; shas?: string[] }
export interface ScanSecretOptions { pathFields?: ReadonlySet<string> }
export interface FormatCardOptions { write?: boolean; overflowDir?: string; materializeHint?: string; runScope?: RunShorthandScope; processEnv?: Record<string, string | undefined> }
export interface ValidateWireOptions { surface?: ApprovalCardSurface; runScope?: RunShorthandScope; processEnv?: Record<string, string | undefined> }
export type CardResult = { ok: true; card: ApprovalCardOutput } | { ok: false; code: CardErrorCode; message: string; issues: string[] };
export type WireValidationResult = { ok: true; warnings: string[] } | { ok: false; code: 'APPROVAL_CARD_INVALID' | 'APPROVAL_CARD_SECRET'; message: string; issues: string[]; warnings: string[] };
export interface ProjectGateCardOptions {
  gate: GateList; title: string; costSentence?: string; urgent?: string; eli5?: GateEli5; choiceId: string;
  surface?: ApprovalCardSurface; prior?: Record<string, string>; write?: boolean; overflowDir?: string;
  materializeHint?: string; processEnv?: Record<string, string | undefined>;
}

const HEX_TO_ALPHA = 'abcdefghjkmnpqrt';
const SENTINEL_GATE: GateList = {
  schema_version: 1, run: 'sentinel', gate_rev: 1,
  items: ['a1', 'b1', 'c1', 'd1', 'p1', 'uc1'].map(id => ({
    id, title: id, kind: 'approval', recommended: 'a',
    options: [{ key: 'a', text: 'a', changes_plan: false }, { key: 'b', text: 'b', changes_plan: true }, { key: 'd', text: 'd' }, { key: 'e', text: 'e' }],
  })),
};

/** Pure letter-only slug (zero digits) so card_id never resembles phone/CC digits. */
export function alphaSlug(text: string, maxLen = 16): string {
  const cleaned = text.toLowerCase().replace(/[^a-z]+/g, '-').replace(/^-+|-+$/g, '').slice(0, maxLen).replace(/-+$/, '');
  return cleaned || 'card';
}

/** Deterministic 8-letter alpha hash (zero digits) for non-phone-like card_id. */
export function alphaHash8(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex').slice(0, 8);
  let out = '';
  for (const ch of hex) out += HEX_TO_ALPHA[parseInt(ch, 16)] ?? 'a';
  return out;
}

export function makeCardId(title: string, seed: string): string {
  return `card:${alphaSlug(title)}-h${alphaHash8(seed)}`;
}

/** Strip Markdown syntax into plain text (bounded fixpoint, linear-time regexes) while preserving snake_case_ids and math. */
export function stripMarkdownPlain(input: string): string {
  let out = input.replace(/\r\n/g, '\n');
  for (let pass = 0; pass < 6; pass++) {
    let next = out;
    if (next.includes('](')) next = next.replace(/!\[([^\[\]\n]*)\]\([^()\n]+\)/g, '$1').replace(/\[([^\[\]\n]+)\]\([^()\n]+\)/g, '$1');
    if (next.includes('`')) next = next.replace(/```([^`]+)```/g, '$1').replace(/``([^`]+)``/g, '$1').replace(/(?<!`)`([^`]+)`(?!`)/g, '$1');
    next = next.replace(/\*\*\*([^*]+)\*\*\*/g, '$1').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/(?<!\w)__([^_]+)__(?!\w)/g, '$1')
      .replace(/~~([^~]+)~~/g, '$1').replace(/(?<!\S)\*(\S(?:[^*]*?\S)?)\*(?!\S)/g, '$1').replace(/(?<!\w)_(\S(?:[^_]*?\S)?)_(?!\w)/g, '$1')
      .replace(/^[ \t]*#{1,6}[ \t]+/gm, '').replace(/^[ \t]*>[ \t]?/gm, '');
    if (next === out) break;
    out = next;
  }
  return out.replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, ' ').replace(/^(?:#{1,6}\s+|>[ \t]+)+/, '').trim();
}

/** True when text contains Markdown formatting without flagging intraword underscores or math (linear-time). */
export function hasMarkdownFormatting(input: string): boolean {
  if (input.includes('](') && (/!\[[^\[\]\n]*\]\([^()\n]+\)/.test(input) || /\[[^\[\]\n]+\]\([^()\n]+\)/.test(input))) return true;
  if (input.includes('`') && /(?<!`)`([^`]+)`(?!`)|``[^`]+``/.test(input)) return true;
  return /\*\*[^*]+\*\*|~~[^~]+~~/.test(input)
    || /(?<!\w)__[^_]+__(?!\w)|(?<!\S)\*\S(?:[^*]*?\S)?\*(?!\S)|(?<!\w)_\S(?:[^_]*?\S)?_(?!\w)/.test(input)
    || /^[ \t]*(?:#{1,6}[ \t]+|>[ \t]+)/m.test(input);
}

const SHORTHAND_ALLOW_RES: readonly RegExp[] = [
  /https?:\/\/\S+/gi,
  /\b(?:SHA-256|SHA-512|UTF-8|ISO-8601|GPT-\d+(?:\.\d+)?|TLS-\d+(?:\.\d+)?|HTTP_\d{3}|NODE_ENV|H-1B|ELI10|ELI5)\b/g,
  /\bCVE-\d{4}-\d{4,}\b/g, /\bStep:\d+\b/gi, /\b\d{4}-\d{2}-\d{2}\b/g,
  /\b\d{1,2}:\d{2}\b/g, /\b(?:10|[1-9])\/10\b/g, /\$\d[\d,.]*(?:[kKmMbB]|\/[a-zA-Z]+)?/g,
];
const MIXED_HEX_SHA_RE = /(?<![A-Za-z0-9])(?=[0-9a-fA-F]*[0-9])(?=[0-9a-fA-F]*[a-fA-F])[0-9a-fA-F]{7,40}(?![A-Za-z0-9])/g;
const PATH_FILE_LINE_RE = /(?:^|[\s(`'"])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z]{1,6}:\d+|\b[A-Za-z0-9_-]+\.(?:ts|tsx|js|jsx|mjs|cjs|sh|py|rs|go|md|json|yaml|yml|tmpl):\d+)\b/g;
const INTERNAL_CODE_RE = /\b(?:GSTA|GST|FOUN|CAPY|CARDS|GBRA|HARN|TRUT|ALPH|GEVA)-\d+\b/g;
const FORBIDDEN_INTERNAL_RE = /\b(?:gate_rev|rec_hash)\b/gi;
const escapeRe = (s: string) => s.replace(/[.*+?^$${}()|[\]\\]/g, '\\$&');
const looksLikeInternalRunId = (id: string) => id.length >= 12 || /[-_\d]/.test(id);

/** Detect run-internal jargon (hard errors) and generic code shorthand (warnings, with allowlist). */
export function detectInternalShorthand(text: string, scope?: RunShorthandScope): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  let scrubbed = text;
  for (const re of SHORTHAND_ALLOW_RES) scrubbed = scrubbed.replace(re, ' ');

  const hardHits = scrubbed.match(FORBIDDEN_INTERNAL_RE);
  if (hardHits) errors.push(`owner-facing text leaks internal gate token: ${[...new Set(hardHits)].join(', ')}`);
  const urlStripped = text.replace(/https?:\/\/\S+/gi, ' ');
  if (scope?.runId && looksLikeInternalRunId(scope.runId)) {
    const withoutChoice = scope.choiceId
      ? urlStripped.replace(new RegExp(`(?<![A-Za-z0-9_-])${escapeRe(scope.choiceId)}(?![A-Za-z0-9_-])`, 'g'), ' ')
      : urlStripped;
    if (new RegExp(`(?<![A-Za-z0-9_-])${escapeRe(scope.runId)}(?:-[A-Za-z0-9_-]+)?(?![A-Za-z0-9_-])`).test(withoutChoice)) {
      errors.push(`owner-facing text leaks run id: ${scope.runId}`);
    }
  }
  for (const id of scope?.findingIds ?? []) {
    if (id && new RegExp(`(?<![A-Za-z0-9_-])${escapeRe(id)}(?![A-Za-z0-9_-])`).test(urlStripped)) errors.push(`owner-facing text leaks run finding id: ${id}`);
  }
  for (const tok of scope?.itemTokens ?? []) {
    if (tok && new RegExp(`\\b${escapeRe(tok)}\\b`, 'i').test(urlStripped)) errors.push(`owner-facing text leaks gate token: ${tok}`);
  }
  for (const sha of scope?.shas ?? []) {
    if (sha && sha.length >= 7 && urlStripped.toLowerCase().includes(sha.toLowerCase())) errors.push(`owner-facing text leaks run commit SHA: ${sha.slice(0, 10)}`);
  }

  const shas = scrubbed.match(MIXED_HEX_SHA_RE);
  if (shas) warnings.push(`possible raw commit/hash token in owner-facing text: ${[...new Set(shas)].slice(0, 3).join(', ')}`);
  const fileLines = [...scrubbed.matchAll(PATH_FILE_LINE_RE)].map(m => m[1]!);
  if (fileLines.length) warnings.push(`file:line code reference in owner-facing text: ${[...new Set(fileLines)].slice(0, 3).join(', ')}`);
  const codes = scrubbed.match(INTERNAL_CODE_RE);
  if (codes) warnings.push(`internal tracker/thread code in owner-facing text: ${[...new Set(codes)].slice(0, 3).join(', ')}`);
  return { errors: [...new Set(errors)], warnings: [...new Set(warnings)] };
}

const isBlockingSecretFinding = (f: Finding, isPath: boolean): boolean => f.severity === 'HIGH'
  || (f.severity === 'MEDIUM' && (f.category === 'secret' || f.id === 'pii.ssn' || f.id === 'pii.wallet' || (f.id === 'pii.cc' && !isPath)));

const stripMarkdownForSecretScan = (input: string): string => stripMarkdownPlain(input).replace(/[*\x60~]+|__/g, '');

/** Scan named card fields via lib/redact-engine.ts (HIGH + MEDIUM secrets/sensitive PII, raw + Markdown-stripped). */
export function scanCardSecrets(
  fields: Array<[string, unknown]>,
  processEnv: Record<string, string | undefined> = process.env,
  opts: ScanSecretOptions = {},
): { ok: true } | { ok: false; code: 'APPROVAL_CARD_SECRET'; message: string; issues: string[] } {
  const issues: string[] = [];
  for (const [name, value] of fields) {
    if (typeof value !== 'string' || !value) continue;
    const isPath = opts.pathFields?.has(name) === true;
    const variants = [value];
    if (!isPath) {
      const stripped = stripMarkdownForSecretScan(value);
      if (stripped && stripped !== value) variants.push(stripped);
    }
    let oversize = false;
    const ids = new Set<string>();
    for (const v of variants) {
      const res = scan(v, { processEnv });
      if (res.oversize) { oversize = true; break; }
      for (const f of res.findings) if (isBlockingSecretFinding(f, isPath)) ids.add(f.id);
    }
    if (oversize) issues.push(`field ${name}: oversize input`);
    else if (ids.size) issues.push(`field ${name}: ${[...ids].join(', ')}`);
  }
  return issues.length ? { ok: false, code: 'APPROVAL_CARD_SECRET', message: issues.join('; '), issues } : { ok: true };
}

function collectRawInputSecretFields(raw: unknown): Array<[string, unknown]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const c = raw as Record<string, unknown>;
  const rec = c.recommendation && typeof c.recommendation === 'object' && !Array.isArray(c.recommendation) ? (c.recommendation as Record<string, unknown>) : undefined;
  const fields: Array<[string, unknown]> = [
    ['key', c.key], ['title', c.title], ['eli10', c.eli10], ['if_we_wait', c.if_we_wait],
    ['recommendation.label', rec?.label], ['recommendation.why', rec?.why],
    ['risk_reversibility', c.risk_reversibility], ['net', c.net], ['supporting_detail', c.supporting_detail],
  ];
  if (Array.isArray(c.options)) c.options.forEach((opt, i) => {
    if (!opt || typeof opt !== 'object' || Array.isArray(opt)) return;
    const o = opt as Record<string, unknown>;
    for (const k of ['label', 'token', 'completeness_note', 'accomplishes', 'leaves_undone', 'pro', 'con', 'effort', 'cost', 'risk', 'reversible']) fields.push([`options[${i}].${k}`, o[k]]);
  });
  return fields;
}

function containedPath(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function resolvedTarget(p: string): string {
  const rest: string[] = [];
  for (let cur = path.resolve(p); ; cur = path.dirname(cur)) {
    try { return path.join(fs.realpathSync(cur), ...rest.reverse()); } catch {
      if (path.dirname(cur) === cur) return path.resolve(p);
      rest.push(path.basename(cur));
    }
  }
}

/** Pre-validate a write directory (and optional leaf filename) against untrusted symlinks and non-regular targets. */
export function validateSafeWriteDir(targetDir: string, filename?: string): { ok: true; realDir: string } | { ok: false; message: string } {
  if (!targetDir || !targetDir.trim()) return { ok: false, message: 'overflow requires explicit --overflow-dir' };
  if (filename !== undefined && (path.basename(filename) !== filename || filename.includes('..') || filename.includes('/') || filename.includes('\\'))) {
    return { ok: false, message: `invalid overflow filename: ${filename}` };
  }
  const OS_SYMLINK_ALIASES = process.platform === 'darwin'
    ? new Set(['/var', '/tmp', '/etc'])
    : process.platform === 'linux'
      ? new Set(['/home', '/tmp', '/var/run', '/var/lock'])
      : new Set<string>();
  const absDir = path.resolve(targetDir);
  for (let cur = absDir; ; cur = path.dirname(cur)) {
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        if (!OS_SYMLINK_ALIASES.has(cur)) return { ok: false, message: `write directory must not traverse a symlink: ${cur}` };
      } else if (!st.isDirectory()) {
        return { ok: false, message: `write path parent is not a directory: ${cur}` };
      }
    } catch (e: any) {
      if (e?.code !== 'ENOENT') return { ok: false, message: `cannot inspect write directory: ${e?.code ?? e?.message}` };
    }
    if (path.dirname(cur) === cur) break;
  }
  const realDir = resolvedTarget(absDir);
  if (filename !== undefined) {
    const dest = path.join(realDir, filename);
    if (!containedPath(realDir, resolvedTarget(dest))) return { ok: false, message: `write target escapes directory: ${filename}` };
    try {
      const st = fs.lstatSync(dest);
      if (st.isSymbolicLink() || !st.isFile()) return { ok: false, message: `refusing to overwrite non-regular target: ${dest}` };
    } catch (e: any) {
      if (e?.code !== 'ENOENT') return { ok: false, message: `cannot inspect write target: ${e?.code ?? e?.message}` };
    }
  }
  return { ok: true, realDir };
}

/** Write file safely inside targetDir (0o700 dir, 0o600 file, atomic wx+rename, symlink-safe). */
export function writeOverflowFile(overflowDir: string, filename: string, content: string): { ok: true; file: string } | { ok: false; message: string } {
  const safe = validateSafeWriteDir(overflowDir, filename);
  if (!safe.ok) return safe;
  const realDir = safe.realDir;
  try {
    fs.mkdirSync(realDir, { recursive: true, mode: 0o700 });
    const confirmedDir = fs.realpathSync(realDir);
    const confirmedDest = path.join(confirmedDir, filename);
    if (!containedPath(confirmedDir, resolvedTarget(confirmedDest))) {
      return { ok: false, message: `overflow target escapes real directory: ${confirmedDest}` };
    }
    try {
      const st = fs.lstatSync(confirmedDest);
      if (st.isSymbolicLink() || !st.isFile()) return { ok: false, message: `refusing to overwrite non-regular overflow target: ${confirmedDest}` };
      if (fs.readFileSync(confirmedDest, 'utf8') === content) return { ok: true, file: confirmedDest };
    } catch (e: any) {
      if (e?.code !== 'ENOENT') throw e;
    }
    const tmp = path.join(confirmedDir, `.${filename}.${randomBytes(6).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(tmp, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, confirmedDest);
    } catch (e) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw e;
    }
    return { ok: true, file: confirmedDest };
  } catch (e: any) { return { ok: false, message: `failed to write overflow file: ${e?.code ?? e?.message}` }; }
}

const isNonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const wordCount = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;
const collidesWithGateReply = (label: string) => { const t = label.trim(); return !!t && (/^[a-z]*[0-9]+[a-z]$/i.test(t) || parseReply(t, SENTINEL_GATE).valid); };

function validateCardInput(raw: unknown): { issues: string[]; input?: ApprovalCardInput } {
  const issues: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { issues: ['card input must be a JSON object'] };
  const c = raw as Partial<ApprovalCardInput>;
  if (c.schema_version !== 1) issues.push('schema_version must be 1');
  if (c.surface !== 'captain' && c.surface !== 'crew') issues.push('surface must be "captain" or "crew"');
  if (c.surface === 'captain' && !isNonEmpty(c.key)) issues.push('key is required when surface is "captain"');
  if (c.surface === 'crew' && c.key !== undefined) issues.push('key is forbidden when surface is "crew" (crew asks route through Captain without a direct person key)');
  if (!isNonEmpty(c.title)) issues.push('title is required');
  else {
    const cleanTitle = stripMarkdownPlain(c.title);
    if (!cleanTitle) issues.push('title is empty after stripping Markdown');
    else if (cleanTitle.length > CAPY_CARD_ADAPTER.maxTitleChars) issues.push(`title exceeds ${CAPY_CARD_ADAPTER.maxTitleChars} chars (${cleanTitle.length})`);
  }
  if (c.supporting_detail !== undefined && typeof c.supporting_detail !== 'string') issues.push('supporting_detail must be a string');
  for (const field of ['eli10', 'if_we_wait', 'risk_reversibility', 'net'] as const) if (!isNonEmpty(c[field])) issues.push(`${field} is required`);
  if (!c.recommendation || typeof c.recommendation !== 'object' || !isNonEmpty(c.recommendation.label) || !isNonEmpty(c.recommendation.why)) {
    issues.push('recommendation.label and recommendation.why are required');
  }
  if (!Array.isArray(c.options) || c.options.length < CAPY_CARD_ADAPTER.minOptions || c.options.length > CAPY_CARD_ADAPTER.maxOptions) {
    issues.push(`options must contain ${CAPY_CARD_ADAPTER.minOptions} to ${CAPY_CARD_ADAPTER.maxOptions} entries`);
  } else {
    const seen = new Map<string, number>();
    c.options.forEach((opt, i) => {
      const at = `options[${i}]`;
      if (!opt || typeof opt !== 'object') { issues.push(`${at} must be an object`); return; }
      if (opt.token !== undefined && typeof opt.token !== 'string') issues.push(`${at}.token must be a string`);
      if (opt.completeness_note !== undefined && typeof opt.completeness_note !== 'string') issues.push(`${at}.completeness_note must be a string`);
      if (!isNonEmpty(opt.label)) issues.push(`${at}.label is required`);
      else {
        const lbl = stripMarkdownPlain(opt.label);
        if (!lbl) issues.push(`${at}.label is empty after stripping Markdown`);
        else {
          if (lbl.length > CAPY_CARD_ADAPTER.maxLabelChars) issues.push(`${at}.label exceeds ${CAPY_CARD_ADAPTER.maxLabelChars} chars`);
          const wc = wordCount(lbl);
          if (wc < 1 || wc > CAPY_CARD_ADAPTER.maxLabelWords) issues.push(`${at}.label must be 1-${CAPY_CARD_ADAPTER.maxLabelWords} words (got ${wc})`);
          const k = lbl.toLowerCase();
          if (seen.has(k)) issues.push(`${at}.label duplicates options[${seen.get(k)}].label`);
          else seen.set(k, i);
          if (collidesWithGateReply(lbl)) issues.push(`${at}.label collides with a gate reply token`);
        }
      }
      const validComp = opt.completeness === 'N/A' || (typeof opt.completeness === 'number' && Number.isInteger(opt.completeness) && opt.completeness >= 1 && opt.completeness <= 10);
      if (!validComp) issues.push(`${at}.completeness must be an integer 1..10 or "N/A"`);
      if (!SCOPE_TAGS.includes(opt.scope_tag)) issues.push(`${at}.scope_tag must be one of ${SCOPE_TAGS.join(', ')}`);
      for (const req of ['accomplishes', 'leaves_undone', 'pro', 'con', 'effort', 'cost', 'risk', 'reversible'] as const) {
        if (!isNonEmpty(opt[req])) issues.push(`${at}.${req} is required`);
      }
      if (isNonEmpty(opt.con) && opt.con.trim().startsWith(PRO_MARKER) && opt.con.trim() !== HARD_STOP_ESCAPE) {
        issues.push(`${at}.con may only start with ${PRO_MARKER} when using the exact hard-stop escape "${HARD_STOP_ESCAPE}"`);
      }
    });
    const recIdx = c.recommended ?? 0;
    if (!Number.isInteger(recIdx) || recIdx < 0 || recIdx >= c.options.length) issues.push(`recommended must be an integer 0..${c.options.length - 1}`);
  }
  return issues.length ? { issues } : { issues, input: c as ApprovalCardInput };
}

function buildInlineFloor(input: ApprovalCardInput, recIdx: number): string {
  const hasTen = input.options.some(o => o.completeness === 10 || o.scope_tag === 'boil the ocean');
  const allNA = input.options.every(o => o.completeness === 'N/A');
  const lines = [
    input.eli10.trim(), '',
    `**If we wait:** ${input.if_we_wait.trim()}`,
    `**Recommendation:** ${input.recommendation.label.trim()} — ${input.recommendation.why.trim()}`, '',
  ];
  input.options.forEach((opt, i) => {
    const score = opt.completeness === 'N/A' ? 'N/A' : `${opt.completeness}/10`;
    const recBadge = i === recIdx ? ' *(Recommended)*' : '';
    const conText = opt.con.trim();
    const conLine = conText === HARD_STOP_ESCAPE || conText.startsWith(CON_MARKER) ? conText : `${CON_MARKER} ${conText}`;
    const compNote = opt.completeness_note?.trim() ? `; ${opt.completeness_note.trim()}` : '';
    lines.push(`**${i + 1}. ${stripMarkdownPlain(opt.label)}** (${score} — ${opt.scope_tag}${compNote})${recBadge}`);
    lines.push(`- Does: ${opt.accomplishes.trim()} | Leaves undone: ${opt.leaves_undone.trim()}`);
    lines.push(`- ${PRO_MARKER} ${opt.pro.trim()}`);
    lines.push(`- ${conLine}`);
    lines.push(`- Effort/cost: ${opt.effort.trim()}; ${opt.cost.trim()} | Risk: ${opt.risk.trim()} | Reversible: ${opt.reversible.trim()}`);
  });
  lines.push('');
  if (hasTen) lines.push(`_Note: ${CAPY_RUBRIC_DELTAS.boilTheOceanNote}._`);
  if (allNA) lines.push(`_Note: ${COMPLETENESS_ANCHORS.differInKind}._`);
  lines.push(`**Risk & reversibility:** ${input.risk_reversibility.trim()}`);
  lines.push(`**Net tradeoff:** ${input.net.trim()}`);
  return lines.join('\n');
}

function buildOptionDoes(opt: ApprovalCardOptionInput): string {
  const score = opt.completeness === 'N/A' ? 'N/A' : `${opt.completeness}/10`;
  return stripMarkdownPlain(
    `${opt.accomplishes.trim()} (${score}, ${opt.scope_tag}). Effort/cost: ${opt.effort.trim()}, ${opt.cost.trim()}. Risk: ${opt.risk.trim()}; reversible: ${opt.reversible.trim()}. Leaves undone: ${opt.leaves_undone.trim()}.`,
  );
}

type OverflowOutcome =
  | { ok: true; context: string; files: string[]; overflowed: boolean; overflowContent?: string; needsWrite?: boolean; warning?: string }
  | { ok: false; code: CardErrorCode; message: string; issues: string[] };

function applyOverflow(input: ApprovalCardInput, inlineFloor: string, opts: FormatCardOptions): OverflowOutcome {
  if (inlineFloor.length > CAPY_CARD_ADAPTER.maxContextChars) {
    const msg = `mandatory inline decision floor is ${inlineFloor.length} chars (hard cap ${CAPY_CARD_ADAPTER.maxContextChars}); shorten option copy instead of offloading cost/risk/reversibility/consequences`;
    return { ok: false, code: 'APPROVAL_CARD_OVERFLOW_UNBOUNDED', message: msg, issues: [msg] };
  }
  const detail = input.supporting_detail?.trim();
  if (!detail) return { ok: true, context: inlineFloor, files: [], overflowed: false };
  const combined = `${inlineFloor}\n\n**Supporting detail:**\n${detail}`;
  if (combined.length <= CAPY_CARD_ADAPTER.maxContextChars) return { ok: true, context: combined, files: [], overflowed: false };

  const cleanTitle = stripMarkdownPlain(input.title);
  const overflowContent = `# ${cleanTitle} — Supporting detail\n\n${detail}\n`;
  const filename = `${alphaSlug(cleanTitle)}-${alphaHash8(overflowContent)}-details.md`;
  const hint = opts.materializeHint ?? '--overflow-dir <dir>';
  const pointer = opts.write
    ? `\n\n_Supporting detail attached (${filename}); all option costs, risks, reversibility, and consequences stay inline above._`
    : `\n\n_Supporting detail omitted in read-only preview (${detail.length} chars; rerun with ${hint} to materialize ${filename}); all option costs, risks, reversibility, and consequences stay inline above._`;
  if (inlineFloor.length + pointer.length > CAPY_CARD_ADAPTER.maxContextChars) {
    const msg = `inline decision floor plus overflow pointer is ${inlineFloor.length + pointer.length} chars (hard cap ${CAPY_CARD_ADAPTER.maxContextChars})`;
    return { ok: false, code: 'APPROVAL_CARD_OVERFLOW_UNBOUNDED', message: msg, issues: [msg] };
  }
  if (opts.write) {
    if (!opts.overflowDir) {
      const msg = 'card exceeds 4,000 chars and needs --overflow-dir to write supporting detail (refusing /tmp or cwd)';
      return { ok: false, code: 'APPROVAL_CARD_INVALID', message: msg, issues: [msg] };
    }
    const wrote = writeOverflowFile(opts.overflowDir, filename, overflowContent);
    if (!wrote.ok) return { ok: false, code: 'APPROVAL_CARD_INVALID', message: wrote.message, issues: [wrote.message] };
    return { ok: true, context: inlineFloor + pointer, files: [wrote.file], overflowed: true, needsWrite: false };
  }
  return {
    ok: true, context: inlineFloor + pointer, files: [], overflowed: true, overflowContent, needsWrite: true,
    warning: `supporting_detail exceeded 4,000 chars; rerun with ${hint} to materialize ${filename}`,
  };
}

/** Validate, secret-scan (pre- and post-transform), format, and apply >4,000-char overflow offloading. */
export function formatApprovalCard(raw: unknown, opts: FormatCardOptions = {}): CardResult {
  const preSec = scanCardSecrets(collectRawInputSecretFields(raw), opts.processEnv);
  if (!preSec.ok) return preSec;

  const checked = validateCardInput(raw);
  if (!checked.input) return { ok: false, code: 'APPROVAL_CARD_INVALID', message: checked.issues.join('; '), issues: checked.issues };
  const input = checked.input;
  const recIdx = input.recommended ?? 0;

  const cleanTitle = stripMarkdownPlain(input.title);
  const inlineFloor = buildInlineFloor(input, recIdx);
  const wireOptions: ApprovalCardWireOption[] = input.options.map(opt => ({
    label: stripMarkdownPlain(opt.label), does: buildOptionDoes(opt), ...(opt.token ? { token: opt.token } : {}),
  }));
  const detail = input.supporting_detail?.trim() ?? '';
  const combinedContext = detail ? `${inlineFloor}\n\n**Supporting detail:**\n${detail}` : inlineFloor;
  const postFields: Array<[string, unknown]> = [
    ['title', cleanTitle], ['context', combinedContext],
    ...(detail ? [['supporting_detail', `# ${cleanTitle} — Supporting detail\n\n${detail}\n`] as [string, unknown]] : []),
    ...wireOptions.flatMap((o, i): Array<[string, unknown]> => [[`options[${i}].label`, o.label], [`options[${i}].does`, o.does]]),
  ];
  const postSec = scanCardSecrets(postFields, opts.processEnv);
  if (!postSec.ok) return postSec;

  const shorthand = detectInternalShorthand(
    [cleanTitle, inlineFloor, input.supporting_detail ?? '', ...wireOptions.map(o => `${o.label} ${o.does}`)].join('\n'),
    opts.runScope,
  );
  if (shorthand.errors.length) return { ok: false, code: 'APPROVAL_CARD_INVALID', message: shorthand.errors.join('; '), issues: shorthand.errors };

  const overflow = applyOverflow(input, inlineFloor, opts);
  if (!overflow.ok) return overflow;

  const warnings = [...shorthand.warnings, ...(overflow.warning ? [overflow.warning] : [])];
  if (overflow.context.length > CAPY_CARD_ADAPTER.softContextChars) {
    warnings.push(`context is ${overflow.context.length} chars (soft mobile target ${CAPY_CARD_ADAPTER.softContextChars}, hard cap ${CAPY_CARD_ADAPTER.maxContextChars})`);
  }
  wireOptions.forEach((opt, i) => {
    if (opt.does.length > CAPY_CARD_ADAPTER.softDoesChars) warnings.push(`options[${i}].does is ${opt.does.length} chars (soft mobile target ${CAPY_CARD_ADAPTER.softDoesChars})`);
  });

  const cardId = makeCardId(cleanTitle, JSON.stringify([input.surface, input.key ?? '', cleanTitle, wireOptions.map(o => o.label)]));
  return {
    ok: true,
    card: {
      schema_version: 1, card_id: cardId, surface: input.surface, ...(input.key ? { key: input.key.trim() } : {}),
      title: cleanTitle, context: overflow.context, options: wireOptions, recommended: recIdx,
      files: overflow.files, warnings, overflowed: overflow.overflowed,
      ...(overflow.overflowContent && overflow.needsWrite ? { overflow_content: overflow.overflowContent } : {}),
      ...(overflow.needsWrite !== undefined ? { needs_write: overflow.needsWrite } : {}),
    },
  };
}

function isValidWireFile(f: unknown): boolean {
  if (typeof f === 'string') return f.trim().length > 0;
  if (!f || typeof f !== 'object' || Array.isArray(f)) return false;
  const o = f as Record<string, unknown>;
  if (isNonEmpty(o.path) === isNonEmpty(o.file_id)) return false;
  return (o.path === undefined || typeof o.path === 'string') && (o.file_id === undefined || typeof o.file_id === 'string') && (o.title === undefined || o.title === null || typeof o.title === 'string');
}

/** Validate an already-rendered Capy wire payload (read-only audit for fleet sweeps). */
export function validateWireCard(raw: unknown, opts: ValidateWireOptions = {}): WireValidationResult {
  const issues: string[] = [];
  const warnings: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'APPROVAL_CARD_INVALID', message: 'wire payload must be a JSON object', issues: ['wire payload must be a JSON object'], warnings };
  }
  const p = raw as Partial<ApprovalCardWirePayload>;
  const pathFields = new Set<string>();
  const secretFields: Array<[string, unknown]> = [['key', p.key], ['title', p.title], ['context', p.context]];
  if (Array.isArray(p.files)) p.files.forEach((f, i) => {
    if (typeof f === 'string') { pathFields.add(`files[${i}]`); secretFields.push([`files[${i}]`, f]); }
    else if (f && typeof f === 'object' && !Array.isArray(f)) {
      const fo = f as Record<string, unknown>;
      pathFields.add(`files[${i}].path`);
      secretFields.push([`files[${i}].path`, fo.path], [`files[${i}].file_id`, fo.file_id], [`files[${i}].title`, fo.title]);
    }
  });
  if (Array.isArray(p.options)) p.options.forEach((opt, i) => {
    if (opt && typeof opt === 'object' && !Array.isArray(opt)) secretFields.push([`options[${i}].label`, opt.label], [`options[${i}].does`, opt.does], [`options[${i}].token`, opt.token]);
  });
  const secretRes = scanCardSecrets(secretFields, opts.processEnv, { pathFields });
  if (!secretRes.ok) return { ...secretRes, warnings };

  const surface = opts.surface ?? p.surface;
  if (surface !== undefined && surface !== 'captain' && surface !== 'crew') issues.push('surface must be "captain" or "crew"');
  if (surface === 'captain' && !isNonEmpty(p.key)) issues.push('key is required on captain surface');
  if (surface === 'crew' && p.key !== undefined) issues.push('key is forbidden on crew surface');
  if (!isNonEmpty(p.title)) issues.push('title is required');
  else {
    if (p.title.length > CAPY_CARD_ADAPTER.maxTitleChars) issues.push(`title exceeds ${CAPY_CARD_ADAPTER.maxTitleChars} chars`);
    if (hasMarkdownFormatting(p.title)) issues.push('title must be plain text without Markdown formatting');
  }
  if (!isNonEmpty(p.context)) issues.push('context is required');
  else if (p.context.length > CAPY_CARD_ADAPTER.maxContextChars) issues.push(`context exceeds ${CAPY_CARD_ADAPTER.maxContextChars} chars (${p.context.length})`);
  if (p.files !== undefined && (!Array.isArray(p.files) || p.files.some(f => !isValidWireFile(f)) || p.files.length > CAPY_CARD_ADAPTER.maxFiles)) {
    issues.push(`files must be an array of at most ${CAPY_CARD_ADAPTER.maxFiles} non-empty paths or attachment objects`);
  }
  if (!Array.isArray(p.options) || p.options.length < CAPY_CARD_ADAPTER.minOptions || p.options.length > CAPY_CARD_ADAPTER.maxOptions) {
    issues.push(`options must contain ${CAPY_CARD_ADAPTER.minOptions} to ${CAPY_CARD_ADAPTER.maxOptions} entries`);
  } else {
    const seen = new Map<string, number>();
    p.options.forEach((opt, i) => {
      if (!opt || typeof opt !== 'object') { issues.push(`options[${i}] must be an object`); return; }
      if (opt.token !== undefined && typeof opt.token !== 'string') issues.push(`options[${i}].token must be a string`);
      if (!isNonEmpty(opt.label)) issues.push(`options[${i}].label is required`);
      else {
        const lbl = opt.label.trim();
        if (opt.label.length > CAPY_CARD_ADAPTER.maxLabelChars) issues.push(`options[${i}].label exceeds ${CAPY_CARD_ADAPTER.maxLabelChars} chars`);
        if (hasMarkdownFormatting(lbl)) issues.push(`options[${i}].label must be plain text without Markdown formatting`);
        const wc = wordCount(lbl);
        if (wc < 1 || wc > CAPY_CARD_ADAPTER.maxLabelWords) issues.push(`options[${i}].label must be 1-${CAPY_CARD_ADAPTER.maxLabelWords} words`);
        const k = lbl.toLowerCase();
        if (seen.has(k)) issues.push(`options[${i}].label duplicates options[${seen.get(k)}].label`);
        else seen.set(k, i);
        if (collidesWithGateReply(lbl)) issues.push(`options[${i}].label collides with a gate reply token`);
      }
      if (!isNonEmpty(opt.does)) issues.push(`options[${i}].does is required`);
      else {
        if (hasMarkdownFormatting(opt.does)) issues.push(`options[${i}].does must be plain text without Markdown formatting`);
        if (opt.does.length > CAPY_CARD_ADAPTER.softDoesChars) warnings.push(`options[${i}].does is ${opt.does.length} chars (soft target ${CAPY_CARD_ADAPTER.softDoesChars})`);
      }
    });
    if (!Number.isInteger(p.recommended) || (p.recommended as number) < 0 || (p.recommended as number) >= p.options.length) {
      issues.push(`recommended must be an integer 0..${p.options.length - 1}`);
    }
  }

  if (isNonEmpty(p.context)) {
    const ctx = p.context;
    const allText = [typeof p.title === 'string' ? p.title : '', ctx, ...(Array.isArray(p.options) ? p.options.map(o => `${typeof o?.label === 'string' ? o.label : ''} ${typeof o?.does === 'string' ? o.does : ''}`) : [])].join('\n');
    const sh = detectInternalShorthand(allText, opts.runScope);
    issues.push(...sh.errors);
    warnings.push(...sh.warnings);
    const hasFiles = Array.isArray(p.files) && p.files.some(isValidWireFile);
    if (/(?<![A-Za-z])Supporting detail attached\s*\(/i.test(ctx) && !hasFiles) issues.push('context references an attached supporting detail file, but files[] is empty');
    if (/(?<![A-Za-z])Supporting detail omitted in read-only preview/i.test(ctx)) issues.push('card has unmaterialized overflow; rerun with write enabled before sending');
    if (!/\brecommend/i.test(ctx)) issues.push('context missing recommendation');
    const hasMarkers = ctx.includes(PRO_MARKER) && (ctx.includes(CON_MARKER) || ctx.includes(HARD_STOP_ESCAPE));
    if (!hasMarkers && !(/\bpros?\b/i.test(ctx) && /\bcons?\b/i.test(ctx))) issues.push('context missing structured pros and cons (✅/❌)');
    if (!/\b(?:10|[1-9])\/10\b/.test(ctx) && !/\bN\/A\b|options differ in kind/i.test(ctx)) issues.push('context missing X/10 completeness score or N/A kind note');
    if (!/\b(?:costs?|effort|time|free|budgets?|tokens?|mins?|minutes?|hours?|days?|weeks?)\b|\$\d/i.test(ctx)) issues.push('context missing effort/cost');
    if (!/\b(?:risks?|risky|reversib\w*|irreversib\w*|rollback|roll\s+back|revert\w*|one-way|two-way|undo|safe(?:ly|ty)?)\b/i.test(ctx)) issues.push('context missing risk/reversibility');
    if (!/\b(?:waits?|waiting|skips?|skipping|delays?|delayed|delaying|undone|consequences?|blocks?|blocked|blocking|stays?\s+paused|pause[ds]?)\b/i.test(ctx)) issues.push('context missing wait impact or consequences');
    if (ctx.length > CAPY_CARD_ADAPTER.softContextChars) warnings.push(`context is ${ctx.length} chars (soft target ${CAPY_CARD_ADAPTER.softContextChars})`);
  }
  return issues.length ? { ok: false, code: 'APPROVAL_CARD_INVALID', message: issues.join('; '), issues, warnings } : { ok: true, warnings };
}

function scrubGateText(text: string, runId?: string, preserveNewlines = false): string {
  const urls: string[] = [];
  let out = text.replace(/https?:\/\/\S+/gi, u => `__URL_${urls.push(u) - 1}__`);
  out = out.replace(/\s*\[[^\]]*\]\s*$/g, '').replace(PATH_FILE_LINE_RE, ' ').replace(MIXED_HEX_SHA_RE, '').replace(INTERNAL_CODE_RE, '').replace(FORBIDDEN_INTERNAL_RE, 'review round');
  if (runId && looksLikeInternalRunId(runId)) {
    out = out.replace(new RegExp(`(?<![A-Za-z0-9_-])${escapeRe(runId)}-[A-Za-z0-9_-]+(?![A-Za-z0-9_-])`, 'g'), '')
      .replace(new RegExp(`(?<![A-Za-z0-9_-])${escapeRe(runId)}(?![A-Za-z0-9_-])`, 'g'), 'this run');
  }
  out = out.replace(/__URL_(\d+)__/g, (_, i) => urls[Number(i)] ?? '');
  return preserveNewlines ? out.replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim() : out.replace(/\s+/g, ' ').trim();
}

function clipWordBoundary(text: string, maxChars: number): { clipped: string; wasClipped: boolean } {
  const clean = text.trim();
  if (clean.length <= maxChars) return { clipped: clean, wasClipped: false };
  const slice = clean.slice(0, maxChars - 1).replace(/\s+\S*$/, '').trim();
  return { clipped: `${slice || clean.slice(0, maxChars - 1)}…`, wasClipped: true };
}

function summarizePlain(text: string | undefined, maxChars: number, fallback: string, runId?: string): string {
  const cleaned = stripMarkdownPlain(scrubGateText(text ?? '', runId));
  return cleaned ? clipWordBoundary(cleaned, maxChars).clipped : fallback;
}

function buildGateCardOptions(
  p1: GateItem, p1RecKey: string, planChangesCount: number, capGrantCount: number,
  canSkipViaAsIs: boolean, unsettledSkipCount: number, recCostText: string, asIsCostText: string, runId?: string,
): ApprovalCardOptionInput[] {
  const hasKey = (k: string) => p1.options.some(o => o.key === k);
  const options: ApprovalCardOptionInput[] = [];
  if (capGrantCount > 0) {
    options.push({
      label: 'Reopen + fix', completeness: 'N/A', scope_tag: 'balanced', token: 'rec',
      accomplishes: `Grant ${capGrantCount} round-cap raise${capGrantCount === 1 ? '' : 's'} and reopen review for open blockers before build.`,
      leaves_undone: 'Build waits until reopened review passes.', pro: 'Resolves open Critical/urgent blockers before building.',
      con: 'Spends another review round and delays build.', effort: 'One tap; reopens review before build',
      cost: recCostText, risk: 'Low — keeps blockers from shipping', reversible: 'Yes — reversible before merge',
    });
    if (hasKey('a') && canSkipViaAsIs) options.push({
      label: 'Approve as-is', completeness: 'N/A', scope_tag: 'direct', token: 'as-is',
      accomplishes: 'Approve written plan and carry the open blocker into build as accepted risk.',
      leaves_undone: `Skips reopening ${unsettledSkipCount} capped blocker${unsettledSkipCount === 1 ? '' : 's'}.`, pro: 'Starts building now without an extra review round.',
      con: 'Carries unresolved blockers into build.', effort: 'One tap; immediate build',
      cost: asIsCostText, risk: 'High — accepts unresolved review blocker', reversible: 'Yes — reversible before merge',
    });
  } else if (planChangesCount > 0 || (p1RecKey === 'b' && hasKey('b'))) {
    options.push({
      label: 'Approve + fixes', completeness: 'N/A', scope_tag: 'balanced', token: 'rec',
      accomplishes: planChangesCount > 0
        ? `Approve plan, apply all ${planChangesCount} recommended fix${planChangesCount === 1 ? '' : 'es'}, and build.`
        : 'Approve plan with recommended adjustments and build.',
      leaves_undone: 'Deferred follow-ups stay out of this PR.', pro: 'Applies every reviewer fix and starts building in one tap.',
      con: 'Adopts every recommended change unless overridden.', effort: 'One tap; folds fixes then builds',
      cost: recCostText, risk: 'Low — branch-local, reviewed before merge', reversible: 'Yes — reversible before merge or by revert',
    });
    if (hasKey('a') && canSkipViaAsIs) options.push({
      label: 'Approve as-is', completeness: 'N/A', scope_tag: 'direct', token: 'as-is',
      accomplishes: 'Approve the written plan without recommended review fixes.',
      leaves_undone: unsettledSkipCount > 0
        ? `Skips ${unsettledSkipCount} recommended review fix${unsettledSkipCount === 1 ? '' : 'es'}.`
        : 'Skips optional recommended adjustments.',
      pro: 'Builds immediately without waiting for revisions.',
      con: 'Leaves reviewer suggestions unaddressed now.', effort: 'One tap; immediate build',
      cost: asIsCostText, risk: 'Medium — skips reviewer suggestions', reversible: 'Yes — follow up in a later PR',
    });
  } else {
    options.push({
      label: 'Approve plan', completeness: 'N/A', scope_tag: 'balanced', token: 'rec',
      accomplishes: 'Approve the reviewed plan and start building.', leaves_undone: 'Deferred follow-ups stay out of this PR.',
      pro: 'Moves straight from approved plan to build in one tap.', con: 'Locks in reviewed scope unless overridden.',
      effort: 'One tap; immediate build', cost: recCostText,
      risk: 'Low — branch-local, reviewed before merge', reversible: 'Yes — reversible before merge or by revert',
    });
  }
  if (hasKey('d') && options.length < 4) options.push({
    label: 'Rerun review', completeness: 'N/A', scope_tag: 'hold', token: 'p1d',
    accomplishes: 'Send the plan back for another review round before coding.', leaves_undone: 'No code built until the new review finishes.',
    pro: 'Catches deeper design issues before build spend.', con: 'Adds a review round and delays build.',
    effort: 'One extra review pass', cost: 'Extra review tokens; $0 build spend',
    risk: 'Low — delays delivery only', reversible: 'Yes — approve on next gate',
  });
  if (hasKey('e') && options.length < 4) options.push({
    label: 'Reject plan', completeness: 'N/A', scope_tag: 'hold', token: 'p1e',
    accomplishes: 'Stop this plan without writing code or opening a PR.', leaves_undone: 'Problem stays unfixed until replanned.',
    pro: 'Avoids build or review spend on the wrong direction.', con: 'Work pauses completely until replanned.',
    effort: 'Zero build effort', cost: '$0 further spend',
    risk: 'Low — nothing changes in repo', reversible: 'Yes — can restart planning later',
  });
  if (options.length < 2) {
    const alt = p1.options.find(o => o.key !== p1RecKey) ?? p1.options[1];
    if (alt) options.push({
      label: alt.key === 'c' ? 'Ask questions' : 'Alternate path', completeness: 'N/A', scope_tag: 'hold', token: `p1${alt.key}`,
      accomplishes: summarizePlain(alt.text, 120, 'Take the alternate plan option.', runId), leaves_undone: 'Recommended plan changes are not applied yet.',
      pro: 'Picks the alternate path without auto-committing other items.', con: 'Delays building along the recommended path.',
      effort: 'One tap', cost: '$0 build spend until decided', risk: 'Low — delays delivery only', reversible: 'Yes — can approve later',
    });
  }
  return options;
}

/** Deterministically project an /autoplan gate into ONE single-tap ELI10 Capy card with whole-gate reply tokens. */
export function projectGateToSingleCard(opts: ProjectGateCardOptions): CardResult {
  const { gate, choiceId } = opts;
  const p1 = gate.items.find(i => i.id === 'p1');
  if (!p1) return { ok: false, code: 'APPROVAL_CARD_INVALID', message: 'gate has no p1 plan approval item', issues: ['gate has no p1 plan approval item'] };
  const prior = opts.prior ?? {};
  const recParsed = parseReply('rec', gate, undefined, prior);
  const asIsParsed = parseReply('as-is', gate, undefined, prior);
  const recById = new Map(recParsed.choices.map(c => [c.id, c]));
  const asIsById = new Map(asIsParsed.choices.map(c => [c.id, c]));
  const p1RecKey = recById.get('p1')?.chosen ?? p1.recommended;
  const lettered = letteredItems(gate, prior);
  const nonP1Lettered = lettered.filter(l => l.item.id !== 'p1');
  const isCarried = (item: GateItem, k: string | undefined) => k !== undefined && item.carried?.chosen === k;
  const isEffectiveCap = (item: GateItem, k: string | undefined) => Boolean(item.cap && k === 'b' && !isCarried(item, k));
  const isEffectiveChange = (item: GateItem, k: string | undefined) => Boolean(
    k !== undefined && !isCarried(item, k) && item.reopens !== false && item.options.find(o => o.key === k)?.changes_plan === true,
  );
  const planChanges = nonP1Lettered.filter(l => isEffectiveChange(l.item, recById.get(l.item.id)?.chosen ?? l.item.recommended));
  const capGrants = nonP1Lettered.filter(l => isEffectiveCap(l.item, recById.get(l.item.id)?.chosen ?? l.item.recommended));
  const asIsCapGrants = nonP1Lettered.filter(l => isEffectiveCap(l.item, asIsById.get(l.item.id)?.chosen));
  const asIsPlanChanges = nonP1Lettered.filter(l => isEffectiveChange(l.item, asIsById.get(l.item.id)?.chosen));
  const asIsDiffers = asIsParsed.choices.some(c => recById.get(c.id)?.chosen !== c.chosen);
  const canSkipViaAsIs = asIsDiffers && (capGrants.length > 0 ? asIsCapGrants.length === 0 : asIsPlanChanges.length === 0);
  const unsettledSkipCount = capGrants.length > 0
    ? capGrants.filter(l => asIsById.get(l.item.id)?.chosen !== 'b').length
    : planChanges.filter(l => asIsById.get(l.item.id)?.chosen !== (recById.get(l.item.id)?.chosen ?? l.item.recommended)).length;

  const cleanPlanTitle = scrubGateText(opts.title, gate.run) || 'this plan';
  const { clipped: cardTitle, wasClipped } = clipWordBoundary(`Approve plan: ${cleanPlanTitle}`, CAPY_CARD_ADAPTER.maxTitleChars);
  const recCostText = summarizePlain(opts.costSentence, 260, 'Standard build and review effort; no extra external spend.', gate.run);
  const asIsCostText = opts.costSentence && /Taking every recommendation reopens/i.test(opts.costSentence)
    ? 'Approving as-is adds no extra review reopen spend.'
    : 'No extra review reopen spend beyond current plan budget.';
  const changesSummary = capGrants.length
    ? `Reopens ${capGrants.length} capped review blocker${capGrants.length === 1 ? '' : 's'} before build.`
    : planChanges.length ? `Includes ${planChanges.length} recommended review fix${planChanges.length === 1 ? '' : 'es'} before build.`
    : 'Plan is already clean with no extra review changes needed.';
  const options = buildGateCardOptions(p1, p1RecKey, planChanges.length, capGrants.length, canSkipViaAsIs, unsettledSkipCount, recCostText, asIsCostText, gate.run);
  const surface: ApprovalCardSurface = opts.surface ?? 'captain';
  const urgentRaw = opts.urgent?.trim() ? opts.urgent.replace(/^#+\s*URGENT[^\n]*\n*/i, '') : '';
  const example = nonP1Lettered.find(l => l.options.length > 1);

  const gateItemLines = nonP1Lettered.map(l => {
    const ch = recById.get(l.item.id);
    const choiceTag = ch?.prior ? (l.item.carried?.chosen === l.options[0]?.key ? 'carried forward from an earlier review round' : 'your answer at this gate') : 'recommended';
    return `- ${l.letter}: ${scrubGateText(l.item.title, gate.run)} — Options: ${l.options.map((o, k) => `${k + 1}) ${scrubGateText(o.text, gate.run)}`).join('; ')} (${l.letter}1 = ${choiceTag}).`;
  });
  const detailBlocks = [
    urgentRaw ? `## URGENT (outside this plan)\n${scrubGateText(urgentRaw, gate.run, true)}` : '',
    wasClipped ? `## Full plan title\n${cleanPlanTitle}` : '',
    opts.costSentence?.trim() ? `## Spend & cost\n${scrubGateText(opts.costSentence, gate.run)}` : '',
    opts.eli5?.before_after?.trim() ? `## Before -> after\n${scrubGateText(opts.eli5.before_after, gate.run, true)}` : '',
    opts.eli5?.why?.trim() ? `## Why it matters\n${scrubGateText(opts.eli5.why, gate.run, true)}` : '',
    opts.eli5?.decisions?.trim() ? `## Big decisions\n${scrubGateText(opts.eli5.decisions, gate.run, true)}` : '',
    gateItemLines.length ? `## Gate items (${gateItemLines.length})\n${gateItemLines.join('\n')}` : '',
  ].filter(Boolean);

  const buildInput = (eliCap: number, previewN: number, urgCap: number, whyCap: number): ApprovalCardInput => {
    const urgentInline = urgentRaw ? summarizePlain(urgentRaw, urgCap, '', gate.run) : '';
    const preview = previewN > 0 && nonP1Lettered.length
      ? `Includes ${nonP1Lettered.length} gate item${nonP1Lettered.length === 1 ? '' : 's'}: ${nonP1Lettered.slice(0, previewN).map(l => `${l.letter}) ${summarizePlain(l.item.title, 60, 'item', gate.run)}`).join('; ')}${nonP1Lettered.length > previewN ? ` (+${nonP1Lettered.length - previewN} more in supporting detail)` : ''}.`
      : nonP1Lettered.length ? `Covers ${nonP1Lettered.length} gate item${nonP1Lettered.length === 1 ? '' : 's'} (full list in supporting detail).` : '';
    const customHint = (p1.options.some(o => o.key === 'c') || nonP1Lettered.length > 0) && example
      ? `Or type a custom answer (e.g. "${choiceId}: ${example.letter}2" or your question).`
      : p1.options.some(o => o.key === 'c') ? 'Or type your question as a custom answer.' : '';
    const eli10 = [
      urgentInline ? `**URGENT (outside this plan):** ${urgentInline}` : '',
      wasClipped ? `Full title: ${clipWordBoundary(cleanPlanTitle, 140).clipped}.` : '',
      summarizePlain(opts.eli5?.summary, eliCap, `Approve whether to build "${clipWordBoundary(cleanPlanTitle, 120).clipped}". ${changesSummary}`, gate.run),
      preview, customHint,
    ].filter(Boolean).join(' ');
    return {
      schema_version: 1, surface, ...(surface === 'captain' ? { key: `plan-${alphaSlug(choiceId, 24)}-${alphaHash8(recHash(gate))}` } : {}),
      title: cardTitle, eli10, if_we_wait: 'Building stays paused until you approve; no repo changes ship yet.',
      recommendation: { label: options[0]!.label, why: summarizePlain(p1.recommended_basis, whyCap, changesSummary, gate.run) },
      risk_reversibility: 'Branch-local work reviewed before merge; reversible by reverting the PR or rejecting now.',
      net: `One tap takes ${options[0]!.label} vs holding or changing scope before build.`,
      ...(detailBlocks.length ? { supporting_detail: detailBlocks.join('\n\n') } : {}),
      recommended: 0, options,
    };
  };

  let input = buildInput(340, 4, 180, 140);
  for (const [eC, pN, uC, wC] of [[240, 2, 140, 120], [160, 0, 110, 90], [100, 0, 80, 70]] as const) {
    if (buildInlineFloor(input, 0).length + 260 <= CAPY_CARD_ADAPTER.maxContextChars) break;
    input = buildInput(eC, pN, uC, wC);
  }
  return formatApprovalCard(input, {
    write: opts.write, overflowDir: opts.overflowDir, materializeHint: opts.materializeHint,
    processEnv: opts.processEnv, runScope: { runId: gate.run, choiceId },
  });
}
