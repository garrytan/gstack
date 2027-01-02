/**
 * captain-brief — the plan-approval ask in the shape Capy Captains relay to
 * their person (capy/skill/gstack/captain.md): a two-line header with the
 * one-word reply, then the plan's day-one table, what it won't do yet and the
 * owner's words it follows when the plan has them (lib/autoplan-owner-text.ts), then Before → after, Why it matters, What caused this work,
 * Big decisions (each read from the reviewed plan through the shared heading
 * parser) and What we need from you: the owner's ask format (crew/docs/captain.md
 * § The ask format), one lettered line per gate choice with the Captain's name
 * first when --captain-name gives it, options numbered with the recommendation
 * as 1 ("A1 to take recommendation"), closed by "do it": every recommendation
 * at full scope, follow-ons included, carried through with no further ask. Gate
 * ids, gate_rev, rec_hash and the letter-to-token map appear only on the last
 * line, which is for the relaying agent. A plan missing a section yields a
 * brief that says it is not ready for approval and has no reply invitation
 * (CAPTAIN_BRIEF_INCOMPLETE). Called by bin/gstack-owner-brief render --captain.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { renderWhatChanged } from './autoplan-crossfire';
import { gateCost, gateCostSentence, priorChoices } from './autoplan-gate-cost';
import { choiceLabel, type ChoiceSpec } from './choice-page';
import { parseReply, recHash, type GateEli5, type GateItem } from './gate-list';
import { renderUrgentBlock } from './headless-artifacts';
import { renderOwnerPage } from './autoplan-owner-text';
import { findSection, firstTitle } from './markdown-sections';
import { renderDisclosures, unletteredDrops, type BriefInputs } from './owner-brief';
import { expectedChoiceId, letteredItems } from './owner-brief-choice';

export const BRIEF_SECTIONS = [
  { title: 'Before → after', aliases: ['Before → after', 'Before -> after', 'Before and after', 'Before/after'] },
  { title: 'Why it matters', aliases: ['Why it matters', 'Why this matters'] },
  { title: 'What caused this work', aliases: ['What caused this work', 'What caused us to work on this', 'What caused this', 'Trigger'] },
  { title: 'Big decisions', aliases: ['Big decisions', 'Big decisions we made', 'Key decisions'] },
] as const;
/** The 5-10 plain sentences a plan opens its ask with; required in a captain brief only when the gate carries `eli5` (written by gstack 1.91.305+). */
export const ELI5_SECTION = { title: 'ELI5', aliases: ['ELI5', 'In plain words'] } as const;
const SECTION_LINES = 24;
const SECTION_CHARS = 3000;

/** The plan text the gate approves: the run's active (reviewed) plan unless an amendment is pending, else the export. */
export function reviewedPlan(outDir: string, run?: Record<string, any>): { file?: string; text: string; sha: string } {
  const active = typeof run?.active_plan === 'string' && run?.status !== 'amend_pending' ? run.active_plan : undefined;
  const candidates = [active, path.join(outDir, 'plan-active.md'), path.join(outDir, 'plan.md')].filter((f): f is string => !!f);
  const file = candidates.find(f => fs.existsSync(f));
  const text = file ? fs.readFileSync(file, 'utf8') : '';
  const sha = typeof run?.plan_reality?.plan_sha256 === 'string' ? run.plan_reality.plan_sha256.slice(0, 12) : text ? createHash('sha256').update(text).digest('hex').slice(0, 12) : 'unknown';
  return { file, text, sha };
}

