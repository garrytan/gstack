/**
 * The key check for files gstack-brain-sync publishes.
 *
 *   bun run lib/brain-sync-lines.ts <diff> <names> <hits>
 *
 * <diff> is `git diff --cached --no-renames --text --no-textconv -U3`, <names>
 * the NUL-separated `git diff --cached --no-renames --name-only -z` of the
 * same index. Appends "password-or-key\t<path>" to <hits> for each file not
 * listed there yet that adds a line lib/memory-page-secrets leaves out of a
 * page. Lines already published do not count. Exits 4 when the diff's sections
 * and the names disagree.
 */

import { appendFileSync, readFileSync } from "fs";
import { leaveOutSecrets } from "./memory-page-secrets";

/** A JSON row with at least one space after each `,` and `:` between its strings, so no value reads on into the next one. */
function spaced(line: string): string {
  try {
    JSON.parse(line);
  } catch {
    return line;
  }
  return line.replace(/"(?:[^"\\]|\\.)*"|[,:](?!\s)/g, (part) => (part.length === 1 ? `${part} ` : part));
}

/** True when one of the hunk's added lines would be left out, or the hunk could not be checked. */
function addsSecret(hunk: string[]): boolean {
  if (!hunk.some((line) => line.startsWith("+"))) return false;
  const text = hunk.map((line) => spaced(line.slice(1)));
  const checked = leaveOutSecrets(text.join("\n"));
  if (!checked) return true;
  if (checked.leftOut === 0) return false;
  const kept = checked.text.split("\n");
  return hunk.some((line, at) => line.startsWith("+") && kept[at] !== text[at].replaceAll("\0", ""));
}

/** Paths (each byte one character) whose section of `diff` adds a secret line; null when sections and names disagree. */
export function pathsAddingSecrets(diff: string, names: string[]): string[] | null {
  const sections: string[][][] = [];
  let hunk: string[] | null = null;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      sections.push([]);
      hunk = null;
    } else if (line.startsWith("@@")) {
      hunk = [];
      sections.at(-1)?.push(hunk);
    } else if (hunk && (line.startsWith("+") || line.startsWith(" "))) {
      hunk.push(line);
    }
  }
  if (sections.length !== names.length) return null;
  return names.filter((name, at) => leaveOutSecrets(Buffer.from(name, "latin1").toString())?.leftOut !== 0 || sections[at].some(addsSecret));
}

if (import.meta.main) {
  const [diff, names, hits] = process.argv.slice(2);
  const found = pathsAddingSecrets(readFileSync(diff, "utf-8"), readFileSync(names, "latin1").split("\0").filter(Boolean));
  if (!found) process.exit(4);
  const listed = new Set(readFileSync(hits, "latin1").split("\n").map((line) => line.slice(line.indexOf("\t") + 1)));
  appendFileSync(hits, found.filter((path) => !listed.has(path)).map((path) => `password-or-key\t${path}\n`).join(""), "latin1");
}
