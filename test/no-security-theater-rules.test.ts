/**
 * Regression guard: planning, autoplan, security specialist, and Captain plan-gate docs
 * ban invented restrictions without concrete named harm, clarify that sending private or
 * internal records to already-configured AI model endpoints is not public exposure, forbid
 * hidden restrictive (recommended) defaults without named harm, and keep real security gates intact.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { dayOneItems } from '../lib/autoplan-gate-items';
import { ownerIndex, redactOwnerWords } from '../lib/autoplan-owner-words';
import { RESULT_FORMAT } from '../lib/autoplan-prompts';
import { SHADOW_PROMPT_VERSION } from '../lib/autoplan-shadow';
import { parseReply, type GateList } from '../lib/gate-list';
import { generateAskUserFormat } from '../scripts/resolvers/preamble/generate-ask-user-format';
import { HOST_PATHS, type TemplateContext } from '../scripts/resolvers/types';

const ROOT = path.resolve(import.meta.dir, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const flat = (s: string) => s.replace(/\s+/g, ' ');

// Value: protects=rules 1-4 (concrete harm only, internal data to configured AI endpoints is not public exposure,
// no hidden restrictive defaults, real security gates intact) survive template regeneration across all target docs;
// fails_when=a template edit drops any rule or removes an existing security gate; seam=real generated files;
// no_claim=live LLM compliance (covered by the security-specialist replay and live evals)
describe('no invented restrictions or hidden restrictive defaults across planning, review, security, and captain docs', () => {
  test('generated /autoplan files encode all four rules', () => {
    const driver = flat(read('autoplan/DRIVER.md'));
    const skill = flat(read('autoplan/SKILL.md'));
    const unattended = flat(read('autoplan/sections/unattended.md'));
    const ceoPhase = flat(read('autoplan/sections/ceo-phase.md'));
    const engPhase = flat(read('autoplan/sections/eng-phase.md'));
    const shadow = flat(read('autoplan/shadow-decider.md'));
    const resultFmt = flat(RESULT_FORMAT('eng', 'abc', '/tmp/r.md'));

    for (const [name, text] of [
      ['autoplan/DRIVER.md', driver],
      ['autoplan/SKILL.md', skill],
    ] as const) {
      expect(text, name).toMatch(/concrete named harm/i);
      expect(text, name).toMatch(/configured AI (?:model )?endpoints/i);
      expect(text, name).toMatch(/not public exposure/i);
      expect(text, name).toMatch(/results?(?:\/| or )coverage/i);
      expect(text, name).toMatch(/public commits\/posts/i);
      expect(text, name).toMatch(/(?:credential\/?)?secret leaks?|credential leaks?/i);
      expect(text, name).toMatch(/destructive(?:\/irreversible)? actions?/i);
    }

    expect(unattended).toMatch(/never invent restrictions without concrete named harm/i);
    expect(unattended).toMatch(/narrowing option recommended without named harm/i);
    expect(ceoPhase).toMatch(/internal (?:data|records) to configured AI endpoints (?:is|are) not public exposure/i);
    expect(ceoPhase).toMatch(/cost on narrowing options/i);
    expect(engPhase).toMatch(/authorized internal records on configured AI endpoints with no opt-out are not a breach/i);
    expect(engPhase).toMatch(/never default narrowing options/i);

    expect(SHADOW_PROMPT_VERSION).toBe(2);
    expect(shadow).toMatch(/concrete named harm/i);
    expect(shadow).toMatch(/already-configured AI model endpoints/i);
    expect(shadow).toMatch(/public commits or posts/i);

    expect(resultFmt).toMatch(/concrete named harm/i);
    expect(resultFmt).toMatch(/already-configured AI model endpoints/i);
    expect(resultFmt).toMatch(/not public exposure/i);
  });

  test('generated /plan-ceo-review and /plan-eng-review files encode all four rules and keep real security checks', () => {
    const ceoSkill = flat(read('plan-ceo-review/SKILL.md'));
    const ceoSections = flat(read('plan-ceo-review/sections/review-sections.md'));
    const engSkill = flat(read('plan-eng-review/SKILL.md'));
    const engSections = flat(read('plan-eng-review/sections/review-sections.md'));

    for (const [name, text] of [
      ['plan-ceo-review/SKILL.md', ceoSkill],
      ['plan-eng-review/SKILL.md', engSkill],
    ] as const) {
      expect(text, name).toMatch(/concrete (?:named )?harm/i);
      expect(text, name).toMatch(/(?:already-)?configured AI model endpoints/i);
      expect(text, name).toMatch(/not public exposure/i);
      expect(text, name).toMatch(/coverage/i);
      expect(text, name).toMatch(/never (?:be )?default `\(recommended\)`/i);
      expect(text, name).toMatch(/public commits\/posts/i);
      expect(text, name).toMatch(/destructive actions/i);
    }

    expect(ceoSections).toMatch(/No hidden restrictive defaults/i);
    expect(ceoSections).toMatch(/already-configured AI model endpoints is not public exposure/i);
    expect(ceoSections).toMatch(/Attack surface/i);
    expect(ceoSections).toMatch(/input validation/i);
    expect(ceoSections).toMatch(/Authorization/i);
    expect(ceoSections).toMatch(/secrets\/credentials/i);

    expect(engSections).toMatch(/narrows requested scope, drops data sources, or adds an unrequested restriction/i);
    expect(engSections).toMatch(/never mark it `\(recommended\)` unless a concrete named harm/i);
    expect(engSections).toMatch(/configured AI model endpoints for analysis as public exposure/i);
    expect(engSections).toMatch(/sending end-user data to unauthorized third parties/i);
    expect(engSections).toMatch(/auth, data access, API boundaries/i);
  });

  test('AskUserQuestion Format enforces concrete-harm and narrowing-option guard on plan review skills without bloating non-plan skills', () => {
    const makeCtx = (skillName: string): TemplateContext => ({
      skillName,
      tmplPath: `${skillName}/SKILL.md.tmpl`,
      host: 'claude',
      paths: HOST_PATHS.claude,
      preambleTier: 3,
    });
    for (const skill of ['plan-ceo-review', 'plan-eng-review', 'plan-design-review', 'plan-devex-review']) {
      const out = generateAskUserFormat(makeCtx(skill));
      expect(out, skill).toMatch(/No invented scope\/data\/compliance restrictions without concrete named harm/i);
      expect(out, skill).toMatch(/narrowing option states result\/coverage cost and is never \(recommended\) without named harm/i);
    }
    const shipOut = generateAskUserFormat(makeCtx('ship'));
    expect(shipOut).not.toMatch(/No invented scope\/data\/compliance restrictions/i);
  });

  test('review/specialists/security.md distinguishes concrete harms from internal AI-endpoint analysis while keeping all security categories', () => {
    const sec = flat(read('review/specialists/security.md'));
    expect(sec).toMatch(/Scope Boundary — Concrete Harm Only/i);
    expect(sec).toMatch(/concrete named harm/i);
    expect(sec).toMatch(/already-configured AI model endpoints/i);
    expect(sec).toMatch(/not public exposure/i);
    expect(sec).toMatch(/denial of service or availability loss/i);
    expect(sec).toMatch(/explicit owner\/user opt-out or disable flag/i);
    expect(sec).toMatch(/end-user personal data from product code to an unauthorized third party/i);
    expect(sec).toMatch(/policy not yet confirmed/i);
    for (const heading of [
      '### Input Validation at Trust Boundaries',
      '### Auth & Authorization Boundary Enforcement',
      '### Input Validation & Interpolation Safety (beyond SQL)',
      '### Cryptographic Misuse',
      '### Secrets Exposure',
      '### XSS via Escape Hatches',
      '### Deserialization',
    ]) {
      expect(sec, heading).toContain(heading);
    }
  });

  test('capy/skill/gstack/captain.md enforces rules 1-4 and verbatim bulk-approval relay', () => {
    const cap = flat(read('capy/skill/gstack/captain.md'));
    expect(cap).toMatch(/Never invent scope, data, or compliance restrictions/i);
    expect(cap).toMatch(/already-configured AI model endpoints is not public exposure/i);
    expect(cap).toMatch(/must never be option 1 \(the default recommendation\) unless a concrete named harm/i);
    expect(cap).toMatch(/public commits\/posts, unauthorized third-party sends, credential leaks, destructive actions/i);
    expect(cap).toMatch(/When relaying a bulk approval \(`"do it"`\) across agents, quote the owner's exact words and what they were shown rather than hardening recommended options into mandated standing rules/i);
  });

  test('dayOneItems refuses to recommend leaving out requested scope on vague policy-hold reasons under bulk rec', () => {
    const items = dayOneItems({
      firstVersion: false,
      app: false,
      lean: true,
      words: { status: 'none', quotes: [] },
      dayOne: { status: 'none', rows: [] },
      cuts: [
        'Asked for: including support tickets; leave out: policy not yet confirmed',
        'Asked for: sending replies from the watch; size: two days; leave out: the watch API is read-only this year',
      ],
      verified: new Set(),
      ruled: new Set(),
    });
    expect(items).toHaveLength(2);
    const [policyHold, concreteLimit] = items;
    expect(policyHold!.recommended).toBe('a');
    expect(policyHold!.recommended_basis).toMatch(/names no concrete harm/i);
    expect(concreteLimit!.recommended).toBe('b');

    const gate: GateList = {
      schema_version: 1,
      run: 'test-vague-hold',
      gate_rev: 1,
      items: items.map((item, idx) => ({
        id: `uc${idx + 1}`,
        title: item.title,
        kind: item.kind,
        recommended: item.recommended,
        options: item.options,
      })),
    };
    const parsed = parseReply('rec', gate);
    expect(parsed.valid).toBe(true);
    expect(parsed.pending).toEqual([]);
    const chosen = Object.fromEntries(parsed.choices.map(c => [c.id, c.chosen]));
    expect(chosen).toEqual({ uc1: 'a', uc2: 'b' });
  });

  test('dayOneItems quote path preserves owner-words redaction and keeps concrete harms recommending leave-out', () => {
    const vagueReason = 'policy not yet confirmed';
    const quoteItems = dayOneItems({
      firstVersion: true,
      app: false,
      lean: true,
      words: {
        status: 'ok',
        quotes: [
          { n: 1, who: 'The owner', text: 'include internal tickets', line: { kind: 'choice', size: 'one day', leave_out: vagueReason } },
          { n: 2, who: 'The owner', text: 'sync external notes', line: { kind: 'choice', size: 'two days', leave_out: 'notes need a second helper permission' } },
        ],
      },
      dayOne: { status: 'none', rows: [] },
      cuts: [],
      verified: new Set(),
      ruled: new Set(),
    }).filter(i => i.item_class === 'owner_choice');
    expect(quoteItems).toHaveLength(2);
    expect(quoteItems[0]!.recommended).toBe('a');
    expect(quoteItems[0]!.recommended_basis).toMatch(/reason to leave it out: policy not yet confirmed/i);
    expect(quoteItems[1]!.recommended).toBe('b');

    const owner = ownerIndex([], { reasons: [vagueReason] });
    const redacted = redactOwnerWords(quoteItems[0]!.recommended_basis!, owner);
    expect(redacted.redacted).toBeGreaterThan(0);
    expect(redacted.text).not.toContain(vagueReason);

    for (const vague of [
      'policy not yet confirmed',
      'policy not confirmed',
      'policy not confirmed yet',
      'pending legal review',
      'compliance review pending',
      'compliance pending',
      'waiting on policy',
      'until legal signs off',
      'unclear policy',
      'TBD policy',
      'governance hold',
      'governance',
      'awaiting policy sign-off',
      'out of an abundance of caution',
      'just to be extra safe for now',
      'for now: policy is not yet approved',
    ]) {
      const [item] = dayOneItems({
        firstVersion: false,
        app: false,
        lean: true,
        words: { status: 'none', quotes: [] },
        dayOne: { status: 'none', rows: [] },
        cuts: [`Asked for: feature x; leave out: ${vague}`],
        verified: new Set(),
        ruled: new Set(),
      });
      expect(item!.recommended, vague).toBe('a');
    }

    for (const concreteHarm of [
      'sends patient PII to an unvetted vendor, pending compliance review',
      'chat needs to be safe for kids and moderation is not built',
      'irreversible deletion with no undo, just to be safe until backups exist',
      'to be safe: deletes user rows',
      'pending compliance review; the provider retains unredacted patient records',
      'legal requires written consent before exporting user records',
    ]) {
      const [item] = dayOneItems({
        firstVersion: false,
        app: false,
        lean: true,
        words: { status: 'none', quotes: [] },
        dayOne: { status: 'none', rows: [] },
        cuts: [`Asked for: forward ticket attachments; leave out: ${concreteHarm}`],
        verified: new Set(),
        ruled: new Set(),
      });
      expect(item!.recommended, concreteHarm).toBe('b');
      expect(item!.title, concreteHarm).toContain('forward ticket attachments');
      expect(item!.title, concreteHarm).not.toContain('unredacted patient records');
    }

    const startMs = performance.now();
    const [adversarialInput] = dayOneItems({
      firstVersion: false,
      app: false,
      lean: true,
      words: { status: 'none', quotes: [] },
      dayOne: { status: 'none', rows: [] },
      cuts: [`Asked for: feature x; leave out: ${'governance hold for now '.repeat(40)}x`],
      verified: new Set(),
      ruled: new Set(),
    });
    expect(performance.now() - startMs).toBeLessThan(200);
    expect(adversarialInput!.recommended).toBe('b');

    const engPhase = read('autoplan/sections/eng-phase.md');
    expect(engPhase).toMatch(/authorized analysis of internal records on configured AI endpoints unless breaking an explicit owner\/user opt-out/i);
  });
});
