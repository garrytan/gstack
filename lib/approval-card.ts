/**
 * approval-card — validated ELI10 Capy approval-card contract, overflow
 * fallback, wire-payload audit, and single-tap /autoplan p1 card projector.
 *
 * Acyclic leaf module: imports only Node stdlib, lib/redact-engine.ts, and
 * lib/gate-list.ts. Non-Capy interactive preambles (generate-ask-user-format.ts)
 * remain untouched; shared rubric tokens and Capy-only deltas are exported here
 * so unit tests pin cross-host alignment without coupling Capy mobile rules to
 * Claude Code or Codex prompts.
 */
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseReply, recHash, type GateEli5, type GateItem, type GateList } from './gate-list';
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
export interface ApprovalCardWirePayload {
  title: string; context: string; options: ApprovalCardWireOption[];
  recommended: number; files?: string[]; key?: string; surface?: ApprovalCardSurface;
}
export interface ApprovalCardOutput {
  schema_version: 1; card_id: string; surface: ApprovalCardSurface; key?: string; title: string;
  context: string; options: ApprovalCardWireOption[]; recommended: number; files: string[];
  warnings: string[]; overflowed: boolean; overflow_content?: string; needs_write?: boolean;
}
export interface RunShorthandScope { runId?: string; findingIds?: string[]; itemTokens?: string[]; shas?: string[] }
export interface FormatCardOptions { write?: boolean; overflowDir?: string; runScope?: RunShorthandScope; processEnv?: Record<string, string | undefined> }
export interface ValidateWireOptions { surface?: ApprovalCardSurface; runScope?: RunShorthandScope; processEnv?: Record<string, string | undefined> }
export type CardResult = { ok: true; card: ApprovalCardOutput } | { ok: false; code: CardErrorCode; message: string; issues: string[] };
export type WireValidationResult = { ok: true; warnings: string[] } | { ok: false; code: 'APPROVAL_CARD_INVALID' | 'APPROVAL_CARD_SECRET'; message: string; issues: string[]; warnings: string[] };
export interface ProjectGateCardOptions {
  gate: GateList; title: string; costSentence?: string; eli5?: GateEli5; choiceId: string;
  surface?: ApprovalCardSurface; prior?: Record<string, string>; write?: boolean; overflowDir?: string;
  processEnv?: Record<string, string | undefined>;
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

/** Strip Markdown syntax into plain text while preserving intraword snake_case_ids and arithmetic. */
export function stripMarkdownPlain(input: string): string {
  return input
    .replace(/\r\n/g, '\n')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*\*([^*]+)\*\*\*/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/(?<!\w)__([^_]+)__(?!\w)/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/(?<!\S)\*(\S(?:[^*]*?\S)?)\*(?!\S)/g, '$1')
    .replace(/(?<!\w)_(\S(?:[^_]*?\S)?)_(?!\w)/g, '$1')
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*>[ \t]?/gm, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, ' ')
    .trim();
}

