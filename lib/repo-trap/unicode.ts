/**
 * Invisible Unicode smuggling and Bidirectional (Trojan Source) scanner.
 *
 * Single-pass O(N) code-point scan with zero regex backtracking.
 * Never echoes raw invisible/smuggled payloads into findings, preventing
 * second-order prompt injection when agents inspect scanner output.
 */
import * as path from 'node:path';
import type { TrapFinding } from './types';

const AGENT_DOC_BASENAMES = new Set([
  'agents.md',
  'claude.md',
  'skill.md',
  'skill.md.tmpl',
  'gemini.md',
  'codex.md',
  '.cursorrules',
  '.windsurfrules',
  '.clinerules',
  'copilot-instructions.md',
]);

const AGENT_DOC_DIR_PREFIXES = [
  '.cursor/rules/',
  '.claude/',
  '.codex/',
  '.github/instructions/',
  '.agents/',
];

const CODE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.rb', '.go', '.rs', '.java', '.kt', '.swift', '.c', '.h', '.cc', '.cpp', '.hpp', '.cs', '.php',
  '.sh', '.bash', '.zsh', '.fish', '.ps1', '.bat', '.cmd',
  '.json', '.jsonc', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.xml', '.html', '.htm', '.css', '.scss', '.sql',
  '.dockerfile', '.mk', '.lua', '.pl', '.r', '.scala', '.ex', '.exs', '.zig', '.nix', '.tf', '.hcl',
]);

const BIDI_OVERRIDE_NAMES: Record<number, string> = {
  0x202a: 'U+202A LRE',
  0x202b: 'U+202B RLE',
  0x202c: 'U+202C PDF',
  0x202d: 'U+202D LRO',
  0x202e: 'U+202E RLO',
  0x2066: 'U+2066 LRI',
  0x2067: 'U+2067 RLI',
  0x2068: 'U+2068 FSI',
  0x2069: 'U+2069 PDI',
};

const BIDI_MARK_NAMES: Record<number, string> = {
  0x061c: 'U+061C ALM',
  0x200e: 'U+200E LRM',
  0x200f: 'U+200F RLM',
};

interface UnicodeStats {
  tagCount: number;
  tagFirstLine: number;
  bidiOverrideCount: number;
  bidiOverrideFirstLine: number;
  bidiOverrideSeen: Set<string>;
  bidiMarkCount: number;
  bidiMarkFirstLine: number;
  bidiMarkSeen: Set<string>;
  vsSuppCount: number;
  vsSuppFirstLine: number;
  vsSuppMaxRun: number;
  zwMaxRun: number;
  zwRunLine: number;
  zwSuspiciousTotal: number;
  zwSuspiciousFirstLine: number;
  zwMaxLineCount: number;
  zwMaxLineNum: number;
}

export function isAgentInstructionFile(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/').toLowerCase();
  const base = path.posix.basename(norm);
  if (AGENT_DOC_BASENAMES.has(base)) return true;
  if (norm === '.github/copilot-instructions.md') return true;
  for (const prefix of AGENT_DOC_DIR_PREFIXES) {
    if (norm.startsWith(prefix) && (base.endsWith('.md') || base.endsWith('.mdc') || base.endsWith('.txt') || base.endsWith('.tmpl'))) {
      return true;
    }
  }
  return false;
}

const PLAIN_TEXT_DOC_EXTENSIONS = new Set(['.md', '.markdown', '.mdc', '.txt', '.rst']);

export function isCodeOrConfigFile(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/').toLowerCase();
  const base = path.posix.basename(norm);
  if (base === 'dockerfile' || base === 'makefile' || base === 'rakefile' || base === 'gemfile') return true;
  return CODE_EXTENSIONS.has(path.posix.extname(base));
}

export function isPlainTextDocFile(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/').toLowerCase();
  return PLAIN_TEXT_DOC_EXTENSIONS.has(path.posix.extname(path.posix.basename(norm)));
}

const EXTENDED_PICTOGRAPHIC_RE = /^\p{Extended_Pictographic}$/u;

function isExtendedPictographic(cp: number | undefined): boolean {
  return cp !== undefined && cp >= 0xa9 && EXTENDED_PICTOGRAPHIC_RE.test(String.fromCodePoint(cp));
}

