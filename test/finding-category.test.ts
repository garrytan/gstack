/** What a finding is about: protected spellings, notes nobody named, and the category a ledger keeps through judgment. */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isCatastrophicOrOneWayFinding, statedCategory, topicCategory } from '../lib/finding-category';
import { collect, ledgerBlockers, ledgerFindings, readJsonl, recordJudgment, summaryBlockers, type JudgedLine, type MergedLine } from '../lib/review-ledger';

const note = (o: Record<string, unknown>) => ({ severity: 'HIGH', action: 'noted', blocking: false, ...o });

describe('the category of a finding', () => {
  test('protected categories match with spaces, underscores or hyphens', () => {
    for (const category of ['credentials', 'credential', 'data loss', 'Data_Loss', 'privilege', 'privilege_escalation', 'Permissions', 'authorization', 'SQL injection', 'privacy breach', 'credential-exposure', 'privacy_pii', 'access-control', 'branch-protection', 'branch_protection']) {
      expect(isCatastrophicOrOneWayFinding(note({ category })), category).toBe(true);
    }
    for (const category of ['data-migration', 'performance', 'data loading', 'author']) expect(isCatastrophicOrOneWayFinding(note({ category })), category).toBe(false);
  });

  test('a serious note nobody named blocks; a reviewer\'s name is not a topic', () => {
    for (const severity of ['HIGH', 'P1', 'CRITICAL', 'P0']) for (const action of ['noted', 'skipped', 'kept', 'deferred']) {
      for (const o of [{}, { category: '' }, { category: 'outside-voice' }, { fingerprint: 'src/app.ts:3:adversarial-native' }]) {
        expect(isCatastrophicOrOneWayFinding({ ...note(o), severity, action }), `${severity} ${action} ${JSON.stringify(o)}`).toBe(true);
      }
      expect(isCatastrophicOrOneWayFinding({ ...note({ fingerprint: 'src/app.ts:3:performance:outside-voice' }), severity, action })).toBe(false);
    }
    for (const severity of ['MEDIUM', 'LOW', 'INFORMATIONAL']) expect(isCatastrophicOrOneWayFinding({ ...note({}), severity })).toBe(false);
    expect(isCatastrophicOrOneWayFinding({ severity: 'HIGH', summary: 'no action yet' })).toBe(false);
  });

  test('a protected name wins over an ordinary one', () => {
    expect([topicCategory(['performance', 'privacy']), topicCategory(['red-team', 'performance']), topicCategory(['codex', undefined]), statedCategory({ fingerprint: 'a.ts:1:ux:codex' })])
      .toEqual(['privacy', 'performance', '', 'ux']);
  });

  test('a ledger keeps a protected category through folding, whichever line comes first, and counts that HIGH', () => {
    const line = (n: number, category: string) => JSON.stringify({ severity: 'HIGH', confidence: 9, path: `src/${n}.ts`, line: n, category, summary: `finding ${n}` });
    const judged = (order: number[]): JudgedLine[] => order.map(n => ({ id: `specialist-batched#${n}`, severity: 'HIGH', ...(n === 2 ? { duplicate_of: 'specialist-batched#1' } : {}) }));
    for (const order of [[1, 2, 3], [2, 1, 3]]) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fcat-'));
      try {
        const at = (f: string) => path.join(dir, f), ledger = at('review-ledger.jsonl'), merged = at('kept.jsonl');
        collect(ledger, 'specialist-batched', [line(1, 'performance'), line(2, 'auth'), line(3, 'performance')].join('\n'), merged);
        fs.writeFileSync(at('judged.jsonl'), judged(order).map(j => JSON.stringify(j)).join('\n'));
        expect(recordJudgment(ledger, readJsonl<MergedLine>(merged), judged(order), at('judged.jsonl'), merged).ok).toBe(true);
        expect(ledgerFindings(ledger).map(f => [f.id, f.category, f.file])).toEqual([['specialist-batched#1', 'auth', null], ['specialist-batched#3', 'performance', 'src/3.ts']]);
        expect(ledgerBlockers(ledger)).toEqual([{ id: 'specialist-batched#1', locus: 'src/1.ts:1', protectedFile: null }]);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }
  });

  test('a ledger keeps the severity tier, irreversible harm and security checklist a reviewer recorded', () => {
    const base = { severity: 'HIGH', confidence: 9, path: 'src/1.ts', line: 1, category: 'data-migration', summary: 'finding' };
    const cases: Array<[Record<string, unknown>, [number, string]]> = [
      [{ severity: 'INFORMATIONAL', severity_tier: 'HIGH', category: 'data-loss' }, [3, 'data-loss']], [{ one_way: true }, [3, 'one-way']],
      [{ severity: 'INFORMATIONAL', consequence: 'privacy' }, [3, 'privacy']], [{ category: 'xss', specialist: 'security' }, [3, 'security']],
      [{}, [3, 'data-migration']], [{ severity: 'INFORMATIONAL', category: 'xss', specialist: 'security' }, [2, 'security']],
    ];
    for (const [extra, want] of cases) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fcat-'));
      try {
        const ledger = path.join(dir, 'review-ledger.jsonl');
        collect(ledger, 'specialist-batched', JSON.stringify({ ...base, ...extra }), path.join(dir, 'merged.jsonl'));
        expect(ledgerFindings(ledger).map(f => [f.rank, f.category]), JSON.stringify(extra)).toEqual([want]);
        expect(summaryBlockers(ledger).length, JSON.stringify(extra)).toBe(want[0] >= 3 && want[1] !== 'data-migration' ? 1 : 0);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }
  });
});
