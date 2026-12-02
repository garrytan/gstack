/**
 * Shared-preamble hoist (#3199, GSTA-96; slimmed GST-4723 / scale-v2 B1.2a).
 *
 * By default (lean loadout, all model rungs), every tier 2+ skill's
 * `sections/preamble.md` is a <= 350-token (<= 1,400-byte) hot-path stub
 * carrying ONLY essential pinned ground rules (Claims Need Evidence, Ground
 * Rules + state-root pointer, Completion Status, and AskUserQuestion contract
 * pointer). Tier 1 skills inline that same lean stub beside their start command.
 * All non-hot-path coaching, voice, writing-style, lake-completeness, telemetry
 * prose, upgrade-check, brain-sync, and full AUQ templates live in the opt-in
 * reference doc `references/preamble-full.md` (never eagerly loaded).
 *
 * Explicit opt-in (`--loadout full` or `--loadout lite`) sets
 * `ctx.modules.preambleMode === 'full'` and renders the legacy full hoisted
 * preamble sections verbatim.
 */
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import type { TemplateContext } from './types';
import { preambleSections } from './preamble';
import { generatePreambleBash } from './preamble/generate-preamble-bash';
import { generateHotPathPreambleStub } from './preamble/generate-hot-path-stub';
import { generateMakePdfSetup } from './make-pdf';
import { injectsAtLoad, loadLine } from './load-injection';

/** A skill name no generator special-cases; a section that mentions it names the skill. */
const SHARED_SKILL = 'gstack-shared-preamble';
const SHARED_TIER = 2;
export const SHARED_PREAMBLE_FILE = 'preamble.md';

export function hoistsPreamble(ctx: TemplateContext): boolean {
  return (ctx.preambleTier ?? 0) >= SHARED_TIER;
}

/** True on the default lean hot-path render; false only on explicit full/lite loadouts. */
export function isLeanPreamble(ctx: TemplateContext): boolean {
  return ctx.modules?.preambleMode !== 'full';
}

function assertValidTier(ctx: TemplateContext): number {
  const tier = ctx.preambleTier;
  if (tier === undefined) {
    throw new Error(
      `Missing preamble-tier frontmatter in ${ctx.tmplPath}: every template that ` +
      `resolves {{PREAMBLE}} must declare 'preamble-tier: N' (1-4).`
    );
  }
  if (tier < 1 || tier > 4) {
    throw new Error(`Invalid preamble-tier: ${tier} in ${ctx.tmplPath}. Must be 1-4.`);
  }
  return tier;
}

/** Split rendered markdown at headings of one level (`## ` or `### `) outside code fences. */
function splitSections(text: string, marker = '## '): string[] {
  const sections: string[] = [];
  let current: string[] = [];
  let fence: string | null = null;
  for (const line of text.split('\n')) {
    const [, delimiter, info] = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line) ?? [];
    if (delimiter) {
      if (!fence) fence = delimiter;
      else if (delimiter[0] === fence[0] && delimiter.length >= fence.length && !info.trim()) fence = null;
    } else if (!fence && line.startsWith(marker) && current.some(l => l.trim())) {
      sections.push(current.join('\n').trim());
      current = [];
    }
    current.push(line);
  }
  if (current.some(l => l.trim())) sections.push(current.join('\n').trim());
  return sections;
}

function sharedSections(ctx: TemplateContext): string[] {
  if (isLeanPreamble(ctx)) {
    return splitSections(generateHotPathPreambleStub(ctx));
  }
  const canonical = preambleSections({ ...ctx, skillName: SHARED_SKILL, preambleTier: SHARED_TIER, interactive: undefined });
  // A unit without its own heading stays inline: in the shared file it would read as part of the
  // section above it, which a skill may replace.
  return canonical.flatMap(part => splitSections(part)).filter(section => section.startsWith('## ') && !section.includes(SHARED_SKILL));
}

function sharedId(ctx: TemplateContext, shared: string[]): string {
  return createHash('sha256').update(`${ctx.installRoot ?? ''}\n${shared.join('\n\n')}`).digest('hex').slice(0, 12);
}

const headingOf = (section: string) => section.split('\n', 1)[0]!;

/**
 * A skill-specific variant of a shared section, cut down to the `### `
 * subsections that differ plus any it adds after the shared ones, when it
 * keeps the shared heading, intro and subsection headings in order.
 * Otherwise the whole section stays inline.
 */
function variantSubsections(own: string, shared: string): string | null {
  const ownParts = splitSections(own, '### ');
  const sharedParts = splitSections(shared, '### ');
  if (ownParts.length < 2 || ownParts.length < sharedParts.length || ownParts[0] !== sharedParts[0]) return null;
  if (sharedParts.some((part, i) => headingOf(part) !== headingOf(ownParts[i]!))) return null;
  const changed = ownParts.slice(1, sharedParts.length).filter((part, i) => part !== sharedParts[i + 1]);
  const added = ownParts.slice(sharedParts.length);
  if (changed.length === 0 && added.length === 0) return null;
  const note = added.length
    ? 'Only these subsections replace the shared ones or, under a new heading, add to its end; the rest of this section is shared.'
    : 'Only these subsections replace the shared ones; the rest of this section is shared.';
  return [`${headingOf(own)}\n\n${note}`, ...changed, ...added].join('\n\n');
}

const claudeSharedPath = (ctx: TemplateContext) => `${ctx.paths.skillRoot}/${path.basename(path.dirname(ctx.tmplPath))}/sections/${SHARED_PREAMBLE_FILE}`;

