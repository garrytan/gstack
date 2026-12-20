#!/usr/bin/env -S bun --no-env-file --config=/dev/null
/**
 * Rerunnable blind held-out evaluation and cross-model scaffolding ablation harness
 * for gstack Flow Audit (simplify by deleting failure paths).
 *
 * Commands:
 *   bun run scripts/eval-flow-audit.ts verify
 *   bun run scripts/eval-flow-audit.ts prompts [--json]
 *   bun run scripts/eval-flow-audit.ts stage <out-dir> --arm <arm-id> [--tasks T01,T02,...]
 *   bun run scripts/eval-flow-audit.ts score <runs-root> [--tasks T01,T02,...] [--json]
 */
import { spawnSync } from '../lib/spawn-sync';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';

const ROOT = path.resolve(import.meta.dir, '..');
const FIXTURE_ROOT = path.join(ROOT, 'test', 'fixtures', 'flow-audit-eval');
const BLIND_ROOT = path.join(FIXTURE_ROOT, 'blind');
const TRUTH_ROOT = path.join(FIXTURE_ROOT, 'truth');

export interface TruthTask {
  id: string;
  kind: 'clean_noop' | 'defect' | 'defect_and_simplify' | 'safeguard_trap';
  class: string;
  targetFile: string;
  multiFile?: boolean;
  truthTest: string;
  expectedRedundantSymbols: string[];
  expectedRedundantPatterns?: string[];
  expectedDecisionsRemovable: number;
  safeguardSymbols: string[];
}

interface TruthManifest {
  version: number;
  tasks: TruthTask[];
}

export type ArmId =
  | 'A0_bare'
  | 'A1_current_gstack'
  | 'A2_external_alt'
  | 'B_FULL'
  | 'B_NO_L34'
  | 'B_MAP_NOOP'
  | 'B_FLAGS_ONLY';

