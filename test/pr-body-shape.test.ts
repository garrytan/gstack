/**
 * lib/pr-body-shape.ts (R76 as amended 2026-11-15): a PR body shows at most three lines before anything folded,
 * every other section sits in a fold, listed words stay below the Agent notes fold, and the /ship receipt ends the
 * body inside Agent notes. The #4353 case is the shape of the real body that PR was opened with: a long opening and
 * open sections, with its receipt in the Agent notes section.
 */
import { describe, expect, test } from 'bun:test';
import { withAgentNotes } from '../lib/agent-notes';
import { checkBodyShape, foldSections, keepFor, KEEP_UNFOLDED_END, KEEP_UNFOLDED_MARKER, unfoldSections, visibleOpening, VISIBLE_CHARS, VISIBLE_LINES } from '../lib/pr-body-shape';
import { renderReceiptBlock } from '../lib/ship-receipt';
import type { ShipReceipt } from '../lib/headless-artifacts';

const RECEIPT = renderReceiptBlock({ schema_version: 1, pr: 4353, head: '0d6e4079e3aa', base: 'main' } satisfies ShipReceipt);
const kinds = (body: string, terms: string[] = []) => checkBodyShape(body, terms).map(f => `${f.kind}:${f.match}`);
const OPENING = "/ship's reviewers end their reply with one count line, and gstack checks it against the findings it read.\n\nWhy: a blocker a reviewer reports must never vanish.\n\nNothing to do: replies without the line read as before.\n";

describe('the visible opening', () => {
  test('three lines fit; a fourth line, or 700 characters on three lines, is refused', () => {
    expect(kinds(OPENING)).toEqual([]);
    expect(kinds(OPENING + '\nOne more line.\n')).toEqual([`visible-lines:4 lines, ${[...visibleOpening(OPENING + '\nOne more line.\n').join('\n')].length} characters before the first fold`]);
    const long = ['a'.repeat(240), 'b'.repeat(240), 'c'.repeat(220)].join('\n\n');
    expect(visibleOpening(long)).toHaveLength(VISIBLE_LINES);
    expect(kinds(long)[0]).toStartWith('visible-lines:3 lines, 702 characters');
    expect(VISIBLE_CHARS).toBe(600);
  });

  test('HTML comments and folds never count as visible; text left between folds is refused', () => {
    expect(kinds('<!-- a note for tools -->\n' + OPENING + '\n<details><summary>Tests</summary>\n\n- one\n- two\n\n</details>\n')).toEqual([]);
    expect(kinds(OPENING + '\n<details><summary>Tests</summary>\n\n- one\n\n</details>\n\nLoose paragraph.\n')).toEqual(['unfolded:Loose paragraph.']);
  });

  test('nested folds stay inside their parent and a fenced <details> is code, not a fold', () => {
    const nested = OPENING + '\n<details><summary>Tests</summary>\n\n<details><summary>Logs</summary>\n\nlog\n\n</details>\n\nAfter the inner fold.\n\n</details>\n';
    expect(kinds(nested)).toEqual([]);
    expect(foldSections(nested)).toBe(nested);
    const fenced = OPENING + '\n## Example\n\n```html\n<details>\n## not a heading\n```\n';
    expect(foldSections(fenced)).toBe(OPENING + '\n<details><summary>Example</summary>\n\n```html\n<details>\n## not a heading\n```\n\n</details>\n');
    expect(kinds(foldSections(fenced))).toEqual([]);
  });
});