/** Where the installed SKILL.md finds its copy of the shared file. */
function sharedPath(ctx: TemplateContext): string {
  if (ctx.host === 'claude') return `\`${claudeSharedPath(ctx)}\``;
  const installed = ctx.skillName.startsWith('gstack-') ? ctx.skillName : `gstack-${ctx.skillName}`;
  return `\`sections/${SHARED_PREAMBLE_FILE}\` relative to the installed \`${installed}\` SKILL.md directory`;
}

function sharedPointer(ctx: TemplateContext, id: string, summary: string): string {
  if (injectsAtLoad(ctx)) {
    return `## Shared preamble (load first)

This skill follows gstack shared preamble \`${id}\` (${summary}). A section or subsection here with a shared heading replaces the shared one. Unless the next line loaded that file: if your Read of that file, headed by this id, is still in context, do not read it again; otherwise Read ${sharedPath(ctx)} in full before the command below.

${loadLine(ctx, `preamble ${claudeSharedPath(ctx)}`)}`;
  }
  return `## Shared preamble (load first)

This skill follows gstack shared preamble \`${id}\` (${summary}). If your Read of that file, headed by this id, is still in context, do not read it again; otherwise Read ${sharedPath(ctx)} in full before the command below. A section or subsection here with a shared heading replaces the shared one.`;
}

/** Compact skill-end fence for default lean preambles: closes the workflow lease, ship run record, completion timeline, and artifacts-sync queue opened by gstack-skill-start. */
function generateLeanSkillEnd(ctx: TemplateContext): string {
  return `**At skill end (run last):** release the workflow lease, record completion, and drain artifacts sync (PLAN MODE EXCEPTION — ALWAYS RUN):

\`\`\`bash
${ctx.paths.binDir}/gstack-skill-end --skill "${ctx.skillName}" --outcome OUTCOME --session-id "SESSION_ID" --tel-start "TEL_START" 2>/dev/null || true
\`\`\``;
}

/** {{PREAMBLE}}: lean hot-path stub by default; full hoisted preamble on explicit --loadout full/lite. */
export function generateSkillPreamble(ctx: TemplateContext): string {
  assertValidTier(ctx);
  if (isLeanPreamble(ctx)) {
    const startParts = [
      generatePreambleBash(ctx),
      generateLeanSkillEnd(ctx),
      ...(ctx.skillName === 'make-pdf' ? [generateMakePdfSetup(ctx)] : []),
    ].filter(s => s && s.trim().length > 0);
    if (!hoistsPreamble(ctx)) {
      return [...startParts, generateHotPathPreambleStub(ctx)].join('\n\n');
    }
    const shared = sharedSections(ctx);
    const id = sharedId(ctx, shared);
    const pointer = sharedPointer(ctx, id, 'Claims Need Evidence, ground rules, state root, completion status and AskUserQuestion pointer');
    return [pointer, ...startParts].join('\n\n');
  }

  const own = preambleSections(ctx);
  if (!hoistsPreamble(ctx)) return own.join('\n\n');
  const shared = sharedSections(ctx);
  const hoisted = new Set(shared);
  const sharedByHeading = new Map(shared.map(section => [headingOf(section), section]));
  const inline = own.flatMap(part => splitSections(part)).filter(section => !hoisted.has(section)).map(section => {
    const base = sharedByHeading.get(headingOf(section));
    return (base && variantSubsections(section, base)) ?? section;
  });
  const id = sharedId(ctx, shared);
  const pointer = sharedPointer(ctx, id, 'AskUserQuestion format, voice, writing, completeness and completion rules');
  return [pointer, ...inline].join('\n\n');
}

/** Body of `sections/preamble.md` for a tier 2+ skill; identical for every such skill on a host. */
export function generateSharedPreambleFile(ctx: TemplateContext): string {
  const shared = sharedSections(ctx);
  return `# gstack shared preamble ${sharedId(ctx, shared)}

${shared.join('\n\n')}
`;
}

/**
 * Full opt-in preamble reference (`references/preamble-full.md`).
 * Holds all non-hot-path coaching, AskUserQuestion templates, voice, writing
 * style, completeness, context recovery, brain sync, and operational rules so
 * skills can read them on demand without loading 23 KB on every invocation.
 */
export function generateFullPreambleReference(ctx: TemplateContext): string {
  const fullCtx: TemplateContext = {
    ...ctx,
    skillName: SHARED_SKILL,
    preambleTier: 3,
    interactive: undefined,
    modules: {
      name: 'full',
      excluded: new Set(['preamble:bash']),
      pinned: new Set(),
      preambleMode: 'full',
    },
  };
  const sections = preambleSections(fullCtx)
    .flatMap(part => splitSections(part))
    .map(section => section.replaceAll(SHARED_SKILL, '<SKILL_NAME>'));
  return [
    '# gstack Full Preamble Reference (Opt-In)',
    '',
    "This document holds gstack's full preamble guidance (AskUserQuestion decision-brief format, plan-mode rules, voice, writing style, lake-completeness, context recovery, artifacts sync, question tuning, repo mode, and search-before-building).",
    '',
    'It is **not** loaded on every skill invocation. Every skill carries a lean <= 350-token hot-path preamble stub in `sections/preamble.md` by default. Read this file on demand when you need the complete AskUserQuestion template or coaching details, or opt in globally with `./setup --loadout full`.',
    '',
    sections.join('\n\n'),
    '',
  ].join('\n');
}
