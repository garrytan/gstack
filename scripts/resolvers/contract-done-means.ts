/**
 * {{CONTRACT_DONE_MEANS}}: a skill's `contract:` frontmatter block (GST-1088, frozen v1
 * schema) rendered as a short "Done means" list at the top of the body, so the
 * outputs the model reads as required and the block the Stop check reads cannot
 * drift. parseSkillContract is the schema; test/skill-descriptions.test.ts runs it
 * over every template, so a malformed block fails CI instead of failing open.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { TemplateContext } from './types';
import { getHostConfig } from '../../hosts/index';
import { outsideVoiceFor } from './outside-voice';

const ROOT = path.resolve(import.meta.dir, '..', '..');
const code = (s: string) => '\u0060' + s + '\u0060';

export type ContractItem =
  | { id: string; kind: 'report_labels'; heading: string; labels: string[]; precision_gate?: boolean }
  | { id: string; kind: 'selected_specialists_dispatched'; marker: string; large_diff?: { marker: string; over: number; names: string[] } }
  | { id: string; kind: 'agent_dispatch'; match: string; task_name?: string; inline_default?: boolean; inline_under?: { marker: string; under: number; total_marker?: string; total_under?: number } }
  | { id: string; kind: 'outside_voice'; pass: string };

export interface SkillContract {
  version: 1;
  items: ContractItem[];
}

const KIND_FIELDS: Record<ContractItem['kind'], string[]> = {
  report_labels: ['heading', 'labels'],
  selected_specialists_dispatched: ['marker'],
  agent_dispatch: ['match'],
  outside_voice: ['pass'],
};
const OPTIONAL_FIELDS: Partial<Record<ContractItem['kind'], string[]>> = { report_labels: ['precision_gate'], selected_specialists_dispatched: ['large_diff'], agent_dispatch: ['task_name', 'inline_default', 'inline_under'] };

// The resolver and section that render the step each kind checks today. A host that suppresses the resolver, or a loadout that excludes the section, never shows that step, so its items are left out of the list there.
export const BACKED_BY: Partial<Record<ContractItem['kind'], { resolver: string; section: string }>> = {
  selected_specialists_dispatched: { resolver: 'REVIEW_ARMY', section: 'review-army' },
  agent_dispatch: { resolver: 'ADVERSARIAL_STEP', section: 'edge-case-audit' },
  outside_voice: { resolver: 'ADVERSARIAL_STEP', section: 'edge-case-audit' },
};

const PLACEHOLDER = /^\[.*\]$|^<.*>$|^\.\.\.$|^(todo|tbd|n\/a)$/i;

function fail(where: string, problem: string): never {
  throw new Error('CONTRACT_INVALID ' + where + ': ' + problem + '. Fix: edit ' + where + ', then bun run gen:skill-docs');
}

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

/** Validates a parsed `contract:` value against the frozen v1 schema; where names the template in errors. */
export function parseSkillContract(value: unknown, where: string): SkillContract {
  if (!isMap(value)) fail(where, 'contract must be a mapping { version: 1, items: [...] }');
  for (const key of Object.keys(value)) {
    if (key !== 'version' && key !== 'items') fail(where, 'contract has unknown key "' + key + '"');
  }
  if (value.version !== 1) fail(where, 'contract version must be 1, got ' + JSON.stringify(value.version));
  if (!Array.isArray(value.items) || value.items.length === 0) fail(where, 'contract items must be a non-empty list');
  const seen = new Set<string>();
  const items = value.items.map((raw: unknown, i: number) => {
    const at = 'items[' + i + ']';
    if (!isMap(raw)) fail(where, at + ' must be a mapping');
    const kind = raw.kind as ContractItem['kind'];
    if (typeof raw.kind !== 'string' || !Object.hasOwn(KIND_FIELDS, kind)) {
      fail(where, at + ' kind ' + JSON.stringify(raw.kind) + ' is not one of ' + Object.keys(KIND_FIELDS).join(', '));
    }
    if (typeof raw.id !== 'string' || !/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(raw.id)) {
      fail(where, at + ' id must be lowercase kebab-case, got ' + JSON.stringify(raw.id));
    }
    if (seen.has(raw.id)) fail(where, at + ' duplicate id "' + raw.id + '"');
    seen.add(raw.id);
    for (const key of Object.keys(raw)) {
      if (key !== 'id' && key !== 'kind' && !KIND_FIELDS[kind].includes(key) && !OPTIONAL_FIELDS[kind]?.includes(key)) fail(where, at + ' (' + kind + ') has unknown key "' + key + '"');
    }
    for (const field of KIND_FIELDS[kind]) {
      if (field !== 'labels' && !isText(raw[field])) fail(where, at + ' ' + field + ' must be a non-empty string');
    }
    if (raw.task_name !== undefined && (typeof raw.task_name !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(raw.task_name))) {
      fail(where, at + ' task_name must be lowercase letters, digits, _ or -, got ' + JSON.stringify(raw.task_name));
    }
    if (raw.large_diff !== undefined) {
      const ld = raw.large_diff;
      if (!isMap(ld) || !isText(ld.marker) || !/\bN\b/.test(ld.marker) || !Number.isInteger(ld.over) || (ld.over as number) < 0 ||
        !Array.isArray(ld.names) || ld.names.length === 0 || !ld.names.every(isText)) {
        fail(where, at + ' large_diff must be { marker: "<text with N>", over: <integer>, names: [<specialist>, ...] }');
      }
    }
    if (raw.inline_default !== undefined && typeof raw.inline_default !== 'boolean') {
      fail(where, at + ' inline_default must be a boolean');
    }
    if (raw.inline_under !== undefined) {
      const iu = raw.inline_under;
      if (!isMap(iu) || !isText(iu.marker) || !/\bN\b/.test(iu.marker) || !Number.isInteger(iu.under) || (iu.under as number) <= 0) {
        fail(where, at + ' inline_under must be { marker: "<text with N>", under: <positive integer> }');
      }
      const hasTotalMarker = iu.total_marker !== undefined;
      const hasTotalUnder = iu.total_under !== undefined;
      if (hasTotalMarker !== hasTotalUnder) {
        fail(where, at + ' inline_under total_marker and total_under must be provided together');
      }
      if (hasTotalMarker && (!isText(iu.total_marker) || !/\bN\b/.test(iu.total_marker) || !Number.isInteger(iu.total_under) || (iu.total_under as number) < (iu.under as number))) {
        fail(where, at + ' inline_under total_marker must contain N and total_under must be an integer >= under');
      }
    }
    if (kind === 'report_labels') {
      if (!Array.isArray(raw.labels) || raw.labels.length === 0) fail(where, at + ' labels must be a non-empty list');
      for (const label of raw.labels as unknown[]) {
        if (!isText(label)) fail(where, at + ' labels must be non-empty strings');
        if (PLACEHOLDER.test(label.trim())) fail(where, at + ' label ' + JSON.stringify(label) + ' is a placeholder');
      }
      if (raw.precision_gate !== undefined && typeof raw.precision_gate !== 'boolean') {
        fail(where, at + ' precision_gate must be a boolean');
      }
    }
    return raw as ContractItem;
  });
  return { version: 1, items };
}

