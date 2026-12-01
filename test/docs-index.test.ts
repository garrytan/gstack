/**
 * Docs index guard: every top-level docs/*.md page (excluding README.md) is listed
 * in docs/README.md under one of the three reader sections with a valid Diataxis
 * type, and every relative link in docs/README.md resolves to an existing file and
 * heading anchor. Registered in DOCS_READER_TESTS in lib/docs-only.ts so docs-only
 * PRs run this check too.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { brokenLinks } from '../lib/doc-links';
import { classifyEntries } from '../lib/docs-only';

const ROOT = path.resolve(import.meta.dir, '..');
const DOCS_DIR = path.join(ROOT, 'docs');
const INDEX_REL = 'docs/README.md';
const INDEX_PATH = path.join(DOCS_DIR, 'README.md');

const READER_SECTIONS = ['Use gstack', 'Run a crew', 'Maintain gstack'] as const;
const DIATAXIS_TYPES = new Set(['tutorial', 'how-to', 'reference', 'explanation']);

interface IndexRow {
  section: string;
  target: string;
  diataxis: string;
  line: number;
}

interface ValidationResult {
  missingSections: string[];
  missingDocs: string[];
  duplicateDocs: string[];
  invalidDiataxis: string[];
}

function splitTableRow(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return null;
  const inner = trimmed.replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === '\\' && inner[i + 1] === '|') {
      current += '|';
      i++;
      continue;
    }
    if (ch === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function normalizeDocTarget(raw: string): string {
  const withoutAnchor = raw.split('#', 1)[0]!;
  let decoded = withoutAnchor;
  try {
    decoded = decodeURIComponent(withoutAnchor);
  } catch {
    decoded = withoutAnchor;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(decoded) || decoded.startsWith('//')) return decoded;
  const normalized = path.posix.normalize(decoded);
  if (normalized.startsWith('../docs/')) return normalized.slice('../docs/'.length);
  return normalized;
}

function parseIndexRows(markdown: string): { sectionsSeen: Set<string>; rows: IndexRow[] } {
  const sectionsSeen = new Set<string>();
  const rows: IndexRow[] = [];
  let currentSection: string | null = null;
  let fence: string | null = null;

  const lines = markdown.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!fence) {
      if (fenceMatch && !(fenceMatch[1]![0] === '`' && fenceMatch[2]!.includes('`'))) {
        fence = fenceMatch[1]!;
        continue;
      }
    } else {
      if (
        fenceMatch &&
        fenceMatch[1]![0] === fence[0] &&
        fenceMatch[1]!.length >= fence.length &&
        !fenceMatch[2]!.trim()
      ) {
        fence = null;
      }
      continue;
    }

    const h2 = /^##\s+(.+?)\s*$/.exec(line);
    if (h2) {
      const title = h2[1]!;
      currentSection = (READER_SECTIONS as readonly string[]).includes(title) ? title : null;
      if (currentSection) sectionsSeen.add(currentSection);
      continue;
    }

    if (!currentSection) continue;
    const cells = splitTableRow(line);
    if (!cells || cells.length < 3) continue;
    if (cells[0] === 'Page' || /^-+$/.test(cells[0]!.replace(/:/g, ''))) continue;

    const linkMatch = /\[[^\]]+\]\(\s*(?:<([^>]+)>|([^)\s]+))/.exec(cells[0]!);
    if (!linkMatch) continue;
    const rawTarget = (linkMatch[1] ?? linkMatch[2])!;
    rows.push({
      section: currentSection,
      target: normalizeDocTarget(rawTarget),
      diataxis: cells[1]!.toLowerCase(),
      line: i + 1,
    });
  }

  return { sectionsSeen, rows };
}

function validateDocsIndex(markdown: string, topLevelDocs: readonly string[]): ValidationResult {
  const { sectionsSeen, rows } = parseIndexRows(markdown);
  const missingSections = READER_SECTIONS.filter(s => !sectionsSeen.has(s));

  const topLevelRows = rows.filter(r => !r.target.includes('/') && r.target.endsWith('.md'));
  const counts = new Map<string, number>();
  for (const row of topLevelRows) {
    counts.set(row.target, (counts.get(row.target) ?? 0) + 1);
  }

  const missingDocs = topLevelDocs.filter(name => !counts.has(name));
  const duplicateDocs = [...counts.entries()]
    .filter(([, n]) => n > 1)
    .map(([name, n]) => `${name} (listed ${n} times)`);
  const invalidDiataxis = rows
    .filter(r => !DIATAXIS_TYPES.has(r.diataxis))
    .map(
      r =>
        `${INDEX_REL}:${r.line} (${r.target}) has invalid Diataxis type "${r.diataxis}"; expected tutorial, how-to, reference, or explanation`,
    );

  return { missingSections, missingDocs, duplicateDocs, invalidDiataxis };
}

describe('docs/README.md index', () => {
  const content = fs.readFileSync(INDEX_PATH, 'utf8');
  const topLevelDocs = fs
    .readdirSync(DOCS_DIR, { withFileTypes: true })
    .filter(ent => ent.isFile() && ent.name.endsWith('.md') && ent.name !== 'README.md')
    .map(ent => ent.name)
    .sort();
  const result = validateDocsIndex(content, topLevelDocs);

  test('has all three reader sections', () => {
    expect(
      result.missingSections.map(s => `missing "## ${s}" section in ${INDEX_REL}`),
    ).toEqual([]);
  });

  test('lists every top-level docs/*.md page (excluding README.md) once', () => {
    expect(
      result.missingDocs.map(
        name =>
          `docs/${name} is missing from ${INDEX_REL}; add a row under "## Use gstack", "## Run a crew", or "## Maintain gstack" with a Diataxis type (tutorial, how-to, reference, or explanation)`,
      ),
    ).toEqual([]);
    expect(result.duplicateDocs).toEqual([]);
  });

  test('every indexed row uses one of the four Diataxis types', () => {
    expect(result.invalidDiataxis).toEqual([]);
  });

  test('every relative link and anchor in docs/README.md resolves to an existing file', () => {
    const broken = brokenLinks(ROOT, [INDEX_REL]);
    expect(
      broken.map(b => `${b.file}:${b.line} -> ${b.target} (${b.reason})`),
    ).toEqual([]);
  });

  test('validator catches missing docs, duplicates, GFM pipe variants, bad Diataxis types, and skips fenced or non-reader tables', () => {
    const sample = [
      '## Use gstack',
      '| Page | Type | What it covers |',
      '|---|---|---|',
      '  | [Alpha \\| A](././alpha.md#top) | tutorial | Walk through alpha. |',
      '| [Alpha again](../docs/alpha.md) | guide | Duplicate without trailing pipe',
      '| [With Space](with%20space.md) | reference | Percent-encoded filename. |',
      '| [Subdir](designs/note.md) | explanation | Ignored for top-level completeness. |',
      '```markdown',
      '| [Fenced](gamma.md) | bogus | Ignored inside code fence. |',
      '```',
      '## GBrain — non-reader section',
      '| [Outside](gamma.md) | bogus | Ignored outside reader sections. |',
      '## Run a crew',
      '| Page | Type | What it covers |',
      '|---|---|---|',
      '| [Beta](beta.md) | how-to | Operate beta. |',
    ].join('\n');
    const check = validateDocsIndex(sample, ['alpha.md', 'beta.md', 'gamma.md', 'with space.md']);
    expect(check.missingSections).toEqual(['Maintain gstack']);
    expect(check.missingDocs).toEqual(['gamma.md']);
    expect(check.duplicateDocs).toEqual(['alpha.md (listed 2 times)']);
    expect(check.invalidDiataxis).toHaveLength(1);
    expect(check.invalidDiataxis[0]).toContain('invalid Diataxis type "guide"');
  });

  test('docs-only classifier selects test/docs-index.test.ts on docs/ edits and renames out of docs/', () => {
    const edited = classifyEntries(
      [{ status: 'M', path: 'docs/guide.md', mode: '100644', oldMode: '100644' }],
      ROOT,
      () => [],
    );
    expect(edited.docsOnly).toBe(true);
    expect(edited.tests).toContain('test/docs-index.test.ts');

    const renamedOut = classifyEntries(
      [{ status: 'R', from: 'docs/old.md', path: 'changelog.d/note.md', mode: '100644', oldMode: '100644' }],
      ROOT,
      () => [],
    );
    expect(renamedOut.docsOnly).toBe(true);
    expect(renamedOut.tests).toContain('test/docs-index.test.ts');
  });
});
