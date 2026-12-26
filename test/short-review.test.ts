/**
 * Value: protects=the short review page: its five boundaries reach /review, /gstack-ship, QM and the scoped-read packet word for word, /review has one reader and starts another only for lasting harm or when the person asks, it checks a fix by itself and never the whole diff again, and no shipped file names a deleted checklist; fails_when=a surface drops or rewords a boundary, a render brings the restart or readers without a named harm back, or a skill points an agent at a review file that no longer exists; why_new=the text and its shared source are new; seam=none; no_claim=that the page finds bugs (GYM-292184 measured that on 14 bugs, once each)
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { generateShortReview } from '../scripts/resolvers/short-review';
import { BOUNDARY_PRECEDENCE, LASTING_HARM, REVIEW_BOUNDARIES, REVIEW_CRITERIA } from '../lib/short-review';
import type { TemplateContext } from '../scripts/resolvers/types';

const ROOT = path.resolve(import.meta.dir, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const ctx = {} as TemplateContext;

describe('the short review page', () => {
  test('the five boundaries are the tested text, byte for byte', () => {
    expect(REVIEW_BOUNDARIES.split('\n')).toHaveLength(5);
    expect(createHash('sha256').update(REVIEW_BOUNDARIES).digest('hex')).toBe('55bf31530ec62ebc4df568c620dbc0e6fb9926ac2a219048920c6cce5b74f3a4');
  });

  test.each(['review/SKILL.md', 'qm/sandbox/skills/gstack-review/SKILL.md'])('%s carries every boundary and criterion', rel => {
    const text = read(rel);
    expect(text).toContain(REVIEW_BOUNDARIES);
    expect(text).toContain(REVIEW_CRITERIA);
  });

  test('where gstack code decides what ships, one sentence settles boundary 3; QM has no such code and no such sentence', () => {
    expect(read('review/SKILL.md').split(BOUNDARY_PRECEDENCE)).toHaveLength(2);
    expect(read('qm/sandbox/skills/gstack-review/SKILL.md')).not.toContain(BOUNDARY_PRECEDENCE);
  });

  test('the placeholder takes exactly one known part', () => {
    expect(generateShortReview(ctx, ['criteria'])).toBe(REVIEW_CRITERIA);
    for (const args of [undefined, [], ['full'], ['toString'], ['criteria', 'boundaries']]) expect(() => generateShortReview(ctx, args)).toThrow(/SHORT_REVIEW/);
  });

  test('hand-written rules an LLM could judge are a note, and only when the product already runs on one', () => {
    const line = REVIEW_CRITERIA.split('\n').at(-1)!;
    expect(line).toStartWith('- **Worth a note, never blocking:** Only when the product relies on an LLM at runtime');
    expect(line).toContain("Otherwise, don't mention this.");
  });
});

describe('/review', () => {
  const skill = read('review/SKILL.md');
  const at = (text: string) => { const i = skill.indexOf(text); expect(i, `missing: ${text}`).toBeGreaterThan(-1); return i; };

  test('it takes a token before reading, and records before it reports', () => {
    const order = ['gstack-review-log --start review', '## Step 3: Review it', '## Step 4: Two more readers, for harm that can\'t be undone or when asked', '## Step 5: Fix', "gstack-review-log '{\"skill\":\"review\"", 'Report: `Pre-Landing Review'].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  test('a cross-cutting review and a second model start for harm a revert won\'t undo or when asked, and the Stop check waits for neither', () => {
    at(`Write in one line what a revert won't undo, and for whom. ${LASTING_HARM}: start both a cross-cutting review and a second model (the outside voice). None: start neither.`);
    expect(LASTING_HARM).not.toContain('unsure');
    at('The person can ask for either or both, by any name; a "full" or "deep" review isn\'t asking.');
    at('`completed`: you read the whole diff, each fix is proven, and every reader answered');
    const contract = skill.slice(0, skill.indexOf('\n---\n', 4));
    expect(contract).toContain('id: review-report');
    expect(contract).not.toMatch(/agent_dispatch|outside_voice/);
  });

  test('a fix is proven and checked by itself; nothing sends the agent back to the whole diff, and nothing counts rounds', () => {
    at('Prove each fix with a test or run that failed before and passes now.');
    at('Read your patch once.');
    at('Only if your patch touches what can do Step 4\'s harm, a fresh outside voice (a subagent if it can\'t run) reads just the open findings and your patch.');
    for (const rel of ['review/SKILL.md', 'review/sections/review-army.md', 'review/sections/edge-case-audit.md']) expect(read(rel), rel).not.toMatch(/restart at|converged|new token|from pass 2|the rerun/i);
    expect(skill).not.toMatch(/\b(?:at most|no more than|max(?:imum)?)\b[^.\n]*\b(?:rounds?|passes|times)\b/i);
    at('never leave out or mark down an open one');
  });

  test('a review-only request edits nothing, and no review commits or pushes', () => {
    at('A review-only request: run item 1 `--read-only`, skip to Step 5.8, edit nothing.');
    at('Never commit, push or open a PR');
  });
});

test('no shipped skill or resolver names a review file that is not there', () => {
  const list = (dir: string): string[] => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true, recursive: true })
    .filter(e => e.isFile() && /\.(md|tmpl|ts|json)$/.test(e.name)).map(e => path.relative(ROOT, path.join(e.parentPath, e.name)));
  const missing: string[] = [];
  for (const rel of [...list('review'), ...list('ship'), ...list('scripts/resolvers')]) {
    for (const m of read(rel).matchAll(/(?<![\w-])review\/(?:[\w-]+\/)?[\w-]+\.md\b/g)) if (!fs.existsSync(path.join(ROOT, m[0]))) missing.push(`${rel}: ${m[0]}`);
  }
  expect(missing).toEqual([]);
});