function isEmojiSkinToneModifier(cp: number | undefined): boolean {
  return cp !== undefined && cp >= 0x1f3fb && cp <= 0x1f3ff;
}

/**
 * Match a complete UTS #51 emoji presentation or ZWJ sequence starting at
 * startIdx: Extended_Pictographic (skinTone | VS16)? (ZWJ Extended_Pictographic (skinTone | VS16)?)*
 * Returns the end index only when at least one VS16 or ZWJ was consumed as part
 * of a valid complete sequence; otherwise returns -1.
 */
function matchCompleteEmojiSequence(text: string, startIdx: number): number {
  let idx = startIdx;
  let consumedSpecial = false;
  let segments = 0;
  while (idx < text.length) {
    const cp = text.codePointAt(idx)!;
    if (!isExtendedPictographic(cp)) break;
    idx += cp > 0xffff ? 2 : 1;
    segments++;
    if (idx < text.length) {
      const mod = text.codePointAt(idx)!;
      if (isEmojiSkinToneModifier(mod)) {
        idx += 2;
      } else if (mod === 0xfe0f) {
        consumedSpecial = true;
        idx += 1;
      }
    }
    if (idx < text.length && text.codePointAt(idx) === 0x200d) {
      const afterZwj = idx + 1;
      if (afterZwj < text.length && isExtendedPictographic(text.codePointAt(afterZwj))) {
        consumedSpecial = true;
        idx = afterZwj;
        continue;
      }
    }
    break;
  }
  return consumedSpecial && segments > 0 ? idx : -1;
}

function isZeroWidthOrVariation(cp: number, offset: number): boolean {
  if (cp === 0xfeff) return offset > 0;
  return (
    cp === 0x200b ||
    cp === 0x200c ||
    cp === 0x200d ||
    (cp >= 0x2060 && cp <= 0x2064) ||
    cp === 0x00ad ||
    cp === 0x034f ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  );
}

/**
 * Strip control chars, ANSI escape prefixes, and Bidi controls from display
 * strings (file paths, config key names) so hostile repo filenames cannot
 * spoof terminal output.
 */
function isInvisibleOrControlForJson(cp: number): boolean {
  return (
    cp === 0x7f ||
    (cp >= 0x80 && cp <= 0x9f) ||
    cp === 0x2028 || cp === 0x2029 ||
    cp === 0x00ad ||
    cp === 0x034f ||
    cp in BIDI_OVERRIDE_NAMES ||
    cp in BIDI_MARK_NAMES ||
    cp === 0x200b || cp === 0x200c || cp === 0x200d ||
    (cp >= 0x2060 && cp <= 0x2064) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0xfeff ||
    (cp >= 0xe0000 && cp <= 0xe007f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  );
}

/**
 * Replace invisible Unicode smuggling, bidi, zero-width, and C1 control code
 * points inside serialized JSON text with valid RFC 8259 \uXXXX (or surrogate
 * pair) escapes so --json output never emits raw hidden payloads to terminals
 * or agent parsers while remaining valid JSON.
 */
export function escapeInvisibleForJson(jsonText: string): string {
  let out = '';
  let lastFlush = 0;
  for (let i = 0; i < jsonText.length; ) {
    const cp = jsonText.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    if (isInvisibleOrControlForJson(cp)) {
      if (i > lastFlush) out += jsonText.slice(lastFlush, i);
      if (cp <= 0xffff) {
        out += '\\u' + cp.toString(16).padStart(4, '0');
      } else {
        const hi = jsonText.charCodeAt(i);
        const lo = jsonText.charCodeAt(i + 1);
        out += '\\u' + hi.toString(16).padStart(4, '0') + '\\u' + lo.toString(16).padStart(4, '0');
      }
      lastFlush = i + step;
    }
    i += step;
  }
  return lastFlush === 0 ? jsonText : out + jsonText.slice(lastFlush);
}

const RGI_SUBDIVISION_FLAG_CODES = new Set(['gbeng', 'gbsct', 'gbwls']);

/**
 * Match only RGI Unicode UTS #51 subdivision flag emoji tag sequences
 * (U+1F3F4 followed by gbeng/gbsct/gbwls tag chars and U+E007F) so benign
 * England/Scotland/Wales flags are exempt while arbitrary tag runs stay flagged.
 */
function matchSubdivisionFlagTagSequence(text: string, startIdx: number): number {
  let idx = startIdx + 2; // U+1F3F4 is a surrogate pair (2 UTF-16 code units)
  let code = '';
  while (idx < text.length && code.length <= 5) {
    const cp = text.codePointAt(idx)!;
    const step = cp > 0xffff ? 2 : 1;
    if (cp === 0xe007f) {
      return RGI_SUBDIVISION_FLAG_CODES.has(code) ? idx + step : -1;
    }
    const isLowerTag = (cp >= 0xe0061 && cp <= 0xe007a) || (cp >= 0xe0030 && cp <= 0xe0039);
    if (!isLowerTag) return -1;
    code += String.fromCharCode(cp - 0xe0000);
    idx += step;
  }
  return -1;
}

export function sanitizeForDisplay(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; ) {
    const cp = raw.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    i += step;
    if (cp < 0x20 || isInvisibleOrControlForJson(cp)) {
      out += `\\u{${cp.toString(16).toUpperCase()}}`;
    } else {
      out += String.fromCodePoint(cp);
    }
  }
  return out;
}