/** The template's contract, or null without one; required makes a missing block an error. */
export function contractFromTemplate(tmplContent: string, where: string, opts: { required?: boolean } = {}): SkillContract | null {
  const block = tmplContent.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (!block || !/^contract:/m.test(block[1])) {
    if (opts.required) fail(where, '{{CONTRACT_DONE_MEANS}} needs a contract block in the frontmatter');
    return null;
  }
  let frontmatter: unknown;
  try {
    frontmatter = Bun.YAML.parse(block[1]);
  } catch (error) {
    fail(where, 'frontmatter is not valid YAML (' + (error instanceof Error ? error.message : String(error)) + ')');
  }
  return parseSkillContract(isMap(frontmatter) ? frontmatter.contract : undefined, where);
}

const list = (xs: string[]) => xs.length < 2 ? xs.join('') : xs.slice(0, -1).join(', ') + ' and ' + xs[xs.length - 1];

/** inlineBelow: a later item says when the review runs inline, which takes this one's place. */
function plainWords(item: ContractItem, host: string, inlineBelow: false | 'under' | 'default' = false): string {
  switch (item.kind) {
    case 'report_labels': return 'a ' + code(item.heading) + ' with ' + list(item.labels) + ' filled in (' + code('none: <why>') + ' where the skill\'s own stop rule leaves one empty)' + (item.precision_gate ? '; run ' + code('gstack-review-precision gate') + ' if CRITICAL >= 1' : '');
    case 'selected_specialists_dispatched': {
      if (inlineBelow === 'default') {
        return '0 specialists by default; on ' + code('--army') + '/' + code('--deep') + ', print ' + code(item.marker) + ' and dispatch one Agent per named specialist';
      }
      return (inlineBelow === 'under' ? 'unless inline (below), ' : '') + 'the specialist selection printed (' + code(item.marker) + ' ...), then one Agent dispatch per specialist it names (none when a small diff skips them)' +
        (item.large_diff ? ', plus ' + list(item.large_diff.names.map(code)) + ' when ' + code(item.large_diff.marker) + ' > ' + item.large_diff.over : '');
    }
    case 'outside_voice': return 'Step 4.8\'s ' + code('gstack-outside-voice --pass ' + item.pass) + ' status, or a non-ready ' + code('CODEX_MODE:');
    case 'agent_dispatch': {
      const base = host === 'codex' && item.task_name
        ? 'a ' + code('spawn_agent') + ' (' + code('task_name: ' + item.task_name) + ', ' + code('fork_turns: "none"') + '), its prompt including "' + item.match + '"'
        : 'an Agent dispatch for the ' + item.id.replace(/-/g, ' ') + ', its prompt including "' + item.match + '"';
      if (item.inline_default) {
        return 'inline ' + code('EDGE-CASE AUDIT (inline):') + ' by default, or ' + base + ' on ' + code('--army') + '/' + code('--deep');
      }
      return item.inline_under
        ? base + ' (or inline single-pass when low-risk and ' + code(item.inline_under.marker) + ' < ' + item.inline_under.under + (item.inline_under.total_marker && item.inline_under.total_under !== undefined ? ', ' + code(item.inline_under.total_marker) + ' < ' + item.inline_under.total_under : '') + ')'
        : base;
    }
  }
}