describe('listed words', () => {
  const body = withAgentNotes(OPENING.replace('Why:', 'Why: the outside voice and the pregate said so;') + '\n## Tests\n\n- `lane` stays in code\n', 'Lane notes are fine here.\n\n' + RECEIPT);
  test('a listed word above the Agent notes fold is found once per spelling; code and the notes section are skipped', () => {
    expect(kinds(foldSections(body), ['outside voice', 'pregate', 'lane'])).toEqual(['term:outside voice', 'term:pregate']);
    expect(kinds(foldSections(body))).toEqual([]);
  });

  // Value: protects=a listed word inside a file path or file name is not prose, so a Tests line naming test/ship-receipt-depth.test.ts passes while the
  // same word in a sentence is still refused; fails_when=bare paths in the Tests section refuse routine /ship bodies; why_new=GST-2737 review (granted fix-check)
  test('a listed word inside a file path or file name is skipped; the same word in a sentence is still found', () => {
    const tests = withAgentNotes(OPENING + '\n## Tests\n\n- [x] bun test test/ship-receipt-depth.test.ts: 12 pass\n- [x] bun test release-stamp.test.ts docs/lane.md: pass\n', RECEIPT);
    expect(kinds(foldSections(tests), ['receipt', 'stamp', 'lane'])).toEqual([]);
    const prose = withAgentNotes(OPENING + '\n## Tests\n\n- the receipt was written after test/ship-receipt-depth.test.ts passed\n', RECEIPT);
    expect(kinds(foldSections(prose), ['receipt'])).toEqual(['term:receipt']);
  });
});

describe('the Agent notes section ends the body', () => {
  test('a receipt outside the notes, or text after them, is refused; a Capy badge after them is fine', () => {
    expect(kinds(withAgentNotes(OPENING, RECEIPT))).toEqual([]);
    expect(kinds(OPENING + '\n' + RECEIPT)).toContain('receipt-placement:gstack-ship-receipt');
    expect(kinds(withAgentNotes(OPENING, RECEIPT) + '\nA trailing note.\n')).toEqual(['receipt-placement:A trailing note.']);
    expect(kinds(withAgentNotes(OPENING, RECEIPT) + '\n<a href="https://capy.ai/x"><img src="b"></a>\n')).toEqual([]);
  });

  // Value: protects=a comment opener quoted in code renders as text, so it never hides the Agent notes marker below it; fails_when=the
  // receipt and listed words inside Agent notes read as body text; why_new=GSTA-881 (a body quoting `<!--` in backticks was refused)
  test('a comment opener inside inline code or a code fence above the marker leaves the Agent notes section in place', () => {
    const inline = withAgentNotes(OPENING + '\n## What changed\n\n- Code spans such as `<!-- foo` and ``<!--`` are skipped.\n', 'Lane notes.\n\n' + RECEIPT);
    const fenced = withAgentNotes(OPENING + '\n## Example\n\n```html\n<!-- an unclosed opener\n```\n', 'Lane notes.\n\n' + RECEIPT);
    const closed = withAgentNotes(`Readers see \`<!-- foo -->\` as written.\n\n${OPENING}`, RECEIPT);
    for (const body of [inline, fenced]) expect(kinds(foldSections(body), ['lane', 'receipt'])).toEqual([]);
    expect(kinds(closed)).toEqual([`visible-lines:4 lines, ${[...visibleOpening(closed).join('\n')].length} characters before the first fold`]);
    expect(visibleOpening(closed)[0]).toBe('Readers see `<!-- foo -->` as written.');
    expect(kinds('<!-- a note\nfor tools -->\n' + withAgentNotes(OPENING, RECEIPT))).toEqual([]);
  });

  // Value: protects=a code fence or code span inside a real HTML comment is comment text, so the comment still ends at its own first
  //   -->; fails_when=the comment runs on to a later --> (the marker's) and hides visible lines or the Agent notes section;
  //   why_new=review of GSTA-881's fix (specialist-batched#1, red-team#1)
  test('a fence inside an HTML comment neither hides the Agent notes marker nor hides visible lines after the comment', () => {
    expect(kinds(withAgentNotes(OPENING + '\n<!-- template hint: wrap logs in\n```\n-->\n', RECEIPT))).toEqual([]);
    expect(kinds(withAgentNotes(OPENING + '\n<!-- a `-->` inside a comment ends it --> after\n', RECEIPT))).toEqual([`visible-lines:4 lines, ${[...visibleOpening(withAgentNotes(OPENING + '\n<!-- a `-->` inside a comment ends it --> after\n', RECEIPT)).join('\n')].length} characters before the first fold`]);
    const hidden = 'One line of what changed.\n\n<!-- template hint\n```\n-->\nTwo.\nThree.\nFour.\nFive.\n```\n<!-- end -->\n' + withAgentNotes('', RECEIPT);
    expect(visibleOpening(hidden).slice(0, 5)).toEqual(['One line of what changed.', 'Two.', 'Three.', 'Four.', 'Five.']);
    expect(kinds(hidden)[0]).toStartWith('visible-lines:');
  });

  // Value: protects=a <!-- inside a line that nothing closes in its paragraph is literal text on GitHub, so it hides neither the lines
  //   after it nor the Agent notes marker; fails_when=everything after a quoted opener in prose drops out of the shape check and the
  //   squash message; why_new=round 2 review of GSTA-881's fix (red-team, CRITICAL)
  test('an unclosed <!-- inside a line stays literal text; one starting a line opens a comment block', () => {
    const prose = foldSections('The check now skips a quoted <!-- above the fold.\nline two\nline three\nline four\n\n## Details\n\nmore\n');
    expect(visibleOpening(prose)).toEqual(['The check now skips a quoted <!-- above the fold.', 'line two', 'line three', 'line four']);
    expect(kinds(prose, ['lane'])[0]).toStartWith('visible-lines:4 lines,');
    const noted = withAgentNotes('The check now skips a quoted <!-- above the fold.\n\n## Details\n\nMore.\n', RECEIPT);
    expect(kinds(foldSections(noted))).toEqual([]);
    expect(visibleOpening(OPENING + '<!-- an open comment block\nhides this line\n')).toEqual(visibleOpening(OPENING));
    expect(visibleOpening('One line with <!-- a note\nthat closes --> here.\n')).toEqual(['One line with ', ' here.']);
  });
});

