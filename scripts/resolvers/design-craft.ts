/**
 * Craft resolvers shared by /design-review's craft audit and /plan-design-review.
 *
 * {{DESIGN_CRAFT_RULE:<lead>}} renders one paragraph of design-html's craft
 * section verbatim, found by its bold lead (`**Ship floor.**`), with the
 * bullets under it, so the audit holds a page to the rules /design-html builds
 * it to and the two cannot drift. A renamed lead fails generation.
 *
 * {{DESIGN_MOTION_TABLE}} is gstack's one motion table, rendered into
 * /design-motion, /design-review and /design-html; {{DESIGN_MOTION_TABLE:tokens}}
 * is its easing and duration rows for DESIGN.md's Motion section
 * (/design-consultation). Both share MOTION_CURVE and MOTION_DURATION, so every
 * consumer carries the same numbers (test/design-motion-table.test.ts).
 *
 * {{DESIGN_PERSUADE_CHECKS}} is the five conversion checks, phrased to hold for
 * a built page and for a plan of one. Adapted from Elaya's landing-page-design
 * and redesign-skill (MIT); see NOTICE.md.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { ResolverFn } from './types';

const CRAFT_SECTION = path.resolve(import.meta.dir, '../../design-html/sections/craft.md.tmpl');

export const DESIGN_CRAFT_RULE: ResolverFn = (_ctx, args) => {
  const lead = args?.join(':');
  if (!lead) throw new Error('{{DESIGN_CRAFT_RULE:<lead>}} requires the bold lead of a craft paragraph');
  const matches = fs.readFileSync(CRAFT_SECTION, 'utf-8').split(/\n{2,}/).filter(p => p.startsWith(`**${lead}.**`) || p.startsWith(`**${lead},`));
  if (matches.length !== 1) throw new Error(`{{DESIGN_CRAFT_RULE:${lead}}}: ${matches.length} paragraphs starting "**${lead}.**" or "**${lead}," in design-html/sections/craft.md.tmpl; need exactly one`);
  return matches[0].trimEnd();
};

export const DESIGN_PERSUADE_CHECKS: ResolverFn = () => `1. **One primary action**, named; nothing competes with it above the fold, and the closing CTA repeats it.
2. **Named objections**: the visitor's top objections, each answered where it arises (FAQ of real questions, comparison, guarantee).
3. **Proof beside each claim**: a supplied customer, quote or figure next to the claim it supports, never a metric row; an unsupported claim is cut or marked \`[Needs proof: …]\`.
4. **A risk reversal** the business really offers (free plan, trial, no card, cancel anytime, refund); never an invented one.
5. **An index/noindex decision**: an ad-only or time-bound page is \`noindex\`; an indexed one has a real title and description, and its FAQ ships as FAQPage JSON-LD.`;

export const MOTION_CURVE = 'ease-out `cubic-bezier(0.16, 1, 0.3, 1)` to enter and exit, ease-in-out `cubic-bezier(0.65, 0, 0.35, 1)` to move, `linear` if constant; never ease-in on UI';
export const MOTION_DURATION = 'UI 100-150ms press and hover, 150-250ms controls and popovers, 300ms max; 250-400ms dialogs, drawers, sheets, toasts; website sections 50-700ms; showcase slower';

export const DESIGN_MOTION_TABLE: ResolverFn = (_ctx, args) => {
  if (args?.[0] === 'tokens') return `- **Easing:** ${MOTION_CURVE}\n- **Duration:** ${MOTION_DURATION}`;
  if (args?.length) throw new Error(`{{DESIGN_MOTION_TABLE:${args.join(':')}}}: the only variant is tokens`);
  return `**Motion table**, gstack's one source of motion rules and numbers (\`[id]\` is the catalog tell a break files under):

| Row | Rule |
|---|---|
| Gate | Used 100+ times a day or opened by a keyboard shortcut (command palette, list navigation): none [motion-on-high-frequency]. Tens a day: 150ms or none. Rare (modal, onboarding): full. |
| Purpose | One word (orient, confirm, connect, focus, delight), else no motion. |
| Tool | CSS transition; keyframes for one-shot motion, never on rapid triggers [keyframes-rapid-trigger]; Web Animations API; the project's spring library. |
| Properties | \`transform\`, \`opacity\`, \`filter\`, \`clip-path\` only; no \`transition: all\`; blur 14px at most. |
| Origin | Popovers, menus, tooltips grow from their trigger [popover-center-origin]; modals stay centered. UI enters from \`scale(0.95)\` plus opacity, page reveals from 0.85 up, never \`scale(0)\` [scale-zero-entrance]; only lines and bars grow from zero. |
| Curve | ${MOTION_CURVE} [ease-in-ui]; DESIGN.md's tokens win; only a spring passes 1. |
| Duration | ${MOTION_DURATION} [slow-ui-duration]. |
| Spring | Drag, swipe, throw: keep the gesture's velocity, barely overshoot. |
| Interrupt | A retrigger retargets from the current value, never restarts. |
| Asymmetry | Exit at about 75% of enter; hover-out faster than hover-in. |
| Reduced motion | \`prefers-reduced-motion: reduce\`: no movement or scale; opacity and color stay. |
| Pointer | Hover motion only in \`@media (hover: hover) and (pointer: fine)\` [ungated-hover-motion]. |
| Feel check | Play it at 10% speed, retrigger it five times fast, then try keyboard and reduced motion. |`;
};