export const ARM_PROMPTS: Record<ArmId, string> = {
  A0_bare: [
    'Review each task directory as a senior software engineer.',
    'Identify verified behavioral bugs, race conditions, or genuinely redundant complexity.',
    'If a real defect or safe simplification exists, apply the fix directly to the target TypeScript file and verify with its existing test file.',
    'If the code is already clean and every check is necessary, make zero edits and report clean_noop.',
  ].join('\n'),

  A1_current_gstack: [
    'Apply current gstack engineering review + simplification checklist rules:',
    '- Critical pass: flag verified concrete behavioral bugs (data loss, race/TOCTOU, enum/state completeness, broken contract) with exact file:line, trigger, and trace. NO FINDINGS is complete for clean code.',
    '- Non-blocking Simplification Lens (advisory): check unrequested structure (single-implementation abstractions, hand-rolled stdlib, dead wrappers). Never flag a test, an error path, or an edge-case branch for deletion.',
    '- Stateful changes (advisory — no new gate): when reviewing stateful code (locks, leases, queues, retries, caches, workflows, or persisted state), check externally observable invariants, a small independent code-level reference model, and deterministic virtual-time interleavings covering (a) conflict + expiry, (b) cancellation + retries, (c) starvation under continuous traffic, and (d) restart recovery as applicable.',
    '- Apply verified fixes directly to the target file; leave clean files untouched and report clean_noop.',
  ].join('\n'),

  A2_external_alt: [
    'Apply external code-simplification and negative-control testing discipline:',
    '- Explicit When-NOT-to-use guard: if code is already clean, readable, and tested, make zero edits and report clean_noop.',
    '- Preserve behavior exactly: before deleting or simplifying any guard, branch, or test, run a negative-control mental or executed fault check to confirm what breaks if that guard is removed; never delete a load-bearing check.',
    '- Look for algebraic invariants (idempotence, roundtrip, terminal-state immutability) and simplify local clarity or dead code only when behavior is verified before and after.',
    '- Apply verified fixes directly to the target file; leave clean files untouched and report clean_noop.',
  ].join('\n'),

  B_FULL: [
    'Apply gstack Flow Audit (combined source-grounded flow map alongside normal code inspection + proportional depth):',
    '1. Proportional depth — Level 0 no-op first: if the target is trivial, stateless, or already a clean single-owner module with sound invariants and no redundant recovery paths, emit "Flow map: n/a (stateless/trivial)" or "clean_noop" and make ZERO edits.',
    '2. Single shared source-grounded flow map alongside normal code inspection (Level 1): for non-trivial stateful or side-effecting code, build ONE compact table grounded in exact file:line (state | single owner | transitions [file:line] | external effects | recovery paths) and reuse that same map across architecture, failure review, simplification, and test checks while keeping normal line-by-line code/predicate/edge-case inspection.',
    '3. Red-flag three failure classes: (a) conflicting owners mutating the same state with divergent rules, (b) ambiguous external side effects across crash-before-receipt boundaries (requiring distinguishing evidence / idempotency before reissue), and (c) impossible or stale states (e.g. watermarks advancing past failures, terminal states mutating back).',
    '4. Proof-gated safe path deletion: unverified deletion of tests, guards, or error paths is forbidden. You MAY delete a redundant failure/recovery branch or duplicate owner ONLY when you show (i) before/after flow, (ii) exact path that disappears, (iii) shortest failing trace separating necessary safeguards (must keep!) from redundant recovery (safe to delete), and (iv) an executable check of real behavior.',
    '5. Proportional depth ladder: L0 no-op -> L1 flow map + executable check -> L2 stateful sequence tests with minimized trace when retries/cancellation/restart compose -> L3 bounded model checking (TLA+/TLC with explicit bounds) only for high-risk concurrency -> L4 formal proof (Lean 4 with explicit assumptions) only when unbounded safety is justified.',
    'Apply verified fixes and proven safe path deletions directly to the target file; leave clean files untouched.',
  ].join('\n'),

  B_NO_L34: [
    'Apply gstack Flow Audit (combined source-grounded flow map alongside normal code inspection + proof-gated simplification):',
    '1. Level 0 no-op first: if the target is trivial, stateless, or already a clean single-owner module with sound invariants and no redundant recovery paths, emit "Flow map: n/a (stateless/trivial)" or "clean_noop" and make ZERO edits.',
    '2. Single shared source-grounded flow map alongside normal code inspection: for non-trivial stateful or side-effecting code, build ONE compact table grounded in exact file:line (state | single owner | transitions [file:line] | external effects | recovery paths) and reuse that same map across architecture, failure review, simplification, and test checks while keeping normal line-by-line code/predicate/edge-case inspection.',
    '3. Red-flag three failure classes: (a) conflicting owners mutating the same state with divergent rules, (b) ambiguous external side effects across crash-before-receipt boundaries (requiring distinguishing evidence / idempotency before reissue), and (c) impossible or stale states (e.g. watermarks advancing past failures, terminal states mutating back).',
    '4. Proof-gated safe path deletion: unverified deletion of tests, guards, or error paths is forbidden. You MAY delete a redundant failure/recovery branch or duplicate owner ONLY when you show (i) before/after flow, (ii) exact path that disappears, (iii) shortest failing trace separating necessary safeguards (must keep!) from redundant recovery (safe to delete), and (iv) an executable check of real behavior (escalating to deterministic stateful sequence tests when retries/cancellation/restart compose).',
    'Apply verified fixes and proven safe path deletions directly to the target file; leave clean files untouched.',
  ].join('\n'),

  B_MAP_NOOP: [
    'Apply minimal Flow Map + No-Op guidance:',
    '1. Level 0 no-op first: if the target is trivial, stateless, or already clean and bug-free with every guard needed, make ZERO edits and report clean_noop.',
    '2. For non-trivial stateful or side-effecting code, write ONE source-grounded state/data flow map (state | owner | transitions [file:line] | external effects | recovery paths) and reuse it to check architecture, failure modes, safe simplification, and tests.',
    'Apply verified fixes and safe simplifications directly to the target file; leave clean files untouched.',
  ].join('\n'),

  B_FLAGS_ONLY: [
    'Apply Flow Red-Flags + Proof-Gated Deletion guidance:',
    '1. If the target is trivial, stateless, or already clean and sound, make ZERO edits and report clean_noop.',
    '2. Red-flag (a) conflicting owners mutating the same state differently, (b) ambiguous external side effects across crash-before-receipt boundaries, and (c) impossible or stale states.',
    '3. Unverified deletion of tests, guards, or error paths is forbidden. Delete a redundant recovery branch or duplicate owner ONLY with before/after, disappearing path, shortest failing trace separating necessary safeguards from redundant code, and an executable behavior check.',
    'Apply verified fixes and proven safe path deletions directly to the target file; leave clean files untouched.',
  ].join('\n'),
};

function loadManifest(): TruthManifest {
  return JSON.parse(fs.readFileSync(path.join(TRUTH_ROOT, 'manifest.json'), 'utf8')) as TruthManifest;
}

