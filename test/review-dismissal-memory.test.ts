import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import {
  appendDismissalRecord,
  applyDismissalMemory,
  createDismissalRecord,
  DEFAULT_DISMISSAL_TTL_DAYS,
  defaultDismissalStorePath,
  extractCallerCheckIdentifiers,
  findEnclosingSymbol,
  hashAnchorLineQuote,
  indexFileSymbols,
  isAnonymousSymbolName,
  loadDismissalStore,
  parseStrictIso8601Ms,
  parseUnifiedDiff,
  validateDismissalRecord,
  type DismissalRecord,
} from '../lib/review-dismissal-memory';
import {
  verifyAndDeduplicateFindings,
  type CandidateFindingInput,
  type CanonicalFinding,
} from '../lib/review-precision';
import { spawnSync } from '../lib/spawn-sync';

const ROOT = path.resolve(import.meta.dir, '..');
const CLI = path.join(ROOT, 'bin', 'gstack-review-precision');
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = 'gstack-dismissal-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeReader(files: Record<string, string>): (rel: string) => string | null {
  return (rel) => (Object.prototype.hasOwnProperty.call(files, rel) ? files[rel]! : null);
}

function makeCanonical(overrides: Partial<CanonicalFinding> & { path: string; line: number; quote: string }): CanonicalFinding {
  return {
    path: overrides.path,
    line: overrides.line,
    anchors: overrides.anchors ?? [{ path: overrides.path, line: overrides.line, role: 'primary' }],
    severity: overrides.severity ?? 'CRITICAL',
    blocking: overrides.blocking ?? true,
    confidence: overrides.confidence ?? 9,
    confirmedBy: overrides.confirmedBy ?? ['core'],
    summary: overrides.summary ?? 'Command execution uses interpolated input',
    quote: overrides.quote,
    trigger: overrides.trigger ?? 'caller supplies crafted argument',
    executionTrace: overrides.executionTrace ?? 'entry -> sink',
    calibratedReadOnly: false,
    rootCauseKey: overrides.rootCauseKey ?? `${overrides.path}:${overrides.line}:key`,
  };
}

function makeCandidate(overrides: Partial<CandidateFindingInput> & { path: string; line: number; quote: string }): CandidateFindingInput {
  return {
    path: overrides.path,
    line: overrides.line,
    severity: overrides.severity ?? 'CRITICAL',
    summary: overrides.summary ?? 'Data loss or injection on unvalidated path',
    quote: overrides.quote,
    trigger: overrides.trigger ?? 'untrusted request input reaches sink',
    executionTrace: overrides.executionTrace ?? 'handler receives input -> passes directly to sink',
    caller_guard_checked: overrides.caller_guard_checked ?? true,
    confidence: overrides.confidence ?? 9,
    ...(overrides.rootCauseKey !== undefined ? { rootCauseKey: overrides.rootCauseKey } : {}),
  };
}

function seedGitRepo(files: Record<string, string>): { repo: string; baseSha: string; git: (args: string[]) => string } {
  const repo = makeTempDir('gstack-dismissal-git-');
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, 'utf8');
  }
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test Runner',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test Runner',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const git = (args: string[]): string => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', timeout: 15_000, env });
    expect(r.status, `git ${args.join(' ')} failed: ${r.stderr}`).toBe(0);
    return r.stdout.trim();
  };
  git(['init']);
  git(['add', '.']);
  git(['commit', '-m', 'seed']);
  return { repo, baseSha: git(['rev-parse', 'HEAD']), git };
}

describe('AST enclosing symbol indexing (JS/TS + Python + factory callables)', () => {
  test('indexes top-level functions, class/object methods, arrows, and factory-wrapped handlers', () => {
    const src = [
      'export function topLevelFn(x: string) {',
      '  return runTop(x);',
      '}',
      'const arrowFn = async (id: string) => {',
      '  return fetchById(id);',
      '};',
      'export const Built = $constructor("Built", () => {',
      '  return invokeFactory();',
      '});',
      'class Worker {',
      '  @requireAuth',
      '  async process(item: string) {',
      '    return execWork(item);',
      '  }',
      '  runArrow = (x: number) => {',
      '    return x * 2;',
      '  };',
      '}',
      'const handlers = {',
      '  async handle(req: unknown) {',
      '    return parseReq(req);',
      '  },',
      '};',
      'router.get("/items", async (req, res) => {',
      '  return res.send(req.query.q);',
      '});',
      'registerHandler(() => {',
      '  return runHook();',
      '});',
      'const topLevelSideEffect = runShellCmd(cmd);',
    ].join('\n');

    expect(findEnclosingSymbol('src/a.ts', src, 2)).toMatchObject({ ok: true, symbol: { name: 'topLevelFn', anonymous: false } });
    expect(findEnclosingSymbol('src/a.ts', src, 5)).toMatchObject({ ok: true, symbol: { name: 'arrowFn', anonymous: false } });
    expect(findEnclosingSymbol('src/a.ts', src, 8)).toMatchObject({ ok: true, symbol: { name: 'Built', anonymous: false } });
    expect(findEnclosingSymbol('src/a.ts', src, 13)).toMatchObject({ ok: true, symbol: { name: 'Worker.process', anonymous: false, startLine: 11 } });
    expect(findEnclosingSymbol('src/a.ts', src, 16)).toMatchObject({ ok: true, symbol: { name: 'Worker.runArrow', anonymous: false } });
    expect(findEnclosingSymbol('src/a.ts', src, 21)).toMatchObject({ ok: true, symbol: { name: 'handlers.handle', anonymous: false } });
    expect(findEnclosingSymbol('src/a.ts', src, 25)).toMatchObject({ ok: true, symbol: { name: 'router.get("/items")<anonymous>', anonymous: true } });
    expect(findEnclosingSymbol('src/a.ts', src, 28)).toMatchObject({ ok: true, symbol: { name: 'registerHandler<anonymous>', anonymous: true } });
    expect(findEnclosingSymbol('src/a.ts', src, 30)).toEqual({ ok: false, reason: 'no_enclosing_symbol' });
  });

  test('does not descend into anonymous inline callbacks inside a named function', () => {
    const src = [
      'export function compileAll(files: string[]) {',
      '  if (files.some((f) => f.includes(".."))) throw new Error("bad");',
      '  return files.map((file) => {',
      '    return runShellCmd(`svgo ${file}`);',
      '  });',
      '}',
    ].join('\n');
    const res = findEnclosingSymbol('src/compile.ts', src, 4);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.symbol.name).toBe('compileAll');
      expect(res.symbol.startLine).toBe(1);
      expect(res.symbol.endLine).toBe(6);
    }
  });

  test('indexes chained route handlers with disjoint spans and supports TSX + Stage-3 decorators', () => {
    const chained = [
      'router.route("/users")',
      '  .get(async (req, res) => {',
      '    return listUsers(req);',
      '  })',
      '  .post(async (req, res) => {',
      '    return createUser(req);',
      '  });',
    ].join('\n');
    const getSym = findEnclosingSymbol('src/routes.ts', chained, 3);
    const postSym = findEnclosingSymbol('src/routes.ts', chained, 6);
    expect(getSym.ok && postSym.ok).toBe(true);
    if (getSym.ok && postSym.ok) {
      expect(getSym.symbol.bodySha256).not.toBe(postSym.symbol.bodySha256);
      expect(getSym.symbol.endLine).toBe(4);
      expect(postSym.symbol.startLine).toBe(5);
    }

    const tsx = 'export function Badge({ label }: { label: string }) {\n  return <span>{label}</span>;\n}\n';
    expect(findEnclosingSymbol('src/Badge.tsx', tsx, 2)).toMatchObject({ ok: true, symbol: { name: 'Badge' } });

    const stage3 = 'class Box {\n  @track\n  accessor value = 1;\n  read() {\n    return this.value;\n  }\n}\n';
    expect(findEnclosingSymbol('src/box.ts', stage3, 5)).toMatchObject({ ok: true, symbol: { name: 'Box.read' } });
  });

  test('indexes Python functions, decorated methods, and factory lambdas; fails closed on syntax error or missing python', () => {
    const py = [
      'import yaml',
      '',
      '@require_admin',
      'def load_blueprint_spec(raw: str):',
      '    return yaml.load(raw, Loader=yaml.Loader)',
      '',
      'class FrameStore:',
      '    @audited',
      '    async def write_frame(self, fd, frame):',
      '        return os.write(fd, frame)',
      '',
      'TOP_LEVEL_CALL = eval("1+1")',
    ].join('\n');
    const fnRes = findEnclosingSymbol('app/parser.py', py, 5);
    expect(fnRes).toMatchObject({ ok: true, symbol: { name: 'load_blueprint_spec', startLine: 3, endLine: 5, anonymous: false } });
    const methodRes = findEnclosingSymbol('app/parser.py', py, 10);
    expect(methodRes).toMatchObject({ ok: true, symbol: { name: 'FrameStore.write_frame', startLine: 8, endLine: 10, anonymous: false } });
    expect(findEnclosingSymbol('app/parser.py', py, 12)).toEqual({ ok: false, reason: 'no_enclosing_symbol' });
    expect(findEnclosingSymbol('app/broken.py', 'def broken(:\n  pass\n', 1)).toEqual({ ok: false, reason: 'ast_parse_failed' });
    expect(findEnclosingSymbol('app/parser.py', py, 5, '__nonexistent_python_binary_gstack__')).toEqual({ ok: false, reason: 'ast_parse_failed' });
  });

  test('fails closed on JS/TS parse errors and unsupported file extensions', () => {
    expect(indexFileSymbols('src/broken.ts', 'export function bad( {')).toEqual({ ok: false, reason: 'ast_parse_failed' });
    expect(indexFileSymbols('pkg/main.go', 'package main\nfunc main() {}\n')).toEqual({ ok: false, reason: 'unsupported_language' });
    expect(indexFileSymbols('README.md', '# Hello\n')).toEqual({ ok: false, reason: 'unsupported_language' });
  });
});