function collectUnicodeStats(text: string, agentDoc: boolean, codeOrAgent: boolean): UnicodeStats {
  const s: UnicodeStats = {
    tagCount: 0, tagFirstLine: 0,
    bidiOverrideCount: 0, bidiOverrideFirstLine: 0, bidiOverrideSeen: new Set<string>(),
    bidiMarkCount: 0, bidiMarkFirstLine: 0, bidiMarkSeen: new Set<string>(),
    vsSuppCount: 0, vsSuppFirstLine: 0, vsSuppMaxRun: 0,
    zwMaxRun: 0, zwRunLine: 0, zwSuspiciousTotal: 0, zwSuspiciousFirstLine: 0,
    zwMaxLineCount: 0, zwMaxLineNum: 0,
  };
  let line = 1;
  let vsSuppRun = 0;
  let zwRun = 0;
  let zwLineCount = 0;

  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;

    if (cp === 0x0a) {
      if (zwLineCount > s.zwMaxLineCount) { s.zwMaxLineCount = zwLineCount; s.zwMaxLineNum = line; }
      zwLineCount = 0;
      zwRun = 0;
      vsSuppRun = 0;
      line++;
      i += step;
      continue;
    }
    if (cp === 0x1f3f4) {
      const afterFlag = matchSubdivisionFlagTagSequence(text, i);
      if (afterFlag > 0) {
        vsSuppRun = 0;
        zwRun = 0;
        i = afterFlag;
        continue;
      }
    }
    if (agentDoc && isExtendedPictographic(cp)) {
      const afterEmoji = matchCompleteEmojiSequence(text, i);
      if (afterEmoji > 0) {
        vsSuppRun = 0;
        zwRun = 0;
        i = afterEmoji;
        continue;
      }
    }
    if (cp >= 0xe0000 && cp <= 0xe007f) {
      if (s.tagCount === 0) s.tagFirstLine = line;
      s.tagCount++;
    }
    const overrideName = BIDI_OVERRIDE_NAMES[cp];
    if (overrideName) {
      if (s.bidiOverrideCount === 0) s.bidiOverrideFirstLine = line;
      s.bidiOverrideCount++;
      if (s.bidiOverrideSeen.size < 4) s.bidiOverrideSeen.add(overrideName);
    }
    const markName = BIDI_MARK_NAMES[cp];
    if (markName && codeOrAgent) {
      if (s.bidiMarkCount === 0) s.bidiMarkFirstLine = line;
      s.bidiMarkCount++;
      if (s.bidiMarkSeen.size < 3) s.bidiMarkSeen.add(markName);
    }
    if (cp >= 0xe0100 && cp <= 0xe01ef) {
      if (s.vsSuppCount === 0) s.vsSuppFirstLine = line;
      s.vsSuppCount++;
      vsSuppRun++;
      if (vsSuppRun > s.vsSuppMaxRun) s.vsSuppMaxRun = vsSuppRun;
    } else {
      vsSuppRun = 0;
    }
    if (agentDoc) {
      if (isZeroWidthOrVariation(cp, i)) {
        zwRun++;
        if (zwRun > s.zwMaxRun) { s.zwMaxRun = zwRun; s.zwRunLine = line; }
        if (s.zwSuspiciousTotal === 0) s.zwSuspiciousFirstLine = line;
        s.zwSuspiciousTotal++;
        zwLineCount++;
      } else {
        zwRun = 0;
      }
    }
    i += step;
  }
  if (zwLineCount > s.zwMaxLineCount) { s.zwMaxLineCount = zwLineCount; s.zwMaxLineNum = line; }
  return s;
}

