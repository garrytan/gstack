/**
 * The key check for pages gstack-memory-ingest writes to the brain. A line that
 * may hold a password or key is left out of the page; the file it came from is
 * never changed.
 */

import { normalizeWithMap, scan } from "./redact-engine";

export const LEFT_OUT = "[left out by gstack: this line may hold a password or key]";

/** Raise this when the check below finds more, and stored pages are read once more. */
export const KEY_CHECK_VERSION = 1;

const SCAN_MAX_BYTES = 16 * 1024 * 1024;
const MAX_PASSES = 4;
const ESCAPE_DEPTH = 3;
const KEY_BLOCK_START = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY[A-Z ]{0,40}-----/;
const KEY_BLOCK_END = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY[A-Z ]{0,40}-----/;
const KEY_BLOCK_MAX_LINES = 200;
const KEY_BLOCK_TEXT = /^[A-Za-z0-9+/=]*(?:\\[nr])*["'`,]*$/;
const KEY_BLOCK_HEADER = /^(?:Proc-Type|DEK-Info|Version|Comment|Hash|Charset|MessageID):/;
const NAMED_VALUE = /(?:(password|passwd|passphrase|passcode|secret|token|(?:api|access|signing|private|encryption|master|client|auth|webhook)[ _-]?key|credentials?)["'`*)\]]*\s*(?:\b(?:is|was)\b\s?:?|:?=|[:|])|(?<![a-z])(pass|pwd)["']?\s*[:=])["'`*(\s]*([^\s"'`]{8,})/gi;
/** A quoted value of several words: `the password is "..."`, `passphrase: "..."`. */
const NAMED_PHRASE = /(?:pass(?:word|wd|code)["'`*)\]]*\s*\b(?:is|was)\b\s?:?|passphrase["'`*)\]]*\s*(?:\b(?:is|was)\b\s?:?|[:=|]))[*\s]*(["'`])(?=[^"'`]*\S\s+\S)[^"'`]{8,}\1/i;
/** `password: "correct horse battery staple"`, told from a label or a hint by its plain words. */
const ASSIGNED_PHRASE = /pass(?:word|wd|code)["'`*)\]]*\s*[:=][*\s]*(["'`])((?:(?!\1|\$[{(A-Z_])[^\s<{]){1,40}(?: (?:(?!\1|\$[{(A-Z_])[^\s<{]){1,40}){1,9})\1/gi;
const PLAIN_WORDS = /^[a-z]{3,}(?:[ -][a-z]{3,}){3,}$/i;
const HINT_WORD = /\b(?:your|you|the|this|that|enter|type|must|should|please|for|and|not|new|with|least|from|required|characters|password|incorrect|invalid|match|forgot|reset|same)\b/i;
/** `Authorization: Basic ...` and `curl -u name:password`. */
const BASIC_LOGIN = /\bauthorization["']?\s{0,4}[:=]\s{0,4}["']?basic\s{1,4}[a-z0-9+/=]{8,}|\bcurl\b[^\n]{0,400}?\s(?:-u|--user)[\s=]{1,4}["']?[^:\s"'$<{]{1,100}:[^\s"'$<{]{6,}/i;
/** What people say about a value instead of the value: how it is stored, or where. */
const NOT_A_VALUE = /^(?:(?:hmac-)?sha-?\d+|base\d+|utf-?\d+|md5|1password|argon2(?:id?)?|pbkdf2|oauth-?2|(?:aes|rsa|hs|rs|es)-?\d+|ed25519|x509|pkcs\d*)(?:-[a-z]+)*$/i;

/** "the password is Sunshine-42x": a named value that is neither a word, a path or address, nor code. */
function namesCredential(line: string): boolean {
  if (NAMED_PHRASE.test(line) || BASIC_LOGIN.test(line)) return true;
  for (const [, , phrase] of line.matchAll(ASSIGNED_PHRASE)) {
    if (phrase.length >= 8 && !HINT_WORD.test(phrase) && (/[0-9!@#$%^&]/.test(phrase) || PLAIN_WORDS.test(phrase))) return true;
  }
  for (const [, name, short, found] of line.matchAll(NAMED_VALUE)) {
    let value = found.replace(/[.,;:!?*)\]}>]+$/, "");
    if (/[A-Z0-9]/.test(value) && found.startsWith(`${value}!`)) value += "!";
    if (value.length < 8 || NOT_A_VALUE.test(value)) continue;
    if ((short || /^pass/i.test(name)) && /^(?:\d+|[a-z]{3,}(?:-[a-z]{3,}){3,})$/i.test(value)) return true;
    if (!/[a-z]/i.test(value) || !/[0-9!@#$%^&]|={1,2}$/.test(value)) continue;
    if (/^(?:[a-z][a-z0-9+.-]*:\/\/|[$/~.<{[(%\\])/i.test(value)) continue;
    if (/[(){}[\]<>=|]/.test(value.replace(/={1,2}$/, "")) || /^[a-z_$][\w$]*(?:\??\.[a-z_$][\w$]*)+$/i.test(value)) continue;
    return true;
  }
  return false;
}

const ESCAPES: Record<string, string> = { n: "\n", r: "\n", t: "\t", b: " ", f: " " };
const unescape = (text: string) =>
  text.replace(/\\(?:u([0-9a-f]{4})|([\s\S]))/gi, (_, hex, char) => (hex ? String.fromCharCode(parseInt(hex, 16)) : ESCAPES[char] ?? char));

/** Characters nobody sees: one can stand inside a key, or between a word and a key. */
const UNSEEN = /[\0\u200b-\u200d\u2060\ufeff]/g;
const withoutUnseen = (text: string) => (text.search(UNSEEN) < 0 ? [text] : [text.replace(UNSEEN, ""), text.replace(UNSEEN, " ")]);

/** The text inside each JSON string of a line, and inside JSON kept in such a string. */
function jsonStrings(text: string, depth = 0): string[] {
  if (depth > ESCAPE_DEPTH || !text.includes('"')) return [];
  return (text.match(/"(?:[^"\\]|\\[\s\S])*"/g) ?? []).flatMap((quoted) => {
    const inside = unescape(quoted.slice(1, -1));
    return inside.length < 8 ? [] : [inside, ...jsonStrings(inside, depth + 1)];
  });
}

/** What a line says once JSON's quotes and escapes are gone; the check needs a value at the start of a line. */
function unquoted(line: string): string[] {
  const out = jsonStrings(line);
  let text = line;
  if (/^\s*[{[]/.test(text)) out.push(text.replaceAll('"', "\n"));
  for (let depth = 0; depth < ESCAPE_DEPTH && text.includes("\\"); depth++) {
    text = unescape(text);
    out.push(text, text.replaceAll('"', "\n"));
  }
  return out;
}

/** Line numbers (0-based) of `text` the redaction check reports; null when it could not read the text. */
function scannedLines(text: string): number[] | null {
  const result = scan(text, { maxBytes: SCAN_MAX_BYTES });
  if (result.oversize) return null;
  return result.findings
    .filter((finding) => finding.category === "secret" && (finding.tier === "HIGH" || finding.tier === "MEDIUM"))
    .map((finding) => finding.line - 1);
}

/** A line of a key block that has no end: one unbroken piece of text, a header, or nothing. */
function inKeyBlock(line: string): boolean {
  const text = line.trim().replace(/^(?:[^\s:]+:)?\d+[→:|]\s*/, "").replace(/^[>|"'`*+\-\s]+/, "");
  return KEY_BLOCK_TEXT.test(text) || KEY_BLOCK_HEADER.test(text);
}

/** Look-alike and invisible characters replaced the way the redaction check replaces them. */
const plain = (line: string) => (/[^\x00-\x7f]|&/.test(line) ? normalizeWithMap(line).normalized : line);

function secretLines(lines: string[]): Set<number> | null {
  const found = new Set<number>();
  const direct = scannedLines(lines.join("\n"));
  if (!direct) return null;
  for (const at of direct) found.add(at);

  const variants: string[] = [];
  const variantOf: number[] = [];
  const read = lines.map(plain);
  read.forEach((line, at) => {
    if (found.has(at)) return;
    if (namesCredential(line)) {
      found.add(at);
      return;
    }
    for (const variant of unquoted(line).flatMap((text) => text.split("\n")).flatMap(withoutUnseen)) {
      if (namesCredential(variant)) found.add(at);
      variants.push(variant);
      variantOf.push(at);
    }
  });
  if (variants.length > 0) {
    const inside = scannedLines(variants.join("\n"));
    if (!inside) return null;
    for (const at of inside) found.add(variantOf[at]);
  }

  read.forEach((line, start) => {
    if (!KEY_BLOCK_START.test(line)) return;
    found.add(start);
    if (KEY_BLOCK_END.test(line.slice(line.lastIndexOf("-----BEGIN ")))) return;
    const length = read.slice(start + 1, start + 1 + KEY_BLOCK_MAX_LINES).findIndex((next) => KEY_BLOCK_END.test(next));
    if (length >= 0) {
      for (let at = start + 1; at <= start + 1 + length; at++) found.add(at);
    } else {
      for (let at = start + 1; at < lines.length && inKeyBlock(read[at]); at++) if (lines[at].trim()) found.add(at);
    }
  });
  return found;
}

/**
 * `text` without its secret lines, and how many were left out. Null when the
 * check could not finish, so the caller keeps the page back.
 */
export function leaveOutSecrets(text: string): { text: string; leftOut: number } | null {
  const lines = text.replaceAll("\0", "").split("\n");
  const frontmatterEnd = lines[0].trimEnd() === "---" ? lines.findIndex((line, at) => at > 0 && line.trimEnd() === "---") : -1;
  const readings = text.search(UNSEEN) < 0 ? [lines] : [lines, text.replace(UNSEEN, " ").split("\n")];
  let leftOut = 0;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const found = new Set<number>();
    for (const reading of readings) {
      const at = secretLines(reading);
      if (!at) return null;
      at.forEach((line) => found.add(line));
    }
    if (found.size === 0) return { text: leftOut > 0 ? lines.join("\n") : text, leftOut };
    for (const at of found) for (const reading of readings) reading[at] = at < frontmatterEnd ? `# ${LEFT_OUT}` : LEFT_OUT;
    leftOut += found.size;
  }
  return null;
}

/** A body cut at the page limit can end inside a key too short to recognize, so its last piece goes. */
export function dropCutWord(body: string): string {
  let end = body.length;
  while (end > 0 && !/[\s",;]/.test(body[end - 1])) end--;
  return body.slice(0, end);
}