const stripRef = (t: string) => t.replace(/\s*\[[^\]]*\]\s*$/, '').trim();
const OPTION_WORDS: Record<string, string> = {
  'keep your direction': 'keep the plan as written (a reviewer suggested changing it)',
  'accept the change': "make the reviewer's change",
  "keep the plan's draft": 'keep the plan as written (a reviewer suggested changing it)',
};
const plainOption = (t: string, direct = false) => {
  const s = t.replace(/\s*\([^)]*gstack-autoplan[^)]*\)/g, '').trim();
  if (/^approve with the recommended changes\b/.test(s)) return 'approve, with the plan changes marked above';
  if (s === 'approve as-is') return direct ? 'approve the plan as written' : 'approve the plan as reviewed';
  return OPTION_WORDS[s] ?? s;
};
const P1_DONE: Record<string, string> = { a: 'approved as reviewed', b: 'approved with the recommended plan changes', c: 'questions asked, still open', d: 'sent back for another review round', e: 'rejected' };
const clip = (t: string, n: number) => (t.length <= n ? t : t.slice(0, n).replace(/\s+\S*$/, '') + '…');

function capped(body: string, planPath: string): string {
  const lines = body.split('\n');
  let out = lines.slice(0, SECTION_LINES).join('\n');
  if (out.length > SECTION_CHARS) out = out.slice(0, SECTION_CHARS).replace(/\s+\S*$/, '') + ' …';
  const hidden = lines.length - Math.min(lines.length, SECTION_LINES);
  return hidden > 0 || out.length < body.length ? `${out}\n\n_+ more in the plan (${path.basename(planPath)})._` : out;
}

/** gate.json `eli5`: the plan's ELI5 and the four approvals-shape sections, capped as the brief caps them. */
export function buildEli5(planText: string, planFile: string): GateEli5 {
  const body = (aliases: readonly string[]) => { const s = findSection(planText, [...aliases]); return s?.body.trim() ? capped(s.body.trim(), planFile) : ''; };
  const [before, why, cause, decisions] = BRIEF_SECTIONS.map(s => body(s.aliases));
  return { summary: body(ELI5_SECTION.aliases), before_after: before!, why: why!, cause: cause!, decisions: decisions!, plan_file_sha256: createHash('sha256').update(planText).digest('hex') };
}

export { choiceLabel };

/** willReopen: phases answering this gate reopens with review rounds left (lib/autoplan-gate-cost.ts), so relaying it now can mean a second owner ask. */
/** urgent and cost: the brief's URGENT block and price sentence ('' when absent), which its HTML page shows too. */
export interface CaptainBrief { text: string; missing: string[]; pending: boolean; recHash: string; choiceId: string; urgent: string; cost: string; willReopen: string[]; willReopenWhy?: string }