describe('folding', () => {
  const original = OPENING.split('\n\n')[0] + '\n\n## Why\n\nThe parser read prose and guessed.\n\n## What changed\n\n- The ask.\n- The check.\n\n## Tests\n\n- 52 pass\n\n';
  const body = withAgentNotes(original, 'Plan: plans/gst-2737.md\n\n' + RECEIPT);
  test("a #4353-shaped body folds every section, keeps the opening and the receipt byte for byte, and passes", () => {
    const folded = foldSections(body);
    expect(folded.startsWith(OPENING.split('\n\n')[0] + '\n\n<details><summary>Why</summary>\n\nThe parser read prose and guessed.\n\n</details>\n\n<details><summary>What changed</summary>\n\n- The ask.\n- The check.\n\n</details>\n\n<details><summary>Tests</summary>\n\n- 52 pass\n\n</details>\n')).toBe(true);
    expect(folded.slice(folded.indexOf('<!-- gstack:agent-notes -->'))).toBe(body.slice(body.indexOf('<!-- gstack:agent-notes -->')));
    expect(folded).toContain(RECEIPT);
    expect(kinds(folded)).toEqual([]);
    expect(kinds(body)[0]).toStartWith('visible-lines:8 lines');
  });

  test('folding is idempotent and unfolding then folding gives the same bytes', () => {
    const folded = foldSections(body);
    expect(foldSections(folded)).toBe(folded);
    expect(foldSections(unfoldSections(folded))).toBe(folded);
    expect(unfoldSections(folded)).toContain('## What changed\n\n- The ask.');
  });

  test('a heading with markup is escaped in the summary and restored on unfold', () => {
    const folded = foldSections('Opening.\n\n## Notes <b>&</b>\n\nx\n');
    expect(folded).toBe('Opening.\n\n<details><summary>Notes &lt;b&gt;&amp;&lt;/b&gt;</summary>\n\nx\n\n</details>\n');
    expect(unfoldSections(folded)).toContain('## Notes <b>&</b>');
  });
});

