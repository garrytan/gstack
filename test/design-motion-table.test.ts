/**
 * The shared motion table (scripts/resolvers/design-craft.ts, GST-4409 PR 2):
 * one source of motion rules and numbers rendered into /design-motion,
 * /design-review, /design-html and DESIGN.md's Motion template (/design-consultation).
 *
 * Value: protects=every consumer carries the same curve and duration numbers from one resolver; fails_when=a consumer hand-forks or drops the table, a stale motion list (50-700ms for every UI transition, micro(50-100ms), a second curve) comes back, or a table row names a tell the catalog no longer has; why_new=F9 of the GST-4409 review: four partial motion lists disagreed and nothing checked them against each other; seam=none; no_claim=that an agent applies the table (paid quick look)
 * Value: protects=/design-review's craft audit keeps design-html's page motion rules; fails_when=the audit's Motion line drops the clip-path wipe, the in-section stagger, the off-screen pause or 100dvh; why_new=the table carries UI motion only, and PR 2's review found the audit had lost these page rules; seam=none; no_claim=that a reviewer applies them
 * Value: protects=/design-review and /plan-design-review render all seven PR 1 motion tells; fails_when=a filter drops them from category 9 or the Hard Rules again; why_new=PR 1 deferred them behind DESIGN_REVIEW_DEFERRED_TELLS and no test pins their return; seam=none; no_claim=reviewer recall (eval)
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';
import { DESIGN_MOTION_TABLE, MOTION_CURVE, MOTION_DURATION } from '../scripts/resolvers/design-craft';
import { catalogEntries } from '../lib/design-catalog';
import type { TemplateContext } from '../scripts/resolvers/types';

const ROOT = path.resolve(import.meta.dir, '..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const ctx = { skillName: 'design-motion' } as TemplateContext;
const TABLE = DESIGN_MOTION_TABLE(ctx);
const TOKENS = DESIGN_MOTION_TABLE(ctx, ['tokens']);

const TABLE_CONSUMERS = {
  'design-motion/sections/product-motion.md': 'design-motion/sections/product-motion.md.tmpl',
  'design-review/sections/motion-review.md': 'design-review/sections/motion-review.md.tmpl',
  'design-html/sections/craft.md': 'design-html/sections/craft.md.tmpl',
};
const TOKEN_CONSUMER = 'design-consultation/sections/proposal-and-preview.md';
const MOTION_TELLS = ['ease-in-ui', 'scale-zero-entrance', 'popover-center-origin', 'keyframes-rapid-trigger', 'ungated-hover-motion', 'motion-on-high-frequency', 'slow-ui-duration'];
const ms = (s: string) => [...s.matchAll(/\d+(?:-\d+)?ms/g)].map(m => m[0]);
const curves = (s: string) => [...s.matchAll(/cubic-bezier\([^)]*\)/g)].map(m => m[0]);

describe('the shared motion table', () => {
  test('every table consumer renders it from the resolver, byte for byte', () => {
    for (const [out, tmpl] of Object.entries(TABLE_CONSUMERS)) {
      expect(read(tmpl), tmpl).toContain('{{DESIGN_MOTION_TABLE}}');
      expect(read(out), out).toContain(TABLE);
    }
    expect(read(`${TOKEN_CONSUMER}.tmpl`)).toContain('{{DESIGN_MOTION_TABLE:tokens}}');
    expect(read(TOKEN_CONSUMER)).toContain(TOKENS);
  });

  test('the table and the DESIGN.md tokens carry the same curve and duration numbers', () => {
    for (const text of [TABLE, TOKENS]) {
      expect(text).toContain(MOTION_CURVE);
      expect(text).toContain(MOTION_DURATION);
    }
    expect(curves(TOKENS)).toEqual(['cubic-bezier(0.16, 1, 0.3, 1)', 'cubic-bezier(0.65, 0, 0.35, 1)']);
    expect(ms(TOKENS)).toEqual(['100-150ms', '150-250ms', '300ms', '250-400ms', '50-700ms']);
    expect(ms(MOTION_DURATION)).toEqual(ms(TOKENS));
  });

  test('no consumer keeps a hand-written curve or a stale duration list', () => {
    const files = [...Object.keys(TABLE_CONSUMERS), TOKEN_CONSUMER, 'design-review/SKILL.md', 'design-html/SKILL.md', 'design-motion/SKILL.md'];
    for (const f of files) {
      const text = read(f);
      for (const c of curves(text)) expect(MOTION_CURVE, `${f}: ${c}`).toContain(c);
      expect(text, f).not.toContain('micro(50-100ms)');
      expect(text, f).not.toContain('50-700ms range');
      expect(text, f).not.toContain('start at 0.85 or more');
    }
  });

  test('every [id] in the table is a catalog motion tell, and each PR 1 tell has its row', () => {
    const rows = TABLE.split('\n').filter(l => l.startsWith('| ')).join('\n');
    const ids = [...rows.matchAll(/\[([a-z0-9-]+)\]/g)].map(m => m[1]);
    for (const e of catalogEntries(ids)) expect(e.category, e.id).toBe('motion');
    expect([...ids].sort()).toEqual([...MOTION_TELLS].sort());
  });

  test('an unknown variant fails generation', () => {
    expect(() => DESIGN_MOTION_TABLE(ctx, ['compact'])).toThrow('the only variant is tokens');
  });
});

describe('page motion rules stay in both craft passes', () => {
  test('design-html builds to them and the design-review craft audit checks them', () => {
    for (const file of ['design-html/sections/craft.md', 'design-review/sections/craft-audit.md']) {
      const motion = read(file).split('\n').filter(l => l.startsWith('**Motion.**') || l.startsWith('- ')).join('\n');
      for (const rule of ['IntersectionObserver', 'clip-path', '0.7–1.1s', '30–80ms', 'pause off-screen', '100dvh']) expect(motion, `${file}: ${rule}`).toContain(rule);
    }
  });
});

describe('design-review and plan-design-review carry the seven motion tells', () => {
  test('category 9 and the Hard Rules list every tell by name', () => {
    const names = catalogEntries(MOTION_TELLS).map(e => e.name.toLowerCase());
    const review = read('design-review/SKILL.md');
    const plan = read('plan-design-review/sections/review-sections.md');
    for (const name of names) {
      expect(review, name).toContain(name);
      expect(plan, name).toContain(name);
    }
    expect(read('scripts/resolvers/design.ts')).not.toContain('DESIGN_REVIEW_DEFERRED_TELLS');
  });
});
