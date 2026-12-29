/** diff-header — the file name in a git diff header, read once for every parser of git's patches. */

/**
 * GST-3528: the file a `+++ ` header names, or '' when it is not under `b/`.
 * Git C-quotes a path holding a non-ASCII byte, a quote, a backslash or a
 * control character (`+++ "b/cl\\303\\251.rs"`: octal bytes of UTF-8 and
 * `\\t`-style escapes), and ends an unquoted path holding a space with a tab
 * (`+++ b/my file.rs<TAB>`). Reading either raw gave the scanner no file
 * type, so every path-scoped rule skipped it.
 */
export function diffHeaderPath(line: string): string {
  const raw = line.slice(4);
  if (!raw.startsWith('"')) return raw.startsWith('b/') ? raw.replace(/\t$/, '').slice(2) : '';
  const bytes: number[] = [];
  const chars = Array.from(raw);
  for (let i = 1; i < chars.length; i++) {
    const c = chars[i]!;
    if (c === '"') { const name = new TextDecoder().decode(Uint8Array.from(bytes)); return name.startsWith('b/') ? name.slice(2) : ''; }
    if (c !== '\\') { bytes.push(...new TextEncoder().encode(c)); continue; }
    const next = chars[++i] ?? '';
    if (/^[0-7]{3}$/.test(chars.slice(i, i + 3).join(''))) { bytes.push(parseInt(chars.slice(i, i + 3).join(''), 8)); i += 2; continue; }
    bytes.push(({ a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 } as Record<string, number>)[next] ?? next.charCodeAt(0));
  }
  return '';
}