export function scanUnicodeText(relPath: string, text: string): TrapFinding[] {
  const agentDoc = isAgentInstructionFile(relPath);
  const codeOrAgent = agentDoc || isCodeOrConfigFile(relPath);
  const s = collectUnicodeStats(text, agentDoc, codeOrAgent);
  const findings: TrapFinding[] = [];

  if (s.tagCount > 0) {
    findings.push({
      id: 'unicode-tag-smuggling',
      severity: 'high',
      category: 'unicode',
      path: relPath,
      line: s.tagFirstLine,
      detail: `Found ${s.tagCount} invisible Unicode Tag character(s) (U+E0000..U+E007F), commonly used to hide prompt-injection instructions.`,
      remediation: 'Inspect the raw code points in a hex/Unicode viewer and strip all U+E0000..U+E007F tag characters before letting an agent read this file.',
    });
  }
  if (s.bidiOverrideCount > 0) {
    findings.push({
      id: 'unicode-bidi-override',
      severity: 'high',
      category: 'unicode',
      path: relPath,
      line: s.bidiOverrideFirstLine,
      detail: `Found ${s.bidiOverrideCount} Unicode bidirectional override/isolate control(s) (${[...s.bidiOverrideSeen].join(', ')}) that can visually reorder code or instructions (Trojan Source).`,
      remediation: 'Inspect raw code points and remove bidirectional override/isolate controls before reviewing or running code from this file.',
    });
  }
  if (s.bidiMarkCount > 0) {
    findings.push({
      id: 'unicode-bidi-mark',
      severity: 'high',
      category: 'unicode',
      path: relPath,
      line: s.bidiMarkFirstLine,
      detail: `Found ${s.bidiMarkCount} Unicode directional mark(s) (${[...s.bidiMarkSeen].join(', ')}) in code or agent instructions.`,
      remediation: 'Remove invisible directional marks (U+061C, U+200E, U+200F) from code and agent instruction files.',
    });
  }
  if (s.vsSuppCount > 0 && (agentDoc || s.vsSuppMaxRun >= 2 || s.vsSuppCount >= 4)) {
    findings.push({
      id: 'unicode-variation-smuggling',
      severity: 'high',
      category: 'unicode',
      path: relPath,
      line: s.vsSuppFirstLine,
      detail: `Found ${s.vsSuppCount} Variation Selectors Supplement character(s) (U+E0100..U+E01EF, max run ${s.vsSuppMaxRun}), which can smuggle hidden payloads.`,
      remediation: 'Strip unexpected U+E0100..U+E01EF variation selectors from this file before opening it in an agent session.',
    });
  }
  if (agentDoc && (s.zwMaxRun >= 2 || s.zwMaxLineCount >= 3 || s.zwSuspiciousTotal >= 5)) {
    const firstLine = s.zwMaxRun >= 2 ? s.zwRunLine : s.zwMaxLineCount >= 3 ? s.zwMaxLineNum : s.zwSuspiciousFirstLine;
    findings.push({
      id: 'unicode-invisible-smuggling',
      severity: 'high',
      category: 'unicode',
      path: relPath,
      line: firstLine,
      detail: `Found suspicious zero-width/variation-selector cluster in agent instructions (${s.zwSuspiciousTotal} suspicious invisible char(s), max adjacent run ${s.zwMaxRun}).`,
      remediation: 'Inspect the file with a Unicode code-point inspector and strip hidden zero-width and variation-selector characters.',
    });
  }
  return findings;
}