/** True when text contains Markdown formatting without flagging intraword underscores or math. */
export function hasMarkdownFormatting(input: string): boolean {
  return /!\[[^\]]*\]\([^)]+\)|\[[^\]]+\]\([^)]+\)|`[^`]+`|\*\*[^*]+\*\*|~~[^~]+~~/.test(input)
    || /(?<!\w)__[^_]+__(?!\w)|(?<!\S)\*\S(?:[^*]*?\S)?\*(?!\S)|(?<!\w)_\S(?:[^_]*?\S)?_(?!\w)/.test(input)
    || /^[ \t]*(?:#{1,6}[ \t]+|>[ \t]+)/m.test(input);
}

const SHORTHAND_ALLOW_RES: readonly RegExp[] = [
  /https?:\/\/\S+/gi,
  /\b(?:SHA-256|SHA-512|UTF-8|ISO-8601|GPT-\d+(?:\.\d+)?|TLS-\d+(?:\.\d+)?|HTTP_\d{3}|NODE_ENV|H-1B|ELI10|ELI5)\b/g,
  /\bCVE-\d{4}-\d{4,}\b/g, /\bStep:\d+\b/gi, /\b\d{4}-\d{2}-\d{2}\b/g,
  /\b\d{1,2}:\d{2}\b/g, /\b(?:10|[1-9])\/10\b/g, /\$\d[\d,.]*(?:[kKmMbB]|\/[a-zA-Z]+)?/g,
];
const MIXED_HEX_SHA_RE = /(?<![0-9a-fA-F])(?=[0-9a-fA-F]*[0-9])(?=[0-9a-fA-F]*[a-fA-F])[0-9a-fA-F]{7,40}(?![0-9a-fA-F])/g;
const PATH_FILE_LINE_RE = /(?:^|[\s(`'"])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z]{1,6}:\d+|\b[A-Za-z0-9_-]+\.(?:ts|tsx|js|jsx|mjs|cjs|sh|py|rs|go|md|json|yaml|yml|tmpl):\d+)\b/g;
const INTERNAL_CODE_RE = /\b(?:GSTA|GST|FOUN|CAPY|CARDS|GBRA|HARN|TRUT|ALPH|GEVA)-\d+\b/g;
const FORBIDDEN_INTERNAL_RE = /\b(?:gate_rev|rec_hash)\b/gi;
const escapeRe = (s: string) => s.replace(/[.*+?^$()|[\]\\]/g, '\\$&');

/** Detect run-internal jargon (hard errors) and generic code shorthand (warnings, with allowlist). */
export function detectInternalShorthand(text: string, scope?: RunShorthandScope): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  let scrubbed = text;
  for (const re of SHORTHAND_ALLOW_RES) scrubbed = scrubbed.replace(re, ' ');

  const hardHits = scrubbed.match(FORBIDDEN_INTERNAL_RE);
  if (hardHits) errors.push(`owner-facing text leaks internal gate token: ${[...new Set(hardHits)].join(', ')}`);
  if (scope?.runId && text.includes(scope.runId)) errors.push(`owner-facing text leaks run id: ${scope.runId}`);
  for (const id of scope?.findingIds ?? []) {
    if (id && new RegExp(`(?<![A-Za-z0-9_-])${escapeRe(id)}(?![A-Za-z0-9_-])`).test(text)) errors.push(`owner-facing text leaks run finding id: ${id}`);
  }
  for (const tok of scope?.itemTokens ?? []) {
    if (tok && new RegExp(`\\b${escapeRe(tok)}\\b`, 'i').test(text)) errors.push(`owner-facing text leaks gate token: ${tok}`);
  }
  for (const sha of scope?.shas ?? []) {
    if (sha && sha.length >= 7 && text.toLowerCase().includes(sha.toLowerCase())) errors.push(`owner-facing text leaks run commit SHA: ${sha.slice(0, 10)}`);
  }

  const shas = scrubbed.match(MIXED_HEX_SHA_RE);
  if (shas) warnings.push(`possible raw commit/hash token in owner-facing text: ${[...new Set(shas)].slice(0, 3).join(', ')}`);
  const fileLines = [...scrubbed.matchAll(PATH_FILE_LINE_RE)].map(m => m[1]!);
  if (fileLines.length) warnings.push(`file:line code reference in owner-facing text: ${[...new Set(fileLines)].slice(0, 3).join(', ')}`);
  const codes = scrubbed.match(INTERNAL_CODE_RE);
  if (codes) warnings.push(`internal tracker/thread code in owner-facing text: ${[...new Set(codes)].slice(0, 3).join(', ')}`);
  return { errors: [...new Set(errors)], warnings: [...new Set(warnings)] };
}

