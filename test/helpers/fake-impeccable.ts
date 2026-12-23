/**
 * Install test/fixtures/fake-impeccable.ts as an executable `impeccable` in a
 * fresh temp dir OUTSIDE any repo (the wrapper refuses an in-repo IMPECCABLE_BIN
 * by design). Shared by the unit and E2E suites so the shim is set up one way.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export const IMPECCABLE_FAKE_SRC = path.join(import.meta.dir, '..', 'fixtures', 'fake-impeccable.ts');
export const DETECT_SAMPLE = path.join(import.meta.dir, '..', 'fixtures', 'impeccable-detect-sample.json');

export function installFakeImpeccable(prefix = 'gstack-fake-impeccable-'): { dir: string; bin: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const bin = path.join(dir, 'impeccable');
  fs.copyFileSync(IMPECCABLE_FAKE_SRC, bin);
  fs.chmodSync(bin, 0o755);
  fs.copyFileSync(DETECT_SAMPLE, path.join(dir, 'impeccable-detect-sample.json')); // the shim's documented default output, beside it
  return { dir, bin };
}

/** Sample rule ids the design checklist never names: a review can carry them only from the detector's rows. */
export function detectorOnlyRuleIds(checklist: string): string[] {
  const rules = JSON.parse(fs.readFileSync(DETECT_SAMPLE, 'utf-8')) as Array<{ antipattern: string }>;
  return [...new Set(rules.map(rule => rule.antipattern))].filter(id => !checklist.includes(id));
}

export function carriesDetectorRows(review: string, checklist: string): boolean {
  const text = review.toLowerCase();
  return detectorOnlyRuleIds(checklist).some(id => new RegExp(`(?<![\\w-])${id}(?![\\w-])`).test(text));
}

/**
 * What the /design-html slop gate and lint loops owe a run, read from its tool calls: every fix is checked again, a loop
 * ends when nothing is left or a fix changes nothing, and what is left is listed. How many checks ran is never a problem.
 */
export interface GateCall { tool: string; input?: Record<string, unknown>; output?: unknown }

const PAGE = /finalized\.html/;
const BASH_WRITE = /\b(?:sed|perl)\b[^\n]*\s-[a-z]*i|>\s*["']?\S*finalized\.html|\bwrite_text\b|\bwriteFile(?:Sync)?\b|\bBun\.write\b|open\([^)]*['"]w/;
const SCAN = /gstack-design-detect\.ts scan /;
const LINT = /gstack-design-lint['"]?\s+[^\s;|&]*\.html\b/;

type GateStep = { kind: 'edit' | 'scan' | 'lint'; found: string[] };

/** The steps one call took, in order: a Bash command can edit the page, rescan it and start the lint at once. */
function steps(c: GateCall, ruleIds: readonly string[]): GateStep[] {
  if (c.tool !== 'Bash') return ['Edit', 'MultiEdit', 'Write'].includes(c.tool) && PAGE.test(String(c.input?.file_path ?? '')) ? [{ kind: 'edit', found: [] }] : [];
  const command = String(c.input?.command ?? ''), output = String(c.output ?? '');
  const scanned = output.replace(/^LINT.*$/gm, '');
  const linted = [...output.matchAll(/^LINT: (?:blocks|ask) (.*?) \| fix:/gm)].map(m => m[1]!).sort();
  return ([['edit', PAGE.test(command) ? command.search(BASH_WRITE) : -1, []], ['scan', command.search(SCAN), ruleIds.filter(id => scanned.includes(id)).sort()], ['lint', command.search(LINT), linted]] as const)
    .filter(([, at]) => at >= 0).sort((a, b) => a[1] - b[1]).map(([kind, , found]) => ({ kind, found: [...found] }));
}

function loopProblems(name: string, seq: readonly GateStep[], report: string): string[] {
  const problems: string[] = [];
  let last: string[] | undefined, edited = false, over = false;
  for (const step of seq) {
    if (step.kind === 'edit') {
      if (over) problems.push(`${name}: went on fixing after a fix changed nothing`);
      edited = last !== undefined;
      over = false;
      continue;
    }
    over = edited && last!.length > 0 && step.found.join('\n') === last!.join('\n');
    last = step.found;
    edited = false;
  }
  if (!last) return [`${name}: never ran`];
  if (edited) problems.push(`${name}: the last fix was not checked again`);
  const unlisted = [...new Set(last.map(line => line.split(' ')[0]!))].filter(id => !report.toLowerCase().includes(id));
  if (unlisted.length) problems.push(`${name}: still open and not listed: ${unlisted.join(', ')}`);
  return problems;
}

/** `ruleIds` are the detector's rules in this fixture; the lint names its own. Edits after the first lint belong to the lint loop. */
export function slopGateProblems(calls: readonly GateCall[], ruleIds: readonly string[], report: string): string[] {
  const all = calls.flatMap(c => steps(c, ruleIds));
  const at = all.findIndex(step => step.kind === 'lint');
  const split = at < 0 ? all.length : at;
  return [...loopProblems('scan', all.slice(0, split), report), ...loopProblems('lint', all.slice(split).filter(step => step.kind !== 'scan'), report)];
}
