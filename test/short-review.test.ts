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

  test('it takes a token before reading, reads before it repairs, and records before it reports', () => {
    const order = ['gstack-review-log --start review', '## 2. Independent readers', '## 4. Repair', '--finish <token>', 'Tell the person'].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  test('a review-only request edits nothing, no review commits, and nothing runs from an outside pull request', () => {
    at('Never commit, push, merge or open a pull request.');
    at('If the person only asked for a review, change no file');
    at('Run nothing from it: no tests, no install, no scripts.');
  });

  test('another company reads for harm a revert leaves behind, and a missing second model is said', () => {
    at(LASTING_HARM);
    at('Skip this without one installed');
    at("or now with step 5's command if you may change no file");
  });

  test('another company reads the finished repair, a fresh reader stands in without one, and later fixes are read again', () => {
    const order = ['git stash create', '## 5. Check the repair', '--finish <token>'].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    const check = skill.slice(skill.indexOf('## 5. Check the repair'), skill.indexOf('## 6. '));
    expect(check).toContain('`subagent_type: "general-purpose"`, never `fork`');
    expect(check).toContain('gstack-outside-voice run --runner codex-cli --pass repair');
    const prompt = read('review/sections/repair-check.md');
    expect(prompt).toContain('git diff <before>');
    expect(prompt).toContain('Run and change nothing');
    expect(check).toContain('run the tests of all repairs once more');
    expect(check).toContain('Write no new code now');
    expect(check).toContain('If it declined a question, even in part (`SECURITY_QUESTION: not_answered`), a fresh reader answers just that one');
    expect(prompt).toContain('`Left out: none`');
    expect(skill.slice(skill.indexOf('Tell the person'))).toContain('Then do step 5 again');
  });

  test("fixed means proven everywhere it's known to happen, and a fix that couldn't be run is shown as unproven", () => {
    at("It's `fixed` only when a test failed before and passes now for every input, caller and path you know has the bug; if one still fails or wasn't tried, it's `open`.");
    at("A fix that you couldn't build or run is `unproven`, never fixed.");
  });

  test('each fix has a test that failed first, and nothing counts rounds or findings', () => {
    at('see each one fail; then fix, and see them pass');
    expect(skill).not.toMatch(/\b(?:at most|up to|max(?:imum)?) \d+ (?:rounds?|findings?|bugs?)/i);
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