/** Whether bin/gstack-skill-contract ships. The PR that adds it flips this, regenerates and re-pins; test/skill-descriptions.test.ts fails while the two disagree. */
export const CONTRACT_CHECKER_SHIPPED = true;

/** The list; checker adds the check and waive commands (run through the host's binDir), which only a tree that ships the checker may mention. */
export function renderDoneMeans(contract: SkillContract, binDir: string, checker = CONTRACT_CHECKER_SHIPPED, host = 'claude'): string {
  if (contract.items.length === 0) return '';
  const inlineAfter = (at: number): false | 'under' | 'default' => {
    const rest = contract.items.slice(at + 1);
    if (rest.some(item => item.kind === 'agent_dispatch' && item.inline_default === true)) return 'default';
    if (rest.some(item => item.kind === 'agent_dispatch' && !!item.inline_under)) return 'under';
    return false;
  };
  return [
    '## Done means',
    '',
    'Finish only when each of these exists (contract v1):',
    '',
    ...contract.items.map((item, at) => '- ' + code(item.id) + ': ' + plainWords(item, host, inlineAfter(at)) + '.'),
    ...(checker ? ['', code(binDir + '/gstack-skill-contract check') + ' reads them from the transcript (docs/skill-routing-and-contracts.md). ' +
      'For an item that truly does not apply, run ' + code(binDir + '/gstack-skill-contract waive <item> --reason "<why>"') + ' (this session only; it counts as a miss).'] : []),
  ].join('\n');
}

export function generateContractDoneMeans(ctx: TemplateContext): string {
  const where = path.relative(ROOT, ctx.tmplPath).split(path.sep).join('/');
  const contract = contractFromTemplate(fs.readFileSync(ctx.tmplPath, 'utf-8'), where, { required: true })!;
  const suppressed = new Set(getHostConfig(ctx.host).suppressedResolvers ?? []);
  const shown = (item: ContractItem) => {
    const backing = BACKED_BY[item.kind];
    if (item.kind === 'outside_voice' && outsideVoiceFor(ctx).id !== 'codex') return false;
    return !backing || (!suppressed.has(backing.resolver) && !ctx.modules?.excluded.has('section:' + ctx.skillName + '/' + backing.section));
  };
  return renderDoneMeans({ ...contract, items: contract.items.filter(shown) }, ctx.paths.binDir, CONTRACT_CHECKER_SHIPPED, ctx.host);
}