export function renderCaptainBrief(inputs: BriefInputs, o: { outDir: string; captainName?: string; choiceId?: string }): CaptainBrief {
  const plan = reviewedPlan(o.outDir, inputs.run);
  const title = firstTitle(plan.text) ?? 'this plan';
  const list = inputs.gate;
  const direct = list.review !== undefined;
  const done = (k: string | null | undefined) => (direct && k === 'a' ? 'approved as written' : P1_DONE[k ?? ''] ?? 'answered');
  const hash = recHash(list);
  const p1 = list.items.find(i => i.id === 'p1');
  const rowOf = (id: string) => inputs.decisions.filter(d => d.gate_rev === list.gate_rev).find(d => (d.label ?? '').toLowerCase() === id);
  const p1Row = p1 ? rowOf('p1') : undefined;
  const pending = !p1Row || p1Row.status === 'pending';
  const eli5 = list.eli5 ? buildEli5(plan.text, plan.file ?? 'plan.md') : undefined;
  const fromGate = eli5 ? [eli5.before_after, eli5.why, eli5.cause, eli5.decisions] : [];
  const sections = BRIEF_SECTIONS.map((s, i) => ({ title: s.title, found: eli5 ? { body: fromGate[i]! } : findSection(plan.text, [...s.aliases]) }));
  const unlettered = unletteredDrops(plan.text, list);
  const missing = [...(eli5 && !eli5.summary.trim() ? [ELI5_SECTION.title] : []), ...sections.filter(s => !s.found || !s.found.body.trim()).map(s => s.title),
    ...(unlettered.length ? [`a lettered choice for each thing the owner asked for that the plan leaves out (${unlettered.join('; ')})`] : [])];
  const urgent = inputs.findings.some(r => r.urgent === true || r.outside_plan === true) ? [renderUrgentBlock(inputs.findings).trimEnd(), ''] : [];
  const items = list.items.filter(i => i.id !== 'p1');
  const asked = [...items, ...(p1 ? [p1] : [])];
  const prior = priorChoices(o.outDir, list.gate_rev);
  const choiceId = o.choiceId ?? expectedChoiceId(o.outDir, list, prior);
  const rec = parseReply('rec', list, undefined, prior).choices;
  const recKey = (i: GateItem) => rec.find(c => c.id === i.id)?.chosen ?? i.recommended;
  const recOption = (i: GateItem) => i.options.find(x => x.key === recKey(i));
  const open = items.filter(i => i.owner_picks && !rec.some(c => c.id === i.id));
  const openLetters = open.map(i => choiceLabel(asked.indexOf(i)));
  const doIt = open.length ? ['1', '2'].map(k => `**${choiceId}: do it ${openLetters.map(l => l + k).join(' ')}**`).join(' or ') : `**${choiceId}: do it**`;
  const kept = items.filter(i => rec.find(c => c.id === i.id)?.prior);
  const keptNote = (i: GateItem) => i.carried?.chosen === recKey(i) ? ` (your answer at gate_rev ${i.carried.gate_rev}, carried forward)` : ' (your answer at this gate)';

  let header: string[];
  if (!pending && p1Row?.carried_gate_from) {
    const unseen = inputs.decisions.filter(d => d.gate_rev === list.gate_rev && d.carried_under).map(d => (d.title ?? '').replace(/\s*\[[^\]]*\]\s*$/, ''));
    header = [`**Nothing pending.** Carried forward from gate_rev ${p1Row.carried_gate_rev}: ${done(p1Row?.chosen)} under the owner's words “${p1Row?.owner_reply ?? ''}”, because nothing new needed deciding.`,
      ...(unseen.length ? ['', `Taken under "do it" without being shown to the owner: ${unseen.join('; ')}.`] : [])];
  } else if (!pending) {
    header = [`**Nothing pending.** Already decided${p1Row?.answered_at ? ` on ${p1Row.answered_at.slice(0, 10)}` : ''}: ${done(p1Row?.chosen)}${p1Row?.owner_reply ?? p1Row?.reply ? ` (“${p1Row?.owner_reply ?? p1Row?.reply}”)` : ''}.`];
  } else if (missing.length) {
    header = [`**Not ready for approval:** the plan "${title}" is missing ${missing.join(', ')}. The thread will add them and send this again; do not approve from this draft.`];
  } else {
    header = [
      open.length ? `**Decision needed:** approve the plan "${title}". Reply ${doIt}, with your own pick, 1 or 2, for ${openLetters.join(' and ')}: there is no recommendation there, and **do it** alone leaves the plan open. The rest ${kept.length ? 'keeps your answers or takes its recommendation' : 'takes its recommendation'}.`
        : `**Decision needed:** approve the plan "${title}". Reply **${choiceId}: do it** to ${kept.length ? 'keep the answers you already gave and take every other recommendation' : 'take every recommendation'} (recommended), or name an option from the lettered list.`,
      `${asked.length} lettered choice${asked.length === 1 ? '' : 's'} below${open.length ? '' : `; do it ${kept.length ? `keeps the ${kept.length} you already answered and takes the recommendation for the rest` : 'takes the recommendation for each'}`}. Nothing is built until you answer.`,
    ];
  }

  const summary = eli5?.summary.trim() ? [`### ${ELI5_SECTION.title}`, '', eli5.summary.trim(), ''] : [];
  const whatChangedBlock = list.what_changed ? [renderWhatChanged(list.what_changed), ''] : [];
  const body = [...summary, ...sections.flatMap(s => [`### ${s.title}`, '', s.found?.body.trim() ? (eli5 ? s.found.body.trim() : capped(s.found.body.trim(), plan.file ?? 'plan.md')) : '_Not written for this plan yet._', '']), ...(direct ? [...renderDisclosures(list).slice(1), ''] : []), ...whatChangedBlock];
  const need: string[] = ['### What we need from you', ''];
  const letter = choiceLabel;
  const lettered = letteredItems(list, prior);
  const ordered = (i: GateItem) => lettered.find(l => l.item === i)!.options;
  const example = asked.findIndex(i => i.options.length > 1);
  if (!pending) need.push('Nothing. This gate is answered.', '');
  else if (missing.length) need.push('Nothing to answer yet: the plan goes out again once it is complete.', '');
  else {
    if (o.captainName?.trim()) need.push(o.captainName.trim());
    asked.forEach((i, n) => {
      const opts = ordered(i);
      const ask = i === p1 ? `Approve the plan "${title}"` : stripRef(i.title);
      const note = kept.includes(i) ? keptNote(i) : opts[0]?.changes_plan ? ' (changes the plan)' : '';
      const because = i.recommended_basis?.trim() ? ` (why: ${i.recommended_basis.trim()})` : '';
      const could = `- ${letter(n)}: ${ask}. We could: ${opts.map((x, k) => `${k + 1}) ${plainOption(x.text, direct)}`).join('; ')}.`;
      if (open.includes(i)) need.push(`${could} No recommendation${because}: name ${letter(n)}1 or ${letter(n)}2.`);
      else need.push(`${could} Recommendation: ${plainOption(opts[0]?.text ?? recKey(i), direct)}${note}${because}. ${letter(n)}1 to take recommendation.`);
    });
    need.push('', `**do it** takes every recommendation in this list at full scope, the follow-ons the plan names (docs, trains, cleanups) included, carried through to done with no further ask. A named option${example >= 0 ? ` (for example "${letter(example)}2")` : ''} takes that option instead. Anything else, say it in words: ${direct ? 'the plan is changed first, and nothing is built before that' : 'a change that alters the plan reopens its review before anything is built'}.`, '');
    need.push(`Reply: ${doIt}${example >= 0 && !open.length ? `, or name options such as **${choiceId}: ${letter(example)}2**` : ''}. The choice id ${choiceId} ties your reply to this ask, so it cannot answer a different one.`, '');
  }
  const tokens = rec.map(c => `${c.id}${c.chosen}`).join(' ');
  const letters = pending && !missing.length ? asked.flatMap((i, n) => ordered(i).map((x, k) => `${letter(n)}${k + 1}=${i.id}${x.key}`)).join(' ') : '';
  const trailer = `_For the relaying agent, not the person:_ run ${list.run}, gate_rev=${list.gate_rev}, rec_hash=${hash}; rec resolves to ${tokens}; "do it" answers as rec;${letters ? ` letters: ${letters}; a named option answers as \`--reply "rec except <token>"\`${example >= 0 ? ` (${letter(example)}2 = rec except ${asked[example]!.id}${ordered(asked[example]!)[1]!.key})` : ''};` : ''} plan ${plan.file ?? '(missing)'} (sha256 ${plan.sha}); choice_id=${choiceId}: pass the person's pasted line (\`${choiceId}: do it\`, \`${choiceId}: A2\`) to --reply as written, and answer refuses a line for another ask (CHOICE_ID_MISMATCH). Answer with ` +
    `\`gstack-autoplan answer --out ${o.outDir} --gate-rev ${list.gate_rev} --reply rec --rec-hash ${hash} --by agent:<id> --owner-reply "<their exact words>"\`, then \`gstack-approvals import --autoplan ${o.outDir} --by <name>\`.`;
  // The price sits above the trailer: the relaying agent sends everything above that line, so the person approving sees it.
  const run = inputs.run;
  const price = run ? gateCost(o.outDir, list, { phase_order: run.phase_order ?? [], outside_enabled: run.outside_enabled !== false, spend_cap_usd: run.spend_cap_usd ?? null, scope_flags: run.scope_flags, lean: run.lean, direct: run.direct, max_rounds: run.max_rounds_explicit ? run.max_rounds : null, round_grants: run.round_grants, history: run.history, crossfire: run.crossfire }) : undefined;
  const cost = price ? ['### Cost', '', gateCostSentence(price), ''] : [];
  const dayOne = renderOwnerPage(plan.text, list.owner_words?.quotes, { firstVersion: list.first_version });
  const text = [...urgent, ...header, '', ...dayOne, ...body, ...need, ...cost, '---', '', trailer, ''].join('\n');
  return { text, missing, pending, recHash: hash, choiceId, urgent: urgent.join('\n').trim(), cost: price ? gateCostSentence(price) : '', willReopen: price?.will_reopen ?? [], willReopenWhy: price?.will_reopen_why };
}