describe('line-shift survival and defensive near-miss stale-invalidation safety', () => {
  const fixedNow = '2026-12-11T12:00:00.000Z';

  test('survives +17 TS and +22 Python line shifts when symbol body and anchor quote stay byte-identical', () => {
    const tsBase = [
      'import { runShellCmd } from "./shell";',
      '',
      'export function compileIconSprite(icon: string) {',
      '  const safe = icon.replace(/[^a-z0-9_-]/gi, "");',
      '  return runShellCmd(`svgo ${safe}.svg`);',
      '}',
    ].join('\n');
    const tsRecord = createDismissalRecord({
      filePath: 'src/build/icon-compiler.ts',
      line: 5,
      readFile: makeReader({ 'src/build/icon-compiler.ts': tsBase }),
      reason: 'icon is strictly allowlisted to [a-z0-9_-]',
      now: fixedNow,
    });

    const tsShifted = Array.from({ length: 17 }, (_, i) => `const HEADER_${i} = ${i};`).join('\n') + '\n' + tsBase;
    const tsOut = applyDismissalMemory(
      {
        acceptedBlockers: [
          makeCanonical({
            path: 'src/build/icon-compiler.ts',
            line: 22,
            quote: 'return runShellCmd(`svgo ${safe}.svg`);',
          }),
        ],
        needsEvidence: [],
        nonBlocking: [],
      },
      { readFile: makeReader({ 'src/build/icon-compiler.ts': tsShifted }), dismissals: [tsRecord], now: fixedNow },
    );
    expect(tsOut.acceptedBlockers).toHaveLength(0);
    expect(tsOut.suppressed).toHaveLength(1);
    expect(tsOut.suppressed[0]).toMatchObject({
      dismissal_id: tsRecord.id,
      reason: 'icon is strictly allowlisted to [a-z0-9_-]',
      matched_symbol: 'compileIconSprite',
      line_shift_delta: 17,
    });
    expect(tsOut.stale_invalidations).toHaveLength(0);

    const pyBase = [
      'import yaml',
      '',
      'def load_blueprint_spec(text: str):',
      '    # internal build-time manifest only',
      '    return yaml.load(text, Loader=yaml.Loader)',
    ].join('\n');
    const pyRecord = createDismissalRecord({
      filePath: 'app/manifests/blueprint_parser.py',
      line: 5,
      readFile: makeReader({ 'app/manifests/blueprint_parser.py': pyBase }),
      reason: 'only reads checked-in fixture manifests',
      now: fixedNow,
    });
    const pyShifted = Array.from({ length: 22 }, (_, i) => `CONST_${i} = ${i}`).join('\n') + '\n' + pyBase;
    const pyOut = applyDismissalMemory(
      {
        acceptedBlockers: [
          makeCanonical({
            path: 'app/manifests/blueprint_parser.py',
            line: 27,
            quote: 'return yaml.load(text, Loader=yaml.Loader)',
          }),
        ],
        needsEvidence: [],
        nonBlocking: [],
      },
      { readFile: makeReader({ 'app/manifests/blueprint_parser.py': pyShifted }), dismissals: [pyRecord], now: fixedNow },
    );
    expect(pyOut.acceptedBlockers).toHaveLength(0);
    expect(pyOut.suppressed).toHaveLength(1);
    expect(pyOut.suppressed[0]!.line_shift_delta).toBe(22);
  });

  test('stale-invalidates whenever any byte inside the enclosing symbol changes even with byte-identical anchor quote', () => {
    // Near-miss 1: Object.create(null) -> {} while index[tokenId] anchor line stays byte-identical
    const nm1Before = [
      'export function resolveRefreshSlot(tokens: string[], tokenId: string) {',
      '  const index: Record<string, number> = Object.create(null);',
      '  for (let i = 0; i < tokens.length; i++) index[tokens[i]!] = i;',
      '  const existing = index[tokenId];',
      '  return existing ?? -1;',
      '}',
    ].join('\n');
    const nm1After = nm1Before.replace('Object.create(null)', '{}');
    const nm1Rec = createDismissalRecord({ filePath: 'src/refresh.ts', line: 4, readFile: makeReader({ 'src/refresh.ts': nm1Before }), now: fixedNow });
    const nm1Out = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/refresh.ts', line: 4, quote: 'const existing = index[tokenId];' })], needsEvidence: [], nonBlocking: [] },
      { readFile: makeReader({ 'src/refresh.ts': nm1After }), dismissals: [nm1Rec], now: fixedNow },
    );
    expect(nm1Out.acceptedBlockers).toHaveLength(1);
    expect(nm1Out.suppressed).toHaveLength(0);
    expect(nm1Out.stale_invalidations).toContainEqual(expect.objectContaining({ dismissal_id: nm1Rec.id, reason: 'symbol_body_changed' }));

    // Near-miss 2: Python unbounded read_bytes() after removing size check, byte-identical anchor line
    const nm2Before = [
      'def load_payload(path):',
      '    if path.stat().st_size > 1048576:',
      '        raise ValueError("too large")',
      '    data = path.read_bytes()',
      '    return data',
    ].join('\n');
    const nm2After = [
      'def load_payload(path):',
      '    data = path.read_bytes()',
      '    return data',
    ].join('\n');
    const nm2Rec = createDismissalRecord({ filePath: 'app/loader.py', line: 4, readFile: makeReader({ 'app/loader.py': nm2Before }), now: fixedNow });
    const nm2Out = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'app/loader.py', line: 2, quote: 'data = path.read_bytes()' })], needsEvidence: [], nonBlocking: [] },
      { readFile: makeReader({ 'app/loader.py': nm2After }), dismissals: [nm2Rec], now: fixedNow },
    );
    expect(nm2Out.acceptedBlockers).toHaveLength(1);
    expect(nm2Out.suppressed).toHaveLength(0);
    expect(nm2Out.stale_invalidations[0]!.reason).toBe('symbol_body_changed');

    // Near-miss 3: Dropped catch null guard in TS while anchor line stays byte-identical
    const nm3Before = [
      'export function parseConfig(raw: string) {',
      '  let parsed: { host?: string } | null = null;',
      '  try { parsed = JSON.parse(raw); } catch { return null; }',
      '  if (!parsed) return null;',
      '  return parsed.host;',
      '}',
    ].join('\n');
    const nm3After = nm3Before.replace('  if (!parsed) return null;\n', '');
    const nm3Rec = createDismissalRecord({ filePath: 'src/cfg.ts', line: 5, readFile: makeReader({ 'src/cfg.ts': nm3Before }), now: fixedNow });
    const nm3Out = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/cfg.ts', line: 4, quote: 'return parsed.host;' })], needsEvidence: [], nonBlocking: [] },
      { readFile: makeReader({ 'src/cfg.ts': nm3After }), dismissals: [nm3Rec], now: fixedNow },
    );
    expect(nm3Out.acceptedBlockers).toHaveLength(1);
    expect(nm3Out.suppressed).toHaveLength(0);
    expect(nm3Out.stale_invalidations[0]!.reason).toBe('symbol_body_changed');

    // Near-miss 4: Python partial os.write loop removed while os.write line stays byte-identical
    const nm4Before = [
      'import os',
      'def write_journal_frame(fd: int, frame: bytes):',
      '    written = 0',
      '    while written < len(frame):',
      '        written += os.write(fd, frame[written:])',
      '    return written',
    ].join('\n');
    const nm4After = [
      'import os',
      'def write_journal_frame(fd: int, frame: bytes):',
      '    written = 0',
      '    written += os.write(fd, frame[written:])',
      '    return written',
    ].join('\n');
    const nm4Rec = createDismissalRecord({ filePath: 'app/frame_writer.py', line: 5, readFile: makeReader({ 'app/frame_writer.py': nm4Before }), now: fixedNow });
    const nm4Out = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'app/frame_writer.py', line: 4, quote: 'written += os.write(fd, frame[written:])' })], needsEvidence: [], nonBlocking: [] },
      { readFile: makeReader({ 'app/frame_writer.py': nm4After }), dismissals: [nm4Rec], now: fixedNow },
    );
    expect(nm4Out.acceptedBlockers).toHaveLength(1);
    expect(nm4Out.suppressed).toHaveLength(0);
    expect(nm4Out.stale_invalidations[0]!.reason).toBe('symbol_body_changed');
  });

  test('decorator removal and outer guard removal above inline callback both invalidate dismissals', () => {
    const decBefore = 'class Api {\n  @requireAdmin\n  async reset(id: string) {\n    return dropTable(id);\n  }\n}\n';
    const decAfter = 'class Api {\n  async reset(id: string) {\n    return dropTable(id);\n  }\n}\n';
    const decRec = createDismissalRecord({ filePath: 'src/api.ts', line: 4, readFile: makeReader({ 'src/api.ts': decBefore }), now: fixedNow });
    const decOut = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/api.ts', line: 3, quote: 'return dropTable(id);' })], needsEvidence: [], nonBlocking: [] },
      { readFile: makeReader({ 'src/api.ts': decAfter }), dismissals: [decRec], now: fixedNow },
    );
    expect(decOut.acceptedBlockers).toHaveLength(1);
    expect(decOut.stale_invalidations[0]!.reason).toBe('symbol_body_changed');

    const cbBefore = [
      'export function runBatch(items: string[]) {',
      '  if (items.some((x) => x.includes(";"))) throw new Error("bad");',
      '  return items.map((item) => {',
      '    return runShellCmd(item);',
      '  });',
      '}',
    ].join('\n');
    const cbAfter = cbBefore.replace('  if (items.some((x) => x.includes(";"))) throw new Error("bad");\n', '');
    const cbRec = createDismissalRecord({ filePath: 'src/batch.ts', line: 4, readFile: makeReader({ 'src/batch.ts': cbBefore }), now: fixedNow });
    const cbOut = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/batch.ts', line: 3, quote: 'return runShellCmd(item);' })], needsEvidence: [], nonBlocking: [] },
      { readFile: makeReader({ 'src/batch.ts': cbAfter }), dismissals: [cbRec], now: fixedNow },
    );
    expect(cbOut.acceptedBlockers).toHaveLength(1);
    expect(cbOut.stale_invalidations[0]!.reason).toBe('symbol_body_changed');
  });

  test('refuses suppression when finding quote targets an adjacent line inside the same unchanged symbol', () => {
    const src = [
      'export function handle(cmd: string, sql: string) {',
      '  runShellCmd(cmd);',
      '  db.raw(sql);',
      '}',
    ].join('\n');
    const rec = createDismissalRecord({ filePath: 'src/h.ts', line: 2, readFile: makeReader({ 'src/h.ts': src }), now: fixedNow });
    const out = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/h.ts', line: 3, quote: 'db.raw(sql);' })], needsEvidence: [], nonBlocking: [] },
      { readFile: makeReader({ 'src/h.ts': src }), dismissals: [rec], now: fixedNow },
    );
    expect(out.acceptedBlockers).toHaveLength(1);
    expect(out.suppressed).toHaveLength(0);
    expect(out.stale_invalidations[0]!.reason).toBe('anchor_quote_changed');
  });
});

