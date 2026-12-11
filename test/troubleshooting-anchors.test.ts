/** INV-1: every gate reason code and emitted troubleshooting anchor resolves in its target doc. */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { anchorsOf } from '../lib/doc-links';
import { GATE_OUTCOMES, gateOutcomeLine, type GateReason } from '../lib/gate-outcomes';
import {
  RESULT_CODES,
  resultCodeDocPath,
  resultCodeSuffix,
  resultLine,
  type ResultCodeName,
  type TroubleshootingDocPath,
} from '../lib/result-codes';

const ROOT = path.resolve(import.meta.dir, '..');
const MOVED_COMPAT_RE = /<!-- gstack:moved-crew-anchors:start -->[\s\S]*?<!-- gstack:moved-crew-anchors:end -->/g;
const RAW_USER_DOC = fs.readFileSync(path.join(ROOT, 'docs/troubleshooting.md'), 'utf8');
const DOC_TEXT: Record<TroubleshootingDocPath, string> = {
  'docs/troubleshooting.md': RAW_USER_DOC.replace(MOVED_COMPAT_RE, ''),
  'crew/docs/troubleshooting.md': fs.readFileSync(path.join(ROOT, 'crew/docs/troubleshooting.md'), 'utf8'),
};
const EXPLICIT_ANCHORS: Record<TroubleshootingDocPath, Set<string>> = {
  'docs/troubleshooting.md': new Set([...DOC_TEXT['docs/troubleshooting.md'].matchAll(/<a id="([a-z0-9-]+)"><\/a>/g)].map(m => m[1]!)),
  'crew/docs/troubleshooting.md': new Set([...DOC_TEXT['crew/docs/troubleshooting.md'].matchAll(/<a id="([a-z0-9-]+)"><\/a>/g)].map(m => m[1]!)),
};

const EMITTER_ANCHOR_RE =
  /(?:https:\/\/github\.com\/garrytan\/gstack\/blob\/main\/)?((?:crew\/)?docs\/(?:troubleshooting|autoplan-guard-troubleshooting)\.md)#([a-z0-9-]+)/g;

const BASE_EMITTER_ROOTS = [
  'setup',
  'setup.ps1',
  'bin',
  'lib',
  'crew/bin',
  'crew/lib',
  'crew/scripts',
  'browse/src',
  'autoplan/bin',
  'design/src',
  'scripts',
  'hosts',
  '.github',
] as const;

function skillEmitterFiles(rootDir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = entry.name;
    const tmpl = path.join(dir, 'SKILL.md.tmpl');
    if (!fs.existsSync(path.join(rootDir, tmpl))) continue;
    out.push(tmpl);
    const md = path.join(dir, 'SKILL.md');
    if (fs.existsSync(path.join(rootDir, md))) out.push(md);
    const secDir = path.join(rootDir, dir, 'sections');
    if (fs.existsSync(secDir) && fs.statSync(secDir).isDirectory()) {
      for (const f of fs.readdirSync(secDir)) {
        if (f.endsWith('.md') || f.endsWith('.tmpl')) out.push(path.join(dir, 'sections', f));
      }
    }
  }
  return out;
}

function collectMissingEmitterAnchors(
  sourceText: string,
  sourceLabel: string,
  targetAnchors: ReadonlyMap<string, ReadonlySet<string>>,
): { linked: number; missing: string[] } {
  let linked = 0;
  const missing: string[] = [];
  for (const m of sourceText.matchAll(EMITTER_ANCHOR_RE)) {
    linked++;
    const targetDoc = m[1]!;
    const anchor = m[2]!;
    const valid = targetAnchors.get(targetDoc);
    if (!valid || !valid.has(anchor)) {
      missing.push(`${sourceLabel} -> ${targetDoc}#${anchor}`);
    }
  }
  return { linked, missing };
}

function walkFiles(rootDir: string, relRoots: readonly string[]): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    const full = path.join(rootDir, rel);
    if (!fs.existsSync(full)) return;
    const st = fs.statSync(full);
    if (st.isFile()) {
      out.push(rel);
      return;
    }
    for (const entry of fs.readdirSync(full)) {
      if (entry === 'node_modules' || entry === 'dist') continue;
      walk(path.join(rel, entry));
    }
  };
  for (const r of relRoots) walk(r);
  return out;
}