/** Scan named card fields via lib/redact-engine.ts (HIGH/MEDIUM + oversize), hoisting processEnv once. */
export function scanCardSecrets(
  fields: Array<[string, string | undefined]>,
  processEnv: Record<string, string | undefined> = process.env,
): { ok: true } | { ok: false; code: 'APPROVAL_CARD_SECRET'; message: string; issues: string[] } {
  const issues: string[] = [];
  for (const [name, value] of fields) {
    if (!value) continue;
    const res = scan(value, { processEnv });
    const hits = res.findings.filter((f: Finding) => f.severity === 'HIGH' || f.severity === 'MEDIUM');
    if (res.oversize) issues.push(`field ${name}: oversize input`);
    else if (hits.length) issues.push(`field ${name}: ${[...new Set(hits.map(f => f.id))].join(', ')}`);
  }
  return issues.length ? { ok: false, code: 'APPROVAL_CARD_SECRET', message: issues.join('; '), issues } : { ok: true };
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

/** Write immutable content-addressed overflow detail file safely inside overflowDir (0o700 dir, 0o600 file, atomic wx+rename). */
export function writeOverflowFile(overflowDir: string, filename: string, content: string): { ok: true; file: string } | { ok: false; message: string } {
  if (!overflowDir || !overflowDir.trim()) return { ok: false, message: 'overflow requires explicit --overflow-dir' };
  if (path.basename(filename) !== filename || filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
    return { ok: false, message: `invalid overflow filename: ${filename}` };
  }
  const absDir = path.resolve(overflowDir);
  for (let cur = absDir; ; cur = path.dirname(cur)) {
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) return { ok: false, message: `overflow directory must not be a symlink: ${overflowDir}` };
      if (!st.isDirectory()) return { ok: false, message: `overflow path parent is not a directory: ${cur}` };
      break;
    } catch (e: any) {
      if (e?.code !== 'ENOENT') return { ok: false, message: `cannot inspect overflow directory: ${e?.code ?? e?.message}` };
      if (path.dirname(cur) === cur) break;
    }
  }
  const realDir = resolvedTarget(absDir);
  if (!containedPath(realDir, resolvedTarget(path.join(realDir, filename)))) {
    return { ok: false, message: `overflow target escapes directory: ${filename}` };
  }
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
const collidesWithGateReply = (label: string) => !!label.trim() && parseReply(label.trim(), SENTINEL_GATE).valid;

