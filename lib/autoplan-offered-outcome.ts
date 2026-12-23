/**
 * autoplan-offered-outcome: every /autoplan plan names a bigger outcome it does not build
 * (`Bigger outcome (recommended off): …`). Size, risk and research grading reads the plan without it.
 */
const ITEM = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]/;
const OFFER = /^([ \t]*)((?:[-*+]|\d+[.)])[ \t]+)?\**Bigger outcome\b/i;

/** Drops each offered item: its first line up to a blank line, a heading, or a list item not nested under it. An adopted outcome stays. */
export function stripOfferedOutcome(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length;) {
    const head = OFFER.exec(lines[i]!);
    let end = i + 1;
    if (head) {
      const nested = head[2] ? head[1]!.length + head[2].length : Infinity;
      while (end < lines.length && lines[end]!.trim() && !/^\s*#/.test(lines[end]!) && !(ITEM.test(lines[end]!) && lines[end]!.search(/\S/) < nested)) end++;
    }
    const item = lines.slice(i, end);
    if (!head || !/recommended off/i.test(item.join(' '))) out.push(...item);
    i = end;
  }
  return out.join('\n');
}
