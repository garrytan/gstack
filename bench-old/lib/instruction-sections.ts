/**
 * instruction-sections: the sections gstack wrote into people's CLAUDE.md and
 * AGENTS.md, and how to shorten them without touching a line someone else wrote.
 *
 * WRITTEN lists every version gstack ever wrote as "lines:sha256" of its
 * non-empty lines, trimmed and with inner spaces collapsed (taken from git
 * history, March to December 2026). A section counts as gstack's
 * own only when its text matches one of them exactly. Anything else was edited
 * and stays as it is.
 */
import { createHash } from 'node:crypto';

export type SectionKind = 'routing' | 'gbrain-search' | 'gbrain-config' | 'team' | 'design';
export interface SectionChange { kind: SectionKind; action: 'shortened' | 'removed' | 'kept'; heading: string; line: number }

export const GBRAIN_LINE = 'If `gbrain` is installed, find code by meaning with `gbrain search "<words>"`, and where a symbol is defined or called with `gbrain code-def <name>` and `gbrain code-callers <name>`. For exact text use grep. `/sync-gbrain` refreshes the index.';
export const DESIGN_SECTION = "## Design System\nRead DESIGN.md before visual work, and ask before departing from it.";

const WRITTEN: Record<Exclude<SectionKind, 'gbrain-config'>, string> = {
  routing: '15:d545f7867c236dc5 18:1ae56e3a957d0169 17:804dc0517e243216 38:fdf3a130f86c08cf 15:c2ab3d57c17b042c 16:2b5f6349dd1f20ba 16:5938533eeada7f0f 16:6fadd8919bce6aec 16:9c076505beb43b7b 16:dd7e24d3e31d5eb2 16:6daf96643c65fe3c 17:dadaa557859bb1ef 17:dc8481d8dff87cca 8:8870b32c97b8ffab',
  'gbrain-search': '19:3fe4b802e87d53cf 28:dda06e8439ce1e33 33:640391db2d725ef3 39:706f264351de00e1 40:a9462eb5ef8bd61e 40:0e5bdaa1e39c8fcb 44:dd91b4f6a5969c40 45:b6611e7e3e01bb50 49:b2c2ef54c2d32961',
  team: '17:fd9f24ddeef21770 9:14d55b2233ab9716 22:e1da9114931938ad 22:d899f2b269673b07 22:2a26b093ea235d82 22:9b99003c01e6c7f7 27:df42642f0c7f6b95 9:b8feb5059afc225a 27:ab207811241fa00f 9:8eaa7151c54e85c2 27:1c0f54eacf3aff53 9:46246dab72209393 30:469190ccb6f3c7b5 9:50e64c3424fc9733 30:c2f839c01b6f9836',
  design: '5:3391cd7d1673dea1 4:c5ac3faa01a73290',
};

