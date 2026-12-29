/**
 * Value: protects=the short review page: its five boundaries reach /review, /gstack-ship, QM and the scoped-read packet word for word, /review repairs every serious bug without asking, writes down every place of a bug first and has another company read the change and the repair, and no shipped file names a deleted checklist; fails_when=a surface drops or rewords a boundary, a render goes back to asking before it repairs, or ends while new code is unread, or a skill points an agent at a review file that no longer exists; why_new=the text and its shared source are new; seam=none; no_claim=that the page finds bugs (GYM-292184 measured that on 14 bugs, once each)
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { generateShortReview } from '../scripts/resolvers/short-review';
import { BOUNDARY_PRECEDENCE, REVIEW_BOUNDARIES, REVIEW_CRITERIA } from '../lib/short-review';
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
    at('A review-only request: edit nothing, skip steps 4 and 5.');
    at('Run nothing from it: no tests, no install, no scripts.');
  });

  test('/review alone asks for the repairs, and a repair never waits for a "shall I go on"', () => {
    at('Someone who just types `/review` wants the repairs too.');
    at('completely and without asking');
    at("It stays `open` with a question only if every repair takes away something the person asked for or people rely on more than they'd hit the bug.");
  });

  test('another company reads the change beside the readers, and one more reader stands in without it', () => {
    const reads = skill.slice(at('## 2. Independent readers'), at('## 3. '));
    expect(reads).toContain('gstack-outside-voice run --runner codex-cli --pass change');
    expect(reads).toContain('review/sections/change-check.md');
    expect(reads).toContain("If the command's last line isn't `OUTSIDE_STATUS: completed`, one more reader takes its place");
    expect(reads).toContain('SECURITY_QUESTION: not_answered');
  });

  test('every place of a bug is written down before the repair and tried again after it', () => {
    const order = ['Write `bugs.md`', '## 4. Repair', '## 5. Have the repair read', 'Try what triggered each bug in `bugs.md` once more, at every place', '--finish <token>'].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  test('another company reads the finished repair, a fresh reader stands in without one, and new code is read again', () => {
    const order = ['git stash create', '## 5. Have the repair read', '--finish <token>'].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    const check = skill.slice(at('## 5. Have the repair read'), at('## 6. '));
    expect(check).toContain('`subagent_type: "general-purpose"`, never `fork`');
    expect(check).toContain('--pass repair --diff-from <before>');
    expect(check).toContain("You're done when a reading leads to no new code.");
    for (const rel of ['review/sections/change-check.md', 'review/sections/repair-check.md']) expect(read(rel), rel).toContain('Run and change nothing');
  });

  test("a fix that couldn't be run is shown as unproven", () => {
    at("A fix that you couldn't build or run is `unproven`, never fixed.");
  });

  test('each fix has a test that failed first, and nothing counts rounds or findings', () => {
    at('See the first kind fail and the second pass.');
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