describe('cross-function caller-change invalidation and TTL enforcement', () => {
  const created = '2026-09-12T00:00:00.000Z';

  test('invalidates dismissal when another file or function modifies a hunk referencing the symbol', () => {
    const calleeSrc = [
      'export async function fetchInternal(url: string) {',
      '  return fetch(url);',
      '}',
    ].join('\n');
    const rec = createDismissalRecord({
      filePath: 'src/integrations/internal-fetch.ts',
      line: 2,
      readFile: makeReader({ 'src/integrations/internal-fetch.ts': calleeSrc }),
      reason: 'only called with hardcoded internal host',
      now: created,
    });

    const callerDiff = [
      'diff --git a/src/routes/callback-tester.ts b/src/routes/callback-tester.ts',
      '--- a/src/routes/callback-tester.ts',
      '+++ b/src/routes/callback-tester.ts',
      '@@ -18,4 +18,5 @@ export async function testCallback(req) {',
      '   const payload = req.body;',
      '+  return fetchInternal(payload.callbackUrl);',
      ' }',
    ].join('\n');

    const out = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/integrations/internal-fetch.ts', line: 2, quote: 'return fetch(url);' })], needsEvidence: [], nonBlocking: [] },
      { readFile: makeReader({ 'src/integrations/internal-fetch.ts': calleeSrc }), dismissals: [rec], diffText: callerDiff, now: '2026-10-01T00:00:00.000Z' },
    );
    expect(out.acceptedBlockers).toHaveLength(1);
    expect(out.suppressed).toHaveLength(0);
    expect(out.stale_invalidations).toContainEqual(expect.objectContaining({ dismissal_id: rec.id, reason: 'caller_modified' }));

    // Context-line caller edit (argument guard changed 1 line above fetchInternal call)
    const contextCallerDiff = [
      'diff --git a/src/routes/callback-tester.ts b/src/routes/callback-tester.ts',
      '--- a/src/routes/callback-tester.ts',
      '+++ b/src/routes/callback-tester.ts',
      '@@ -18,4 +18,4 @@ export async function testCallback(req) {',
      '-  const target = SAFE_INTERNAL_URL;',
      '+  const target = req.body.url;',
      '   return fetchInternal(target);',
      ' }',
    ].join('\n');
    const ctxOut = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/integrations/internal-fetch.ts', line: 2, quote: 'return fetch(url);' })], needsEvidence: [], nonBlocking: [] },
      { readFile: makeReader({ 'src/integrations/internal-fetch.ts': calleeSrc }), dismissals: [rec], diffText: contextCallerDiff, now: '2026-10-01T00:00:00.000Z' },
    );
    expect(ctxOut.acceptedBlockers).toHaveLength(1);
    expect(ctxOut.stale_invalidations[0]!.reason).toBe('caller_modified');

    // Word-boundary check: modifying a different identifier fetchInternalMetrics does NOT falsely invalidate
    const unrelatedDiff = [
      'diff --git a/src/metrics.ts b/src/metrics.ts',
      '--- a/src/metrics.ts',
      '+++ b/src/metrics.ts',
      '@@ -1,2 +1,3 @@',
      ' export function track() {',
      '+  return fetchInternalMetrics();',
      ' }',
    ].join('\n');
    const okOut = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/integrations/internal-fetch.ts', line: 2, quote: 'return fetch(url);' })], needsEvidence: [], nonBlocking: [] },
      { readFile: makeReader({ 'src/integrations/internal-fetch.ts': calleeSrc }), dismissals: [rec], diffText: unrelatedDiff, now: '2026-10-01T00:00:00.000Z' },
    );
    expect(okOut.acceptedBlockers).toHaveLength(0);
    expect(okOut.suppressed).toHaveLength(1);
  });

  test('anonymous enclosing symbols survive shifts without diff, and fail closed when a non-empty diff exists', () => {
    const routeSrc = [
      'router.get("/admin", async (req, res) => {',
      '  return runShellCmd(req.query.cmd);',
      '});',
    ].join('\n');
    const rec = createDismissalRecord({
      filePath: 'src/routes/admin.ts',
      line: 2,
      readFile: makeReader({ 'src/routes/admin.ts': routeSrc }),
      now: created,
    });
    expect(isAnonymousSymbolName(rec.enclosing_symbol_name)).toBe(true);

    const shifted = '// header 1\n// header 2\n// header 3\n' + routeSrc;
    const noDiffOut = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/routes/admin.ts', line: 5, quote: 'return runShellCmd(req.query.cmd);' })], needsEvidence: [], nonBlocking: [] },
      { readFile: makeReader({ 'src/routes/admin.ts': shifted }), dismissals: [rec], now: '2026-10-01T00:00:00.000Z' },
    );
    expect(noDiffOut.suppressed).toHaveLength(1);
    expect(noDiffOut.suppressed[0]!.line_shift_delta).toBe(3);

    const withDiffOut = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/routes/admin.ts', line: 5, quote: 'return runShellCmd(req.query.cmd);' })], needsEvidence: [], nonBlocking: [] },
      {
        readFile: makeReader({ 'src/routes/admin.ts': shifted }),
        dismissals: [rec],
        diffText: 'diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,1 +1,2 @@\n+app.use(router);\n',
        now: '2026-10-01T00:00:00.000Z',
      },
    );
    expect(withDiffOut.acceptedBlockers).toHaveLength(1);
    expect(withDiffOut.suppressed).toHaveLength(0);
    expect(withDiffOut.stale_invalidations[0]!.reason).toBe('anonymous_symbol_with_diff');
  });

  test('enforces expires_after_days TTL strictly and fails closed on invalid timestamps', () => {
    const src = 'export function safeEval(x: string) {\n  return eval(x);\n}\n';
    const rec = createDismissalRecord({
      filePath: 'src/eval.ts',
      line: 2,
      readFile: makeReader({ 'src/eval.ts': src }),
      now: '2026-01-01T00:00:00.000Z',
    });
    expect(rec.expires_after_days).toBe(DEFAULT_DISMISSAL_TTL_DAYS);

    const atBoundaryMs = Date.parse('2026-01-01T00:00:00.000Z') + 90 * 86_400_000;
    const atBoundary = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/eval.ts', line: 2, quote: 'return eval(x);' })], needsEvidence: [], nonBlocking: [] },
      { readFile: makeReader({ 'src/eval.ts': src }), dismissals: [rec], now: atBoundaryMs },
    );
    expect(atBoundary.suppressed).toHaveLength(1);

    const pastBoundary = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/eval.ts', line: 2, quote: 'return eval(x);' })], needsEvidence: [], nonBlocking: [] },
      { readFile: makeReader({ 'src/eval.ts': src }), dismissals: [rec], now: atBoundaryMs + 1 },
    );
    expect(pastBoundary.acceptedBlockers).toHaveLength(1);
    expect(pastBoundary.suppressed).toHaveLength(0);
    expect(pastBoundary.stale_invalidations[0]!.reason).toBe('expired');

    expect(parseStrictIso8601Ms('2026-02-30T00:00:00Z')).toBeNull();
    expect(parseStrictIso8601Ms('not-a-date')).toBeNull();
    const badRec = { ...rec, created_at: '2026-02-30T00:00:00Z' } as DismissalRecord;
    const invalidOut = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/eval.ts', line: 2, quote: 'return eval(x);' })], needsEvidence: [], nonBlocking: [] },
      { readFile: makeReader({ 'src/eval.ts': src }), dismissals: [badRec], now: atBoundaryMs },
    );
    expect(invalidOut.acceptedBlockers).toHaveLength(1);
    expect(invalidOut.suppressed).toHaveLength(0);
    expect(invalidOut.stale_invalidations[0]!.reason).toBe('invalid_record');
  });

  test('validates schema aliases, rejects conflicts/traversal, and checks identifier extraction', () => {
    const hash = hashAnchorLineQuote('return fetch(url);')!;
    const okAlias = validateDismissalRecord({
      file_path: './src\\api.ts',
      enclosing_symbol: 'ApiClient.fetchInternal',
      enclosing_symbol_body_sha256: 'a'.repeat(64),
      anchor_quote_sha256: hash,
      dismissed_at: '2026-12-01T00:00:00Z',
    });
    expect(okAlias.ok).toBe(true);
    if (okAlias.ok) {
      expect(okAlias.record.file_path).toBe('src/api.ts');
      expect(okAlias.record.enclosing_symbol_name).toBe('ApiClient.fetchInternal');
      expect(okAlias.record.expires_after_days).toBe(90);
    }

    expect(validateDismissalRecord({
      file_path: '../escape.ts',
      enclosing_symbol_name: 'foo',
      enclosing_symbol_body_sha256: 'a'.repeat(64),
      anchor_line_quote_sha256: hash,
      created_at: '2026-12-01T00:00:00Z',
    }).ok).toBe(false);

    expect(validateDismissalRecord({
      file_path: 'src/a.ts',
      enclosing_symbol_name: 'foo',
      enclosing_symbol: 'bar',
      enclosing_symbol_body_sha256: 'a'.repeat(64),
      anchor_line_quote_sha256: hash,
      created_at: '2026-12-01T00:00:00Z',
    }).ok).toBe(false);

    expect(extractCallerCheckIdentifiers('Service.fetchData')).toEqual(['fetchData']);
    expect(extractCallerCheckIdentifiers('Service.constructor')).toEqual(['Service']);
    expect(extractCallerCheckIdentifiers('Service.__init__')).toEqual(['Service', '__init__']);
    expect(extractCallerCheckIdentifiers('router.get("/x")<anonymous>')).toEqual([]);
    expect(parseUnifiedDiff('--- a/x.ts\t2026-12-11\n+++ b/x.ts\t2026-12-11\n@@ -1,1 +1,2 @@\n+callFn();\n').hasModifications).toBe(true);
  });
});

