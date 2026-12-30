/**
 * Review-bot history facts, checked without a model (GST-1403). /review and /ship
 * hand history writes to review/greptile-triage.md, gstack-review-bots writes and
 * reads the rows, and /retro reads the global file through gstack-retro-metrics.
 * Each fact is compared against lib/review-bots.ts's constants and row parser, so
 * a skill that drifts from the others or from the code fails here.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';
import { CATEGORIES, HISTORY_FILE, HISTORY_TYPES, LEGACY_HISTORY_FILE, parseHistory } from '../lib/review-bots';

const ROOT = path.resolve(import.meta.dir, '..');
const FILES = {
  triage: 'review/greptile-triage.md',
  review: 'review/SKILL.md',
  ship: 'ship/SKILL.md',
  writer: 'lib/review-bots.ts',
} as const;
type Sources = Record<keyof typeof FILES, string>;

const read = (): Sources => Object.fromEntries(
  Object.entries(FILES).map(([key, file]) => [key, fs.readFileSync(path.join(ROOT, file), 'utf8')])) as Sources;
const ticks = (values: readonly string[]) => values.map(value => `\`${value}\``).join(', ');

function disagreements(s: Sources): string[] {
  const issues: string[] = [];
  const need = (key: keyof Sources, text: string, why: string) => {
    if (!s[key].includes(text)) issues.push(`${FILES[key]} lacks "${text}" (${why})`);
  };

  need('triage', '## History File Writes', 'the section /review delegates to');
  for (const key of ['review', 'ship'] as const) {
    for (const name of [HISTORY_FILE, LEGACY_HISTORY_FILE]) {
      if (s[key].includes(name)) issues.push(`${FILES[key]} names ${name}; only greptile-triage.md states history paths`);
    }
  }

  need('triage', `It appends one row to the project's \`${HISTORY_FILE}\` (suppressions) and the global one (retro):`, 'writes go to both files');
  need('writer', 'path.join(root, "projects", id, name)', 'the per-project history file');
  need('writer', 'path.join(root, name)]', 'the global history file');
  need('triage', `rows in the old \`${LEGACY_HISTORY_FILE}\` count as Greptile's`, 'legacy rows');

  const row = s.triage.match(/`(<YYYY-MM-DD> \| [^`\n]+)`/)?.[1];
  if (!row) issues.push(`${FILES.triage} lacks the history row format`);
  else {
    const cells = row.split(' | ');
    const [parsed] = parseHistory(row);
    const expected = { repo: '<owner/repo>', type: '<type>', pattern: '<file-pattern>', category: '<category>', bot: '<bot>' };
    if (cells.length !== 6 || JSON.stringify(parsed) !== JSON.stringify(expected)) {
      issues.push(`${FILES.triage} row "${row}" does not parse as parseHistory's columns ${JSON.stringify(expected)}`);
    }
    const written = s.writer.match(/const row = `\$\{[^`]*?\} \| ([^`]+?)\\n`/)?.[1]?.split(' | ').map(cell => cell.match(/^\$\{(\w+)/)?.[1]);
    if (JSON.stringify(written) !== JSON.stringify(['repo', 'type', 'file', 'category', 'bot'])) {
      issues.push(`${FILES.writer} writes columns ${JSON.stringify(written)}, not the row ${FILES.triage} documents`);
    }
  }

  need('triage', `--type <${HISTORY_TYPES.join('|')}>`, 'record types');
  need('triage', `**Categories** (fixed set): ${ticks(CATEGORIES)}\n`, 'categories the helper accepts');
  return issues;
}

describe('review-bot history facts agree across /review, /ship, /retro and gstack-review-bots', () => {
  test('the checked-in skills and helpers agree', () => {
    expect(disagreements(read())).toEqual([]);
  });
});