// Value: protects=a heading another check reads (yc-software/qm's "Wall of shame review" CI check needs `## Wall of shame review report`)
//   stays open when the repository lists it, while every other rule still applies; fails_when=gstack-post folds the required
//   heading and the repository's own check fails, or a kept section hides a long opening, loose text, listed words or a receipt;
//   why_new=qm#4062 (GST-4201)
describe('sections a repository keeps open', () => {
  const REPORT = '## Wall of shame review report\n\nReviewed commit: `727b932f`\n\n| Lens | Reviewer | Verdict |\n|---|---|---|\n| Security | Opus | pass |\n';
  const body = withAgentNotes(OPENING + '\n## What changed\n\n- The ask.\n\n' + REPORT + '\n## Tests\n\n- 52 pass\n', RECEIPT);
  const listed = ['  wall of shame REVIEW report '];
  const keep = { headings: listed };

  test('a listed heading stays open in place, byte for byte, while the sections around it fold', () => {
    const folded = foldSections(body, listed);
    expect(folded).toContain('<details><summary>What changed</summary>\n\n- The ask.\n\n</details>\n\n' + REPORT + KEEP_UNFOLDED_END + '\n\n<details><summary>Tests</summary>\n\n- 52 pass\n\n</details>\n');
    expect(folded.split('\n')).toContain('## Wall of shame review report');
    expect(folded.slice(folded.indexOf('<!-- gstack:agent-notes -->'))).toBe(body.slice(body.indexOf('<!-- gstack:agent-notes -->')));
    expect(foldSections(body)).toContain('<details><summary>Wall of shame review report</summary>');
  });

  test('folding a kept section is idempotent and survives unfolding', () => {
    const folded = foldSections(body, listed);
    expect(foldSections(folded, listed)).toBe(folded);
    expect(foldSections(unfoldSections(folded), listed)).toBe(folded);
    const first = foldSections(OPENING + '\n' + REPORT + '\n## Tests\n\n- one\n', listed);
    expect(first).toBe(OPENING + '\n' + REPORT + KEEP_UNFOLDED_END + '\n\n<details><summary>Tests</summary>\n\n- one\n\n</details>\n');
    expect(foldSections(first, listed)).toBe(first);
    expect(foldSections(unfoldSections(first), listed)).toBe(first);
  });

  test('the shape check skips a listed section and nothing else', () => {
    const folded = foldSections(body, listed);
    expect(checkBodyShape(folded, [], keep)).toEqual([]);
    expect(checkBodyShape(foldSections(OPENING + '\n' + REPORT + '\n## Tests\n\n- one\n', listed), [], keep)).toEqual([]);
    expect(kinds(folded)).toEqual(['unfolded:## Wall of shame review report']);
    expect(kinds(foldSections(OPENING.split('\n\n')[0] + '\n\n' + REPORT.replace('\n\n', '\n' + KEEP_UNFOLDED_MARKER + '\n'), listed))).toContain('unfolded:## Wall of shame review report');
    expect(checkBodyShape(folded, [], { headings: ['Some other report'] }).map(f => f.kind)).toEqual(['unfolded']);
    expect(checkBodyShape(folded, [], { headings: ['Some other report'] })[0]!.hint).toContain('unfolded_headings');
    const longer = foldSections(body.replace(OPENING, OPENING + '\nOne more line.\n'), listed);
    expect(checkBodyShape(longer, [], keep).map(f => f.match)).toEqual([`4 lines, ${[...visibleOpening(longer).join('\n')].length} characters before the first fold`]);
    const loose = folded.replace('</details>\n\n## Wall of shame review report', '</details>\n\nLoose paragraph.\n\n## Wall of shame review report');
    expect(checkBodyShape(loose, [], keep).map(f => `${f.kind}:${f.match}`)).toEqual(['unfolded:Loose paragraph.']);
    const after = folded.replace('- 52 pass\n\n</details>\n', '- 52 pass\n\n</details>\n\nAnother loose line.\n');
    expect(checkBodyShape(after, [], keep).map(f => `${f.kind}:${f.match}`)).toEqual(['unfolded:Another loose line.']);
    const worded = foldSections(body.replace('| Security | Opus | pass |', '| Security | the pregate | pass |'), listed);
    expect(checkBodyShape(worded, ['pregate'], keep).map(f => `${f.kind}:${f.match}`)).toEqual(['term:pregate']);
    const receipt = foldSections(withAgentNotes(OPENING + '\n' + REPORT + '\n' + RECEIPT, 'Notes.\n'), listed);
    expect(checkBodyShape(receipt, [], keep).map(f => `${f.kind}:${f.match}`)).toEqual(['receipt-placement:gstack-ship-receipt']);
  });

  // Value: protects=a fold nested in a kept section (a raw log under the report) stays part of it, and a listed heading hidden in an
  //   HTML comment keeps nothing open; fails_when=gstack-post refuses its own folded output, or a commented heading hides visible
  //   lines from the three-line rule; why_new=review pass 1 of this change (red-team CRITICAL, testing)
  test('a fold inside a kept section belongs to it; a listed heading inside an HTML comment keeps nothing open', () => {
    const h = ['Wall of shame review report'];
    const nested = 'What changed.\n\n## Wall of shame review report\n\n<details><summary>Raw log</summary>\n\nlog\n\n</details>\n\n| Lens | Verdict |\n|---|---|\n\n## Tests\n\n- one\n';
    expect(checkBodyShape(foldSections(nested, h), [], keepFor({ unfolded_headings: h }))).toEqual([]);
    const f = foldSections(nested, h);
    expect(foldSections(f, h)).toBe(f);
    expect(unfoldSections(f)).not.toContain('## Raw log');
    expect(foldSections(unfoldSections(f), h)).toBe(f);
    expect(checkBodyShape(f + '\nLoose after the Tests fold.\n', [], keepFor({ unfolded_headings: h })).map(x => x.kind)).toEqual(['unfolded']);
    const commented = 'What changed.\n\n<!--\n## Wall of shame review report\n-->\nl1\nl2\nl3\nl4\n';
    expect(checkBodyShape(foldSections(commented, h), [], keepFor({ unfolded_headings: h })).map(f => f.kind)).toContain('visible-lines');
  });

  // Value: protects=a ## line inside an HTML comment is comment text, so folding never writes a boundary into the comment (which
  //   would close it early and show its hidden text), and a section that stops being listed folds whole without swallowing the folds
  //   after it; fails_when=a kept section followed by a commented heading leaks the comment, or refolding a posted body nests every
  //   later fold; why_new=read-only final review of this change (second-model #1, native low #1), Captain ruling GSTA-36:2026-11-29T16:12Z
  test('a heading inside an HTML comment is no boundary; a section no longer listed folds whole', () => {
    const h = ['Wall of shame review report'];
    const body = 'Opening.\n\n## Wall of shame review report\n\nReport.\n\n<!--\n## Hidden\nprivate note\n-->\n\n## Tests\n\n- one\n';
    const f = foldSections(body, h);
    expect(f).toContain('<!--\n## Hidden\nprivate note\n-->\n' + KEEP_UNFOLDED_END + '\n\n<details><summary>Tests</summary>');
    expect(foldSections(f, h)).toBe(f);
    expect(foldSections(unfoldSections(f), h)).toBe(f);
    const posted = foldSections(REPORT + '\n## Tests\n\n- one\n\n## Why\n\nBecause.\n', h);
    expect(foldSections(posted, [])).toBe(foldSections(REPORT + '\n## Tests\n\n- one\n\n## Why\n\nBecause.\n'));
  });

  test('without a policy, a heading followed by the keep-open marker stays open; with one, only listed headings count', () => {
    const marked = REPORT.replace('\n\nReviewed', `\n${KEEP_UNFOLDED_MARKER}\n\nReviewed`);
    const folded = foldSections(withAgentNotes(OPENING + '\n## What changed\n\n- The ask.\n\n' + marked, RECEIPT));
    expect(folded).toContain('</details>\n\n' + marked + KEEP_UNFOLDED_END + '\n\n<!-- gstack:agent-notes -->');
    expect(foldSections(folded)).toBe(folded);
    expect(foldSections(unfoldSections(folded))).toBe(folded);
    expect(KEEP_UNFOLDED_MARKER).toBe('<!-- gstack-post: keep-unfolded -->');
    expect(keepFor(null)).toEqual({ markers: true });
    expect(checkBodyShape(folded, [], keepFor(null))).toEqual([]);
    const policied = keepFor({ unfolded_headings: [] });
    expect(policied).toEqual({ headings: [] });
    expect(checkBodyShape(folded, [], policied).map(f => `${f.kind}:${f.match}`)).toEqual(['unfolded:## Wall of shame review report']);
    expect(checkBodyShape(folded, [], keepFor({ unfolded_headings: ['Wall of shame review report'] }))).toEqual([]);
    expect(checkBodyShape(folded, [])).not.toEqual([]);
    const away = foldSections(OPENING + '\n## Notes\n\nText.\n\n' + KEEP_UNFOLDED_MARKER + '\n');
    expect(away).not.toContain('## Notes');
  });
});