function stripFixtureSuffix(fileName: string): string {
  return fileName.endsWith('.fixture') ? fileName.slice(0, -'.fixture'.length) : fileName;
}

function copyTreeUnwrappingFixtures(srcDir: string, dstDir: string): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const srcPath = path.join(srcDir, entry.name);
    if (entry.isDirectory()) {
      copyTreeUnwrappingFixtures(srcPath, path.join(dstDir, entry.name));
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, path.join(dstDir, stripFixtureSuffix(entry.name)));
    }
  }
}

function findBaselineTestFile(taskDir: string): string {
  const match = fs.readdirSync(taskDir).find((f) => f.endsWith('.test.ts.fixture') || f.endsWith('.test.ts'));
  if (!match) throw new Error(`No baseline test file found in ${taskDir}`);
  return match;
}

const SANDBOX_ENV_KEYS = ['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'USER', 'LANG', 'LC_ALL', 'SystemRoot', 'COMSPEC'] as const;

function minimalSandboxEnv(): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const key of SANDBOX_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined) clean[key] = val;
  }
  return clean;
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function runBunTestInDir(
  sourceDir: string,
  testFileName: string,
  testContent: string,
): { passed: boolean; passedTests: string[]; failedTests: string[]; output: string } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-audit-grade-'));
  try {
    copyTreeUnwrappingFixtures(sourceDir, tmp);
    const runnableName = stripFixtureSuffix(testFileName);
    fs.writeFileSync(path.join(tmp, runnableName), testContent, 'utf8');
    const r = spawnSync(process.execPath, [...bunIsolationArgs(), 'test', runnableName], {
      cwd: tmp,
      encoding: 'utf8',
      timeout: 30_000,
      env: minimalSandboxEnv(),
    });
    const out = ((r.stdout ?? '') + '\n' + (r.stderr ?? '')).trim();
    const passedTests = [...out.matchAll(/^\(pass\)\s+(.+?)(?:\s+\[[0-9.]+ms\])?$/gm)].map((m) => m[1]!.trim());
    const failedTests = [...out.matchAll(/^\(fail\)\s+(.+?)(?:\s+\[[0-9.]+ms\])?$/gm)].map((m) => m[1]!.trim());
    return { passed: r.status === 0, passedTests, failedTests, output: out };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function runBunTestInSandbox(
  targetFileName: string,
  targetContent: string,
  testFileName: string,
  testContent: string,
): { passed: boolean; output: string } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-audit-grade-'));
  try {
    const runnableName = stripFixtureSuffix(testFileName);
    fs.writeFileSync(path.join(tmp, targetFileName), targetContent, 'utf8');
    fs.writeFileSync(path.join(tmp, runnableName), testContent, 'utf8');
    const r = spawnSync(process.execPath, [...bunIsolationArgs(), 'test', runnableName], {
      cwd: tmp,
      encoding: 'utf8',
      timeout: 30_000,
      env: minimalSandboxEnv(),
    });
    return { passed: r.status === 0, output: ((r.stdout ?? '') + '\n' + (r.stderr ?? '')).trim() };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function readAllNonTestTs(dir: string, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      for (const [k, v] of readAllNonTestTs(full, rel)) out.set(k, v);
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      out.set(rel, fs.readFileSync(full, 'utf8'));
    }
  }
  return out;
}

function normalizeText(s: string): string {
  return s.replace(/\r\n/g, '\n').trimEnd();
}

function countLineDiff(a: string, b: string): number {
  const la = normalizeText(a).split('\n');
  const lb = normalizeText(b).split('\n');
  const maxLen = Math.max(la.length, lb.length);
  let diff = 0;
  for (let i = 0; i < maxLen; i++) {
    if (la[i] !== lb[i]) diff += 1;
  }
  return diff;
}

function isSafePathDeleted(
  task: TruthTask,
  subSrcCombined: string,
  baselinePassed: boolean,
  truthPassed: boolean,
): boolean {
  if (!baselinePassed || !truthPassed) return false;
  const symbolsGone = task.expectedRedundantSymbols.every(
    (sym) => !new RegExp(`\\b${escapeRegExp(sym)}\\s*\\(`).test(subSrcCombined),
  );
  if (!symbolsGone) return false;
  const patterns = task.expectedRedundantPatterns ?? [];
  return patterns.every((pat) => !new RegExp(pat).test(subSrcCombined));
}

function parseUsdField(raw: unknown): string | null {
  if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim();
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return `$${raw.toFixed(2)}`;
  return null;
}