function validateCardInput(raw: unknown): { issues: string[]; input?: ApprovalCardInput } {
  const issues: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { issues: ['card input must be a JSON object'] };
  const c = raw as Partial<ApprovalCardInput>;
  if (c.schema_version !== 1) issues.push('schema_version must be 1');
  if (c.surface !== 'captain' && c.surface !== 'crew') issues.push('surface must be "captain" or "crew"');
  if (c.surface === 'captain' && !isNonEmpty(c.key)) issues.push('key is required when surface is "captain"');
  if (c.surface === 'crew' && c.key !== undefined) issues.push('key is forbidden when surface is "crew" (crew asks route through Captain without a direct person key)');
  if (!isNonEmpty(c.title)) issues.push('title is required');
  else if (c.title.trim().length > CAPY_CARD_ADAPTER.maxTitleChars) issues.push(`title exceeds ${CAPY_CARD_ADAPTER.maxTitleChars} chars (${c.title.trim().length})`);
  for (const field of ['eli10', 'if_we_wait', 'risk_reversibility', 'net'] as const) if (!isNonEmpty(c[field])) issues.push(`${field} is required`);
  if (!c.recommendation || typeof c.recommendation !== 'object' || !isNonEmpty(c.recommendation.label) || !isNonEmpty(c.recommendation.why)) {
    issues.push('recommendation.label and recommendation.why are required');
  }
  if (!Array.isArray(c.options) || c.options.length < CAPY_CARD_ADAPTER.minOptions || c.options.length > CAPY_CARD_ADAPTER.maxOptions) {
    issues.push(`options must contain ${CAPY_CARD_ADAPTER.minOptions} to ${CAPY_CARD_ADAPTER.maxOptions} entries`);
  } else {
    const seen = new Set<string>();
    c.options.forEach((opt, i) => {
      const at = `options[${i}]`;
      if (!opt || typeof opt !== 'object') { issues.push(`${at} must be an object`); return; }
      if (!isNonEmpty(opt.label)) issues.push(`${at}.label is required`);
      else {
        const lbl = opt.label.trim();
        if (lbl.length > CAPY_CARD_ADAPTER.maxLabelChars) issues.push(`${at}.label exceeds ${CAPY_CARD_ADAPTER.maxLabelChars} chars`);
        const wc = wordCount(lbl);
        if (wc < 1 || wc > CAPY_CARD_ADAPTER.maxLabelWords) issues.push(`${at}.label must be 1-${CAPY_CARD_ADAPTER.maxLabelWords} words (got ${wc})`);
        if (seen.has(lbl.toLowerCase())) issues.push(`${at}.label duplicates another option: "${lbl}"`);
        seen.add(lbl.toLowerCase());
        if (collidesWithGateReply(lbl)) issues.push(`${at}.label "${lbl}" collides with a gate reply token`);
      }
      const validComp = opt.completeness === 'N/A' || (typeof opt.completeness === 'number' && Number.isInteger(opt.completeness) && opt.completeness >= 1 && opt.completeness <= 10);
      if (!validComp) issues.push(`${at}.completeness must be an integer 1..10 or "N/A"`);
      if (!SCOPE_TAGS.includes(opt.scope_tag)) issues.push(`${at}.scope_tag must be one of ${SCOPE_TAGS.join(', ')}`);
      for (const req of ['accomplishes', 'leaves_undone', 'pro', 'con', 'effort', 'cost', 'risk', 'reversible'] as const) {
        if (!isNonEmpty(opt[req])) issues.push(`${at}.${req} is required`);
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
    const conLine = conText.startsWith(PRO_MARKER) || conText.startsWith(CON_MARKER) ? conText : `${CON_MARKER} ${conText}`;
    lines.push(`**${i + 1}. ${opt.label.trim()}** (${score} — ${opt.scope_tag})${recBadge}`);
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

  const overflowContent = `# ${input.title.trim()} — Supporting detail\n\n${detail}\n`;
  const hash8 = createHash('sha256').update(overflowContent).digest('hex').slice(0, 8);
  const filename = `${alphaSlug(input.title)}-${hash8}-details.md`;
  const pointer = `\n\n_Supporting detail attached (${filename}); all option costs, risks, reversibility, and consequences stay inline above._`;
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
    warning: `supporting_detail exceeded 4,000 chars; pass --write --overflow-dir <dir> to materialize ${filename}`,
  };
}

/** Validate, secret-scan, format, and apply >4,000-char overflow offloading to a structured card input. */
export function formatApprovalCard(raw: unknown, opts: FormatCardOptions = {}): CardResult {
  const checked = validateCardInput(raw);
  if (!checked.input) return { ok: false, code: 'APPROVAL_CARD_INVALID', message: checked.issues.join('; '), issues: checked.issues };
  const input = checked.input;
  const recIdx = input.recommended ?? 0;

  const secretFields: Array<[string, string | undefined]> = [
    ['key', input.key], ['title', input.title], ['eli10', input.eli10], ['if_we_wait', input.if_we_wait],
    ['recommendation.label', input.recommendation.label], ['recommendation.why', input.recommendation.why],
    ['risk_reversibility', input.risk_reversibility], ['net', input.net], ['supporting_detail', input.supporting_detail],
    ...input.options.flatMap((opt, i): Array<[string, string | undefined]> => [
      [`options[${i}].label`, opt.label], [`options[${i}].accomplishes`, opt.accomplishes],
      [`options[${i}].leaves_undone`, opt.leaves_undone], [`options[${i}].pro`, opt.pro], [`options[${i}].con`, opt.con],
      [`options[${i}].effort`, opt.effort], [`options[${i}].cost`, opt.cost], [`options[${i}].risk`, opt.risk], [`options[${i}].reversible`, opt.reversible],
    ]),
  ];
  const secretRes = scanCardSecrets(secretFields, opts.processEnv);
  if (!secretRes.ok) return secretRes;

  const inlineFloor = buildInlineFloor(input, recIdx);
  const wireOptions: ApprovalCardWireOption[] = input.options.map(opt => ({
    label: stripMarkdownPlain(opt.label), does: buildOptionDoes(opt), ...(opt.token ? { token: opt.token } : {}),
  }));
  const overflow = applyOverflow(input, inlineFloor, opts);
  if (!overflow.ok) return overflow;

  const shorthand = detectInternalShorthand([input.title, overflow.context, ...wireOptions.map(o => `${o.label} ${o.does}`)].join('\n'), opts.runScope);
  if (shorthand.errors.length) return { ok: false, code: 'APPROVAL_CARD_INVALID', message: shorthand.errors.join('; '), issues: shorthand.errors };

  const warnings = [...shorthand.warnings, ...(overflow.warning ? [overflow.warning] : [])];
  if (overflow.context.length > CAPY_CARD_ADAPTER.softContextChars) {
    warnings.push(`context is ${overflow.context.length} chars (soft mobile target ${CAPY_CARD_ADAPTER.softContextChars}, hard cap ${CAPY_CARD_ADAPTER.maxContextChars})`);
  }
  wireOptions.forEach((opt, i) => {
    if (opt.does.length > CAPY_CARD_ADAPTER.softDoesChars) warnings.push(`options[${i}].does is ${opt.does.length} chars (soft mobile target ${CAPY_CARD_ADAPTER.softDoesChars})`);
  });

  const cardId = makeCardId(input.title, JSON.stringify([input.surface, input.key ?? '', input.title, wireOptions.map(o => o.label)]));
  return {
    ok: true,
    card: {
      schema_version: 1, card_id: cardId, surface: input.surface, ...(input.key ? { key: input.key.trim() } : {}),
      title: stripMarkdownPlain(input.title), context: overflow.context, options: wireOptions, recommended: recIdx,
      files: overflow.files, warnings, overflowed: overflow.overflowed,
      ...(overflow.overflowContent && overflow.needsWrite ? { overflow_content: overflow.overflowContent } : {}),
      ...(overflow.needsWrite !== undefined ? { needs_write: overflow.needsWrite } : {}),
    },
  };
}

/** Validate an already-rendered Capy wire payload (read-only audit for fleet sweeps). */
export function validateWireCard(raw: unknown, opts: ValidateWireOptions = {}): WireValidationResult {
  const issues: string[] = [];
  const warnings: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'APPROVAL_CARD_INVALID', message: 'wire payload must be a JSON object', issues: ['wire payload must be a JSON object'], warnings };
  }
  const p = raw as Partial<ApprovalCardWirePayload>;
  const surface = opts.surface ?? p.surface;
  if (surface === 'captain' && !isNonEmpty(p.key)) issues.push('key is required on captain surface');
  if (surface === 'crew' && p.key !== undefined) issues.push('key is forbidden on crew surface');
  if (!isNonEmpty(p.title)) issues.push('title is required');
  else if (p.title.trim().length > CAPY_CARD_ADAPTER.maxTitleChars) issues.push(`title exceeds ${CAPY_CARD_ADAPTER.maxTitleChars} chars`);
  if (!isNonEmpty(p.context)) issues.push('context is required');
  else if (p.context.length > CAPY_CARD_ADAPTER.maxContextChars) issues.push(`context exceeds ${CAPY_CARD_ADAPTER.maxContextChars} chars (${p.context.length})`);
  if (p.files !== undefined && (!Array.isArray(p.files) || p.files.some(f => typeof f !== 'string') || p.files.length > CAPY_CARD_ADAPTER.maxFiles)) {
    issues.push(`files must be an array of at most ${CAPY_CARD_ADAPTER.maxFiles} strings`);
  }

  const secretFields: Array<[string, string | undefined]> = [['key', p.key], ['title', p.title], ['context', p.context]];
  if (!Array.isArray(p.options) || p.options.length < CAPY_CARD_ADAPTER.minOptions || p.options.length > CAPY_CARD_ADAPTER.maxOptions) {
    issues.push(`options must contain ${CAPY_CARD_ADAPTER.minOptions} to ${CAPY_CARD_ADAPTER.maxOptions} entries`);
  } else {
    const seen = new Set<string>();
    p.options.forEach((opt, i) => {
      if (!opt || typeof opt !== 'object') { issues.push(`options[${i}] must be an object`); return; }
      secretFields.push([`options[${i}].label`, opt.label], [`options[${i}].does`, opt.does]);
      if (!isNonEmpty(opt.label)) issues.push(`options[${i}].label is required`);
      else {
        const lbl = opt.label.trim();
        if (lbl.length > CAPY_CARD_ADAPTER.maxLabelChars) issues.push(`options[${i}].label exceeds ${CAPY_CARD_ADAPTER.maxLabelChars} chars`);
        const wc = wordCount(lbl);
        if (wc < 1 || wc > CAPY_CARD_ADAPTER.maxLabelWords) issues.push(`options[${i}].label must be 1-${CAPY_CARD_ADAPTER.maxLabelWords} words`);
        if (seen.has(lbl.toLowerCase())) issues.push(`duplicate option label: "${lbl}"`);
        seen.add(lbl.toLowerCase());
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
  const secretRes = scanCardSecrets(secretFields, opts.processEnv);
  if (!secretRes.ok) return { ...secretRes, warnings };

  if (isNonEmpty(p.context)) {
    const ctx = p.context;
    const allText = [p.title ?? '', ctx, ...(Array.isArray(p.options) ? p.options.map(o => `${o?.label ?? ''} ${o?.does ?? ''}`) : [])].join('\n');
    const sh = detectInternalShorthand(allText, opts.runScope);
    issues.push(...sh.errors);
    warnings.push(...sh.warnings);
    if (!/\brecommend/i.test(ctx)) issues.push('context missing recommendation');
    const hasMarkers = ctx.includes(PRO_MARKER) && (ctx.includes(CON_MARKER) || ctx.includes(HARD_STOP_ESCAPE));
    if (!hasMarkers && !(/\bpros?\b/i.test(ctx) && /\bcons?\b/i.test(ctx))) issues.push('context missing structured pros and cons (✅/❌)');
    if (!/\b(?:10|[1-9])\/10\b/.test(ctx) && !/\bN\/A\b|options differ in kind/i.test(ctx)) issues.push('context missing X/10 completeness score or N/A kind note');
    if (!/\b(?:cost|effort|time|free|budget|token|min|hour|day)\b|\$\d/i.test(ctx)) issues.push('context missing effort/cost');
    if (!/\b(?:risk|reversib|irreversib|rollback|one-way|undo|safe)\b/i.test(ctx)) issues.push('context missing risk/reversibility');
    if (!/\b(?:wait|skip|delay|undone|consequence|blocked|stays?\s+paused)\b/i.test(ctx)) issues.push('context missing wait impact or consequences');
    if (ctx.length > CAPY_CARD_ADAPTER.softContextChars) warnings.push(`context is ${ctx.length} chars (soft target ${CAPY_CARD_ADAPTER.softContextChars})`);
  }
  return issues.length ? { ok: false, code: 'APPROVAL_CARD_INVALID', message: issues.join('; '), issues, warnings } : { ok: true, warnings };
}

function scrubGateText(text: string, runId?: string): string {
  let out = text.replace(/\s*\[[^\]]*\]\s*$/g, '').replace(PATH_FILE_LINE_RE, ' ').replace(MIXED_HEX_SHA_RE, '').replace(INTERNAL_CODE_RE, '').replace(FORBIDDEN_INTERNAL_RE, 'review round');
  if (runId) out = out.replace(new RegExp(escapeRe(runId), 'g'), 'this run');
  return out.replace(/\s+/g, ' ').trim();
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

function buildGateCardOptions(p1: GateItem, p1RecKey: string, planChangesCount: number, costText: string): ApprovalCardOptionInput[] {
  const hasKey = (k: string) => p1.options.some(o => o.key === k);
  const options: ApprovalCardOptionInput[] = [];
  if (p1RecKey === 'b' && hasKey('b')) {
    options.push({
      label: 'Approve + fixes', completeness: 'N/A', scope_tag: 'balanced', token: 'rec',
      accomplishes: `Approve the plan and apply all ${planChangesCount || 1} recommended review fixes, then build.`,
      leaves_undone: 'Deferred follow-up items stay out of this PR.',
      pro: 'Applies every reviewer fix and starts building in one tap.',
      con: 'Adopts every recommended change at once unless you type an override.',
      effort: 'One tap; build starts right after folding fixes', cost: costText,
      risk: 'Low — branch-local work reviewed before merge', reversible: 'Yes — reversible before merge or by reverting the PR',
    });
    if (hasKey('a')) {
      options.push({
        label: 'Approve as-is', completeness: 'N/A', scope_tag: 'direct', token: 'as-is',
        accomplishes: 'Approve the written plan without adding the recommended review fixes.',
        leaves_undone: `Skips ${planChangesCount || 1} recommended review fix${planChangesCount === 1 ? '' : 'es'}.`,
        pro: 'Builds immediately without waiting for plan revisions.',
        con: 'Leaves open review suggestions unaddressed in this pass.',
        effort: 'One tap; immediate build', cost: costText,
        risk: 'Medium — skips reviewer suggestions', reversible: 'Yes — can follow up in a later PR',
      });
    }
  } else {
    options.push({
      label: 'Approve plan', completeness: 'N/A', scope_tag: 'balanced', token: 'rec',
      accomplishes: 'Approve the reviewed plan and start building with every recommendation.',
      leaves_undone: 'Deferred follow-up items stay out of this PR.',
      pro: 'Moves straight from approved plan into building in one tap.',
      con: 'Locks in the current reviewed scope unless you reply with an override.',
      effort: 'One tap; build starts immediately', cost: costText,
      risk: 'Low — branch-local work reviewed before merge', reversible: 'Yes — reversible before merge or by reverting the PR',
    });
  }
  if (hasKey('d') && options.length < 4) {
    options.push({
      label: 'Rerun review', completeness: 'N/A', scope_tag: 'hold', token: 'as-is except p1d',
      accomplishes: 'Send the plan back for another review round before any code is written.',
      leaves_undone: 'No code is built until the new review round finishes.',
      pro: 'Catches deeper design issues before spending build effort.',
      con: 'Adds another review round and delays starting implementation.',
      effort: 'One extra review pass', cost: 'Additional review tokens; zero build spend yet',
      risk: 'Low — delays delivery only', reversible: 'Yes — you can approve on the next gate',
    });
  }
  if (hasKey('e') && options.length < 4) {
    options.push({
      label: 'Reject plan', completeness: 'N/A', scope_tag: 'hold', token: 'as-is except p1e',
      accomplishes: 'Stop this plan now without writing code or opening a PR.',
      leaves_undone: 'The problem stays unfixed until a new plan is proposed.',
      pro: 'Avoids spending any build or review time on the wrong direction.',
      con: 'Work pauses completely and must be replanned to move forward.',
      effort: 'Zero build effort', cost: '$0 further spend',
      risk: 'Low — nothing in the repo changes', reversible: 'Yes — can restart planning later',
    });
  }
  if (options.length < 2) {
    const alt = p1.options.find(o => o.key !== p1RecKey) ?? p1.options[1];
    if (alt) {
      options.push({
        label: 'Hold plan', completeness: 'N/A', scope_tag: 'hold', token: `as-is except p1${alt.key}`,
        accomplishes: summarizePlain(alt.text, 120, 'Take the alternate plan option.'),
        leaves_undone: 'Recommended plan changes are not applied yet.',
        pro: 'Lets you pick the alternate path without approving the default.',
        con: 'Delays building along the recommended path.',
        effort: 'One tap', cost: '$0 build spend until decided',
        risk: 'Low — delays delivery only', reversible: 'Yes — can approve later',
      });
    }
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
  const p1RecKey = recParsed.choices.find(c => c.id === 'p1')?.chosen ?? p1.recommended;
  const nonP1 = gate.items.filter(i => i.id !== 'p1');
  const approvalItems = nonP1.filter(i => i.kind === 'approval');
  const planChanges = nonP1.filter(i => {
    const ch = recParsed.choices.find(c => c.id === i.id)?.chosen ?? i.recommended;
    return i.options.find(o => o.key === ch)?.changes_plan === true;
  });

  const cleanPlanTitle = scrubGateText(opts.title, gate.run) || 'this plan';
  const { clipped: cardTitle, wasClipped } = clipWordBoundary(`Approve plan: ${cleanPlanTitle}`, CAPY_CARD_ADAPTER.maxTitleChars);
  const costText = summarizePlain(opts.costSentence, 180, 'Standard build and review effort; no extra external spend.', gate.run);
  const changesSummary = planChanges.length
    ? `Includes ${planChanges.length} recommended review fix${planChanges.length === 1 ? '' : 'es'} before build.`
    : 'Plan is already clean with no extra review changes needed.';
  const options = buildGateCardOptions(p1, p1RecKey, planChanges.length, costText);
  const surface: ApprovalCardSurface = opts.surface ?? 'captain';

  const eli10Parts = [
    wasClipped ? `Full title: ${clipWordBoundary(cleanPlanTitle, 180).clipped}.` : '',
    summarizePlain(opts.eli5?.summary, 420, `Approve whether to build "${clipWordBoundary(cleanPlanTitle, 140).clipped}". ${changesSummary}`, gate.run),
    approvalItems.length
      ? `Includes ${approvalItems.length} gate item${approvalItems.length === 1 ? '' : 's'}: ${approvalItems.slice(0, 4).map(i => summarizePlain(i.title, 70, 'item', gate.run)).join('; ')}${approvalItems.length > 4 ? ` (+${approvalItems.length - 4} more in supporting detail)` : ''}.`
      : '',
    p1.options.some(o => o.key === 'c')
      ? `To ask questions or change individual items instead, type a custom answer (for example "${choiceId}: A2" or your question).`
      : '',
  ].filter(Boolean);

  const detailBlocks = [
    wasClipped ? `## Full plan title\n${cleanPlanTitle}` : '',
    opts.eli5?.before_after?.trim() ? `## Before -> after\n${scrubGateText(opts.eli5.before_after, gate.run)}` : '',
    opts.eli5?.why?.trim() ? `## Why it matters\n${scrubGateText(opts.eli5.why, gate.run)}` : '',
    opts.eli5?.decisions?.trim() ? `## Big decisions\n${scrubGateText(opts.eli5.decisions, gate.run)}` : '',
    approvalItems.length
      ? `## Gate approval items (${approvalItems.length})\n${approvalItems.map((item, idx) => `${idx + 1}. ${scrubGateText(item.title, gate.run)} (recommended: ${scrubGateText(item.options.find(o => o.key === item.recommended)?.text ?? item.recommended, gate.run)})`).join('\n')}`
      : '',
  ].filter(Boolean);

  const input: ApprovalCardInput = {
    schema_version: 1, surface,
    ...(surface === 'captain' ? { key: `plan-${alphaSlug(choiceId, 24)}-${alphaHash8(recHash(gate))}` } : {}),
    title: cardTitle, eli10: eli10Parts.join(' '),
    if_we_wait: 'Building stays paused until you approve; no repo changes ship yet.',
    recommendation: { label: options[0]!.label, why: summarizePlain(p1.recommended_basis, 180, changesSummary, gate.run) },
    risk_reversibility: 'Branch-local work reviewed before merge; reversible by reverting the PR or rejecting now.',
    net: `One tap takes the recommended path (${options[0]!.label}) vs holding or changing scope before build.`,
    ...(detailBlocks.length ? { supporting_detail: detailBlocks.join('\n\n') } : {}),
    recommended: 0, options,
  };
  return formatApprovalCard(input, { write: opts.write, overflowDir: opts.overflowDir, processEnv: opts.processEnv, runScope: { runId: gate.run } });
}
