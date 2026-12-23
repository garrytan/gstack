/**
 * Value: protects=the short review page: its five boundaries reach /review, /gstack-ship, QM and the scoped-read packet word for word, /review has one reader and starts another only for lasting harm or when the person asks, it reviews again after an edit, and no shipped file names a deleted checklist; fails_when=a surface drops or rewords a boundary, a render loses the fresh-start rule, or a skill points an agent at a review file that no longer exists; why_new=the text and its shared source are new; seam=none; no_claim=that the page finds bugs (GYM-292184 measured that on 14 bugs, once each)
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { packetBrief } from '../lib/ship-patch';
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

  test.each(['review/SKILL.md', 'ship/sections/review-army.md', 'qm/sandbox/skills/gstack-review/SKILL.md'])('%s carries every boundary and criterion', rel => {
    const text = read(rel);
    expect(text).toContain(REVIEW_BOUNDARIES);
    expect(text).toContain(REVIEW_CRITERIA);
  });

  test('where gstack code decides what ships, one sentence settles boundary 3; QM has no such code and no such sentence', () => {
    for (const rel of ['review/SKILL.md', 'ship/sections/review-army.md']) expect(read(rel).split(BOUNDARY_PRECEDENCE)).toHaveLength(2);
    expect(read('qm/sandbox/skills/gstack-review/SKILL.md')).not.toContain(BOUNDARY_PRECEDENCE);
  });

  test('the scoped reader of late edits gets the same page', () => {
    expect(packetBrief()).toBe(`${REVIEW_BOUNDARIES}\n\n${REVIEW_CRITERIA}`);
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
    at(`Write the worst harm a revert won't undo, in one line. ${LASTING_HARM}: start both a cross-cutting review and a second model (the outside voice).`);
    at('The person can ask for either or both on any review, by these names or any other; a "full" or "deep" review isn\'t asking. Otherwise go to Step 5.');
    expect(read('ship/sections/change-check.md'), 'both skills use the same list').toContain(`${LASTING_HARM}: this change gets the second look.`);
    expect(read('land-and-deploy/sections/readiness-gate.md'), 'and so does the merge check').toContain(LASTING_HARM);
    at('`completed`: you read the whole diff, and every reader Step 4 started answered');
    const contract = skill.slice(0, skill.indexOf('\n---\n', 4));
    expect(contract).toContain('id: review-report');
    expect(contract).not.toMatch(/agent_dispatch|outside_voice/);
  });

  test('an edit is logged and reviewed again from the start, and only an unedited pass is clean', () => {
    at('After any edit, log this pass (Step 5.8), then restart at Step 1 with a new token.');
    at('Only a pass that changed nothing can be recorded clean and close an earlier serious finding.');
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
  for (const rel of [...list('review'), ...list('ship'), ...list('qa'), ...list('scripts/resolvers')]) {
    for (const m of read(rel).matchAll(/(?<![\w-])review\/(?:[\w-]+\/)?[\w-]+\.md\b/g)) if (!fs.existsSync(path.join(ROOT, m[0]))) missing.push(`${rel}: ${m[0]}`);
  }
  expect(missing).toEqual([]);
});