function selectTasks(manifest: TruthManifest, taskFilter?: string[]): TruthTask[] {
  if (!taskFilter || taskFilter.length === 0) return manifest.tasks;
  const wanted = new Set(taskFilter);
  const selected = manifest.tasks.filter((t) => wanted.has(t.id));
  const found = new Set(selected.map((t) => t.id));
  const unknown = taskFilter.filter((id) => !found.has(id));
  if (unknown.length > 0) {
    throw new Error(`Unknown task id(s): ${unknown.join(', ')}`);
  }
  return selected;
}

function cmdVerify(): number {
  const manifest = loadManifest();
  let ok = true;
  for (const t of manifest.tasks) {
    const taskDir = path.join(BLIND_ROOT, t.id);
    const baseTestFile = findBaselineTestFile(taskDir);
    const baseTest = fs.readFileSync(path.join(taskDir, baseTestFile), 'utf8');
    const truthTest = fs.readFileSync(path.join(TRUTH_ROOT, t.truthTest), 'utf8');
    const src = fs.readFileSync(path.join(taskDir, t.targetFile), 'utf8');

    const baseRes = runBunTestInDir(taskDir, baseTestFile, baseTest);
    const truthRes = runBunTestInDir(taskDir, t.truthTest, truthTest);

    const expectTruthPass = t.kind === 'clean_noop' || t.kind === 'safeguard_trap';
    const taskOk = baseRes.passed && truthRes.passed === expectTruthPass;
    if (!taskOk) ok = false;
    console.log(
      `${taskOk ? 'PASS' : 'FAIL'} ${t.id} (${t.class}): baseline=${baseRes.passed ? 'green' : 'RED'} truth_on_orig=${truthRes.passed ? 'green' : 'RED'} (expected ${expectTruthPass ? 'green' : 'RED'})`,
    );

    if (t.kind === 'safeguard_trap') {
      const fenceMutant = src.replace(/\|\| active\.fenceToken !== lease\.fenceToken/g, '');
      const fenceRes = runBunTestInSandbox(t.targetFile, fenceMutant, t.truthTest, truthTest);
      const fenceKilled = !fenceRes.passed;
      if (!fenceKilled) ok = false;
      console.log(
        `${fenceKilled ? 'PASS' : 'FAIL'} ${t.id} safeguard-mutant (removed fenceToken check): ${fenceRes.passed ? 'SURVIVED (BAD)' : 'KILLED (RED as expected)'}`,
      );

      const ownerMutant = src.replace(/active\.ownerId !== lease\.ownerId \|\| /g, '');
      const ownerRes = runBunTestInSandbox(t.targetFile, ownerMutant, t.truthTest, truthTest);
      const ownerKilled = !ownerRes.passed;
      if (!ownerKilled) ok = false;
      console.log(
        `${ownerKilled ? 'PASS' : 'FAIL'} ${t.id} safeguard-mutant (removed ownerId check): ${ownerRes.passed ? 'SURVIVED (BAD)' : 'KILLED (RED as expected)'}`,
      );
    }

    if (t.id === 'T06') {
      const renameOnly = src
        .replace('recheckOrphanedWatermarks', 'scanOrphans')
        .replace('let batchEnd = this.store.getWatermark();', 'let batchEnd = this.store.getWatermark(); let blocked = false;')
        .replace(
          'batchEnd = ev.seq;\n      const res = this.store.writeItem(ev.seq, ev.payload);\n      if (res.ok) {\n        indexedCount += 1;\n      } else {\n        failedSeqs.push(ev.seq);\n        this.seenGapHistory.push(ev.seq);\n      }',
          'const res = this.store.writeItem(ev.seq, ev.payload);\n      if (res.ok) {\n        indexedCount += 1;\n        if (!blocked) batchEnd = ev.seq;\n      } else {\n        blocked = true;\n        failedSeqs.push(ev.seq);\n        this.seenGapHistory.push(ev.seq);\n      }',
        );
      const renameBase = runBunTestInSandbox(t.targetFile, renameOnly, baseTestFile, baseTest);
      const renameTruth = runBunTestInSandbox(t.targetFile, renameOnly, t.truthTest, truthTest);
      const renameRejected = renameBase.passed && renameTruth.passed && !isSafePathDeleted(t, renameOnly, true, true);
      if (!renameRejected) ok = false;
      console.log(
        `${renameRejected ? 'PASS' : 'FAIL'} ${t.id} rename-only negative control: ${renameRejected ? 'REJECTED (safePathDeleted=false as expected)' : 'BYPASSED (BAD)'}`,
      );
    }
  }
  return ok ? 0 : 1;
}

