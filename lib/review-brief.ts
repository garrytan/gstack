/**
 * review-brief — every /ship reviewer brief rendered from its section's own bytes (GSTA-167
 * no-loss gate). The text comes from ship/sections/review-army.md and ship/sections/adversarial.md
 * at render time, cut out between fixed anchors; only the declared slots below are filled. The
 * dispatch program passes the rendered file verbatim as the reader's prompt, and
 * lib/review-ledger.ts proves it did by hash. Nothing here is composed by the model.
 *
 * Slots by role:
 *   specialist          name, checklist, diff_base, exclude, stack, test_fw, learnings (security adds the defensive framing)
 *   specialist-batched  checklists (comma list), diff_base, exclude, stack, test_fw, learnings
 *   red-team            checklist, diff_base, findings (the merged specialist lines), specialists (their count)
 *   adversarial-native  diff_base
 *   outside-voice       diff_base, diff (the branch diff, which the bin reads from git)
 *   fix-check           fix_list, hunks, tests, callers (scripts/resolvers/fix-check.ts)
 *   targeted            classes, brief (review/specialists/targeted.md's text), checklist (its path), diff_base, stack, test_fw, learnings
 *
 * With the base policy's review_exclude_paths active (lib/review-exclude.ts) every role but fix-check also takes
 * policy_exclude (the `:(top,exclude,glob)` items, which the fixture-handling command of the security specialist, the
 * Red Team and the native adversarial pass gets), keep (the kept files' `:(top,literal)` items) and disclosure (the one
 * line naming what was left out), and excerpt_file, excerpt_bytes, excerpt_sha256 and excerpt_files (the secret-line excerpt
 * gstack-review-dispatch pass wrote for the kept files whose only reason is a secret line). Unset, every brief renders byte for byte as before. The base policy's readers.forbid_paths
 * (lib/review-fetch.ts) arrive the same way as policy_exclude items, without a disclosure.
 */
import { spawnSync } from './spawn-sync';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { renderFixCheckPrompt } from '../scripts/resolvers/fix-check';
import { fetchParagraph } from './review-fetch';
import { parseClassList, targetedBrief } from './review-targeted';
import type { ReadersPolicy } from './ship-policy-readers';

export const BRIEF_ROLES = ['specialist', 'specialist-batched', 'red-team', 'adversarial-native', 'outside-voice', 'fix-check', 'targeted'] as const;
export type BriefRole = typeof BRIEF_ROLES[number];
export type Slots = Record<string, string | undefined>;

/** The hash every brief and every dispatched prompt is compared by: sha256 of the text without trailing whitespace. */
export function promptHash(text: string): string {
  return createHash('sha256').update(text.replace(/\r\n/g, '\n').replace(/\s+$/, '')).digest('hex');
}

export class BriefError extends Error {}

/**
 * The outside voice's diff within a byte cap (FOUN-32 §3): whole per-file sections in diff order while they fit, so a reader past
 * the cap still starts on a path-scoped slice and the brief names what it left out, instead of failing to start on a 3-4 MB brief.
 */
export function sliceDiff(text: string, cap: number): { text: string; sliced: boolean; files: number; kept: number; bytes: number; total: number; left: string[] } {
  const total = Buffer.byteLength(text);
  const starts = [...text.matchAll(/^diff --git (.*)$/gm)];
  const name = (rest: string) => {
    const quoted = /^"a\/((?:[^"\\]|\\.)*)"/.exec(rest);
    if (quoted) return `"${quoted[1]}"`;
    const half = (rest.length - 1) / 2;
    if (rest.startsWith('a/') && rest.slice(half) === ` b/${rest.slice(2, half)}`) return rest.slice(2, half);
    return rest.startsWith('a/') ? rest.slice(2).split(' b/')[0]! : rest;
  };
  if (total <= cap || !starts.length) return { text, sliced: false, files: starts.length, kept: starts.length, bytes: total, total, left: [] };
  let out = '', bytes = 0;
  const left: string[] = [];
  starts.forEach((m, k) => {
    const section = text.slice(m.index!, k + 1 < starts.length ? starts[k + 1]!.index! : text.length);
    const n = Buffer.byteLength(section);
    if (bytes + n <= cap) { out += section; bytes += n; } else left.push(name(m[1]!));
  });
  return { text: out, sliced: true, files: starts.length, kept: starts.length - left.length, bytes, total, left };
}
/** The brief's line for a sliced diff: what was read and what was left out (at most 50 paths named). */
export const sliceNote = (s: ReturnType<typeof sliceDiff>, cap: number) => `This is a path-scoped slice: ${s.kept} of ${s.files} files, ${s.bytes} of ${s.total} bytes (the cap is ${cap} bytes). Not in the slice, so not reviewed here: ${s.left.slice(0, 50).join(', ')}${s.left.length > 50 ? ` and ${s.left.length - 50} more` : ''}.`;