describe('troubleshooting anchors (docs/troubleshooting.md and crew/docs/troubleshooting.md)', () => {
  test('Quick answers sits near the top of docs/troubleshooting.md', () => {
    const lines = DOC_TEXT['docs/troubleshooting.md'].split('\n');
    const quickLine = lines.findIndex(l => l === '## Quick answers') + 1;
    expect(quickLine).toBeGreaterThan(0);
    expect(quickLine).toBeLessThan(100);
  });

  for (const [code, outcome] of Object.entries(GATE_OUTCOMES)) {
    test(`${code} → docs/troubleshooting.md#${outcome.anchor}`, () => {
      const doc = DOC_TEXT['docs/troubleshooting.md'];
      expect(EXPLICIT_ANCHORS['docs/troubleshooting.md'].has(outcome.anchor)).toBe(true);
      const after = doc.slice(doc.indexOf(`<a id="${outcome.anchor}"></a>`)).split('\n')[1] ?? '';
      expect(after).toMatch(/^#{2,4} /);
    });
  }

  for (const [code, row] of Object.entries(RESULT_CODES)) {
    const docPath = resultCodeDocPath(code as ResultCodeName);
    test(`result code ${code} → ${docPath}#${row.anchor}`, () => {
      expect(code).toMatch(/^[A-Z][A-Z0-9_]+$/);
      const doc = DOC_TEXT[docPath];
      expect(EXPLICIT_ANCHORS[docPath].has(row.anchor)).toBe(true);
      const after = doc.slice(doc.indexOf(`<a id="${row.anchor}"></a>`)).split('\n')[1] ?? '';
      expect(after).toMatch(/^#{2,4} /);
      expect(row.fix.trim().length).toBeGreaterThan(0);
      expect(resultCodeSuffix(code as ResultCodeName)).toBe(
        `(${code}; https://github.com/garrytan/gstack/blob/main/${docPath}#${row.anchor})`,
      );
    });
  }

  test('anchors are globally unique across user and crew troubleshooting docs and every outcome has a fix', () => {
    const userAll = [...DOC_TEXT['docs/troubleshooting.md'].matchAll(/<a id="([a-z0-9-]+)"><\/a>/g)].map(m => m[1]!);
    const crewAll = [...DOC_TEXT['crew/docs/troubleshooting.md'].matchAll(/<a id="([a-z0-9-]+)"><\/a>/g)].map(m => m[1]!);
    expect(new Set(userAll).size).toBe(userAll.length);
    expect(new Set(crewAll).size).toBe(crewAll.length);
    const overlap = userAll.filter(a => EXPLICIT_ANCHORS['crew/docs/troubleshooting.md'].has(a));
    expect(overlap).toEqual([]);
    const codes = [...Object.values(GATE_OUTCOMES), ...Object.values(RESULT_CODES)].map(o => o.anchor);
    expect(new Set(codes).size).toBe(codes.length);
    for (const outcome of Object.values(GATE_OUTCOMES)) expect(outcome.fix.trim().length).toBeGreaterThan(0);
    for (const row of Object.values(RESULT_CODES)) expect(row.fix.trim().length).toBeGreaterThan(0);
  });

  test('result lines end with the code in parentheses and carry a fix clause', () => {
    expect(resultLine('gstack-artifact validate', 'ARTIFACT_STALE', 'findings.jsonl'))
      .toMatch(/^gstack-artifact validate: .+ \(findings\.jsonl\); fix: .+ \(ARTIFACT_STALE\)$/);
    expect(resultLine('review-log', 'REVIEW_STATUS_MISMATCH')).toMatch(/; fix: .+ \(REVIEW_STATUS_MISMATCH\)$/);
  });

  test('every emitted troubleshooting anchor across the entire codebase resolves to a real anchor in its target file', () => {
    const targetAnchors = new Map<string, Set<string>>([
      ['docs/troubleshooting.md', anchorsOf(DOC_TEXT['docs/troubleshooting.md'])],
      ['crew/docs/troubleshooting.md', anchorsOf(DOC_TEXT['crew/docs/troubleshooting.md'])],
      [
        'docs/autoplan-guard-troubleshooting.md',
        anchorsOf(fs.readFileSync(path.join(ROOT, 'docs/autoplan-guard-troubleshooting.md'), 'utf8')),
      ],
    ]);
    const files = [...new Set([...walkFiles(ROOT, BASE_EMITTER_ROOTS), ...skillEmitterFiles(ROOT)])];
    const missing: string[] = [];
    let linked = 0;
    for (const file of files) {
      const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
      const res = collectMissingEmitterAnchors(text, file, targetAnchors);
      linked += res.linked;
      missing.push(...res.missing);
    }
    expect(linked).toBeGreaterThan(50);
    expect(missing).toEqual([]);
  });

  test('emitter anchor check rejects a moved crew anchor that still points at docs/troubleshooting.md', () => {
    const targetAnchors = new Map<string, Set<string>>([
      ['docs/troubleshooting.md', anchorsOf(DOC_TEXT['docs/troubleshooting.md'])],
      ['crew/docs/troubleshooting.md', anchorsOf(DOC_TEXT['crew/docs/troubleshooting.md'])],
    ]);
    const bad = collectMissingEmitterAnchors(
      'See https://github.com/garrytan/gstack/blob/main/docs/troubleshooting.md#queue-not-ready and docs/troubleshooting.md#nonexistent-code',
      'fixture.ts',
      targetAnchors,
    );
    expect(bad.linked).toBe(2);
    expect(bad.missing).toEqual([
      'fixture.ts -> docs/troubleshooting.md#queue-not-ready',
      'fixture.ts -> docs/troubleshooting.md#nonexistent-code',
    ]);
    const good = collectMissingEmitterAnchors(
      'See https://github.com/garrytan/gstack/blob/main/crew/docs/troubleshooting.md#queue-not-ready and docs/troubleshooting.md#bun-too-old',
      'fixture.ts',
      targetAnchors,
    );
    expect(good.linked).toBe(2);
    expect(good.missing).toEqual([]);
  });

  test('every moved crew anchor has a compatibility redirect in docs/troubleshooting.md', () => {
    const compatBlock = RAW_USER_DOC.match(MOVED_COMPAT_RE)?.[0] ?? '';
    expect(compatBlock.length).toBeGreaterThan(0);
    const missing: string[] = [];
    for (const anchor of EXPLICIT_ANCHORS['crew/docs/troubleshooting.md']) {
      const expected = `<a id="${anchor}"></a>[\`${anchor}\`](../crew/docs/troubleshooting.md#${anchor})`;
      if (!compatBlock.includes(expected)) missing.push(anchor);
    }
    expect(missing).toEqual([]);
  });

  test('every relative markdown link in both troubleshooting docs resolves on disk (including wrapped links)', () => {
    const broken: string[] = [];
    for (const docPath of ['docs/troubleshooting.md', 'crew/docs/troubleshooting.md'] as const) {
      const raw = fs.readFileSync(path.join(ROOT, docPath), 'utf8').replace(/^\`\`\`[\s\S]*?^\`\`\`/gm, '');
      for (const m of raw.matchAll(/\[[^\]]+\]\(([^)\s]+)\)/g)) {
        const target = m[1]!;
        if (/^(https?:|mailto:|#)/.test(target)) continue;
        const [rel] = target.split('#');
        if (!rel) continue;
        const resolved = path.resolve(ROOT, path.dirname(docPath), rel);
        if (!fs.existsSync(resolved)) broken.push(`${docPath} -> ${target}`);
      }
    }
    expect(broken).toEqual([]);
  });

  test('outcome lines follow the not run / unavailable / unverified shapes', () => {
    const line = (code: GateReason, detail?: string) => gateOutcomeLine('Codex outside review', code, detail);
    expect(line('disabled')).toBe('Codex outside review: not run (outside reviews are turned off (codex_reviews=disabled)). Fix: gstack-config set codex_reviews enabled.');
    expect(line('sandbox_unavailable', 'bwrap: No permissions to create new namespace'))
      .toBe("Codex outside review unavailable: Codex's sandbox could not start here (bwrap: No permissions to create new namespace). No review ran; this is missing coverage, not a pass. Fix: enable unprivileged user namespaces for this container, or set GSTACK_CODEX_NO_SANDBOX=1.");
    expect(line('untagged_review')).toMatch(/^Codex outside review: ran, verdict unverified \(.+\)\. Fix: read the output above/);
  });
});