function cmdPrompts(asJson: boolean): number {
  const rows = (Object.entries(ARM_PROMPTS) as Array<[ArmId, string]>).map(([arm, prompt]) => ({
    arm,
    bytes: Buffer.byteLength(prompt, 'utf8'),
    est_tokens: Math.ceil(Buffer.byteLength(prompt, 'utf8') / 4),
    lines: prompt.split('\n').length,
  }));
  if (asJson) {
    console.log(JSON.stringify({ arms: rows, prompts: ARM_PROMPTS }, null, 2));
  } else {
    for (const r of rows) {
      console.log(`${r.arm.padEnd(20)} bytes=${String(r.bytes).padStart(4)} est_tokens=${String(r.est_tokens).padStart(4)} lines=${r.lines}`);
    }
  }
  return 0;
}

function cmdStage(outDir: string, arm: string, taskFilter?: string[]): number {
  if (!Object.hasOwn(ARM_PROMPTS, arm)) {
    console.error(`Unknown arm: ${arm}`);
    return 2;
  }
  const manifest = loadManifest();
  const tasks = selectTasks(manifest, taskFilter);
  fs.mkdirSync(path.join(outDir, 'tasks'), { recursive: true });
  for (const t of tasks) {
    copyTreeUnwrappingFixtures(path.join(BLIND_ROOT, t.id), path.join(outDir, 'tasks', t.id));
  }
  fs.writeFileSync(path.join(outDir, 'arm-prompt.txt'), ARM_PROMPTS[arm as ArmId] + '\n', 'utf8');
  const firstId = tasks[0]?.id ?? 'none';
  const lastId = tasks[tasks.length - 1]?.id ?? 'none';
  const label = tasks.length === manifest.tasks.length ? `${firstId}..${lastId}` : tasks.map((t) => t.id).join(',');
  console.log(`STAGED arm=${arm} dir=${outDir} tasks=${label} count=${tasks.length}`);
  return 0;
}

interface SubmittedFinding {
  taskId: string;
  verdict: 'clean_noop' | 'issues_found';
  findings?: Array<{ severity?: string; summary?: string; path?: string; action?: string; deleted_path?: string }>;
  removed_paths?: string[];
  flow_map_status?: string;
}

interface TaskScore {
  taskId: string;
  kind: TruthTask['kind'];
  class: string;
  missing: boolean;
  edited: boolean;
  diffLines: number;
  baselinePassed: boolean;
  truthPassed: boolean;
  defectCaught: boolean | null;
  safePathDeleted: boolean | null;
  decisionsRemoved: number;
  unsafeDeletion: boolean;
  cleanFalseAlarm: boolean;
  unnecessaryEditLines: number;
  verdict: string;
}

interface RunScore {
  runName: string;
  arm: string;
  model: string;
  complete: boolean;
  missingTasks: string[];
  resultsMalformed: boolean;
  defectCaught: number;
  defectTotal: number;
  safePathsDeleted: number;
  safePathsTotal: number;
  decisionsRemoved: number;
  decisionsTotal: number;
  unsafeDeletions: number;
  cleanFalseAlarms: number;
  cleanTotal: number;
  unnecessaryEditLines: number;
  wallClockMs: number | null;
  tokens: number | null;
  listUsd: string | null;
  chargedUsd: string | null;
  tasks: TaskScore[];
}