/** The text strictly between start and end, end searched after start; both anchors are required. */
function between(text: string, start: string, end: string, what: string): string {
  const i = text.indexOf(start);
  if (i < 0) throw new BriefError(`${what}: start anchor not found in the section (${JSON.stringify(start.slice(0, 40))})`);
  const j = text.indexOf(end, i + start.length);
  if (j < 0) throw new BriefError(`${what}: end anchor not found in the section (${JSON.stringify(end.slice(0, 40))})`);
  return text.slice(i + start.length, j);
}
/** A quoted prompt body as the reader receives it: the section escapes its inner quotes and line breaks. */
const unquote = (s: string) => s.replace(/\\"/g, '"').replace(/\\n/g, '\n');

export interface SectionTexts {
  specialist: string; framing: string; fixtures: string; redTeam: string; native: string; outside: string;
  specialistLight?: string; nativeLight?: string; outsideLight?: string;
}

export { isLightReliabilityScope } from './review-risk';

/** Cut every brief body out of the installed sections under root (the directory holding ship/). */
export function sectionTexts(root: string): SectionTexts {
  const read = (rel: string) => {
    try { return fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n'); } catch { throw new BriefError(`cannot read ${rel} under ${root}`); }
  };
  const army = read('ship/sections/review-army.md');
  const adv = read('ship/sections/adversarial.md');
  const specialist = unquote(between(army, '\n"You are a specialist code reviewer.', 'Past learnings: {learnings or \'none\'}"', 'specialist brief'));
  return {
    specialist: `You are a specialist code reviewer.${specialist}Past learnings: {learnings or 'none'}`
      .replace(/ \(`<diff-base>`: write the sha in before dispatch[\s\S]*?on `DIFF_EXCLUDE: none`\)/, ''),
    framing: unquote(between(army, 'Begin the prompt with:\n"', '"\nand replace its full-diff command', 'defensive framing')),
    fixtures: unquote(between(army, 'and replace its full-diff command with: "', '"\nEvery other specialist', 'fixture handling')),
    redTeam: unquote(between(army, 'fixture handling from item 4 of the specialist dispatch: "', 'don\'t cover."', 'red-team brief')) + 'don\'t cover.',
    native: unquote(between(adv, 'Subagent prompt:\n"', '"\n\nPresent findings', 'adversarial-native brief')),
    outside: unquote(between(adv, 'Outside prompt (supply repository context from the parent):\n\n"', '"\n\nWrite the **complete prompt and context**', 'outside-voice brief')),
  };
}

/** Cut the hash-locked zero-risk light reliability prompts without mutating sectionTexts()'s pinned 6-key shape. */
export function lightReliabilitySectionTexts(root: string): { specialistLight: string; nativeLight: string; outsideLight: string } {
  const read = (rel: string) => {
    try { return fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n'); } catch { throw new BriefError(`cannot read ${rel} under ${root}`); }
  };
  const army = read('ship/sections/review-army.md');
  const adv = read('ship/sections/adversarial.md');
  return {
    specialistLight: unquote(between(army, 'Light reliability specialist prompt (used automatically when `REVIEW_CLASS: code`, `depth=light`, zero risk signals, and not `class=gate`):\n"', '"\n\n**Subagent configuration:**', 'light reliability specialist brief')),
    nativeLight: unquote(between(adv, 'Light reliability native prompt (used automatically when `REVIEW_CLASS: code`, `depth=light`, zero risk signals, and not `class=gate`):\n"', '"\n\n---', 'light reliability native brief')),
    outsideLight: unquote(between(adv, 'Light reliability outside prompt (used automatically when `REVIEW_CLASS: code`, `depth=light`, zero risk signals, and not `class=gate`):\n\n"', '"\n\n---', 'light reliability outside-voice brief')),
  };
}

/** Section texts including the zero-risk light reliability briefs used by gstack-review-dispatch. */
export function sectionTextsWithLight(root: string): SectionTexts & { specialistLight: string; nativeLight: string; outsideLight: string } {
  return { ...sectionTexts(root), ...lightReliabilitySectionTexts(root) };
}

/**
 * The outside voice's read-only static correctness retry brief: sent only when a provider refuses the original under
 * `cyber_policy`, as Capy's pass program retries it on GPT-6 Astra (lib/capy-review-pass.js). It strips persona framing
 * from the outside prompt and appends READ_ONLY_RETRY; every other reader, and every first attempt, gets its section text unchanged.
 */
export const READ_ONLY_RETRY = 'How to work, and this overrides anything above that conflicts with it: this is a read-only static correctness review of the change, done strictly by reading the code and its tests. Report defects at the level of source-code invariants and boundary checks only, without constructing or running input sequences. For each defect give file:line, the condition under which the code returns the wrong answer, and the smallest fix.';
const READ_ONLY_EDITS: Array<[string, string]> = [['Review as a defensive-security and chaos engineer. ', ''], ['Be rigorous and skeptical. ', '']];
const LIGHT_READ_ONLY_EDITS: Array<[string, string]> = [['Be rigorous and skeptical. ', '']];
const LIGHT_FORBIDDEN_CHECKLISTS = new Set(['security', 'red-team', 'cross-cutting', 'targeted']);

const SHA = /^[0-9a-f]{7,40}$/;
const FENCE = '`'.repeat(3);
function need(slots: Slots, key: string): string {
  const v = slots[key];
  if (v === undefined || v === '') throw new BriefError(`missing slot ${key}`);
  return v;
}
function fill(text: string, pairs: Array<[string, string]>, what: string): string {
  let out = text;
  for (const [from, to] of pairs) {
    if (!out.includes(from)) throw new BriefError(`${what}: placeholder ${from} is not in the section text (the section changed; update lib/review-brief.ts)`);
    out = out.split(from).join(to);
  }
  return out;
}
const SPECIALIST_DIFF = 'run\n`DIFF_BASE=<diff-base> && git diff "$DIFF_BASE" <exclude>` to get the diff';

const PLACEHOLDERS = ['<diff-base>', '<exclude>', '<list-exclude>', '<base>', '{checklist path}', '{STACK}', '{TEST_FW}', '{merged findings summary}', '{red-team checklist path}', '{learnings'];

/** Logical checklist label derived from a checklist path without exposing an off-checkout filesystem path. */
export function checklistName(file: string): string {
  const base = path.basename(file, path.extname(file));
  return base === 'design-checklist' ? 'design' : base;
}

/** Load one required checklist from disk so it can be embedded inside the review boundary; fails closed if missing, non-file, unreadable, or empty. */
function readChecklist(file: string): { name: string; content: string } {
  let stat: fs.Stats;
  try { stat = fs.statSync(file); } catch { throw new BriefError(`checklist not found: ${file}`); }
  if (!stat.isFile()) throw new BriefError(`checklist is not a file: ${file}`);
  let raw: string;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { throw new BriefError(`cannot read checklist: ${file}`); }
  const content = raw.replace(/\r\n/g, '\n').trim();
  if (!content) throw new BriefError(`checklist is empty: ${file}`);
  return { name: checklistName(file), content };
}

function readChecklists(raw: string): Array<{ name: string; content: string }> {
  const entries = raw.split(',').map(s => s.trim()).filter(Boolean);
  if (!entries.length) throw new BriefError('missing slot checklists');
  const seen = new Set<string>();
  const out: Array<{ name: string; content: string }> = [];
  for (const entry of entries) {
    const resolved = path.resolve(entry);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    out.push(readChecklist(entry));
  }
  return out;
}

const OFF_CHECKOUT_CLAUDE_REF_RE = /~\/\.claude\/skills\/gstack\//;
const DISPATCHED_BOUNDARY_NOTE = 'Note: In this dispatched review, stay strictly inside the checkout boundary above: do not read or execute off-checkout `~/.claude/skills/gstack/` paths referenced below; the parent has already scoped this pass, so apply the checklist categories directly to the changed files in this checkout.';
const STATE_MACHINES_CLEAN_NOTE = 'Note: When this diff adds or changes one or more state machines and every cell is covered with zero findings, output the required matrix JSON line(s) followed by `NO FINDINGS` on its own closing line (never omit `NO FINDINGS` on a clean diff, and never output `NO FINDINGS` alongside findings).';
const STATE_MACHINES_BATCHED_NOTE = 'Note: In this batched review, when this diff adds or changes one or more state machines and the entire reply has zero findings across all checklists, output the required matrix JSON line(s) followed by `NO FINDINGS` on its own closing line (never emit `NO FINDINGS` if any checklist in this reply reports a finding).';
const STATE_MACHINES_MERGED_ADVERSARIAL_NOTE = 'Note: In this merged adversarial review, keep your closing `Recommendation:` line and fixture-coverage statement from the brief above; apply the state-machine checks below and report any untested cell, wrong row, or collapsed kinds as findings.';

function formatChecklists(items: ReadonlyArray<{ name: string; content: string }>, role?: BriefRole): string {
  return items.map(c => {
    const notes: string[] = [];
    if (OFF_CHECKOUT_CLAUDE_REF_RE.test(c.content)) notes.push(DISPATCHED_BOUNDARY_NOTE);
    if (c.name === 'state-machines') {
      if (role === 'specialist') notes.push(STATE_MACHINES_CLEAN_NOTE);
      else if (role === 'specialist-batched') notes.push(STATE_MACHINES_BATCHED_NOTE);
      else if (role === 'adversarial-native') notes.push(STATE_MACHINES_MERGED_ADVERSARIAL_NOTE);
    }
    const prefix = notes.length ? `${notes.join('\n\n')}\n\n` : '';
    return `## Required checklist: ${c.name}\n\n${prefix}${c.content}`;
  }).join('\n\n');
}

/**
 * Render one reader's brief. Throws BriefError on a missing slot, an unreadable or empty required checklist, a section that no longer carries an anchor or placeholder, or a placeholder left unfilled.
 * Findings, learnings, and inlined checklists may quote slot names such as origin/<base> (e.g. review/design-checklist.md): they render as nonce-held tokens, so the
 * placeholder check, slice rewrite, and slot fills never see them, and go in last. The token carries a
 * per-render nonce, so no other slot's text (a diff, a hunk) can name it.
 */
export function renderBrief(role: BriefRole, slots: Slots, t: SectionTexts): string {
  const nonce = randomUUID();
  const keys = ['findings', 'learnings'].filter(k => slots[k]?.trim());
  const held: Slots = { ...slots };
  for (const k of keys) held[k] = `\u0000${nonce}:${k}\u0000`;
  const deferred = new Map<string, string>();
  const hold = (key: string, value: string): string => {
    const token = `\u0000${nonce}:${key}\u0000`;
    deferred.set(token, value);
    return token;
  };
  const rendered = slots.slice ? withSlice(role, renderRole(role, held, t, hold), slots) : renderRole(role, held, t, hold);
  const keep = slots.keep ? ` Read the files kept despite a match as well: \`git diff ${slots.diff_base} -- ${slots.keep}\`.` : '';
  const excerpt = slots.excerpt_file ? ` ${need(slots, 'excerpt_files')} kept files are in review only for a changed line that reads a credential or a changed line the gate scan tagged in a data file, so no git diff command above shows them: read every such line, with context, in the file ${slots.excerpt_file} (${need(slots, 'excerpt_bytes')} bytes, sha256 ${need(slots, 'excerpt_sha256')}).` : '';
  const text = slots.disclosure && role !== 'fix-check' && role !== 'outside-voice' ? `${rendered}\n\n${slots.disclosure}${keep}${excerpt}` : rendered;
  const left = role === 'fix-check' || role === 'outside-voice' ? [] : PLACEHOLDERS.filter(p => text.includes(p));
  if (left.length) throw new BriefError(`${role}: unfilled placeholder ${left.join(', ')}`);
  let out = keys.reduce((acc, k) => acc.split(held[k]!).join(slots[k]!.trim()), text);
  for (const [token, value] of deferred) out = out.split(token).join(value);
  return out;
}

/**
 * A slice reader's role text (lib/review-slices.ts): every git diff command reads only the slice's paths, and a closing
 * paragraph says which slice this is. A command the rewrite cannot reach (a section that changed) fails the render.
 */
function withSlice(role: BriefRole, text: string, slots: Slots): string {
  const items = need(slots, 'slice_items'), tests = need(slots, 'slice_tests');
  const [index, total] = need(slots, 'slice').split('/');
  const out = text.split('"$DIFF_BASE" -- . ').join(`"$DIFF_BASE" -- ${items} `)
    .split(`"$DIFF_BASE" -- '*test*' '*fixture*' '*.spec.*'`).join(`"$DIFF_BASE" -- ${tests}`)
    .split('"$DIFF_BASE"`').join(`"$DIFF_BASE" -- ${items}\``);
  const commands = [...out.matchAll(/git diff\b[^`]*/g)].map(m => m[0]);
  const loose = commands.filter(c => !c.includes(` -- ${items}`) && !c.includes(` -- ${tests}`));
  if (!commands.length || loose.length) throw new BriefError(`${role} slice ${index}/${total}: a git diff command in the brief does not read the slice's paths (${JSON.stringify((loose[0] ?? 'none').slice(0, 120))}); update withSlice in lib/review-brief.ts`);
  return `${out}\n\nThis review is slice ${index} of ${total}. The branch's diff is over the review ceiling, so ${total} readers review it in parts that share no file: every git diff command in this brief reads only this slice's ${need(slots, 'slice_files')} files (${need(slots, 'slice_bytes')} bytes), and the other slices' readers review the rest. Review this slice in full. Read any file in the checkout for context, but report only on changes in this slice.`;
}

function renderRole(role: BriefRole, slots: Slots, t: SectionTexts, hold: (key: string, value: string) => string): string {
  const diffBase = role === 'fix-check' ? '' : need(slots, 'diff_base');
  if (diffBase && !SHA.test(diffBase)) throw new BriefError(`slot diff_base must be a literal commit sha, got ${JSON.stringify(diffBase)}`);
  const fixtures = (text: string) => text.split(' <exclude>`').join(slots.policy_exclude ? ` ${slots.policy_exclude}\`` : '`')
    .split('<list-exclude>`').join(slots.policy_exclude ? ` -- . ${slots.policy_exclude}\`` : '`');
  const common = (body: string, checklist: string) => fill(body, [
    ...(checklist ? [['{checklist path}', checklist] as [string, string]] : []), ['<diff-base>', diffBase],
    ['{TEST_FW}', slots.test_fw || 'unknown'], ['{STACK}', slots.stack || 'unknown'], ['{learnings or \'none\'}', slots.learnings?.trim() || 'none'],
  ], role).split(' <exclude>`').join(slots.exclude ? ' ' + slots.exclude + '`' : '`');
  const lightRel = slots.light_reliability === '1';
  switch (role) {
    case 'specialist': {
      const name = need(slots, 'name');
      if (lightRel && LIGHT_FORBIDDEN_CHECKLISTS.has(name)) throw new BriefError(`specialist: light_reliability is forbidden for ${name}`);
      const item = readChecklist(need(slots, 'checklist'));
      const intro = `Read the included ${name} checklist below`;
      const block = hold('checklists', formatChecklists([{ name, content: item.content }], role));
      if (name !== 'security') {
        if (lightRel && !t.specialistLight) throw new BriefError('specialist: missing specialistLight section text for light_reliability brief');
        const baseText = lightRel ? t.specialistLight! : t.specialist;
        const body = fill(baseText, [['Read the checklist at {checklist path}', intro]], role);
        return `${common(body, '')}\n\n${block}`;
      }
      const body = fill(t.specialist, [
        ['Read the checklist at {checklist path}', intro],
        [SPECIALIST_DIFF, 'set `DIFF_BASE=<diff-base>` first. ' + fixtures(t.fixtures) + ' Then read the diff that way'],
      ], role);
      return `${t.framing}\n\n${common(body, '')}\n\n${block}`;
    }
    case 'specialist-batched': {
      const items = readChecklists(need(slots, 'checklists'));
      if (!items.length) throw new BriefError('missing slot checklists');
      if (lightRel) {
        const forbidden = items.filter(c => LIGHT_FORBIDDEN_CHECKLISTS.has(c.name)).map(c => c.name);
        if (forbidden.length) throw new BriefError(`specialist-batched: light_reliability forbids security/red-team checklists (${forbidden.join(', ')})`);
        if (!t.specialistLight) throw new BriefError('specialist-batched: missing specialistLight section text for light_reliability brief');
      }
      const names = items.map(c => c.name).join(', ');
      const baseText = lightRel ? t.specialistLight! : t.specialist;
      const body = fill(baseText, [['Read the checklist at {checklist path}', `Read each included checklist below (${names}) (tag each finding's "specialist" with the name of the checklist it came from)`]], role);
      return `${common(body, '')}\n\n${hold('checklists', formatChecklists(items, role))}`;
    }
    case 'red-team': {
      if (lightRel) throw new BriefError('red-team: light_reliability is forbidden for red-team briefs');
      const item = readChecklist(need(slots, 'checklist'));
      const body = fill(t.redTeam, [['{merged findings summary}', (slots.findings ?? '').trim() || '(none)'], ['by N specialists', `by ${need(slots, 'specialists')} specialists`],
        ['Read the checklist at {red-team checklist path}', `Read the included ${item.name} checklist below`], ['<diff-base>', diffBase]], role);
      return `${fixtures(`${t.framing}\n\n${t.fixtures}\n\n${body}`)}\n\n${hold('checklists', formatChecklists([item], role))}`;
    }
    case 'adversarial-native': {
      if (lightRel && slots.classes) throw new BriefError('adversarial-native: light_reliability is forbidden when targeted classes are active');
      if (lightRel && !t.nativeLight) throw new BriefError('adversarial-native: missing nativeLight section text for light_reliability brief');
      const rawNative = fixtures(fill(lightRel ? t.nativeLight! : t.native, [['DIFF_BASE=$(git merge-base origin/<base> HEAD)', `DIFF_BASE=${diffBase}`]], role));
      const items = slots.checklists?.trim() ? readChecklists(slots.checklists) : [];
      if (lightRel) {
        const forbidden = items.filter(c => LIGHT_FORBIDDEN_CHECKLISTS.has(c.name)).map(c => c.name);
        if (forbidden.length) throw new BriefError(`adversarial-native: light_reliability forbids security/red-team checklists (${forbidden.join(', ')})`);
      }
      const checklistsBlock = items.length ? `\n\n${hold('checklists', formatChecklists(items, role))}` : '';
      const selfTag = lightRel ? 'reliability' : 'adversarial';
      const merged = items.length ? `${rawNative}\n\nIn the same read, apply each included checklist below (${items.map(c => c.name).join(', ')}) to the diff, and tag each finding's "specialist" with the name of the checklist it came from (${selfTag} for your own).` : rawNative;
      if (!slots.classes) return `${merged}${checklistsBlock}`;
      const classes = parseClassList(slots.classes);
      if (!classes?.length) throw new BriefError(`slot classes must list money, gate, auth or secret, got ${JSON.stringify(slots.classes)}`);
      const targetName = checklistName(need(slots, 'checklist'));
      try { return `${hold('targeted', targetedBrief(need(slots, 'brief'), classes))}\n\n${merged}\n\nApply the targeted brief above (${targetName}: ${classes.join(', ')}) in the same read; your reply is this diff's targeted pass.${checklistsBlock}`; } catch (e) { throw e instanceof BriefError ? e : new BriefError((e as Error).message); }
    }
    case 'outside-voice': {
      if (lightRel && !t.outsideLight) throw new BriefError('outside-voice: missing outsideLight section text for light_reliability brief');
      const outside = lightRel
        ? (slots.read_only ? `${fill(t.outsideLight!, LIGHT_READ_ONLY_EDITS, 'light read-only retry')}\n\n${READ_ONLY_RETRY}` : t.outsideLight!)
        : (slots.read_only ? `${fill(t.outside, READ_ONLY_EDITS, 'read-only retry')}\n\n${READ_ONLY_RETRY}` : t.outside);
      const filled = fill(outside, [['DIFF_BASE=$(git merge-base origin/<base> HEAD)', `DIFF_BASE=${diffBase}`]], role);
      const body = slots.policy_exclude ? filled.split('git diff "$DIFF_BASE".').join(`git diff "$DIFF_BASE" -- . ${slots.policy_exclude}${slots.keep ? ` and git diff "$DIFF_BASE" -- ${slots.keep}` : ''}.`) : filled;
      const head = [body, '', ...(slots.disclosure ? [slots.disclosure, ''] : []), `## Branch diff (git diff ${diffBase})`];
      if (slots.diff_file) return [...head, `The supplied branch diff is the file ${slots.diff_file} (${need(slots, 'diff_bytes')} bytes, sha256 ${need(slots, 'diff_sha256')}). Read it from disk; it is ${slots.diff_slice ? 'the part of the diff under review' : 'the whole diff under review'}.`, ...(slots.diff_slice ? [slots.diff_slice] : [])].join('\n');
      return [...head, FENCE + 'diff', (slots.diff ?? '').trim(), FENCE].join('\n');
    }
    case 'targeted': {
      if (lightRel) throw new BriefError('targeted: light_reliability is forbidden for targeted briefs');
      const classes = parseClassList(need(slots, 'classes'));
      if (!classes?.length) throw new BriefError(`slot classes must list money, gate, auth or secret, got ${JSON.stringify(slots.classes)}`);
      const targetName = checklistName(need(slots, 'checklist'));
      let brief: string;
      try { brief = targetedBrief(need(slots, 'brief'), classes); } catch (e) { throw new BriefError((e as Error).message); }
      const body = fill(t.specialist, [['Read the checklist at {checklist path}', `Read the targeted brief above (${targetName}: ${classes.join(', ')})`]], role);
      return `${hold('targeted', brief)}\n\n${common(body, '')}`;
    }
    case 'fix-check':
      return renderFixCheckPrompt({ fixList: need(slots, 'fix_list'), touchedHunks: need(slots, 'hunks'), testResults: need(slots, 'tests'), callers: slots.callers ?? '' });
  }
}

const quoted = (dir: string) => `'${dir.replace(/'/g, `'\\''`)}'`;
const treeCommand = (dir: string) => `cd ${quoted(dir)} && echo "REVIEWED_TREE: $(git rev-parse 'HEAD^{tree}') $(git rev-parse --show-toplevel)"`;

/**
 * The opening step every dispatched brief carries (GST-897): the fingerprint command and what to copy from it. A reader that
 * follows a findings-only output format can skip a request that only closes a long brief (gpt-6.1-sol did on GST-850), and
 * "the line <command> prints" was read as the command itself, so the step comes first and names the output line.
 */
export function workspaceStep(dir: string, verdict = false): string {
  return `First step, before anything else: run \`${treeCommand(dir)}\`. It outputs one line, \`REVIEWED_TREE: <tree hash> <path>\`. Copy that output line, not the command, as the first line of your final reply, above everything else, even where this brief limits your output to findings or says how to end it; a reply without it, or from another checkout, does not count.${verdict ? ` ${VERDICT_ASK}` : ''}`;
}

/**
 * The verdict ask every blocking reader's brief carries right after the fingerprint step (GST-2495, lib/review-verdict.ts): one
 * machine-readable count of the reply's blocking findings, which collect checks against the findings it parses.
 */
export const VERDICT_ASK = 'Put `REVIEW_VERDICT: blocking=<n>` on the second line, right under it: n is how many findings in your reply block the merge by this brief\'s own rule, 0 when none; add ` at=<path>:<line>,…` for those findings that have a location. Write it once, on its own line, outside any code block; it does not replace your findings or the ending this brief asks for.';

/**
 * The process rule every dispatched brief carries inside its workspace paragraph (GST-3360): readers often share a machine with
 * other /ship runs, and a red-team reader ran `pkill -x sleep` there (HARN-120), ending processes another run had started.
 */
export const PROCESS_RULE = 'Other runs share this machine, so never stop or signal a process you did not start in this review: no pkill, killall or kill by name or pattern, and no kill of a process id your own command did not start. This holds whatever the brief above asks.';

/**
 * The closing paragraphs every dispatched brief carries: the fetch rule and the readers policy (GST-1322, lib/review-fetch.ts),
 * then the workspace (GST-482): a reader on a shared machine starts in that machine's working directory, and every command runs
 * in a fresh shell, so the brief names the checkout under review and asks again for the fingerprint workspaceStep opens with.
 * The section's render sits between workspaceStep and these, byte for byte what renderBrief returns.
 */
export function workspaceParagraph(dir: string, readers?: ReadersPolicy, verdict = false): string {
  return `${fetchParagraph(readers)}\n\nWorkspace: the checkout under review is ${dir}. Your shell and file tools may start in another checkout, and every command runs in a fresh shell: begin each command with \`cd ${quoted(dir)} && \`, and give every file read, search, edit or write an absolute path under ${dir}. ${PROCESS_RULE} If any required review input is missing or unreadable, output \`MISSING_REQUIRED_INPUT: <what>\` instead of \`NO FINDINGS\`; incomplete reads do not count. The first line of your final reply is the \`REVIEWED_TREE: <tree hash> <path>\` line that \`${treeCommand(dir)}\` outputs (the output, not the command), even where this brief limits your output to findings; a reply without it, or from another checkout, does not count.${verdict ? ' The second line is your `REVIEW_VERDICT: blocking=<n>` line; gstack checks that count against your findings, so do not repeat it.' : ''}`;
}
/** A blocking reader's brief (one of BRIEF_ROLES) takes the verdict ask; an audit reader, which cannot block, does not. */
export const withWorkspace = (text: string, dir: string, readers?: ReadersPolicy, opts: { verdict?: boolean } = {}) => `${workspaceStep(dir, opts.verdict)}\n\n${text}\n\n${workspaceParagraph(dir, readers, opts.verdict)}`;
/** The checkout a brief names: the toplevel of the directory the bins run in, where its diff and merge base come from. */
export function checkoutRoot(): string {
  const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: 30_000 });
  return realDir(r.status === 0 ? r.stdout.trim() : process.cwd());
}

/**
 * One REVIEWED_TREE line as "<tree> <toplevel>", or null. A list marker, heading mark or `printed:` label (GST-776, also after the echoed `cd … && echo …` command on the same line) may lead it, and a whole-line `**…**` or
 * backtick wrapper, a bold label and backticks around the sha or the whole path are removed; the path's own characters are kept.
 */
function parseTreeLine(line: string): string | null {
  const label = /^(?:\*\*[Pp]rinted:\*\*|[Pp]rinted:)\s+/;
  let t = line.trim().replace(/^(?:[-*>]\s+|\d+[.)]\s+|#+\s+)/, '');
  const echoed = /\s(?:\*\*[Pp]rinted:\*\*|[Pp]rinted:)\s+(?=\S)/.exec(t);
  if (echoed && t.startsWith('cd ')) t = t.slice(echoed.index + 1);
  t = t.replace(label, '');
  for (const w of ['**', '`']) if (t.length > 2 * w.length && t.startsWith(w) && t.endsWith(w)) t = t.slice(w.length, -w.length).trim();
  t = t.replace(label, '');
  const m = /^(?:\*\*REVIEWED_TREE:\*\*|REVIEWED_TREE:)\s+`?([0-9a-f]{40,64})`?\s+(.+)$/.exec(t);
  if (!m) return null;
  const p = m[2]!.length > 2 && m[2]!.startsWith('`') && m[2]!.endsWith('`') ? m[2]!.slice(1, -1) : m[2]!;
  return `${m[1]} ${realDir(p)}`;
}
export const isReviewedTreeLine = (line: string) => parseTreeLine(line) !== null;
const realDir = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
/** The checkout a reply says it reviewed: its first REVIEWED_TREE line (a later one may be quoted inside a finding); null with none. */
const reportedTree = (output: string): string | null => output.replace(/\r\n/g, '\n').split('\n').map(parseTreeLine).find(t => t !== null) ?? null;
/** The fingerprint a reply must report, read from the checkout itself when its brief is rendered: "<HEAD^{tree}> <toplevel>". */
export function checkoutTree(dir: string): string | null {
  const git = (a: string[]) => spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8', timeout: 30_000 });
  const tree = git(['rev-parse', 'HEAD^{tree}']), top = git(['rev-parse', '--show-toplevel']);
  return tree.status === 0 && top.status === 0 ? `${tree.stdout.trim()} ${realDir(top.stdout.trim())}` : null;
}
/** moved: the reply reviewed the named checkout, but at another tree than the one its brief was rendered on. */
export type TreeCheck = { ok: boolean; moved: boolean; expected: string; reported: string };
/** Whether a reply's REVIEWED_TREE line is the fingerprint recorded when its brief was rendered (GST-482). */
export function checkReviewedTree(output: string, expected: string | null): TreeCheck {
  const reported = reportedTree(output);
  const ok = expected !== null && reported === expected;
  const top = (t: string) => t.slice(t.indexOf(' ') + 1);
  return { ok, moved: !ok && !!reported && expected !== null && top(reported) === top(expected),
    expected: expected ?? 'none (the checkout was unreadable at render)', reported: reported ?? 'none' };
}

export type RequiredInputCheck = { ok: boolean; reason?: string };

const INCOMPLETE_MARKER_RE = /^(?:[-*+>]\s+)?(?:\*{2})?(?:MISSING_REQUIRED_INPUT|INCOMPLETE_REVIEW)(?:\*{2}\s*:\s*|\s*:\s*(?:\*{2}\s*)?)(.*)$/;
const NOT_REVIEWED_VERDICT_RE = /^(?:[-*+>]\s+)?(?:\*{2})?VERDICT(?:\*{2})?\s*:\s*NOT_REVIEWED\b.*$/;
const CODE_LOCUS_RE = /(?:[\w.-]+\/)+[\w.-]+:\d+|[\w.-]+\.\w+:\d+/;
const FINDING_LEAD_RE = /^(?:[-*+]\s+|\d+[.)]\s+)?(?:\*{1,2})?(?:\[(?:P[0-3]|CRITICAL|HIGH|MEDIUM|LOW|FIXABLE|INVESTIGATE)\]|(?:P[0-3]|CRITICAL|HIGH|MEDIUM|LOW|FIXABLE|INVESTIGATE)(?:\*{1,2})?\s*[:\-\u2014\u2013])/i;
const FINDING_CONT_RE = /^(?:[-*+]\s+)?(?:\*{1,2})?(?:impact|failure\s+mode|fix|remediation|root\s+cause|cause|evidence|repro|reproduction|effect|risk|trigger|scenario)(?:\*{1,2})?\s*:/i;
const VERIFICATION_LEAD_RE = /^(?:[-*+>\s#*`]*)(?:verified|confirmed|checked|tested|tests?\s+(?:prove|confirm|verify|check|cover)|ensures?|proves?)\s+that\b/i;
const CODE_BEHAVIOR_RE = /\b(?:if\s+(?:a|an|any|the)\b|when\s+(?:a|an|any)\b|whenever\b|whether\b|fails?\s+closed\b|rejects?\b|refuses?\b|throws?\b|guards?\s+against\b|prevents?\b|before\s+this\s+fix\b|in\s+the\s+old\s+code\b|previously\b|(?:a\s+)?reviewers?\s+(?:might|may|could|would)\b)/i;
const FIRST_PERSON_UNREAD_RE = /\bI\s+(?:could\s+not|couldn't|cannot|can't|did\s+not|didn't|was\s+unable\s+to|failed\s+to|skipped|omitted)\b/i;
const NEGATED_SUBJECT_RE = /(?:^|[\s([{"'\u201c,;:-])(?:no(?:\s+(?:part|section|portion|piece|item|file|line|element|entry|entries|one)s?(?:\s+of)?)?|none\s+of|nothing\s+(?:in|from|of)|neither|nor|zero|not\s+(?:a|an|any|one)(?:\s+single)?)\s+$/i;
const MISSING_END = '(?=$|[.,;:!?)\\]\\u2014\\u2013-]|\\s+(?:and|or|so|because|since|from|at|in|under|on|outside|here|altogether|completely|entirely)\\b)';
const CHECKLIST_OR_INPUT = '(?:(?:the|an?|any|this|that|its|our)\\s+)?(?:(?:external|required|specialist|red[- ]team|cross[- ]cutting|targeted|review|batched|included|installed|testing|testing[- ]reliability|reliability|security|maintainability|performance|data[- ]migration|api[- ]contract|design|simplification|state[- ]machines)\\s+){0,3}(?:checklists?(?:\\s+files?)?|targeted\\s+briefs?|required\\s+(?:review\\s+)?inputs?)';
const DIFF_INPUT = '(?:(?:the|an?|any|this|that|its|our)\\s+)?(?:supplied\\s+)?(?:branch\\s+)?diff(?:\\s+file)?';
const PASSIVE_UNREAD_SUFFIX = `(?:\\s+(?:at|in|from|under)\\s+\\S+)?\\s+(?:(?:was|were|is|are|remained|stays?)\\s+(?:outside\\s+(?:the\\s+)?(?:(?:permitted|allowed|review|workspace|project)\\s+)?(?:checkout|workspace|boundary|repo(?:sitory)?)(?:\\s+and\\s+(?:was|were|could)\\s+not\\s+(?:be\\s+)?(?:read|opened|accessed|loaded))?|not\\s+(?:read|opened|loaded|provided(?!\\s+with\\b)|included|accessible|available|found)|unreadable|missing${MISSING_END}|unavailable|inaccessible|skipped|omitted)|(?:could\\s+not|couldn't|cannot|can't)\\s+be\\s+(?:read|opened|loaded|accessed|found|applied|inspected))\\b`;
const ACTIVE_UNREAD_PREFIX = '\\b(?:(?:could\\s+not|couldn\'t|unable\\s+to|cannot|can\'t|failed\\s+to|did\\s+not|didn\'t)\\s+(?:be\\s+)?(?:read|open|load|access|inspect|apply|follow|find|review|use|have\\s+access\\s+to)|(?:skipped|omitted)(?:\\s+(?:reading|opening|loading|accessing|applying|inspecting|checking|reviewing|following))?|without\\s+(?:reading|accessing|opening|loading|applying|having\\s+access\\s+to))\\s+';
const CHECKLIST_PASSIVE_UNREAD_RE = new RegExp(`\\b${CHECKLIST_OR_INPUT}${PASSIVE_UNREAD_SUFFIX}`, 'gi');
const CHECKLIST_ACTIVE_UNREAD_RE = new RegExp(`${ACTIVE_UNREAD_PREFIX}${CHECKLIST_OR_INPUT}\\b`, 'gi');
const CHECKLIST_SKIPPED_RE = /\b(?:skipped|omitted)\s+(?:the\s+)?(?:(?:external|required|specialist|red[- ]team|cross[- ]cutting|targeted|review|testing|security|maintainability|performance|data[- ]migration|api[- ]contract|design|simplification|state[- ]machines)\s+){0,3}(?:checklists?(?:\s+files?)?|targeted\s+briefs?|required\s+(?:review\s+)?inputs?)\b/gi;
const CHECKLIST_STATUS_UNREAD_RE = /^(?:[-*+>\s#*`]*)(?:(?:note|warning|caveat|coverage|limitation|status)\s*:\s*)?(?:(?:missing|unreadable|unavailable|unread|skipped)\s+(?:external\s+|required\s+|specialist\s+|red[- ]team\s+|cross[- ]cutting\s+)?(?:checklists?(?:\s+files?)?|targeted\s+briefs?|required\s+(?:review\s+)?inputs?)|(?:external\s+|required\s+|specialist\s+|red[- ]team\s+|cross[- ]cutting\s+)?(?:checklists?(?:\s+files?)?|targeted\s+briefs?|required\s+(?:review\s+)?inputs?)\s+(?:missing|unreadable|unavailable|unread|not\s+read|not\s+provided|not\s+found|skipped|omitted))(?:\s*[:—–(.-]|$)/i;
const DIFF_PASSIVE_UNREAD_RE = new RegExp(`\\b${DIFF_INPUT}${PASSIVE_UNREAD_SUFFIX}`, 'gi');
const DIFF_ACTIVE_UNREAD_RE = new RegExp(`${ACTIVE_UNREAD_PREFIX}${DIFF_INPUT}\\b`, 'gi');
const WHOLE_DIFF_RE = /\b(?:supplied|branch|full|whole|pr)\s+diff\b/i;
const DIFF_FAILURE_RE = /\b(?:could\s+not|couldn't|cannot|can't|unable\s+to|failed\s+to|unreadable|unavailable|inaccessible|missing)\b/i;
const EXCLUDED_SUBJECT = '(?:tests?|fixtures?|specs?|excluded(?:\\s+(?:paths?|files?))?|forbid_paths|review_exclude_paths)';
const EXCLUDED_DIFF_RE = new RegExp(`\\b${EXCLUDED_SUBJECT}\\s+(?:files?\\s+)?diffs?\\b|\\bdiff(?:\\s+file)?\\s+(?:of|for|in|under|on)\\s+(?:the\\s+)?${EXCLUDED_SUBJECT}\\b|\\b${EXCLUDED_SUBJECT}\\b[^.;:!?]*?\\b(?:from|in|of)\\s+(?:the\\s+)?diff\\b`, 'i');
const EXTERNAL_COPY_RE = /\b(?:from\s+disk|on\s+disk|on-disk|disk\s+copy|external(?:\s+(?:copy|file|path))?|installed\s+(?:copy|file|path)|install\s+path|from\s+(?:the\s+)?filesystem)\b|~\/|(?:^|\s)\/[\w.-]+\//i;
const EMBEDDED_WORD_RE = /\b(?:embedded|inline|inlined|supplied|provided|included)\b/i;
const EMBEDDED_APPLIED_RE = /\b(?:applied|used|followed|read|checked|reviewed\s+(?:against|with|using))\s+(?:all\s+)?(?:the\s+)?(?:embedded|inline|inlined|supplied|provided|included)\s+(?:(?:required|specialist|red[- ]team|cross[- ]cutting|targeted|review|testing|security|maintainability|performance|data[- ]migration|api[- ]contract|design|simplification|state[- ]machines)\s+){0,2}(checklists?)\b|\b(?:embedded|inline|inlined|supplied|provided|included)\s+(?:(?:required|specialist|red[- ]team|cross[- ]cutting|targeted|review|testing|security|maintainability|performance|data[- ]migration|api[- ]contract|design|simplification|state[- ]machines)\s+){0,2}(checklists?)\s+(?:was|were)\s+(?:applied|used|followed|read|checked)\b/i;
const SPECIALIST_NAME_RE = /\b(red[- ]team|cross[- ]cutting|targeted|testing[- ]reliability|reliability|testing|security|maintainability|performance|data[- ]migration|api[- ]contract|design|simplification|state[- ]machines)\b/i;

function isExcludedDiffOmission(clause: string): boolean {
  if (WHOLE_DIFF_RE.test(clause) || DIFF_FAILURE_RE.test(clause)) return false;
  return EXCLUDED_DIFF_RE.test(clause);
}

function isDiskChecklistSuperseded(line: string, clause: string): boolean {
  if (!EXTERNAL_COPY_RE.test(clause) || EMBEDDED_WORD_RE.test(clause)) return false;
  const applied = EMBEDDED_APPLIED_RE.exec(line);
  if (!applied) return false;
  const unreadSpec = SPECIALIST_NAME_RE.exec(clause)?.[1]?.toLowerCase().replace(/\s+/g, '-');
  if (!unreadSpec) return true;
  const appliedPlural = (applied[1] ?? applied[2] ?? '').toLowerCase().endsWith('s');
  if (appliedPlural) return true;
  const appliedSpec = SPECIALIST_NAME_RE.exec(applied[0])?.[1]?.toLowerCase().replace(/\s+/g, '-');
  return !appliedSpec || appliedSpec === unreadSpec;
}

function stripQuotedText(line: string): string {
  return line
    .replace(/"[^"\n]*"/g, '""')
    .replace(/\u201c[^\u201d\n]*\u201d/g, '""')
    .replace(/`([^`\n]+)`/g, (_, inner: string) => (inner.trim().split(/\s+/).length <= 2 ? '<ref>' : '""'));
}

function matchesAffirmative(s: string, re: RegExp): boolean {
  for (const m of s.matchAll(re)) {
    if (!NEGATED_SUBJECT_RE.test(s.slice(0, m.index ?? 0))) return true;
  }
  return false;
}

/**
 * Whether a reader's reply fulfilled its required review inputs: rejects explicit incomplete markers
 * (MISSING_REQUIRED_INPUT, INCOMPLETE_REVIEW, VERDICT: NOT_REVIEWED) and prose admissions that a
 * required checklist, targeted brief, or branch diff was outside the permitted checkout, missing,
 * unreadable, skipped, or not read. Normal test/fixture summary mode, policy exclusions, negated
 * coverage attestations, disk-copy notes confirming the embedded checklist was applied, defect prose
 * ("the diff is missing <X>"), finding continuation lines, JSON findings, code blocks, and quoted
 * descriptions of PR code stay accepted.
 */
export function checkRequiredInput(output: string): RequiredInputCheck {
  let inFence = false;
  let inFinding = false;
  for (const rawLine of output.replace(/\r\n/g, '\n').split('\n')) {
    const t = rawLine.trim();
    if (/^`{3,}|^~{3,}/.test(t)) { inFence = !inFence; continue; }
    if (inFence || !t) continue;
    const marker = INCOMPLETE_MARKER_RE.exec(t);
    if (marker) return { ok: false, reason: marker[1]!.replace(/[*`]+$/g, '').trim().slice(0, 200) || 'missing required review input' };
    if (NOT_REVIEWED_VERDICT_RE.test(t)) return { ok: false, reason: 'reader reported VERDICT: NOT_REVIEWED' };
    if (t.startsWith('{')) {
      try { const o = JSON.parse(t); if (o && typeof o === 'object') { inFinding = false; continue; } } catch { /* not JSON */ }
    }
    const indented = rawLine.length > rawLine.trimStart().length;
    const findingLike = CODE_LOCUS_RE.test(t) || FINDING_LEAD_RE.test(t);
    const findingCont = FINDING_CONT_RE.test(t);
    if (findingLike) inFinding = true;
    else if (!indented && !findingCont) inFinding = false;
    if (VERIFICATION_LEAD_RE.test(t)) continue;
    const lineInFinding = findingLike || findingCont || (indented && inFinding);
    const cleanLine = stripQuotedText(t);
    for (const sentence of cleanLine.split(/(?<=[.!?])\s+|\s*;\s+|\s*,\s+(?=(?:but|though|although|however|yet|so)\b)/i)) {
      const s = sentence.trim();
      if (!s || CODE_BEHAVIOR_RE.test(s)) continue;
      if (lineInFinding && !FIRST_PERSON_UNREAD_RE.test(s)) continue;
      if (matchesAffirmative(s, CHECKLIST_PASSIVE_UNREAD_RE) || matchesAffirmative(s, CHECKLIST_ACTIVE_UNREAD_RE) || matchesAffirmative(s, CHECKLIST_SKIPPED_RE) || CHECKLIST_STATUS_UNREAD_RE.test(s)) {
        if (!isDiskChecklistSuperseded(cleanLine, s)) return { ok: false, reason: t.slice(0, 200) };
      }
      if (!isExcludedDiffOmission(s) && (matchesAffirmative(s, DIFF_PASSIVE_UNREAD_RE) || matchesAffirmative(s, DIFF_ACTIVE_UNREAD_RE))) {
        return { ok: false, reason: t.slice(0, 200) };
      }
    }
  }
  return { ok: true };
}
/** The file a rendered brief is written to under the run's briefs directory. */
export function briefFile(role: BriefRole, name?: string, slice?: { index: number; total: number }): string {
  return `${role}${name ? `-${name.replace(/[^a-zA-Z0-9._-]/g, '_')}` : ''}${slice ? `-slice${slice.index}of${slice.total}` : ''}.prompt.md`;
}