const HEADINGS: Array<[RegExp, SectionKind]> = [
  [/^## Skill routing$/, 'routing'],
  [/^## GBrain Search Guidance \(configured by \/sync-gbrain\)$/, 'gbrain-search'],
  [/^## GBrain Configuration \(configured by \/setup-gbrain\)$/, 'gbrain-config'],
  [/^## gstack \((recommended|REQUIRED — global install)\)$/, 'team'],
  [/^## Design System$/, 'design'],
];

const MARKER = /^<!-- (gstack-gbrain-search-guidance:(start|end)|gstack:(begin|end) team-init.*) -->$/;
const BEGIN_TEAM = /^<!-- gstack:begin team-init.* -->$/;
const END_MARKER: Partial<Record<SectionKind, string>> = {
  'gbrain-search': '<!-- gstack-gbrain-search-guidance:end -->',
  team: '<!-- gstack:end team-init -->',
};

const CONFIG_LINE = [
  /^- Mode: (remote-http|local-stdio)$/,
  /^- MCP URL: \S+$/,
  /^- Server version: (gbrain )?v?\S+( \(from Step 4c verify\))?$/,
  /^- Engine: (pglite|postgres|supabase)$/i,
  /^- Config file: ~\/\.gbrain\/config\.json \(mode 0600\)$/,
  /^- Setup date: [\d-]+$/,
  /^- MCP registered: (yes|no|none|Claude Code|Codex|Claude Code(,| and|, and) Codex)( \(user scope\))?$/,
  /^- Token: (stored in ~\/\.claude\.json \(do not commit; never written to CLAUDE\.md\)|Claude Code keeps it in ~\/\.claude\.json; Codex reads GBRAIN_MCP_TOKEN at launch \(do not commit; never written to CLAUDE\.md or AGENTS\.md\))$/,
  /^- Artifacts repo: \S+$/,
  /^- (Artifacts|Memory) sync: (off|artifacts-only|full)$/,
  /^- Current repo policy: (read-write|read-only|deny|unset)$/,
];

const clean = (line: string) => line.trim().replace(/\s+/g, ' ');

/** The line after gstack's own text that starts at `heading`, or -1 when no version matches. */
function ownEnd(lines: string[], heading: number, kind: SectionKind): number {
  const text: Array<{ at: number; line: string }> = [];
  for (let at = heading; at < lines.length && text.length < 60; at++) {
    const line = clean(lines[at]!);
    if (line && !MARKER.test(line)) text.push({ at, line });
  }
  if (kind === 'gbrain-config') {
    const last = text.findIndex(t => t.line.startsWith('- Current repo policy: '));
    if (last < 5 || !text.slice(1, last + 1).every(t => CONFIG_LINE.some(re => re.test(t.line)))) return -1;
    return text[last]!.at + 1;
  }
  const versions = WRITTEN[kind].split(' ').map(v => v.split(':') as [string, string]).sort((a, b) => Number(b[0]) - Number(a[0]));
  for (const [count, hash] of versions) {
    const n = Number(count);
    if (text.length < n) continue;
    const sha = createHash('sha256').update(text.slice(0, n).map(t => t.line).join('\n')).digest('hex');
    if (sha.startsWith(hash)) return text[n - 1]!.at + 1;
  }
  return -1;
}

/** Shorten gstack's own old sections. `teamSection(mode)` returns the text gstack-team-init writes today. */
export function refreshSections(input: string, teamSection: (mode: 'optional' | 'required') => string): { text: string; changes: SectionChange[] } {
  const eol = input.includes('\r\n') ? '\r\n' : '\n';
  const lines = input.split('\n');
  const out: string[] = [];
  const changes: SectionChange[] = [];
  let fence = '';
  for (let i = 0; i < lines.length; i++) {
    const line = clean(lines[i]!);
    const mark = /^(`{3,}|~{3,})/.exec(line)?.[1] ?? '';
    if (fence ? mark.startsWith(fence) && line === mark : mark) fence = fence ? '' : mark;
    const kind = fence ? undefined : HEADINGS.find(([re]) => re.test(line))?.[1];
    if (!kind) { out.push(lines[i]!); continue; }

    let end = ownEnd(lines, i, kind);
    const endMarker = END_MARKER[kind];
    if (end > 0 && endMarker) {
      let next = end;
      while (next < lines.length && !clean(lines[next]!)) next++;
      const closes = lines.findIndex((l, at) => at >= end && clean(l) === endMarker);
      if (next < lines.length && next === closes) end = next + 1;
      else if (closes >= 0) end = -1;
    }
    // Text directly under the last line belongs to the section: someone added to it.
    if (end > 0 && end < lines.length && clean(lines[end]!) && !/^(#|<!--)/.test(clean(lines[end]!)) && !(endMarker && clean(lines[end - 1]!) === endMarker)) end = -1;
    if (end < 0) {
      const short = kind === 'team' && lines.slice(i + 1, i + 4).some(l => clean(l) === endMarker);
      if (kind !== 'design' && !short) changes.push({ kind, action: 'kept', heading: line, line: i + 1 });
      out.push(lines[i]!);
      continue;
    }

    if (kind === 'team' && out.length && BEGIN_TEAM.test(clean(out.at(-1)!))) out.pop();
    let text = '';
    if (kind === 'team') text = teamSection(line.includes('REQUIRED') ? 'required' : 'optional').trimEnd();
    if (kind === 'design') text = DESIGN_SECTION;
    if (kind === 'gbrain-search' && !input.includes(GBRAIN_LINE)) text = GBRAIN_LINE;
    changes.push({ kind, action: text ? 'shortened' : 'removed', heading: line, line: i + 1 });
    if (text) out.push(...text.split('\n').map(l => (eol === '\r\n' ? l + '\r' : l)));
    else {
      while (end < lines.length - 1 && !clean(lines[end]!)) end++;
      if (end >= lines.length - 1 && !clean(lines[lines.length - 1]!)) while (out.length > 1 && !clean(out.at(-1)!)) out.pop();
    }
    i = end - 1;
    if (text && end === lines.length && !input.endsWith('\n')) out[out.length - 1] = out.at(-1)!.replace(/\r$/, '');
  }
  return { text: changes.some(c => c.action !== 'kept') ? out.join('\n') : input, changes };
}

/** Add the one line about gbrain, unless the file already tells the agent about gbrain search. */
export function addGbrainLine(input: string): string {
  if (/gbrain (search|query)\b/.test(input)) return input;
  const eol = input.includes('\r\n') ? '\r\n' : '\n';
  if (!input.trim()) return GBRAIN_LINE + eol;
  return input + (input.endsWith('\n') ? eol : eol + eol) + GBRAIN_LINE + eol;
}