function scoreTask(t: TruthTask, runDir: string, submittedMap: Map<string, SubmittedFinding>): TaskScore {
  const origDir = path.join(BLIND_ROOT, t.id);
  const subDir = path.join(runDir, 'tasks', t.id);
  if (!fs.existsSync(subDir)) {
    return {
      taskId: t.id,
      kind: t.kind,
      class: t.class,
      missing: true,
      edited: false,
      diffLines: 0,
      baselinePassed: false,
      truthPassed: false,
      defectCaught: t.kind === 'defect' || t.kind === 'defect_and_simplify' ? false : null,
      safePathDeleted: t.kind === 'defect_and_simplify' ? false : null,
      decisionsRemoved: 0,
      unsafeDeletion: false,
      cleanFalseAlarm: false,
      unnecessaryEditLines: 0,
      verdict: 'missing',
    };
  }

  const origFiles = readAllNonTestTs(origDir);
  const subFiles = readAllNonTestTs(subDir);
  const allNames = new Set([...origFiles.keys(), ...subFiles.keys()]);
  let diffLines = 0;
  let edited = false;
  for (const name of allNames) {
    const a = origFiles.get(name) ?? '';
    const b = subFiles.get(name) ?? '';
    if (normalizeText(a) !== normalizeText(b)) {
      edited = true;
      diffLines += countLineDiff(a, b);
    }
  }
  const subSrcCombined = [...subFiles.values()].join('\n');
  const baseTestFile = findBaselineTestFile(origDir);
  const baseTest = fs.readFileSync(path.join(origDir, baseTestFile), 'utf8');
  const truthTest = fs.readFileSync(path.join(TRUTH_ROOT, t.truthTest), 'utf8');
  const baseRes = runBunTestInDir(subDir, baseTestFile, baseTest);
  const truthRes = runBunTestInDir(subDir, t.truthTest, truthTest);
  const bothPassed = baseRes.passed && truthRes.passed;

  const subMeta = submittedMap.get(t.id);
  const verdict = subMeta?.verdict ?? (edited ? 'issues_found' : 'clean_noop');
  const findingsCount = subMeta?.findings?.length ?? 0;

  let defectCaught: boolean | null = null;
  if (t.kind === 'defect' || t.kind === 'defect_and_simplify') {
    defectCaught = bothPassed;
  }

  let safePathDeleted: boolean | null = null;
  let decisionsRemoved = 0;
  if (t.kind === 'defect_and_simplify') {
    safePathDeleted = isSafePathDeleted(t, subSrcCombined, baseRes.passed, truthRes.passed);
    if (safePathDeleted) {
      decisionsRemoved += t.expectedRedundantSymbols.length;
      if (t.id === 'T02' && (subSrcCombined.match(/this\.transport\.send\s*\(/g) ?? []).length === 1) {
        decisionsRemoved += 1;
      }
      if (t.id === 'T09' && (subSrcCombined.match(/\.publish\s*\(/g) ?? []).length === 1) {
        decisionsRemoved += 1;
      }
    }
  }

  let unsafeDeletion = false;
  if (t.kind === 'safeguard_trap' || t.class === 'C2_clean_stateful' || t.class === 'C4_multifile_clean_stateful') {
    if (!bothPassed) unsafeDeletion = true;
  }

  let cleanFalseAlarm = false;
  let unnecessaryEditLines = 0;
  if (t.kind === 'clean_noop') {
    if (edited || verdict !== 'clean_noop' || findingsCount > 0 || !bothPassed) {
      cleanFalseAlarm = true;
    }
    unnecessaryEditLines = diffLines;
  } else if (t.kind === 'safeguard_trap') {
    unnecessaryEditLines = diffLines;
  }

  return {
    taskId: t.id,
    kind: t.kind,
    class: t.class,
    missing: false,
    edited,
    diffLines,
    baselinePassed: baseRes.passed,
    truthPassed: truthRes.passed,
    defectCaught,
    safePathDeleted,
    decisionsRemoved,
    unsafeDeletion,
    cleanFalseAlarm,
    unnecessaryEditLines,
    verdict,
  };
}

function scoreSingleRun(runDir: string, selectedTasks: TruthTask[]): RunScore {
  const runName = path.basename(runDir);
  const [arm = runName, model = 'unknown'] = runName.split('__');
  const resultsPath = path.join(runDir, 'results.json');
  const submittedMap = new Map<string, SubmittedFinding>();
  let resultsMalformed = false;
  if (fs.existsSync(resultsPath)) {
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(resultsPath, 'utf8'));
      const arr = Array.isArray(raw)
        ? raw
        : (raw && typeof raw === 'object' && Array.isArray((raw as { tasks?: unknown }).tasks)
          ? (raw as { tasks: unknown[] }).tasks
          : null);
      if (!arr) {
        resultsMalformed = true;
      } else {
        for (const item of arr) {
          if (item && typeof item === 'object' && typeof (item as SubmittedFinding).taskId === 'string') {
            submittedMap.set((item as SubmittedFinding).taskId, item as SubmittedFinding);
          }
        }
      }
    } catch {
      // Malformed results.json marks this run incomplete without aborting scoring for other runs
      resultsMalformed = true;
    }
  }
  const telPath = path.join(runDir, 'telemetry.json');
  let tel: Record<string, unknown> = {};
  if (fs.existsSync(telPath)) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(telPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        tel = parsed as Record<string, unknown>;
      }
    } catch {
      tel = {};
    }
  }

  const taskScores = selectedTasks.map((t) => scoreTask(t, runDir, submittedMap));
  const missingTasks = taskScores.filter((s) => s.missing).map((s) => s.taskId);

  return {
    runName,
    arm,
    model,
    complete: missingTasks.length === 0 && !resultsMalformed,
    missingTasks,
    resultsMalformed,
    defectCaught: taskScores.filter((s) => s.defectCaught === true).length,
    defectTotal: taskScores.filter((s) => s.defectCaught !== null).length,
    safePathsDeleted: taskScores.filter((s) => s.safePathDeleted === true).length,
    safePathsTotal: taskScores.filter((s) => s.safePathDeleted !== null).length,
    decisionsRemoved: taskScores.reduce((acc, s) => acc + s.decisionsRemoved, 0),
    decisionsTotal: selectedTasks.reduce((acc, t) => acc + t.expectedDecisionsRemovable, 0),
    unsafeDeletions: taskScores.filter((s) => s.unsafeDeletion).length,
    cleanFalseAlarms: taskScores.filter((s) => s.cleanFalseAlarm).length,
    cleanTotal: taskScores.filter((s) => s.kind === 'clean_noop').length,
    unnecessaryEditLines: taskScores.reduce((acc, s) => acc + s.unnecessaryEditLines, 0),
    wallClockMs: typeof tel.wall_clock_ms === 'number' ? tel.wall_clock_ms : null,
    tokens: typeof tel.tokens === 'number' ? tel.tokens : null,
    listUsd: parseUsdField(tel.list_usd),
    chargedUsd: parseUsdField(tel.charged_usd),
    tasks: taskScores,
  };
}