/** The extra line a gate-producing command prints under Capy (GSTACK_CAPY=1): the owner-facing render to relay. */
export function capyRelayLine(outDir: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.GSTACK_CAPY !== '1') return undefined;
  return `RELAY: gstack-owner-brief render --captain --out ${outDir} (Capy: send it to your Captain, or to the person when you report to none; it carries the rec_hash to answer with)`;
}

/** The gate's lettered ask as a choice-page spec (gstack-owner-brief render --html): the same letters, order, wording and owner-facing sections as the brief. */
export function captainChoiceSpec(inputs: BriefInputs, o: { outDir: string; captainName?: string; choiceId?: string }): ChoiceSpec {
  const plan = reviewedPlan(o.outDir, inputs.run);
  const title = firstTitle(plan.text) ?? 'this plan';
  const list = inputs.gate;
  const eli5 = list.eli5 ? buildEli5(plan.text, plan.file ?? 'plan.md') : undefined;
  const fromGate = eli5 ? [eli5.before_after, eli5.why, eli5.cause, eli5.decisions] : [];
  const sections = BRIEF_SECTIONS.map((s, i) => ({ title: s.title, body: (eli5 ? fromGate[i] : findSection(plan.text, [...s.aliases])?.body)?.trim() ?? '' }));
  const dayOne = renderOwnerPage(plan.text, list.owner_words?.quotes, { firstVersion: list.first_version }).join('\n').trim();
  const intro = [eli5?.summary.trim() ?? '', dayOne, ...sections.filter(s => s.body).map(s => `**${s.title}**\n\n${s.body}`), renderDisclosures(list).join('\n').replace(/^### (.*)$/gm, '**$1**').trim()].filter(Boolean).join('\n\n');
  const prior = priorChoices(o.outDir, list.gate_rev);
  const context = (item: GateItem, first: string | undefined) => [
    prior[item.id] === first && first ? 'Option 1 is your answer at this gate.' : item.carried?.chosen === first && first ? `Option 1 is your answer at gate_rev ${item.carried!.gate_rev}, carried forward.` : '',
    item.recommended_basis?.trim() ? `${item.owner_picks ? 'No recommendation' : 'Why option 1 is recommended'}: ${item.recommended_basis.trim()}` : '',
  ].filter(Boolean).join(' ');
  return {
    choice_id: o.choiceId ?? expectedChoiceId(o.outDir, list, prior), title: `Approve the plan "${title}"`, captain: o.captainName, intro,
    subtitle: 'Pick an option for each choice, or take all recommendations, then Copy choices and paste the line back as your reply.',
    decisions: letteredItems(list, prior).map(({ letter, item, options }) => ({
      letter, title: item.id === 'p1' ? `Approve the plan "${title}"` : stripRef(item.title), ...(item.owner_picks && prior[item.id] === undefined && !item.carried ? {} : { recommended: 1 }),
      ...(context(item, options[0]?.key) ? { context: context(item, options[0]?.key) } : {}),
      options: options.map(x => ({ label: plainOption(x.text, list.review !== undefined) + (x.changes_plan ? ' (changes the plan)' : '') })),
    })),
  };
}