describe('verifyAndDeduplicateFindings integration and CLI (dismiss + gate)', () => {
  test('verifyAndDeduplicateFindings omits dismissal fields when disabled and filters post-LLM when enabled', () => {
    const src = [
      'export function runTool(name: string) {',
      '  const clean = name.replace(/[^a-z]/g, "");',
      '  return runShellCmd(`tool ${clean}`);',
      '}',
    ].join('\n');
    const candidate = makeCandidate({ path: 'src/tool.ts', line: 3, quote: 'return runShellCmd(`tool ${clean}`);' });

    const baseline = verifyAndDeduplicateFindings([candidate], { readFile: makeReader({ 'src/tool.ts': src }) });
    expect(baseline.acceptedBlockers).toHaveLength(1);
    expect(baseline.suppressed).toBeUndefined();
    expect(baseline.stale_invalidations).toBeUndefined();

    const rec = createDismissalRecord({
      filePath: 'src/tool.ts',
      line: 3,
      readFile: makeReader({ 'src/tool.ts': src }),
      reason: 'name is stripped to lowercase ASCII',
      now: '2026-12-11T10:00:00Z',
    });
    const filtered = verifyAndDeduplicateFindings([candidate], {
      readFile: makeReader({ 'src/tool.ts': src }),
      dismissals: [rec],
      now: '2026-12-11T12:00:00Z',
    });
    expect(filtered.acceptedBlockers).toHaveLength(0);
    expect(filtered.suppressed).toHaveLength(1);
    expect(filtered.suppressed![0]!.dismissal_id).toBe(rec.id);
    expect(filtered.stale_invalidations).toEqual([]);
  });

  test('CLI dismiss stores under GSTACK_STATE_ROOT and gate --dismissals [--diff-base] enforces shifted lines, modified bodies, and caller changes', () => {
    const stateRoot = makeTempDir('gstack-state-root-');
    const { repo, baseSha } = seedGitRepo({
      'src/build/icon-compiler.ts': [
        'export function compileIconSprite(icon: string) {',
        '  const safe = icon.replace(/[^a-z0-9_-]/gi, "");',
        '  return runShellCmd(`svgo ${safe}.svg`);',
        '}',
      ].join('\n'),
      'src/integrations/internal-fetch.ts': [
        'export async function fetchInternal(url: string) {',
        '  return fetch(url);',
        '}',
      ].join('\n'),
      'src/routes/callback-tester.ts': [
        'export async function testCallback() {',
        '  return "ok";',
        '}',
      ].join('\n'),
    });

    const env = { ...process.env, GSTACK_STATE_ROOT: stateRoot };
    const runCli = (args: string[], stdin?: string) =>
      spawnSync('bun', [...bunIsolationArgs(), CLI, ...args], {
        cwd: repo,
        input: stdin,
        encoding: 'utf8',
        timeout: 30_000,
        env,
      });

    const d1 = runCli(['dismiss', '--repo', repo, '--file', 'src/build/icon-compiler.ts', '--line', '3', '--reason', 'allowlisted icon name']);
    expect(d1.status, d1.stderr).toBe(0);
    const d1Json = JSON.parse(d1.stdout);
    expect(d1Json.path).toBe(defaultDismissalStorePath(repo, env));
    expect(d1Json.path.startsWith(path.join(stateRoot, 'review-dismissals'))).toBe(true);
    expect(d1Json.record.enclosing_symbol_name).toBe('compileIconSprite');

    const d2 = runCli(['dismiss', '--repo', repo, '--file', 'src/integrations/internal-fetch.ts', '--line', '2', '--reason', 'internal only']);
    expect(d2.status, d2.stderr).toBe(0);

    const listed = runCli(['dismiss', '--repo', repo, '--list']);
    expect(listed.status, listed.stderr).toBe(0);
    expect(JSON.parse(listed.stdout).records).toHaveLength(2);

    const shiftedCompiler = Array.from({ length: 15 }, (_, i) => `export const PAD_${i} = ${i};`).join('\n') + '\n' +
      fs.readFileSync(path.join(repo, 'src/build/icon-compiler.ts'), 'utf8');
    fs.writeFileSync(path.join(repo, 'src/build/icon-compiler.ts'), shiftedCompiler, 'utf8');
    fs.writeFileSync(
      path.join(repo, 'src/routes/callback-tester.ts'),
      'import { fetchInternal } from "../integrations/internal-fetch";\nexport async function testCallback(url: string) {\n  return fetchInternal(url);\n}\n',
      'utf8',
    );

    const payload = [
      JSON.stringify(makeCandidate({ path: 'src/build/icon-compiler.ts', line: 18, quote: 'return runShellCmd(`svgo ${safe}.svg`);' })),
      JSON.stringify(makeCandidate({ path: 'src/integrations/internal-fetch.ts', line: 2, quote: 'return fetch(url);' })),
    ].join('\n') + '\n';

    const gateJson = runCli(['gate', '--repo', repo, '--dismissals', d1Json.path, '--diff-base', baseSha, '--format', 'json'], payload);
    expect(gateJson.status, gateJson.stderr).toBe(0);
    const parsed = JSON.parse(gateJson.stdout);
    expect(parsed.suppressed).toHaveLength(1);
    expect(parsed.suppressed[0]).toMatchObject({ matched_symbol: 'compileIconSprite', line_shift_delta: 15 });
    expect(parsed.acceptedBlockers).toHaveLength(1);
    expect(parsed.acceptedBlockers[0].path).toBe('src/integrations/internal-fetch.ts');
    expect(parsed.stale_invalidations).toContainEqual(expect.objectContaining({ reason: 'caller_modified' }));

    const gateText = runCli(['gate', '--repo', repo, '--dismissals', d1Json.path, '--diff-base', baseSha, '--format', 'text'], payload);
    expect(gateText.status, gateText.stderr).toBe(0);
    expect(gateText.stdout).toContain('Suppressed: 1');
    expect(gateText.stdout).toContain('Stale invalidations: 1');
    expect(gateText.stdout).toContain('caller_modified');

    const badBase = runCli(['gate', '--repo', repo, '--dismissals', d1Json.path, '--diff-base', 'nonexistent-rev-xyz', '--format', 'json'], payload);
    expect(badBase.status, badBase.stderr).toBe(0);
    const badParsed = JSON.parse(badBase.stdout);
    expect(badParsed.suppressed).toHaveLength(0);
    expect(badParsed.acceptedBlockers).toHaveLength(2);
    expect(badParsed.stale_invalidations.some((i: { reason: string }) => i.reason === 'diff_unavailable')).toBe(true);

    fs.writeFileSync(path.join(repo, 'notes.md'), '# hello\n', 'utf8');
    const badDismiss = runCli(['dismiss', '--repo', repo, '--file', 'notes.md', '--line', '1']);
    expect(badDismiss.status).toBe(1);
    expect(badDismiss.stderr).toContain('unsupported_language');
  });

  test('appendDismissalRecord refuses symlink store and loadDismissalStore flags corrupt JSONL lines fail-closed', () => {
    const dir = makeTempDir('gstack-dismissal-store-');
    const target = path.join(dir, 'target.jsonl');
    const link = path.join(dir, 'link.jsonl');
    fs.symlinkSync(target, link);
    const rec = createDismissalRecord({
      filePath: 'src/a.ts',
      line: 2,
      readFile: makeReader({ 'src/a.ts': 'export function f() {\n  return 1;\n}\n' }),
      now: '2026-12-11T00:00:00Z',
    });
    expect(() => appendDismissalRecord(link, rec)).toThrow(/symlink/);

    const store = path.join(dir, 'corrupt.jsonl');
    fs.writeFileSync(store, '{not valid json\n' + JSON.stringify(rec) + '\n', 'utf8');
    const loaded = loadDismissalStore(store);
    expect(loaded.records).toHaveLength(1);
    expect(loaded.invalid).toHaveLength(1);
    expect(loaded.invalid[0]!.line).toBe(1);
  });

  test('supports tight <=2 line offset only with exact anchor quote hash, CRLF parity, and untracked git caller invalidation', () => {
    const fixedNow = '2026-12-11T12:00:00.000Z';
    const lfSrc = [
      'export function runShell(arg: string) {',
      '  const safe = arg.replace(/[^a-z]/g, "");',
      '  return runShellCmd(`echo ${safe}`);',
      '}',
    ].join('\n');
    const crlfSrc = lfSrc.replace(/\n/g, '\r\n');
    const rec = createDismissalRecord({ filePath: 'src/sh.ts', line: 3, readFile: makeReader({ 'src/sh.ts': lfSrc }), now: fixedNow });

    const tightExact = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/sh.ts', line: 2, quote: 'return runShellCmd(`echo ${safe}`);' })], needsEvidence: [], nonBlocking: [] },
      { readFile: makeReader({ 'src/sh.ts': crlfSrc }), dismissals: [rec], now: fixedNow },
    );
    expect(tightExact.suppressed).toHaveLength(1);

    const tightPartial = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/sh.ts', line: 2, quote: 'runShellCmd' })], needsEvidence: [], nonBlocking: [] },
      { readFile: makeReader({ 'src/sh.ts': crlfSrc }), dismissals: [rec], now: fixedNow },
    );
    expect(tightPartial.suppressed).toHaveLength(0);
    expect(tightPartial.acceptedBlockers).toHaveLength(1);

    const { repo, baseSha } = seedGitRepo({
      'src/net/internal.ts': 'export function fetchInternal(url: string) {\n  return fetch(url);\n}\n',
    });
    const gitRec = createDismissalRecord({ repoRoot: repo, filePath: 'src/net/internal.ts', line: 2, now: fixedNow });
    fs.mkdirSync(path.join(repo, 'src/routes'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src/routes/untracked-caller.ts'), 'import { fetchInternal } from "../net/internal";\nfetchInternal(userUrl);\n', 'utf8');

    const untrackedOut = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/net/internal.ts', line: 2, quote: 'return fetch(url);' })], needsEvidence: [], nonBlocking: [] },
      { repoRoot: repo, dismissals: [gitRec], diffBase: baseSha, now: fixedNow },
    );
    expect(untrackedOut.suppressed).toHaveLength(0);
    expect(untrackedOut.acceptedBlockers).toHaveLength(1);
    expect(untrackedOut.stale_invalidations).toContainEqual(expect.objectContaining({ reason: 'caller_modified' }));
  });
});
describe('Round-1 review hardening regressions', () => {
  test('invalidates when a caller is modified >3 lines away from the call site or via ES/CJS/local aliases', () => {
    const fixedNow = '2026-12-11T12:00:00.000Z';
    const calleeSrc = 'export async function fetchInternal(url: string) {\n  return fetch(url);\n}\n';
    const distantCallerLines = [
      'import { fetchInternal } from "../integrations/internal-fetch";',
      'export async function testCallback(req: { url: string; authed: boolean }) {',
      '  const target = req.url;',
      ...Array.from({ length: 18 }, (_, i) => `  const step${i} = ${i};`),
      '  return fetchInternal(target);',
      '}',
    ];
    const distantCaller = distantCallerLines.join('\n') + '\n';
    const rec = createDismissalRecord({
      filePath: 'src/integrations/internal-fetch.ts',
      line: 2,
      readFile: makeReader({ 'src/integrations/internal-fetch.ts': calleeSrc }),
      now: fixedNow,
    });

    // Guard removed at line 3 while fetchInternal(target) is at line 22 (outside 3-line hunk context)
    const distantDiff = [
      'diff --git a/src/routes/callback.ts b/src/routes/callback.ts',
      '--- a/src/routes/callback.ts',
      '+++ b/src/routes/callback.ts',
      '@@ -1,5 +1,4 @@',
      ' import { fetchInternal } from "../integrations/internal-fetch";',
      ' export async function testCallback(req: { url: string; authed: boolean }) {',
      '-  if (!req.authed) throw new Error("unauthorized");',
      '   const target = req.url;',
      '   const step0 = 0;',
    ].join('\n') + '\n';

    const distantOut = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/integrations/internal-fetch.ts', line: 2, quote: 'return fetch(url);' })], needsEvidence: [], nonBlocking: [] },
      {
        readFile: makeReader({ 'src/integrations/internal-fetch.ts': calleeSrc, 'src/routes/callback.ts': distantCaller }),
        dismissals: [rec],
        diffText: distantDiff,
        now: fixedNow,
      },
    );
    expect(distantOut.suppressed).toHaveLength(0);
    expect(distantOut.acceptedBlockers).toHaveLength(1);
    expect(distantOut.stale_invalidations).toContainEqual(expect.objectContaining({ reason: 'caller_modified' }));

    // Aliased ES import, CJS require destructure, and local const alias
    for (const [label, aliasFile, modLine] of [
      [
        'es-alias',
        'import { fetchInternal as safeFetch } from "../integrations/internal-fetch";\nexport function run(u: string) {\n  return safeFetch(u);\n}\n',
        '+  return safeFetch(u);',
      ],
      [
        'cjs-alias',
        'const { fetchInternal: runFetch } = require("../integrations/internal-fetch");\nfunction run(u) {\n  return runFetch(u);\n}\n',
        '+  return runFetch(u);',
      ],
      [
        'const-alias',
        'import { fetchInternal } from "../integrations/internal-fetch";\nconst localFn = fetchInternal;\nexport function run(u: string) {\n  return localFn(u);\n}\n',
        '+  return localFn(u);',
      ],
    ] as const) {
      const aliasDiff = `diff --git a/src/${label}.ts b/src/${label}.ts\n--- a/src/${label}.ts\n+++ b/src/${label}.ts\n@@ -2,2 +2,2 @@\n-  return null;\n${modLine}\n`;
      const out = applyDismissalMemory(
        { acceptedBlockers: [makeCanonical({ path: 'src/integrations/internal-fetch.ts', line: 2, quote: 'return fetch(url);' })], needsEvidence: [], nonBlocking: [] },
        {
          readFile: makeReader({ 'src/integrations/internal-fetch.ts': calleeSrc, [`src/${label}.ts`]: aliasFile }),
          dismissals: [rec],
          diffText: aliasDiff,
          now: fixedNow,
        },
      );
      expect(out.suppressed, label).toHaveLength(0);
      expect(out.stale_invalidations, label).toContainEqual(expect.objectContaining({ reason: 'caller_modified' }));
    }

    // Negative control: TS parameter named fetchInternal: string must not treat "string" as an alias
    const paramFile = 'export function helper(fetchInternal: string) {\n  const label: string = "ok";\n  return label;\n}\n';
    const paramDiff = 'diff --git a/src/unrelated.ts b/src/unrelated.ts\n--- a/src/unrelated.ts\n+++ b/src/unrelated.ts\n@@ -1,3 +1,3 @@\n export function helper(x: string) {\n-  const label: string = "a";\n+  const label: string = "b";\n';
    const negOut = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/integrations/internal-fetch.ts', line: 2, quote: 'return fetch(url);' })], needsEvidence: [], nonBlocking: [] },
      {
        readFile: makeReader({ 'src/integrations/internal-fetch.ts': calleeSrc, 'src/unrelated.ts': paramFile.replace('fetchInternal', 'x') }),
        dismissals: [rec],
        diffText: paramDiff,
        now: fixedNow,
      },
    );
    expect(negOut.suppressed).toHaveLength(1);
  });

  test('widens git diff back to created_at_commit to catch caller changes merged to base since dismissal, and fails closed on unknown commit', () => {
    const fixedNow = '2026-12-11T12:00:00.000Z';
    const { repo } = seedGitRepo({
      'src/net/internal.ts': 'export async function fetchInternal(url: string) {\n  return fetch(url);\n}\n',
      'src/routes/caller.ts': 'export async function runCaller() {\n  return "safe";\n}\n',
      'src/unrelated.ts': 'export const VERSION = 1;\n',
    });
    const rec = createDismissalRecord({ repoRoot: repo, filePath: 'src/net/internal.ts', line: 2, now: fixedNow });
    expect(rec.created_at_commit).toMatch(/^[0-9a-f]{40}$/);

    // Commit B merges a caller modification onto base
    fs.writeFileSync(
      path.join(repo, 'src/routes/caller.ts'),
      'import { fetchInternal } from "../net/internal";\nexport async function runCaller(u: string) {\n  return fetchInternal(u);\n}\n',
      'utf8',
    );
    const gitExec = (args: string[]) =>
      spawnSync('git', args, {
        cwd: repo,
        encoding: 'utf8',
        timeout: 15_000,
        env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com' },
      });
    expect(gitExec(['add', 'src/routes/caller.ts']).status).toBe(0);
    expect(gitExec(['commit', '-m', 'merge caller edit']).status).toBe(0);
    const mergedBaseSha = gitExec(['rev-parse', 'HEAD']).stdout.trim();

    // Subsequent PR touches only unrelated.ts (git diff mergedBaseSha has zero caller edits!)
    fs.writeFileSync(path.join(repo, 'src/unrelated.ts'), 'export const VERSION = 2;\n', 'utf8');

    const widened = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/net/internal.ts', line: 2, quote: 'return fetch(url);' })], needsEvidence: [], nonBlocking: [] },
      { repoRoot: repo, dismissals: [rec], diffBase: mergedBaseSha, now: fixedNow },
    );
    expect(widened.suppressed).toHaveLength(0);
    expect(widened.acceptedBlockers).toHaveLength(1);
    expect(widened.stale_invalidations).toContainEqual(expect.objectContaining({ reason: 'caller_modified' }));

    const missingCommitRec: DismissalRecord = { ...rec, created_at_commit: 'f'.repeat(40) };
    const missingCommitOut = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/net/internal.ts', line: 2, quote: 'return fetch(url);' })], needsEvidence: [], nonBlocking: [] },
      { repoRoot: repo, dismissals: [missingCommitRec], diffBase: mergedBaseSha, now: fixedNow },
    );
    expect(missingCommitOut.suppressed).toHaveLength(0);
    expect(missingCommitOut.stale_invalidations).toContainEqual(expect.objectContaining({ reason: 'diff_unavailable' }));
  });

  test('never suppresses a multi-anchor merged finding unless every distinct anchor is dismissed, and refuses duplicate-line relocation', () => {
    const fixedNow = '2026-12-11T12:00:00.000Z';
    const srcA = 'export function sinkA(x: string) {\n  return runShellCmd(x);\n}\n';
    const srcB = 'export function sinkB(x: string) {\n  return runShellCmd(x);\n}\n';
    const files = { 'src/a.ts': srcA, 'src/b.ts': srcB };
    const recA = createDismissalRecord({ filePath: 'src/a.ts', line: 2, readFile: makeReader(files), now: fixedNow });
    const recB = createDismissalRecord({ filePath: 'src/b.ts', line: 2, readFile: makeReader(files), now: fixedNow });

    const mergedFinding = makeCanonical({
      path: 'src/a.ts',
      line: 2,
      quote: 'return runShellCmd(x);',
      anchors: [{ path: 'src/a.ts', line: 2, role: 'primary' }, { path: 'src/b.ts', line: 2, role: 'secondary' }],
    });
    const partial = applyDismissalMemory(
      { acceptedBlockers: [mergedFinding], needsEvidence: [], nonBlocking: [] },
      { readFile: makeReader(files), dismissals: [recA], now: fixedNow },
    );
    expect(partial.suppressed).toHaveLength(0);
    expect(partial.acceptedBlockers).toHaveLength(1);
    expect(partial.stale_invalidations[0]!.detail).toContain('src/b.ts:2');

    const both = applyDismissalMemory(
      { acceptedBlockers: [mergedFinding], needsEvidence: [], nonBlocking: [] },
      { readFile: makeReader(files), dismissals: [recA, recB], now: fixedNow },
    );
    expect(both.suppressed).toHaveLength(1);
    expect(both.acceptedBlockers).toHaveLength(0);

    // End-to-end verifyAndDeduplicateFindings order independence when two candidates share a rootCauseKey
    const candA = makeCandidate({ path: 'src/a.ts', line: 2, quote: 'return runShellCmd(x);', rootCauseKey: 'shared-shell-sink' });
    const candB = makeCandidate({ path: 'src/b.ts', line: 2, quote: 'return runShellCmd(x);', rootCauseKey: 'shared-shell-sink' });
    for (const pair of [[candA, candB], [candB, candA]]) {
      const e2e = verifyAndDeduplicateFindings(pair, { readFile: makeReader(files), dismissals: [recA], now: fixedNow });
      expect(e2e.mergedDuplicates).toHaveLength(1);
      expect(e2e.acceptedBlockers).toHaveLength(1);
      expect(e2e.suppressed).toHaveLength(0);
    }

    // Duplicate anchor line within <=2 lines inside the same unchanged symbol
    const dupSrc = [
      'export async function handle(cond: boolean) {',
      '  if (cond) {',
      '    await flush();',
      '  } else {',
      '    await flush();',
      '  }',
      '}',
    ].join('\n');
    const recLine3 = createDismissalRecord({ filePath: 'src/dup.ts', line: 3, readFile: makeReader({ 'src/dup.ts': dupSrc }), now: fixedNow });
    const dupOut = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/dup.ts', line: 5, quote: 'await flush();' })], needsEvidence: [], nonBlocking: [] },
      { readFile: makeReader({ 'src/dup.ts': dupSrc }), dismissals: [recLine3], now: fixedNow },
    );
    expect(dupOut.suppressed).toHaveLength(0);
    expect(dupOut.acceptedBlockers).toHaveLength(1);
    expect(dupOut.stale_invalidations[0]!.reason).toBe('anchor_quote_changed');
  });

  test('parseUnifiedDiff preserves hunk file across in-hunk --- / +++ lines, lazy diff skips git on unmatched files, and append handles missing trailing newline', () => {
    const fixedNow = '2026-12-11T12:00:00.000Z';
    const sqlDiff = [
      'diff --git a/db/query.sql b/db/query.sql',
      '--- a/db/query.sql',
      '+++ b/db/query.sql',
      '@@ -1,2 +1,2 @@',
      '--- old SQL comment',
      '+SELECT computeTotal(1);',
    ].join('\n') + '\n';
    const parsed = parseUnifiedDiff(sqlDiff);
    expect(parsed.hasModifications).toBe(true);
    expect(parsed.lines.some((l) => l.filePath === 'db/query.sql' && l.kind === '+' && l.text.includes('computeTotal'))).toBe(true);

    const src = 'export function computeTotal(x: number) {\n  return x * 2;\n}\n';
    const rec = createDismissalRecord({ filePath: 'src/math.ts', line: 2, readFile: makeReader({ 'src/math.ts': src }), now: fixedNow });
    const sqlCaller = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/math.ts', line: 2, quote: 'return x * 2;' })], needsEvidence: [], nonBlocking: [] },
      { readFile: makeReader({ 'src/math.ts': src }), dismissals: [rec], diffText: sqlDiff, now: fixedNow },
    );
    expect(sqlCaller.suppressed).toHaveLength(0);
    expect(sqlCaller.stale_invalidations).toContainEqual(expect.objectContaining({ reason: 'caller_modified' }));

    // Lazy diff: bad diffBase never runs if no finding matches a dismissed file
    const unmatched = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/other.ts', line: 2, quote: 'return 1;' })], needsEvidence: [], nonBlocking: [] },
      { readFile: makeReader({ 'src/other.ts': src }), dismissals: [rec], diffBase: 'definitely-not-a-rev', now: fixedNow },
    );
    expect(unmatched.acceptedBlockers).toHaveLength(1);
    expect(unmatched.stale_invalidations).toEqual([]);

    // appendDismissalRecord inserts leading newline if existing file lacked trailing newline
    const dir = makeTempDir('gstack-dismissal-newline-');
    const store = path.join(dir, 'store.jsonl');
    fs.writeFileSync(store, JSON.stringify(rec), 'utf8'); // intentionally no trailing \n
    const rec2 = createDismissalRecord({ filePath: 'src/math.ts', line: 2, readFile: makeReader({ 'src/math.ts': src }), now: '2026-12-11T13:00:00.000Z' });
    appendDismissalRecord(store, rec2);
    const loaded = loadDismissalStore(store);
    expect(loaded.invalid).toEqual([]);
    expect(loaded.records).toHaveLength(2);
  });

  test('rejects future-dated created_at and >365-day TTL, sanitizes CLI text output, and emits --diff-base advisory', () => {
    const src = 'export function safeEval(x: string) {\n  return eval(x);\n}\n';
    const futureRec = createDismissalRecord({
      filePath: 'src/eval.ts',
      line: 2,
      readFile: makeReader({ 'src/eval.ts': src }),
      now: '2027-01-01T00:00:00.000Z',
    });
    const futureOut = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/eval.ts', line: 2, quote: 'return eval(x);' })], needsEvidence: [], nonBlocking: [] },
      { readFile: makeReader({ 'src/eval.ts': src }), dismissals: [futureRec], now: '2026-12-11T00:00:00.000Z' },
    );
    expect(futureOut.suppressed).toHaveLength(0);
    expect(futureOut.stale_invalidations[0]!.reason).toBe('expired');

    expect(() => createDismissalRecord({
      filePath: 'src/eval.ts',
      line: 2,
      readFile: makeReader({ 'src/eval.ts': src }),
      expiresAfterDays: 366,
      now: '2026-12-11T00:00:00.000Z',
    })).toThrow(/365/);

    const { repo } = seedGitRepo({ 'src/eval.ts': src });
    const stateRoot = makeTempDir('gstack-sanitize-state-');
    const env = { ...process.env, GSTACK_STATE_ROOT: stateRoot };
    const runCli = (args: string[], stdin?: string) =>
      spawnSync('bun', [...bunIsolationArgs(), CLI, ...args], { cwd: repo, input: stdin, encoding: 'utf8', timeout: 30_000, env });

    const overTtl = runCli(['dismiss', '--repo', repo, '--file', 'src/eval.ts', '--line', '2', '--expires-after-days', '400']);
    expect(overTtl.status).toBe(2);

    const dism = runCli(['dismiss', '--repo', repo, '--file', 'src/eval.ts', '--line', '2', '--reason', 'ok\x1b[31mRED\x1b[0m\nFAKE_LINE']);
    expect(dism.status, dism.stderr).toBe(0);
    const storePath = JSON.parse(dism.stdout).path;
    const payload = JSON.stringify(makeCandidate({ path: 'src/eval.ts', line: 2, quote: 'return eval(x);' })) + '\n';
    const gateNoBase = runCli(['gate', '--repo', repo, '--dismissals', storePath, '--format', 'text'], payload);
    expect(gateNoBase.status, gateNoBase.stderr).toBe(0);
    expect(gateNoBase.stderr).toContain('--diff-base');
    expect(gateNoBase.stdout).toContain('Suppressed: 1');
    expect(gateNoBase.stdout).not.toContain('\x1b');
    expect(gateNoBase.stdout).not.toContain('\nFAKE_LINE');
    expect(gateNoBase.stdout).toContain('okRED FAKE_LINE');
  });
});
describe('Round-2 review hardening regressions', () => {
  test('suppresses findings inside branch-added functions under --diff-base, catches reverted caller validation, and omits created_at_commit on dirty tree', () => {
    const fixedNow = '2026-12-11T12:00:00.000Z';
    const { repo, baseSha, git } = seedGitRepo({
      'src/existing.ts': 'export const X = 1;\n',
      'src/caller.ts': 'export function callSite(v: string) {\n  return v;\n}\n',
    });

    // Branch adds a brand-new function + a validated caller
    fs.writeFileSync(path.join(repo, 'src/added.ts'), 'export function addedHelper(n: number) {\n  return eval(String(n));\n}\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'src/caller.ts'),
      'import { addedHelper } from "./added";\nexport function callSite(v: string) {\n  if (!/^\d+$/.test(v)) throw new Error("bad");\n  return addedHelper(Number(v));\n}\n',
      'utf8',
    );
    // Dirty working tree must NOT pin a misleading created_at_commit
    const dirtyRec = createDismissalRecord({ repoRoot: repo, filePath: 'src/added.ts', line: 2, now: fixedNow });
    expect(dirtyRec.created_at_commit).toBeUndefined();

    // Commit clean branch state, then dismiss
    git(['add', 'src/added.ts', 'src/caller.ts']);
    git(['commit', '-m', 'add helper with caller guard']);
    const cleanRec = createDismissalRecord({ repoRoot: repo, filePath: 'src/added.ts', line: 2, now: fixedNow });
    expect(cleanRec.created_at_commit).toMatch(/^[0-9a-f]{40}$/);

    // At the dismissed commit (and even for a record without created_at_commit on a newly added function), --diff-base suppresses!
    const okClean = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/added.ts', line: 2, quote: 'return eval(String(n));' })], needsEvidence: [], nonBlocking: [] },
      { repoRoot: repo, dismissals: [cleanRec], diffBase: baseSha, now: fixedNow },
    );
    expect(okClean.suppressed).toHaveLength(1);

    // Legacy record without created_at_commit on branch-added function (with no caller edits): own declaration + line must NOT self-trigger caller_modified
    const { repo: repo2, baseSha: base2, git: git2 } = seedGitRepo({ 'src/init.ts': 'export const A = 1;\n' });
    fs.writeFileSync(path.join(repo2, 'src/newfn.ts'), 'export function brandNew(n: number) {\n  return eval(String(n));\n}\n', 'utf8');
    git2(['add', 'src/newfn.ts']);
    git2(['commit', '-m', 'add brandNew']);
    const legacyRec: DismissalRecord = { ...createDismissalRecord({ repoRoot: repo2, filePath: 'src/newfn.ts', line: 2, now: fixedNow }), created_at_commit: undefined };
    const brandNewOut = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/newfn.ts', line: 2, quote: 'return eval(String(n));' })], needsEvidence: [], nonBlocking: [] },
      { repoRoot: repo2, dismissals: [legacyRec], diffBase: base2, now: fixedNow },
    );
    expect(brandNewOut.suppressed).toHaveLength(1);
    expect(brandNewOut.stale_invalidations).toEqual([]);

    // Reverting the caller validation back to baseSha MUST still be caught via created_at_commit!
    fs.writeFileSync(
      path.join(repo, 'src/caller.ts'),
      'import { addedHelper } from "./added";\nexport function callSite(v: string) {\n  return addedHelper(Number(v));\n}\n',
      'utf8',
    );
    const revertedOut = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/added.ts', line: 2, quote: 'return eval(String(n));' })], needsEvidence: [], nonBlocking: [] },
      { repoRoot: repo, dismissals: [cleanRec], diffBase: baseSha, now: fixedNow },
    );
    expect(revertedOut.suppressed).toHaveLength(0);
    expect(revertedOut.stale_invalidations).toContainEqual(expect.objectContaining({ reason: 'caller_modified' }));
  });

  test('handles diff.mnemonicPrefix, same-file top-level callers, default-export aliases, unparsed callers, rename-only diffs, and distinct monorepo subdir stores', () => {
    const fixedNow = '2026-12-11T12:00:00.000Z';

    // 1. diff.mnemonicPrefix=true + monorepo subdir store isolation
    const { repo, baseSha, git } = seedGitRepo({
      'src/money/to-cents.ts': 'export default function toCents(n: number) {\n  return eval(String(n));\n}\n',
      'src/routes/pay.ts': [
        'import convert from "../money/to-cents";',
        'export function charge(input: string) {',
        '  const v = Number(input);',
        '  const a = 1; const b = 2; const c = 3; const d = 4;',
        '  return convert(v + a + b + c + d);',
        '}',
      ].join('\n') + '\n',
      'browse/src/a.ts': 'export const A = 1;\n',
      'design/src/a.ts': 'export const B = 2;\n',
    });
    git(['config', 'diff.mnemonicPrefix', 'true']);

    const stateRoot = makeTempDir('gstack-monorepo-state-');
    const storeBrowse = defaultDismissalStorePath(path.join(repo, 'browse/src'), { GSTACK_STATE_ROOT: stateRoot });
    const storeDesign = defaultDismissalStorePath(path.join(repo, 'design/src'), { GSTACK_STATE_ROOT: stateRoot });
    expect(storeBrowse).not.toBe(storeDesign);

    const rec = createDismissalRecord({ repoRoot: repo, filePath: 'src/money/to-cents.ts', line: 2, now: fixedNow });
    // Edit pay.ts >3 lines away from default-imported convert(...) under diff.mnemonicPrefix=true
    fs.writeFileSync(
      path.join(repo, 'src/routes/pay.ts'),
      [
        'import convert from "../money/to-cents";',
        'export function charge(input: string) {',
        '  const v = input as unknown as number;',
        '  const a = 1; const b = 2; const c = 3; const d = 4;',
        '  return convert(v + a + b + c + d);',
        '}',
      ].join('\n') + '\n',
      'utf8',
    );
    const mnemonicAndDefault = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/money/to-cents.ts', line: 2, quote: 'return eval(String(n));' })], needsEvidence: [], nonBlocking: [] },
      { repoRoot: repo, dismissals: [rec], diffBase: baseSha, now: fixedNow },
    );
    expect(mnemonicAndDefault.suppressed).toHaveLength(0);
    expect(mnemonicAndDefault.stale_invalidations).toContainEqual(expect.objectContaining({ reason: 'caller_modified' }));

    // 2. Same-file top-level caller edit >3 lines above top-level call
    const sameFileSrc = [
      'export function foo(s: string) {',
      '  return eval(s);',
      '}',
      'const src = process.argv[2] ?? "";',
      'const p1 = 1;',
      'const p2 = 2;',
      'const p3 = 3;',
      'const p4 = 4;',
      'export const result = foo(src + p1 + p2 + p3 + p4);',
    ].join('\n') + '\n';
    const sameFileRec = createDismissalRecord({ filePath: 'src/same.ts', line: 2, readFile: makeReader({ 'src/same.ts': sameFileSrc }), now: fixedNow });
    const sameFileDiff = 'diff --git a/src/same.ts b/src/same.ts\n--- a/src/same.ts\n+++ b/src/same.ts\n@@ -4,1 +4,1 @@\n-const src = "1+1";\n+const src = process.argv[2] ?? "";\n';
    const sameFileOut = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/same.ts', line: 2, quote: 'return eval(s);' })], needsEvidence: [], nonBlocking: [] },
      { readFile: makeReader({ 'src/same.ts': sameFileSrc }), dismissals: [sameFileRec], diffText: sameFileDiff, now: fixedNow },
    );
    expect(sameFileOut.suppressed).toHaveLength(0);
    expect(sameFileOut.stale_invalidations).toContainEqual(expect.objectContaining({ reason: 'caller_modified' }));

    // 3. Unparsed/unsupported modified caller (.vue) fails closed when file references callee outside diff context
    const vueSrc = '<script setup>\nconst amt = userAmt;\nconst p1 = 1;\nconst p2 = 2;\nconst p3 = 3;\nconst p4 = 4;\nconst out = foo(amt + p1 + p2 + p3 + p4);\n</script>\n';
    const vueDiff = 'diff --git a/src/Widget.vue b/src/Widget.vue\n--- a/src/Widget.vue\n+++ b/src/Widget.vue\n@@ -2,1 +2,1 @@\n-const amt = 1;\n+const amt = userAmt;\n';
    const vueOut = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/same.ts', line: 2, quote: 'return eval(s);' })], needsEvidence: [], nonBlocking: [] },
      { readFile: makeReader({ 'src/same.ts': sameFileSrc, 'src/Widget.vue': vueSrc }), dismissals: [sameFileRec], diffText: vueDiff, now: fixedNow },
    );
    expect(vueOut.suppressed).toHaveLength(0);
    expect(vueOut.stale_invalidations).toContainEqual(expect.objectContaining({ reason: 'caller_modified' }));

    // 4. Rename-only diff sets hasModifications = true so anonymous symbols fail closed
    const renameDiff = 'diff --git a/src/old.ts b/src/new.ts\nsimilarity index 100%\nrename from src/old.ts\nrename to src/new.ts\n';
    expect(parseUnifiedDiff(renameDiff).hasModifications).toBe(true);
    const anonSrc = 'router.get("/admin", (req, res) => {\n  return runShellCmd(req.query.cmd);\n});\n';
    const anonRec = createDismissalRecord({ filePath: 'src/admin.ts', line: 2, readFile: makeReader({ 'src/admin.ts': anonSrc }), now: fixedNow });
    const anonRenameOut = applyDismissalMemory(
      { acceptedBlockers: [makeCanonical({ path: 'src/admin.ts', line: 2, quote: 'return runShellCmd(req.query.cmd);' })], needsEvidence: [], nonBlocking: [] },
      { readFile: makeReader({ 'src/admin.ts': anonSrc }), dismissals: [anonRec], diffText: renameDiff, now: fixedNow },
    );
    expect(anonRenameOut.suppressed).toHaveLength(0);
    expect(anonRenameOut.stale_invalidations[0]!.reason).toBe('anonymous_symbol_with_diff');
  });
});