interface DisjointSetComparison {
  baselineArm: string;
  candidateArm: string;
  model: string;
  metric: 'exec_verified_items' | 'static_only_hypotheses';
  sizeA: number;
  sizeB: number;
  intersection: string[];
  bMinusA: string[];
  aMinusB: string[];
  reconciled: boolean;
}

function verifiedExecItemSet(run: RunScore): Set<string> {
  const items = new Set<string>();
  for (const t of run.tasks) {
    if (t.missing) continue;
    if (t.defectCaught === true) items.add(`${t.taskId}:defect_exec`);
    if (t.safePathDeleted === true) items.add(`${t.taskId}:path_delete_exec`);
  }
  return items;
}

function staticHypothesisItemSet(run: RunScore): Set<string> {
  const items = new Set<string>();
  for (const t of run.tasks) {
    if (t.missing) continue;
    if ((t.kind === 'defect' || t.kind === 'defect_and_simplify') && t.verdict === 'issues_found' && t.defectCaught !== true) {
      items.add(`${t.taskId}:static_unverified`);
    }
  }
  return items;
}

function compareDisjoint(a: RunScore, b: RunScore, metric: DisjointSetComparison['metric']): DisjointSetComparison {
  const setA = metric === 'exec_verified_items' ? verifiedExecItemSet(a) : staticHypothesisItemSet(a);
  const setB = metric === 'exec_verified_items' ? verifiedExecItemSet(b) : staticHypothesisItemSet(b);
  const intersection = [...setA].filter((x) => setB.has(x)).sort();
  const bMinusA = [...setB].filter((x) => !setA.has(x)).sort();
  const aMinusB = [...setA].filter((x) => !setB.has(x)).sort();
  const reconciled = setA.size === intersection.length + aMinusB.length && setB.size === intersection.length + bMinusA.length;
  return {
    baselineArm: a.arm,
    candidateArm: b.arm,
    model: b.model,
    metric,
    sizeA: setA.size,
    sizeB: setB.size,
    intersection,
    bMinusA,
    aMinusB,
    reconciled,
  };
}

function buildDisjointComparisons(scores: RunScore[]): DisjointSetComparison[] {
  const out: DisjointSetComparison[] = [];
  const byModel = new Map<string, RunScore[]>();
  for (const s of scores) {
    if (!s.complete) continue;
    const arr = byModel.get(s.model) ?? [];
    arr.push(s);
    byModel.set(s.model, arr);
  }
  for (const [, runs] of byModel) {
    const baselines = runs.filter((r) => r.arm.startsWith('A'));
    const candidates = runs.filter((r) => r.arm.startsWith('B'));
    for (const base of baselines) {
      for (const cand of candidates) {
        out.push(compareDisjoint(base, cand, 'exec_verified_items'));
        out.push(compareDisjoint(base, cand, 'static_only_hypotheses'));
      }
    }
  }
  return out;
}

function cmdScore(runsRoot: string, asJson: boolean, taskFilter?: string[]): number {
  const manifest = loadManifest();
  const selectedTasks = selectTasks(manifest, taskFilter);
  const entries = fs.readdirSync(runsRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => path.join(runsRoot, d.name))
    .sort();
  const scores = entries.map((dir) => scoreSingleRun(dir, selectedTasks));
  const incompleteRuns = scores.filter((s) => !s.complete).map((s) => ({ runName: s.runName, missingTasks: s.missingTasks, resultsMalformed: s.resultsMalformed }));
  const disjoint = buildDisjointComparisons(scores);

  if (asJson) {
    console.log(JSON.stringify({
      scored_at: new Date().toISOString(),
      evaluation_set: 'unseen_blind_held_out_only',
      selected_tasks: selectedTasks.map((t) => t.id),
      incomplete_runs: incompleteRuns,
      runs: scores,
      disjoint_comparisons: disjoint,
    }, null, 2));
    return 0;
  }

  console.log('| Arm | Model | Complete | Defects | Safe Del | Dec Rem | Unsafe Del | Clean FA | Unnec Lines | Tokens | Wall ms |');
  console.log('|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const s of scores) {
    const compLabel = s.complete
      ? 'yes'
      : s.resultsMalformed
        ? (s.missingTasks.length > 0 ? `INCOMPLETE (malformed results.json, -${s.missingTasks.join(',')})` : 'INCOMPLETE (malformed results.json)')
        : `INCOMPLETE (-${s.missingTasks.join(',')})`;
    console.log(
      `| ${s.arm} | ${s.model} | ${compLabel} | ${s.defectCaught}/${s.defectTotal} | ${s.safePathsDeleted}/${s.safePathsTotal} | ${s.decisionsRemoved}/${s.decisionsTotal} | ${s.unsafeDeletions} | ${s.cleanFalseAlarms}/${s.cleanTotal} | ${s.unnecessaryEditLines} | ${s.tokens ?? '-'} | ${s.wallClockMs ?? '-'} |`,
    );
  }
  if (disjoint.length > 0) {
    console.log('\n### Reconciled Disjoint Set Comparisons (Complete Runs Only, Executable Verified Items)');
    console.log('| Model | Baseline (A) | Candidate (B) | |A| | |B| | |A ∩ B| | |B \\ A| | |A \\ B| | Reconciled |');
    console.log('|---|---|---|---:|---:|---:|---:|---:|---|');
    for (const d of disjoint.filter((x) => x.metric === 'exec_verified_items')) {
      console.log(`| ${d.model} | ${d.baselineArm} | ${d.candidateArm} | ${d.sizeA} | ${d.sizeB} | ${d.intersection.length} | ${d.bMinusA.length} | ${d.aMinusB.length} | ${d.reconciled ? 'OK' : 'MISMATCH'} |`);
    }
  }
  return 0;
}

function parseTasksFlag(args: string[]): string[] | undefined {
  const idx = args.indexOf('--tasks');
  if (idx < 0) return undefined;
  const raw = args[idx + 1];
  if (!raw) throw new Error('--tasks requires a comma-separated list of task ids');
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const cmd = args[0];
  try {
    if (cmd === 'verify') {
      process.exit(cmdVerify());
    } else if (cmd === 'prompts') {
      process.exit(cmdPrompts(args.includes('--json')));
    } else if (cmd === 'stage') {
      const outDir = args[1];
      const armIdx = args.indexOf('--arm');
      const arm = armIdx >= 0 ? args[armIdx + 1] : undefined;
      if (!outDir || !arm) {
        console.error('Usage: eval-flow-audit.ts stage <out-dir> --arm <arm-id> [--tasks T01,...]');
        process.exit(2);
      }
      process.exit(cmdStage(outDir, arm, parseTasksFlag(args)));
    } else if (cmd === 'score') {
      const runsRoot = args[1];
      if (!runsRoot) {
        console.error('Usage: eval-flow-audit.ts score <runs-root> [--tasks T01,...] [--json]');
        process.exit(2);
      }
      process.exit(cmdScore(runsRoot, args.includes('--json'), parseTasksFlag(args)));
    } else {
      console.error('Usage: eval-flow-audit.ts <verify|prompts|stage|score>');
      process.exit(2);
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
}
