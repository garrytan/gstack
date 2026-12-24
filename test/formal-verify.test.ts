/**
 * Unit and integration tests for bin/gstack-formal-verify and lib/formal-verify*.ts.
 * Uses deterministic fake verifier scripts in private temp directories — no external
 * TLC, Lean 4, Z3, or Kani installation is required.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import {
  EXIT_CODES,
  checkKaniStaticVacuity,
  checkLeanStaticVacuity,
  checkZ3StaticVacuity,
  classifyCustom,
  classifyKani,
  classifyLean,
  classifyTlc,
  classifyZ3,
  computeReceiptDigest,
  buildLeanAxiomCheckSource,
  extractZ3AssumptionOnlySpec,
  extractZ3AssumptionProbes,
  parseBounds,
  parseCustomCommand,
  parseSmtListItems,
  planLeanAxiomProbe,
  planZ3AssumptionProbes,
  verifyKaniCrateSpecLinkage,
  resolveConfinedOutputPath,
  sanitizeChildEnv,
  scanLeanDeclarations,
  verifyReceiptIntegrity,
} from '../lib/formal-verify';

const ROOT = path.resolve(import.meta.dir, '..');
const CLI = path.join(ROOT, 'bin', 'gstack-formal-verify');

let tmpRoot = '';
let workspace = '';
let stateRoot = '';
let fakeHome = '';
let emptyBin = '';
let mocksDir = '';
let outsideFile = '';

function cleanEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: [emptyBin, path.dirname(process.execPath)].join(path.delimiter),
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    GSTACK_STATE_ROOT: stateRoot,
    GSTACK_PROJECT_SLUG: 'formal-verify-test',
    GSTACK_FORMAL_NO_SYSTEM_PATHS: '1',
    TMPDIR: tmpRoot,
    TEMP: tmpRoot,
    TMP: tmpRoot,
  };
  if (process.platform === 'win32' && process.env.SystemRoot) {
    env.SystemRoot = process.env.SystemRoot;
    env.PATHEXT = process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD';
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function runCli(args: string[], extraEnv: Record<string, string | undefined> = {}, cwd = workspace) {
  return spawnSync(process.execPath, [...bunIsolationArgs(), CLI, ...args], {
    cwd,
    env: cleanEnv(extraEnv),
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
  });
}

function cmdJsonForScript(scriptPath: string): string {
  return JSON.stringify([process.execPath, ...bunIsolationArgs(), scriptPath]);
}

function writeMockJs(name: string, body: string): string {
  const p = path.join(mocksDir, name);
  fs.writeFileSync(p, body, 'utf8');
  return p;
}

function writePosixShim(dir: string, name: string, body: string): string {
  const p = path.join(dir, name);
  fs.writeFileSync(p, `#!/bin/sh\n${body}\n`, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(p, 0o755);
  return p;
}

beforeAll(() => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-fv-test-')));
  workspace = path.join(tmpRoot, 'ws');
  stateRoot = path.join(tmpRoot, 'state');
  fakeHome = path.join(tmpRoot, 'home');
  emptyBin = path.join(tmpRoot, 'empty-bin');
  mocksDir = path.join(tmpRoot, 'mocks');
  for (const d of [workspace, stateRoot, fakeHome, emptyBin, mocksDir]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  outsideFile = path.join(tmpRoot, 'outside-secret.tla');
  fs.writeFileSync(outsideFile, '---- MODULE Outside ----\n====\n', 'utf8');
});

afterAll(() => {
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('formal-verify static vacuity and helper units', () => {
  test('Lean static vacuity ignores comments/strings and flags real sorry/admit/unallowlisted axiom', () => {
    const clean = [
      '-- sorry and axiom fake in line comment',
      '/- nested /- sorry -/ axiom nested_fake : False -/',
      'def msg := "sorry axiom quoted"',
      'theorem add_zero (n : Nat) : n + 0 = n := rfl',
    ].join('\n');
    expect(checkLeanStaticVacuity(clean, new Set())).toEqual([]);

    const withSorry = [
      'theorem broken : 1 = 2 := by',
      '  sorry',
    ].join('\n');
    const sorryHits = checkLeanStaticVacuity(withSorry, new Set());
    expect(sorryHits.map((v) => v.code)).toEqual(['LEAN_SORRY']);
    expect(sorryHits[0]?.line).toBe(2);

    const withAxiom = [
      'axiom trust_me : False',
      'theorem anything : 1 = 2 := False.elim trust_me',
    ].join('\n');
    const axHits = checkLeanStaticVacuity(withAxiom, new Set());
    expect(axHits.map((v) => v.code)).toEqual(['LEAN_UNALLOWLISTED_AXIOM']);
    expect(axHits[0]?.detail).toBe('trust_me');
    expect(checkLeanStaticVacuity(withAxiom, new Set(['trust_me']))).toEqual([]);
  });

  test('Z3 static vacuity and assumption-only extraction handle comments, assert false, push, and negated goals', () => {
    const missingCheck = '(declare-const x Int)\n(assert (> x 0))\n';
    expect(checkZ3StaticVacuity(missingCheck).map((v) => v.code)).toEqual(['Z3_MISSING_CHECK_SAT']);

    const noAsserts = '(declare-const x Int)\n(check-sat)\n';
    expect(checkZ3StaticVacuity(noAsserts).map((v) => v.code)).toEqual(['Z3_NO_ASSERTIONS']);

    const assertFalse = '; (assert false) comment\n(assert   false)\n(check-sat)\n';
    expect(checkZ3StaticVacuity(assertFalse).map((v) => v.code)).toEqual(['Z3_ASSERT_FALSE']);

    const cleanSmt = [
      '; (assert false) in comment is ignored',
      '(declare-const x Int)',
      '(assert (>= x 0))',
      '(assert (not (>= (+ x 1) 1)))',
      '(check-sat)',
    ].join('\n');
    expect(checkZ3StaticVacuity(cleanSmt)).toEqual([]);
    const probe = extractZ3AssumptionOnlySpec(cleanSmt);
    expect(probe).toContain('(assert (>= x 0))');
    expect(probe).not.toContain('(not (>= (+ x 1) 1))');
    expect(probe).toContain('(check-sat)');

    const pushSmt = [
      '(declare-const x Int)',
      '(assert (> x 10))',
      '(assert (< x 5))',
      '(push 1)',
      '(assert (not (= x 0)))',
      '(check-sat)',
    ].join('\n');
    const pushProbe = extractZ3AssumptionOnlySpec(pushSmt);
    expect(pushProbe).toContain('(assert (> x 10))');
    expect(pushProbe).toContain('(assert (< x 5))');
    expect(pushProbe).not.toContain('(push');
    expect(pushProbe).not.toContain('(not (= x 0))');
  });

  test('Kani static vacuity flags assume(false) outside comments', () => {
    expect(checkKaniStaticVacuity('// kani::assume(false)\nfn ok() { assert!(true); }')).toEqual([]);
    const hits = checkKaniStaticVacuity('fn bad() {\n  kani::assume(false);\n}');
    expect(hits.map((v) => v.code)).toEqual(['KANI_ASSUME_FALSE']);
    expect(hits[0]?.line).toBe(2);
  });

  test('classifyZ3 rejects earlier sat, unknown, or mismatched check-sat counts across multiple check-sat blocks', () => {
    const twoChecks = [
      '(declare-const x Int)',
      '(push 1)',
      '(assert (not (> x 0)))',
      '(check-sat)',
      '(pop 1)',
      '(push 1)',
      '(assert (not (= x x)))',
      '(check-sat)',
      '(pop 1)',
    ].join('\n');
    const rEarlierSat = classifyZ3(
      { exitCode: 0, signal: null, timedOut: false, spawnError: null, stdout: 'sat\nunsat\n', stderr: '', elapsedMs: 5 },
      twoChecks,
      { ran: true, status: 'consistent' },
    );
    expect(rEarlierSat.verdict).toBe('COUNTEREXAMPLE');

    const rUnknown = classifyZ3(
      { exitCode: 0, signal: null, timedOut: false, spawnError: null, stdout: 'unknown\nunsat\n', stderr: '', elapsedMs: 5 },
      twoChecks,
    );
    expect(rUnknown.verdict).toBe('TOOL_ERROR');
    expect(rUnknown.reasonCode).toBe('Z3_UNKNOWN');

    const rMismatch = classifyZ3(
      { exitCode: 0, signal: null, timedOut: false, spawnError: null, stdout: 'unsat\n', stderr: '', elapsedMs: 5 },
      twoChecks,
    );
    expect(rMismatch.verdict).toBe('TOOL_ERROR');
    expect(rMismatch.reasonCode).toBe('Z3_RESULT_COUNT_MISMATCH');

    const rAllUnsat = classifyZ3(
      { exitCode: 0, signal: null, timedOut: false, spawnError: null, stdout: 'unsat\nunsat\n', stderr: '', elapsedMs: 5 },
      twoChecks,
      { ran: true, status: 'consistent' },
    );
    expect(rAllUnsat.verdict).toBe('PROVED');
  });

  test('classifyCustom refuses JSON PROVED when exitCode is non-zero or spawnError is set', () => {
    const r = classifyCustom({
      exitCode: 3,
      signal: null,
      timedOut: false,
      spawnError: null,
      stdout: '{"verdict":"PROVED"}',
      stderr: 'crash after print',
      elapsedMs: 5,
    });
    expect(r.verdict).toBe('TOOL_ERROR');
    expect(r.reasonCode).toBe('CUSTOM_EXIT_MISMATCH');
  });

  test('parseCustomCommand rejects shell metacharacters and parseBounds validates key=value', () => {
    expect(() => parseCustomCommand('echo ok; touch /tmp/pwn')).toThrow(/shell metacharacters/i);
    expect(() => parseCustomCommand('verifier | cat')).toThrow(/shell metacharacters/i);
    expect(() => parseCustomCommand('$(whoami)')).toThrow(/shell metacharacters/i);
    expect(parseCustomCommand('["/usr/bin/env","echo","{spec}"]', ['--flag'])).toEqual([
      '/usr/bin/env',
      'echo',
      '{spec}',
      '--flag',
    ]);
    expect(parseBounds('depth=50,workers=1')).toEqual({ depth: '50', workers: '1' });
    expect(() => parseBounds('depth=50;rm')).toThrow(/unsafe/i);
  });
});

describe('bin/gstack-formal-verify detect', () => {
  test('reports all tools missing cleanly with exit 0 and fallback guidance', () => {
    const r = runCli(['detect', '--json']);
    expect(r.status).toBe(EXIT_CODES.OK);
    const data = JSON.parse(r.stdout);
    expect(data.kind).toBe('detect');
    expect(data.available_tools).toEqual([]);
    expect(data.missing_tools).toEqual(['tlc', 'lean', 'z3', 'kani']);
    expect(data.fallback_guidance).toContain('property-based testing');
    for (const tool of ['tlc', 'lean', 'z3', 'kani']) {
      expect(data.tools[tool].available).toBe(false);
      expect(data.tools[tool].install_hint.length).toBeGreaterThan(10);
    }

    const textRun = runCli(['detect']);
    expect(textRun.status).toBe(EXIT_CODES.OK);
    expect(textRun.stdout).toContain('FORMAL_VERIFY_DETECT: available=0 total=4 tools=none');
  });

  test.skipIf(process.platform === 'win32')('detects all 4 tools via fake executable shims and parses versions', () => {
    const shimDir = path.join(tmpRoot, 'detect-shims');
    fs.mkdirSync(shimDir, { recursive: true, mode: 0o700 });
    writePosixShim(shimDir, 'tlc', 'echo "TLC2 Version 2.19 of 08 August 2024"');
    writePosixShim(shimDir, 'lean', 'echo "Lean (version 4.14.0, x86_64-unknown-linux-gnu)"');
    writePosixShim(shimDir, 'z3', 'echo "Z3 version 4.13.3 - 64 bit"');
    writePosixShim(shimDir, 'cargo-kani', 'echo "kani 0.56.0"');

    const r = runCli(['detect', '--json'], { PATH: shimDir });
    expect(r.status).toBe(EXIT_CODES.OK);
    const data = JSON.parse(r.stdout);
    expect(data.available_tools).toEqual(['tlc', 'lean', 'z3', 'kani']);
    expect(data.missing_tools).toEqual([]);
    expect(data.fallback_guidance).toBeNull();
    expect(data.tools.tlc.version).toContain('TLC2 Version 2.19');
    expect(data.tools.lean.version).toContain('4.14.0');
    expect(data.tools.z3.version).toContain('4.13.3');
    expect(data.tools.kani.version).toContain('0.56.0');
  });

  test.skipIf(process.platform === 'win32')('detects TLC via java + tla2tools.jar override', () => {
    const jarDir = path.join(tmpRoot, 'jar-detect');
    fs.mkdirSync(jarDir, { recursive: true, mode: 0o700 });
    const fakeJar = path.join(jarDir, 'tla2tools.jar');
    fs.writeFileSync(fakeJar, 'PK-fake-jar', 'utf8');
    const fakeJava = writePosixShim(jarDir, 'java', 'echo "TLC2 Version 2.18 (jar)"');

    const r = runCli(['detect', '--json'], {
      GSTACK_FORMAL_JAVA_BIN: fakeJava,
      GSTACK_FORMAL_TLA2TOOLS_JAR: fakeJar,
    });
    expect(r.status).toBe(EXIT_CODES.OK);
    const data = JSON.parse(r.stdout);
    expect(data.tools.tlc.available).toBe(true);
    expect(data.tools.tlc.auxiliary.jar).toBe(fakeJar);
    expect(data.tools.tlc.version).toContain('2.18');
  });
});

describe('bin/gstack-formal-verify run', () => {
  test('PROVED, COUNTEREXAMPLE, TIMEOUT, TOOL_ERROR, and receipt SHA-256 + HMAC integrity via custom --cmd', () => {
    const specGood = path.join(workspace, 'good.spec');
    const specBad = path.join(workspace, 'bad.spec');
    const specSlow = path.join(workspace, 'slow.spec');
    const specErr = path.join(workspace, 'err.spec');
    fs.writeFileSync(specGood, 'INVARIANT: balance >= 0\n', 'utf8');
    fs.writeFileSync(specBad, 'COUNTEREXAMPLE: balance = -1\n', 'utf8');
    fs.writeFileSync(specSlow, 'SLEEP: 10000\n', 'utf8');
    fs.writeFileSync(specErr, 'ERROR: malformed syntax\n', 'utf8');

    const mockAdapter = writeMockJs(
      'custom-adapter.js',
      `
      const fs = require('node:fs');
      const spec = process.argv[process.argv.length - 1];
      const text = fs.readFileSync(spec, 'utf8');
      if (text.includes('SLEEP:')) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
        process.exit(0);
      }
      if (text.includes('COUNTEREXAMPLE:')) {
        console.log('Violation: state 2 has balance = -1');
        process.exit(1);
      }
      if (text.includes('ERROR:')) {
        console.error('Parse error at line 1');
        process.exit(2);
      }
      console.log(JSON.stringify({ verdict: 'PROVED', tool_version: 'mock-solver 1.0.0' }));
      process.exit(0);
      `,
    );

    const outPath = path.join(workspace, 'receipt-good.json');
    const rGood = runCli(
      ['run', '--spec', 'good.spec', '--cmd', cmdJsonForScript(mockAdapter), '--out', outPath, '--json'],
      { GSTACK_FORMAL_SIGNING_KEY: 'test-signing-key-value' },
    );
    expect(rGood.status).toBe(EXIT_CODES.OK);
    const good = JSON.parse(rGood.stdout);
    expect(good.verdict).toBe('PROVED');
    expect(good.tool).toBe('cmd');
    expect(good.tool_version).toBe('mock-solver 1.0.0');
    expect(good.spec_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(good.receipt_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(good.hmac_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(fs.existsSync(outPath)).toBe(true);
    if (process.platform !== 'win32') {
      expect(fs.statSync(outPath).mode & 0o777).toBe(0o600);
    }
    const saved = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    expect(verifyReceiptIntegrity(saved, 'test-signing-key-value')).toEqual({ valid: true });
    expect(verifyReceiptIntegrity(saved, 'wrong-key').valid).toBe(false);
    expect(verifyReceiptIntegrity({ ...saved, verdict: 'COUNTEREXAMPLE' }).valid).toBe(false);

    const rBad = runCli(['run', '--spec', 'bad.spec', '--cmd', cmdJsonForScript(mockAdapter), '--no-receipt', '--json']);
    expect(rBad.status).toBe(EXIT_CODES.FAILED);
    const bad = JSON.parse(rBad.stdout);
    expect(bad.verdict).toBe('COUNTEREXAMPLE');
    expect(bad.counterexample.present).toBe(true);
    expect(bad.counterexample.summary).toContain('balance = -1');

    const rSlow = runCli([
      'run',
      '--spec',
      'slow.spec',
      '--timeout',
      '1',
      '--cmd',
      cmdJsonForScript(mockAdapter),
      '--no-receipt',
      '--json',
    ]);
    expect(rSlow.status).toBe(EXIT_CODES.ERROR);
    const slow = JSON.parse(rSlow.stdout);
    expect(slow.verdict).toBe('TIMEOUT');

    const rErr = runCli(['run', '--spec', 'err.spec', '--cmd', cmdJsonForScript(mockAdapter), '--no-receipt', '--json']);
    expect(rErr.status).toBe(EXIT_CODES.ERROR);
    const errRes = JSON.parse(rErr.stdout);
    expect(errRes.verdict).toBe('TOOL_ERROR');
  });

  test('returns UNAVAILABLE (exit 4) with install hint when backend is missing', () => {
    fs.writeFileSync(path.join(workspace, 'missing.tla'), '---- MODULE Missing ----\n====\n', 'utf8');
    const r = runCli(['run', '--tool', 'auto', '--spec', 'missing.tla', '--json']);
    expect(r.status).toBe(EXIT_CODES.UNAVAILABLE);
    const data = JSON.parse(r.stdout);
    expect(data.verdict).toBe('UNAVAILABLE');
    expect(data.tool).toBe('tlc');
    expect(data.install_hint).toContain('tla2tools.jar');
    expect(data.receipt_path).toContain(path.join('projects', 'formal-verify-test', 'formal-receipts'));
    expect(fs.existsSync(data.receipt_path)).toBe(true);
  });

  test('Lean sorry and unallowlisted axiom are rejected even when Lean exits 0', () => {
    const leanSorry = path.join(workspace, 'WithSorry.lean');
    const leanAxiom = path.join(workspace, 'WithAxiom.lean');
    const leanClean = path.join(workspace, 'Clean.lean');
    const leanWarning = path.join(workspace, 'ImportedSorry.lean');
    fs.writeFileSync(leanSorry, 'theorem bad : 1 = 2 := by\n  sorry\n', 'utf8');
    fs.writeFileSync(leanAxiom, 'axiom magic : False\ntheorem bad : 1 = 2 := False.elim magic\n', 'utf8');
    fs.writeFileSync(leanClean, 'theorem ok : 1 + 1 = 2 := rfl\n', 'utf8');
    fs.writeFileSync(leanWarning, 'theorem ok_import : True := trivial\n', 'utf8');

    const mockLean = writeMockJs(
      'fake-lean.js',
      `
      const fs = require('node:fs');
      const spec = process.argv[process.argv.length - 1];
      if (spec.endsWith('ImportedSorry.lean')) {
        console.error("ImportedSorry.lean:1:8: warning: declaration uses 'sorry'");
        process.exit(0);
      }
      const src = fs.readFileSync(spec, 'utf8');
      if (src.includes('BROKEN_PROOF')) {
        console.error("Broken.lean:2:2: error: unsolved goals\\n⊢ 1 = 2");
        process.exit(1);
      }
      for (const m of src.matchAll(/^#print axioms\\s+(\\S+)/gm)) {
        const nm = m[1].replace(/^_root_\\./, '');
        if (src.includes('axiom magic')) console.log("'" + nm + "' depends on axioms: [magic]");
        else console.log("'" + nm + "' does not depend on any axioms");
      }
      process.exit(0);
      `,
    );

    const rSorry = runCli(['run', '--tool', 'lean', '--cmd', cmdJsonForScript(mockLean), '--spec', 'WithSorry.lean', '--no-receipt', '--json']);
    expect(rSorry.status).toBe(EXIT_CODES.ERROR);
    const dSorry = JSON.parse(rSorry.stdout);
    expect(dSorry.verdict).toBe('TOOL_ERROR');
    expect(dSorry.reason_code).toBe('VACUOUS_PROOF_REJECTED');
    expect(dSorry.vacuity.passed).toBe(false);
    expect(dSorry.vacuity.violations[0].code).toBe('LEAN_SORRY');

    const rWarn = runCli(['run', '--tool', 'lean', '--cmd', cmdJsonForScript(mockLean), '--spec', 'ImportedSorry.lean', '--no-receipt', '--json']);
    expect(rWarn.status).toBe(EXIT_CODES.ERROR);
    const dWarn = JSON.parse(rWarn.stdout);
    expect(dWarn.verdict).toBe('TOOL_ERROR');
    expect(dWarn.vacuity.violations[0].code).toBe('LEAN_SORRY_WARNING');

    const rAxDenied = runCli(['run', '--tool', 'lean', '--cmd', cmdJsonForScript(mockLean), '--spec', 'WithAxiom.lean', '--no-receipt', '--json']);
    expect(rAxDenied.status).toBe(EXIT_CODES.ERROR);
    expect(JSON.parse(rAxDenied.stdout).vacuity.violations[0].code).toBe('LEAN_UNALLOWLISTED_AXIOM');

    const rAxAllowed = runCli([
      'run',
      '--tool',
      'lean',
      '--cmd',
      cmdJsonForScript(mockLean),
      '--spec',
      'WithAxiom.lean',
      '--allow-axiom',
      'magic',
      '--no-receipt',
      '--json',
    ]);
    expect(rAxAllowed.status).toBe(EXIT_CODES.OK);
    expect(JSON.parse(rAxAllowed.stdout).verdict).toBe('PROVED');

    const rClean = runCli(['run', '--tool', 'lean', '--cmd', cmdJsonForScript(mockLean), '--spec', 'Clean.lean', '--no-receipt', '--json']);
    expect(rClean.status).toBe(EXIT_CODES.OK);
    expect(JSON.parse(rClean.stdout).verdict).toBe('PROVED');
  });

  test('TLC 0 distinct states is rejected; non-zero states passes; violation extracts bounded trace', () => {
    fs.writeFileSync(path.join(workspace, 'Zero.tla'), '---- MODULE Zero ----\nInit == FALSE\n====\n', 'utf8');
    fs.writeFileSync(path.join(workspace, 'Good.tla'), '---- MODULE Good ----\nInit == x = 0\n====\n', 'utf8');
    fs.writeFileSync(path.join(workspace, 'Bad.tla'), '---- MODULE Bad ----\nInit == x = -1\n====\n', 'utf8');

    const mockTlc = writeMockJs(
      'fake-tlc.js',
      `
      const fs = require('node:fs');
      const spec = process.argv[process.argv.length - 1];
      const src = fs.readFileSync(spec, 'utf8');
      if (src.includes('Init == FALSE')) {
        console.log('Model checking completed. No error has been found.');
        console.log('0 states generated, 0 distinct states found, 0 states left on queue.');
        process.exit(0);
      }
      if (src.includes('x = -1')) {
        console.log('Error: Invariant NonNegative is violated.');
        console.log('Error: The behavior up to this point is:');
        console.log('State 1: <Initial predicate>');
        console.log('/\\ x = -1');
        process.exit(12);
      }
      console.log('Model checking completed. No error has been found.');
      console.log('1,250 states generated, 420 distinct states found, 0 states left on queue.');
      console.log('The depth of the complete state graph search is 12.');
      process.exit(0);
      `,
    );

    const rZero = runCli(['run', '--tool', 'tlc', '--cmd', cmdJsonForScript(mockTlc), '--spec', 'Zero.tla', '--no-receipt', '--json']);
    expect(rZero.status).toBe(EXIT_CODES.ERROR);
    const dZero = JSON.parse(rZero.stdout);
    expect(dZero.verdict).toBe('TOOL_ERROR');
    expect(dZero.reason_code).toBe('VACUOUS_PROOF_REJECTED');
    expect(dZero.vacuity.violations.some((v: { code: string }) => v.code === 'TLC_ZERO_DISTINCT_STATES')).toBe(true);

    const rGood = runCli(['run', '--tool', 'tlc', '--cmd', cmdJsonForScript(mockTlc), '--spec', 'Good.tla', '--no-receipt', '--json']);
    expect(rGood.status).toBe(EXIT_CODES.OK);
    const dGood = JSON.parse(rGood.stdout);
    expect(dGood.verdict).toBe('PROVED');
    expect(dGood.stats).toEqual({ states_generated: 1250, distinct_states: 420, states_left: 0, depth: 12 });

    const rBad = runCli(['run', '--tool', 'tlc', '--cmd', cmdJsonForScript(mockTlc), '--spec', 'Bad.tla', '--no-receipt', '--json']);
    expect(rBad.status).toBe(EXIT_CODES.FAILED);
    const dBad = JSON.parse(rBad.stdout);
    expect(dBad.verdict).toBe('COUNTEREXAMPLE');
    expect(dBad.counterexample.present).toBe(true);
    expect(dBad.counterexample.summary).toContain('Invariant NonNegative is violated');
    expect(dBad.counterexample.summary).toContain('State 1:');
  });

  test('Z3 detects contradictory assumptions via assumption-only probe and rejects (assert false)', () => {
    fs.writeFileSync(
      path.join(workspace, 'consistent.smt2'),
      '(declare-const x Int)\n(assert (>= x 0))\n(assert (not (>= (+ x 1) 1)))\n(check-sat)\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(workspace, 'contradictory.smt2'),
      '(declare-const x Int)\n(assert (> x 10))\n(assert (< x 5))\n(assert (not (= x 99)))\n(check-sat)\n',
      'utf8',
    );
    fs.writeFileSync(path.join(workspace, 'assert-false.smt2'), '(assert false)\n(check-sat)\n', 'utf8');
    fs.writeFileSync(
      path.join(workspace, 'sat-ce.smt2'),
      '(declare-const x Int)\n(assert (not (> x 0)))\n(check-sat)\n(get-model)\n',
      'utf8',
    );

    const mockZ3 = writeMockJs(
      'fake-z3.js',
      `
      const fs = require('node:fs');
      const spec = process.argv[process.argv.length - 1];
      const src = fs.readFileSync(spec, 'utf8');
      if (src.includes('(> x 10)') && src.includes('(< x 5)')) {
        console.log('unsat');
        process.exit(0);
      }
      if (src.includes('(assert false)')) {
        console.log('unsat');
        process.exit(0);
      }
      if (src.includes('(assert (>= x 0))') && !src.includes('(not (>= (+ x 1) 1))')) {
        console.log('sat');
        process.exit(0);
      }
      if (src.includes('(not (>= (+ x 1) 1))')) {
        console.log('unsat');
        process.exit(0);
      }
      console.log('sat\\n(model (define-fun x () Int 0))');
      process.exit(0);
      `,
    );

    const rOk = runCli(['run', '--tool', 'z3', '--cmd', cmdJsonForScript(mockZ3), '--spec', 'consistent.smt2', '--no-receipt', '--json']);
    expect(rOk.status).toBe(EXIT_CODES.OK);
    const dOk = JSON.parse(rOk.stdout);
    expect(dOk.verdict).toBe('PROVED');
    expect(dOk.vacuity.assumption_consistency).toBe('consistent');

    const rContra = runCli(['run', '--tool', 'z3', '--cmd', cmdJsonForScript(mockZ3), '--spec', 'contradictory.smt2', '--no-receipt', '--json']);
    expect(rContra.status).toBe(EXIT_CODES.ERROR);
    const dContra = JSON.parse(rContra.stdout);
    expect(dContra.verdict).toBe('TOOL_ERROR');
    expect(dContra.reason_code).toBe('VACUOUS_PROOF_REJECTED');
    expect(dContra.vacuity.assumption_consistency).toBe('contradictory');
    expect(dContra.vacuity.violations.some((v: { code: string }) => v.code === 'Z3_CONTRADICTORY_ASSUMPTIONS')).toBe(true);

    const rFalse = runCli(['run', '--tool', 'z3', '--cmd', cmdJsonForScript(mockZ3), '--spec', 'assert-false.smt2', '--no-receipt', '--json']);
    expect(rFalse.status).toBe(EXIT_CODES.ERROR);
    expect(JSON.parse(rFalse.stdout).vacuity.violations[0].code).toBe('Z3_ASSERT_FALSE');

    const rSat = runCli(['run', '--tool', 'z3', '--cmd', cmdJsonForScript(mockZ3), '--spec', 'sat-ce.smt2', '--no-receipt', '--json']);
    expect(rSat.status).toBe(EXIT_CODES.FAILED);
    const dSat = JSON.parse(rSat.stdout);
    expect(dSat.verdict).toBe('COUNTEREXAMPLE');
    expect(dSat.counterexample.summary).toContain('define-fun x');
  });

  test('Kani classifies PROVED, COUNTEREXAMPLE, and rejects 0 checks / assume(false)', () => {
    fs.writeFileSync(path.join(workspace, 'ok.rs'), 'fn check_ok() { assert!(1 + 1 == 2); }\n', 'utf8');
    fs.writeFileSync(path.join(workspace, 'fail.rs'), 'fn check_fail() { assert!(1 == 2); }\n', 'utf8');
    fs.writeFileSync(path.join(workspace, 'empty.rs'), 'fn no_harness() {}\n', 'utf8');
    fs.writeFileSync(path.join(workspace, 'assume_false.rs'), 'fn cheat() { kani::assume(false); assert!(false); }\n', 'utf8');

    const mockKani = writeMockJs(
      'fake-kani.js',
      `
      const fs = require('node:fs');
      const spec = process.argv[process.argv.length - 1];
      const src = fs.readFileSync(spec, 'utf8');
      if (src.includes('check_fail')) {
        console.log('Failed Checks: assertion failed: 1 == 2\\n** 1 of 1 failed\\nVERIFICATION:- FAILED');
        process.exit(1);
      }
      if (src.includes('no_harness')) {
        console.log('** 0 of 0 failed\\nVERIFICATION:- SUCCESSFUL');
        process.exit(0);
      }
      console.log('** 0 of 2 failed\\nVERIFICATION:- SUCCESSFUL');
      process.exit(0);
      `,
    );

    expect(JSON.parse(runCli(['run', '--tool', 'kani', '--cmd', cmdJsonForScript(mockKani), '--spec', 'ok.rs', '--no-receipt', '--json']).stdout).verdict).toBe('PROVED');
    expect(JSON.parse(runCli(['run', '--tool', 'kani', '--cmd', cmdJsonForScript(mockKani), '--spec', 'fail.rs', '--no-receipt', '--json']).stdout).verdict).toBe('COUNTEREXAMPLE');
    const rEmpty = JSON.parse(runCli(['run', '--tool', 'kani', '--cmd', cmdJsonForScript(mockKani), '--spec', 'empty.rs', '--no-receipt', '--json']).stdout);
    expect(rEmpty.verdict).toBe('TOOL_ERROR');
    expect(rEmpty.vacuity.violations[0].code).toBe('KANI_ZERO_CHECKS');
    const rCheat = JSON.parse(runCli(['run', '--tool', 'kani', '--cmd', cmdJsonForScript(mockKani), '--spec', 'assume_false.rs', '--no-receipt', '--json']).stdout);
    expect(rCheat.verdict).toBe('TOOL_ERROR');
    expect(rCheat.vacuity.violations[0].code).toBe('KANI_ASSUME_FALSE');
  });
});

describe('bin/gstack-formal-verify vacuity-check', () => {
  test('enforces NON_VACUOUS vs VACUOUS_PASS vs SPEC_FAILED vs MUTANT_INCONCLUSIVE', () => {
    fs.writeFileSync(path.join(workspace, 'v-spec.lean'), 'theorem nonneg : 1 + 1 = 2 := rfl\n', 'utf8');
    fs.writeFileSync(path.join(workspace, 'v-mutant-killed.lean'), 'theorem nonneg_broken : 1 = 2 := by decide -- BROKEN\n', 'utf8');
    fs.writeFileSync(path.join(workspace, 'v-mutant-vacuous.lean'), 'theorem unrelated : True := trivial -- STILL_PASSES\n', 'utf8');
    fs.writeFileSync(path.join(workspace, 'v-mutant-syntax.lean'), 'SYNTAX_ERR\n', 'utf8');
    fs.writeFileSync(path.join(workspace, 'v-spec-sorry.lean'), 'theorem weak : 1 = 2 := by sorry\n', 'utf8');

    const mockLean = writeMockJs(
      'vacuity-lean.js',
      `
      const fs = require('node:fs');
      const spec = process.argv[process.argv.length - 1];
      const src = fs.readFileSync(spec, 'utf8');
      if (src.includes('BROKEN')) {
        console.error("v-mutant-killed.lean:1:33: error: tactic 'decide' evaluated that the proposition 1 = 2 is false");
        process.exit(1);
      }
      if (src.includes('SYNTAX_ERR')) {
        console.error("v-mutant-syntax.lean:1:1: error: unexpected token 'SYNTAX_ERR'");
        process.exit(1);
      }
      for (const m of src.matchAll(/^#print axioms\\s+(\\S+)/gm)) {
        console.log("'" + m[1].replace(/^_root_\\./, '') + "' does not depend on any axioms");
      }
      process.exit(0);
      `,
    );

    const outNonVac = path.join(workspace, 'vacuity-ok.json');
    const rNonVac = runCli([
      'vacuity-check',
      '--tool',
      'lean',
      '--cmd',
      cmdJsonForScript(mockLean),
      '--spec',
      'v-spec.lean',
      '--mutant',
      'v-mutant-killed.lean',
      '--out',
      outNonVac,
      '--json',
    ]);
    expect(rNonVac.status).toBe(EXIT_CODES.OK);
    const dNonVac = JSON.parse(rNonVac.stdout);
    expect(dNonVac.verdict).toBe('NON_VACUOUS');
    expect(dNonVac.spec_run.verdict).toBe('PROVED');
    expect(dNonVac.mutant_run.verdict).toBe('COUNTEREXAMPLE');
    expect(verifyReceiptIntegrity(JSON.parse(fs.readFileSync(outNonVac, 'utf8'))).valid).toBe(true);

    const rVacPass = runCli([
      'vacuity-check',
      '--tool',
      'lean',
      '--cmd',
      cmdJsonForScript(mockLean),
      '--spec',
      'v-spec.lean',
      '--mutant',
      'v-mutant-vacuous.lean',
      '--no-receipt',
      '--json',
    ]);
    expect(rVacPass.status).toBe(EXIT_CODES.FAILED);
    const dVacPass = JSON.parse(rVacPass.stdout);
    expect(dVacPass.verdict).toBe('VACUOUS_PASS');
    expect(dVacPass.mutant_run.verdict).toBe('PROVED');

    const rSyntax = runCli([
      'vacuity-check',
      '--tool',
      'lean',
      '--cmd',
      cmdJsonForScript(mockLean),
      '--spec',
      'v-spec.lean',
      '--mutant',
      'v-mutant-syntax.lean',
      '--no-receipt',
      '--json',
    ]);
    expect(rSyntax.status).toBe(EXIT_CODES.ERROR);
    expect(JSON.parse(rSyntax.stdout).verdict).toBe('MUTANT_INCONCLUSIVE');

    const rSpecFail = runCli([
      'mutant-check',
      '--tool',
      'lean',
      '--cmd',
      cmdJsonForScript(mockLean),
      '--spec',
      'v-spec-sorry.lean',
      '--broken',
      'v-mutant-killed.lean',
      '--no-receipt',
      '--json',
    ]);
    expect(rSpecFail.status).toBe(EXIT_CODES.FAILED);
    expect(JSON.parse(rSpecFail.stdout).verdict).toBe('SPEC_FAILED');

    const rIdentical = runCli([
      'vacuity-check',
      '--tool',
      'lean',
      '--cmd',
      cmdJsonForScript(mockLean),
      '--spec',
      'v-spec.lean',
      '--mutant',
      'v-spec.lean',
      '--no-receipt',
    ]);
    expect(rIdentical.status).toBe(EXIT_CODES.FAILED);
    expect(rIdentical.stdout).toContain('byte-identical');
    expect(rIdentical.stdout).toContain('FORMAL_VERIFY_VACUITY: verdict=VACUOUS_PASS');

    const rUnavail = runCli([
      'vacuity-check',
      '--tool',
      'tlc',
      '--spec',
      'Good.tla',
      '--mutant',
      'Bad.tla',
      '--no-receipt',
      '--json',
    ]);
    expect(rUnavail.status).toBe(EXIT_CODES.UNAVAILABLE);
    expect(JSON.parse(rUnavail.stdout).verdict).toBe('UNAVAILABLE');
  });

  test.skipIf(process.platform === 'win32')('TLC env-override invocation auto-discovers sibling .cfg, applies --bounds, and pins config_sha256', () => {
    const tlcDir = path.join(workspace, 'tlc-cfg-case');
    fs.mkdirSync(tlcDir, { recursive: true });
    fs.writeFileSync(path.join(tlcDir, 'Counter.tla'), '---- MODULE Counter ----\nInit == x = 0\n====\n', 'utf8');
    fs.writeFileSync(path.join(tlcDir, 'Counter.cfg'), 'INIT Init\nINVARIANT NonNeg\n', 'utf8');

    const shimDir = path.join(tmpRoot, 'tlc-cfg-shim');
    fs.mkdirSync(shimDir, { recursive: true, mode: 0o700 });
    const fakeTlc = writePosixShim(
      shimDir,
      'tlc',
      [
        'if [ "$1" = "-h" ]; then echo "TLC2 Version 2.19"; exit 0; fi',
        'echo "ARGS=$*"',
        'echo "Model checking completed. No error has been found."',
        'echo "12 states generated, 6 distinct states found, 0 states left on queue."',
        'exit 0',
      ].join('\n'),
    );

    const tlcTmpBefore = fs.readdirSync(tmpRoot).filter((n) => n.startsWith('gstack-tlc-')).length;
    const rBfsDepth = runCli(
      ['run', '--tool', 'auto', '--spec', 'tlc-cfg-case/Counter.tla', '--bounds', 'depth=25,workers=2', '--no-receipt'],
      { GSTACK_FORMAL_TLC_BIN: fakeTlc },
    );
    expect(rBfsDepth.status).toBe(EXIT_CODES.USAGE);
    expect(rBfsDepth.stderr).toContain('UNSUPPORTED_TLC_BOUND');

    const rSim = runCli(
      ['run', '--tool', 'auto', '--spec', 'tlc-cfg-case/Counter.tla', '--bounds', 'simulate=true,depth=25', '--no-receipt'],
      { GSTACK_FORMAL_TLC_BIN: fakeTlc },
    );
    expect(rSim.status).toBe(EXIT_CODES.USAGE);
    expect(rSim.stderr).toContain('UNSUPPORTED_TLC_BOUND');
    expect(fs.readdirSync(tmpRoot).filter((n) => n.startsWith('gstack-tlc-')).length).toBe(tlcTmpBefore);

    const r = runCli(
      ['run', '--tool', 'auto', '--spec', 'tlc-cfg-case/Counter.tla', '--bounds', 'workers=2', '--no-receipt', '--json'],
      { GSTACK_FORMAL_TLC_BIN: fakeTlc },
    );
    expect(r.status).toBe(EXIT_CODES.OK);
    const data = JSON.parse(r.stdout);
    expect(data.verdict).toBe('PROVED');
    expect(data.config_path).toBe('tlc-cfg-case/Counter.cfg');
    expect(data.config_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(data.output_excerpt).toContain('-noGenerateSpecTE');
    expect(data.output_excerpt).toContain('-workers 2');
    expect(data.output_excerpt).toContain('-config ');
    expect(data.output_excerpt).toContain('Counter.cfg');
  });
});

describe('path confinement, argument validation, and zero-dep --no-install smoke', () => {
  test('rejects path traversal, symlink escapes, shell metacharacters, and invalid timeouts', () => {
    const rSpecTrav = runCli(['run', '--tool', 'tlc', '--spec', '../outside-secret.tla', '--no-receipt']);
    expect(rSpecTrav.status).toBe(EXIT_CODES.USAGE);
    expect(rSpecTrav.stderr).toContain('PATH_TRAVERSAL');

    const rAbsEscape = runCli(['run', '--tool', 'tlc', '--spec', outsideFile, '--no-receipt']);
    expect(rAbsEscape.status).toBe(EXIT_CODES.USAGE);
    expect(rAbsEscape.stderr).toContain('PATH_TRAVERSAL');

    const rMutantTrav = runCli([
      'vacuity-check',
      '--tool',
      'tlc',
      '--spec',
      'Good.tla',
      '--mutant',
      '../outside-secret.tla',
      '--no-receipt',
    ]);
    expect(rMutantTrav.status).toBe(EXIT_CODES.USAGE);
    expect(rMutantTrav.stderr).toContain('PATH_TRAVERSAL');

    const rOutTrav = runCli([
      'run',
      '--tool',
      'tlc',
      '--spec',
      'Good.tla',
      '--out',
      '../escaped-receipt.json',
    ]);
    expect(rOutTrav.status).toBe(EXIT_CODES.USAGE);
    expect(rOutTrav.stderr).toContain('OUT_PATH_TRAVERSAL');

    const rShell = runCli([
      'run',
      '--spec',
      'Good.tla',
      '--cmd',
      'echo ok; touch escaped.txt',
      '--no-receipt',
    ]);
    expect(rShell.status).toBe(EXIT_CODES.USAGE);
    expect(rShell.stderr).toContain('SHELL_META_IN_CMD');

    const rTimeout = runCli(['run', '--spec', 'Good.tla', '--timeout', '0', '--no-receipt']);
    expect(rTimeout.status).toBe(EXIT_CODES.USAGE);
    expect(rTimeout.stderr).toContain('INVALID_TIMEOUT');

    const rOutCollide = runCli(['run', '--tool', 'cmd', '--cmd', 'true', '--spec', 'Good.tla', '--out', 'Good.tla']);
    expect(rOutCollide.status).toBe(EXIT_CODES.USAGE);
    expect(rOutCollide.stderr).toContain('OUT_COLLIDES_INPUT');

    const envLeakAdapter = writeMockJs(
      'env-leak-check.js',
      "if (process.env.GSTACK_FORMAL_SIGNING_KEY) { console.error('KEY_LEAKED'); process.exit(1); } process.exit(0);\n",
    );
    const rEnvClean = runCli(
      ['run', '--spec', 'Good.tla', '--cmd', cmdJsonForScript(envLeakAdapter), '--no-receipt', '--json'],
      { GSTACK_FORMAL_SIGNING_KEY: 'super-secret-hmac-key' },
    );
    expect(rEnvClean.status).toBe(EXIT_CODES.OK);
    const envData = JSON.parse(rEnvClean.stdout);
    expect(envData.verdict).toBe('PROVED');
    expect(envData.hmac_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(verifyReceiptIntegrity(envData, 'super-secret-hmac-key')).toEqual({ valid: true });

    if (process.platform !== 'win32') {
      const crateDir = path.join(workspace, 'kani-crate');
      fs.mkdirSync(path.join(crateDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(crateDir, 'Cargo.toml'), '[package]\nname = "demo"\n', 'utf8');
      fs.writeFileSync(path.join(crateDir, 'src', 'unlinked.rs'), 'fn check() { assert!(true); }\n', 'utf8');
      const kaniShimDir = path.join(tmpRoot, 'kani-crate-shim');
      fs.mkdirSync(kaniShimDir, { recursive: true, mode: 0o700 });
      const fakeCargoKani = writePosixShim(
        kaniShimDir,
        'cargo-kani',
        'if [ "$1" = "--version" ]; then echo "kani 0.56.0"; exit 0; fi\necho "** 0 of 1 failed"\necho "VERIFICATION:- SUCCESSFUL"\nexit 0',
      );
      const rUnlinked = runCli(
        ['run', '--tool', 'kani', '--spec', 'kani-crate/src/unlinked.rs', '--no-receipt'],
        { GSTACK_FORMAL_KANI_BIN: fakeCargoKani },
      );
      expect(rUnlinked.status).toBe(EXIT_CODES.USAGE);
      expect(rUnlinked.stderr).toContain('KANI_CRATE_SPEC');

      const rMissingProofAttr = runCli(
        ['run', '--tool', 'kani', '--spec', 'kani-crate/src/unlinked.rs', '--bounds', 'harness=check', '--no-receipt'],
        { GSTACK_FORMAL_KANI_BIN: fakeCargoKani },
      );
      expect(rMissingProofAttr.status).toBe(EXIT_CODES.USAGE);
      expect(rMissingProofAttr.stderr).toContain('KANI_HARNESS_NOT_IN_SPEC');

      fs.writeFileSync(path.join(crateDir, 'src', 'unlinked_attr.rs'), '#[kani::proof]\nfn check() { assert!(true); }\n', 'utf8');
      const rUnlinkedAttr = runCli(
        ['run', '--tool', 'kani', '--spec', 'kani-crate/src/unlinked_attr.rs', '--bounds', 'harness=check', '--no-receipt'],
        { GSTACK_FORMAL_KANI_BIN: fakeCargoKani },
      );
      expect(rUnlinkedAttr.status).toBe(EXIT_CODES.USAGE);
      expect(rUnlinkedAttr.stderr).toContain('KANI_SPEC_NOT_IN_CRATE');

      fs.writeFileSync(path.join(crateDir, 'src', 'lib.rs'), 'mod linked_mod;\n#[kani::proof]\nfn check() { assert!(true); }\n', 'utf8');
      fs.writeFileSync(path.join(crateDir, 'src', 'linked_mod.rs'), '#[kani::proof]\nfn check_sub() { assert!(true); }\n', 'utf8');
      const rLinkedLib = runCli(
        ['run', '--tool', 'kani', '--spec', 'kani-crate/src/lib.rs', '--bounds', 'harness=check', '--no-receipt', '--json'],
        { GSTACK_FORMAL_KANI_BIN: fakeCargoKani },
      );
      expect(rLinkedLib.status).toBe(EXIT_CODES.OK);
      const linkedData = JSON.parse(rLinkedLib.stdout);
      expect(linkedData.verdict).toBe('PROVED');
      expect(linkedData.config_path).toBe('kani-crate/Cargo.toml');
      expect(linkedData.config_sha256).toMatch(/^[a-f0-9]{64}$/);

      const rLinkedSub = runCli(
        ['run', '--tool', 'kani', '--spec', 'kani-crate/src/linked_mod.rs', '--bounds', 'harness=check_sub', '--no-receipt', '--json'],
        { GSTACK_FORMAL_KANI_BIN: fakeCargoKani },
      );
      expect(rLinkedSub.status).toBe(EXIT_CODES.OK);
      expect(JSON.parse(rLinkedSub.stdout).verdict).toBe('PROVED');

      const childPidFile = path.join(tmpRoot, 'grandchild.pid');
      const spawner = writePosixShim(
        kaniShimDir,
        'spawn-grandchild',
        `"${process.execPath}" --no-env-file --config=/dev/null --tsconfig-override=/dev/null -e "setTimeout(() => {}, 15000)" &\necho $! > "${childPidFile}"\nwait`,
      );
      const rTreeTimeout = runCli([
        'run',
        '--spec',
        'Good.tla',
        '--timeout',
        '1',
        '--cmd',
        spawner,
        '--no-receipt',
        '--json',
      ]);
      expect(rTreeTimeout.status).toBe(EXIT_CODES.ERROR);
      expect(JSON.parse(rTreeTimeout.stdout).verdict).toBe('TIMEOUT');
      const gpid = Number(fs.readFileSync(childPidFile, 'utf8').trim());
      expect(gpid).toBeGreaterThan(0);
      let alive = false;
      try {
        process.kill(gpid, 0);
        alive = true;
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);

      const escapedPidFile = path.join(tmpRoot, 'escaped-pipe-holder.pid');
      const escapedAdapter = writeMockJs(
        'escaped-pipe-holder.js',
        [
          "const fs = require('node:fs');",
          "const { spawn } = require('node:child_process');",
          `const bg = spawn(process.execPath, ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', '-e', 'setTimeout(() => {}, 15000)'], { detached: true, stdio: ['ignore', 1, 2] });`,
          `fs.writeFileSync(${JSON.stringify(escapedPidFile)}, String(bg.pid));`,
          "bg.unref();",
          "setTimeout(() => {}, 15000);",
        ].join('\n'),
      );
      const tStart = Date.now();
      try {
        const rHard = runCli([
          'run',
          '--spec',
          'Good.tla',
          '--timeout',
          '1',
          '--cmd',
          cmdJsonForScript(escapedAdapter),
          '--no-receipt',
          '--json',
        ]);
        const elapsed = Date.now() - tStart;
        expect(rHard.status).toBe(EXIT_CODES.ERROR);
        expect(JSON.parse(rHard.stdout).verdict).toBe('TIMEOUT');
        // gstack-timing-ok: verifies bounded 1s timeout terminates well under 5s
        expect(elapsed).toBeLessThan(5000);
      } finally {
        if (fs.existsSync(escapedPidFile)) {
          const bgPid = Number(fs.readFileSync(escapedPidFile, 'utf8').trim());
          if (bgPid > 0) {
            try { process.kill(bgPid, 'SIGKILL'); } catch { /* already dead */ }
          }
        }
      }
    }

    if (process.platform !== 'win32') {
      const symSpec = path.join(workspace, 'escape-link.tla');
      fs.symlinkSync(outsideFile, symSpec);
      const rSym = runCli(['run', '--tool', 'tlc', '--spec', 'escape-link.tla', '--no-receipt']);
      expect(rSym.status).toBe(EXIT_CODES.USAGE);
      expect(rSym.stderr).toContain('SYMLINK_ESCAPE');

      const symOut = path.join(workspace, 'out-link.json');
      fs.symlinkSync(path.join(tmpRoot, 'target-out.json'), symOut);
      const rSymOut = runCli(['run', '--tool', 'tlc', '--spec', 'Good.tla', '--out', 'out-link.json']);
      expect(rSymOut.status).toBe(EXIT_CODES.USAGE);
      expect(rSymOut.stderr).toContain('OUT_SYMLINK');
    }
  });

  test('zero third-party imports and --no-install isolated smoke runs with no node_modules', () => {
    const ownFiles = [
      'bin/gstack-formal-verify',
      'lib/formal-verify.ts',
      'lib/formal-verify-types.ts',
      'lib/formal-verify-paths.ts',
      'lib/formal-verify-detect.ts',
      'lib/formal-verify-vacuity.ts',
      'lib/formal-verify-classify.ts',
    ];
    for (const rel of ownFiles) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      for (const m of src.matchAll(/(?:import|export)\s+(?:type\s+)?(?:[^'"]*?from\s+)?['"]([^'"]+)['"]/g)) {
        const spec = m[1]!;
        expect(
          spec.startsWith('node:') || spec.startsWith('./') || spec.startsWith('../lib/'),
          `${rel} imports disallowed package '${spec}'`,
        ).toBe(true);
      }
    }

    const isoDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-fv-noinstall-')));
    try {
      fs.mkdirSync(path.join(isoDir, 'bin'), { recursive: true });
      fs.mkdirSync(path.join(isoDir, 'lib'), { recursive: true });
      fs.mkdirSync(path.join(isoDir, 'work'), { recursive: true });

      const closure = [
        ...ownFiles,
        'lib/spawn-sync.ts',
        'lib/state-root.ts',
        'lib/bin-context.ts',
        'lib/remote-identity.ts',
      ];
      for (const rel of closure) {
        fs.copyFileSync(path.join(ROOT, rel), path.join(isoDir, rel));
      }
      expect(fs.existsSync(path.join(isoDir, 'node_modules'))).toBe(false);
      expect(fs.existsSync(path.join(isoDir, 'package.json'))).toBe(false);

      const isoCli = path.join(isoDir, 'bin', 'gstack-formal-verify');
      const isoSpec = path.join(isoDir, 'work', 'inv.spec');
      const isoMutant = path.join(isoDir, 'work', 'mut.spec');
      const isoAdapter = path.join(isoDir, 'work', 'adapter.js');
      fs.writeFileSync(isoSpec, 'PASS\n', 'utf8');
      fs.writeFileSync(isoMutant, 'FAIL\n', 'utf8');
      fs.writeFileSync(
        isoAdapter,
        "const fs = require('node:fs'); process.exit(fs.readFileSync(process.argv.at(-1), 'utf8').includes('FAIL') ? 1 : 0);\n",
        'utf8',
      );

      const envIso = cleanEnv({ GSTACK_STATE_ROOT: path.join(isoDir, 'state') });
      const d = spawnSync(process.execPath, [...bunIsolationArgs(), isoCli, 'detect', '--json'], {
        cwd: path.join(isoDir, 'work'),
        env: envIso,
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(d.status).toBe(0);
      expect(JSON.parse(d.stdout).kind).toBe('detect');

      const v = spawnSync(
        process.execPath,
        [
          ...bunIsolationArgs(),
          isoCli,
          'vacuity-check',
          '--spec',
          'inv.spec',
          '--mutant',
          'mut.spec',
          '--cmd',
          cmdJsonForScript(isoAdapter),
          '--json',
        ],
        {
          cwd: path.join(isoDir, 'work'),
          env: envIso,
          encoding: 'utf8',
          timeout: 30_000,
        },
      );
      expect(v.status).toBe(0);
      const parsed = JSON.parse(v.stdout);
      expect(parsed.verdict).toBe('NON_VACUOUS');
      expect(verifyReceiptIntegrity(parsed).valid).toBe(true);
    } finally {
      fs.rmSync(isoDir, { recursive: true, force: true });
    }
  });
});

describe('soundness and security regressions (all 17 gate findings)', () => {
  test('unit: malformed multibyte HMAC returns invalid without throwing RangeError; parseCustomCommand respects workspaceRoot', () => {
    const body = { schema_version: 1, kind: 'run', verdict: 'PROVED', allow_axioms: [] };
    const signed = { ...body, ...computeReceiptDigest(body, 'secret-key') };
    expect(verifyReceiptIntegrity(signed, 'secret-key')).toEqual({ valid: true });

    const multibyteHmac = { ...signed, hmac_sha256: 'é'.repeat(64) };
    expect(verifyReceiptIntegrity(multibyteHmac, 'secret-key')).toEqual({
      valid: false,
      reason: 'missing or malformed hmac_sha256',
    });

    const relAdapter = path.join(workspace, 'ws-only-adapter.sh');
    fs.writeFileSync(relAdapter, '#!/bin/sh\nexit 0\n', 'utf8');
    const argv = parseCustomCommand('ws-only-adapter.sh', ['--flag'], workspace);
    expect(argv).toEqual([relAdapter, '--flag']);
  });

  test('unit: incomplete execution (capture overflow or signal) fails closed before any backend classifier', () => {
    const overflowExec = {
      exitCode: null,
      signal: 'SIGKILL' as const,
      timedOut: false,
      spawnError: 'solver: output exceeded 16777216 bytes (SPAWN_OUTPUT_INCOMPLETE)',
      stdout: 'Error: Invariant Violated\nState 1:\nsat\nVERIFICATION:- FAILED\nFailed Checks: assertion failed\nunsolved goals\n',
      stderr: '',
      elapsedMs: 5,
    };
    const signalExec = { ...overflowExec, spawnError: null };
    for (const r of [
      classifyTlc(overflowExec),
      classifyLean(overflowExec, 'theorem ok : True := trivial\n', new Set()),
      classifyZ3(overflowExec, '(declare-const x Int)\n(assert (> x 0))\n(check-sat)\n'),
      classifyKani(overflowExec, 'fn ok() { assert!(true); }\n'),
      classifyCustom(overflowExec),
    ]) {
      expect(r.verdict).toBe('TOOL_ERROR');
      expect(r.reasonCode).toBe('SPAWN_OUTPUT_INCOMPLETE');
    }
    expect(classifyTlc(signalExec).verdict).toBe('TOOL_ERROR');
    expect(classifyTlc(signalExec).reasonCode).toBe('SIGNAL_TERMINATED');
    expect(classifyZ3(signalExec, '(declare-const x Int)\n(assert (> x 0))\n(check-sat)\n').reasonCode).toBe('SIGNAL_TERMINATED');
  });

  test('unit: TLC rejects missing state counts and classifies Assert exit 14 as COUNTEREXAMPLE', () => {
    const noCounts = classifyTlc({
      exitCode: 0,
      signal: null,
      timedOut: false,
      spawnError: null,
      stdout: 'Model checking completed. No error has been found.\n',
      stderr: '',
      elapsedMs: 10,
    });
    expect(noCounts.verdict).toBe('TOOL_ERROR');
    expect(noCounts.reasonCode).toBe('VACUOUS_PROOF_REJECTED');
    expect(noCounts.vacuity.violations.some((v) => v.code === 'TLC_MISSING_STATE_COUNTS')).toBe(true);

    const assertFail = classifyTlc({
      exitCode: 14,
      signal: null,
      timedOut: false,
      spawnError: null,
      stdout: 'Error: The first argument of Assert evaluated to FALSE\n',
      stderr: '',
      elapsedMs: 10,
    });
    expect(assertFail.verdict).toBe('COUNTEREXAMPLE');
    expect(assertFail.reasonCode).toBe('TLC_VIOLATION');
  });

  test('unit: Lean catches attributed, Unicode, multi-line axioms, native_decide, empty modules, and non-proof type errors', () => {
    const attributed = '@[simp]\nprivate axiom bad_attr : False\ntheorem t : 1 = 2 := False.elim bad_attr\n';
    expect(checkLeanStaticVacuity(attributed, new Set()).map((v) => v.code)).toEqual(['LEAN_UNALLOWLISTED_AXIOM']);

    const unicodeMulti = 'axiom\n  α : False\ntheorem t : 1 = 2 := False.elim α\n';
    const uniHits = checkLeanStaticVacuity(unicodeMulti, new Set());
    expect(uniHits.map((v) => v.code)).toEqual(['LEAN_UNALLOWLISTED_AXIOM']);
    expect(uniHits[0]?.detail).toBe('α');
    expect(checkLeanStaticVacuity(unicodeMulti, new Set(['α']))).toEqual([]);

    const guillemet = 'axiom «evil ax» : False\ntheorem t : True := trivial\n';
    expect(checkLeanStaticVacuity(guillemet, new Set())[0]?.detail).toBe('«evil ax»');

    const nativeDecide = 'theorem t : 1 + 1 = 2 := by native_decide\n';
    expect(checkLeanStaticVacuity(nativeDecide, new Set())[0]?.detail).toBe('Lean.ofReduceBool');

    const emptyMod = '-- only a comment and helper\ndef helper : Nat := 1\n';
    expect(checkLeanStaticVacuity(emptyMod, new Set()).map((v) => v.code)).toEqual(['LEAN_NO_PROOF_OBLIGATIONS']);
    expect(
      classifyLean(
        { exitCode: 0, signal: null, timedOut: false, spawnError: null, stdout: '', stderr: '', elapsedMs: 1 },
        emptyMod,
        new Set(),
      ).verdict,
    ).toBe('TOOL_ERROR');

    const helperBrokenSrc = 'theorem ok : 1 + 1 = 2 := rfl\ndef brokenHelper : Nat := "oops"\n';
    const rOutside = classifyLean(
      {
        exitCode: 1,
        signal: null,
        timedOut: false,
        spawnError: null,
        stdout: '',
        stderr: 'Mutant.lean:2:26: error: type mismatch\n  "oops" has type String but expected Nat\n',
        elapsedMs: 1,
      },
      helperBrokenSrc,
      new Set(),
    );
    expect(rOutside.verdict).toBe('TOOL_ERROR');
    expect(rOutside.reasonCode).toBe('LEAN_TYPE_ERROR_OUTSIDE_PROOF');

    const rInside = classifyLean(
      {
        exitCode: 1,
        signal: null,
        timedOut: false,
        spawnError: null,
        stdout: '',
        stderr: 'Mutant.lean:1:26: error: type mismatch\n',
        elapsedMs: 1,
      },
      helperBrokenSrc,
      new Set(),
    );
    expect(rInside.verdict).toBe('COUNTEREXAMPLE');
    expect(rInside.reasonCode).toBe('PROOF_REJECTED');
  });

  test('unit: Z3 catches echo/exit spoofing, annotated assert false, check-sat-assuming false, inconclusive probe, and 2nd-scope contradiction', () => {
    const spoofEcho = '(declare-const x Int)\n(assert (> x 0))\n(echo "unsat")\n(exit)\n(check-sat)\n';
    expect(checkZ3StaticVacuity(spoofEcho).map((v) => v.code)).toContain('Z3_OUTPUT_SPOOF_COMMAND');

    const annotatedFalse = '(assert (! false :named p))\n(check-sat)\n';
    expect(checkZ3StaticVacuity(annotatedFalse).map((v) => v.code)).toEqual(['Z3_ASSERT_FALSE']);

    const tightAnnotated = '(assert (!(not true) :named p))\n(check-sat)\n';
    expect(checkZ3StaticVacuity(tightAnnotated).map((v) => v.code)).toEqual(['Z3_ASSERT_FALSE']);

    const assumingFalse = '(declare-const x Int)\n(assert (> x 0))\n(check-sat-assuming (false))\n';
    expect(checkZ3StaticVacuity(assumingFalse).map((v) => v.code)).toContain('Z3_VACUOUS_ASSUMING');

    const assumingContradict = '(declare-const p Bool)\n(assert p)\n(check-sat-assuming (p (not p)))\n';
    expect(checkZ3StaticVacuity(assumingContradict).map((v) => v.code)).toContain('Z3_VACUOUS_ASSUMING');

    const multiScope = [
      '(declare-const x Int)',
      '(assert (>= x 0))',
      '(push 1)',
      '(assert (not (>= (+ x 1) 1)))',
      '(check-sat)',
      '(pop 1)',
      '(push 1)',
      '(assert (> x 10))',
      '(assert (< x 5))',
      '(assert (not (= x 99)))',
      '(check-sat)',
      '(pop 1)',
    ].join('\n');
    const probes = extractZ3AssumptionProbes(multiScope);
    expect(probes.length).toBe(2);
    expect(probes[0]).toContain('(assert (>= x 0))');
    expect(probes[1]).toContain('(assert (> x 10))');
    expect(probes[1]).toContain('(assert (< x 5))');
    expect(probes[1]).not.toContain('(not (= x 99))');

    const rInconclusive = classifyZ3(
      { exitCode: 0, signal: null, timedOut: false, spawnError: null, stdout: 'unsat\n', stderr: '', elapsedMs: 5 },
      '(declare-const x Int)\n(assert (>= x 0))\n(assert (not (>= (+ x 1) 1)))\n(check-sat)\n',
      { ran: true, status: 'inconclusive' },
    );
    expect(rInconclusive.verdict).toBe('TOOL_ERROR');
    expect(rInconclusive.reasonCode).toBe('VACUOUS_PROOF_REJECTED');
    expect(rInconclusive.vacuity.passed).toBe(false);
    expect(rInconclusive.vacuity.violations.some((v) => v.code === 'Z3_ASSUMPTION_PROBE_INCONCLUSIVE')).toBe(true);
  });

  test('unit: Kani classifies pure unwinding assertion failure as TOOL_ERROR instead of COUNTEREXAMPLE', () => {
    const unwindOnly = classifyKani(
      {
        exitCode: 1,
        signal: null,
        timedOut: false,
        spawnError: null,
        stdout: [
          'Check 1: foo.unwind.0',
          '         - Status: FAILURE',
          '         - Description: "unwinding assertion loop 0"',
          'SUMMARY:',
          ' ** 1 of 2 failed',
          'Failed Checks: unwinding assertion loop 0',
          'VERIFICATION:- FAILED',
        ].join('\n'),
        stderr: '',
        elapsedMs: 10,
      },
      'fn foo() { assert!(true); }\n',
    );
    expect(unwindOnly.verdict).toBe('TOOL_ERROR');
    expect(unwindOnly.reasonCode).toBe('KANI_UNWIND_BOUND_EXCEEDED');

    const realAndUnwind = classifyKani(
      {
        exitCode: 1,
        signal: null,
        timedOut: false,
        spawnError: null,
        stdout: [
          'SUMMARY:',
          ' ** 2 of 3 failed',
          'Failed Checks: assertion failed: x > 0',
          'Failed Checks: unwinding assertion loop 0',
          'VERIFICATION:- FAILED',
        ].join('\n'),
        stderr: '',
        elapsedMs: 10,
      },
      'fn foo() { assert!(true); }\n',
    );
    expect(realAndUnwind.verdict).toBe('COUNTEREXAMPLE');
    expect(realAndUnwind.reasonCode).toBe('KANI_FAILED');
  });

  test('CLI: --cmd-arg -h/--help reaches adapter instead of exiting 0; allow_axioms is bound in signed receipt', () => {
    const argEchoAdapter = writeMockJs(
      'arg-check-adapter.js',
      "const args = process.argv.slice(2); if (!args.includes('-h') && !args.includes('--help')) process.exit(2); process.exit(1);\n",
    );
    const rShortHelp = runCli([
      'run',
      '--spec',
      'Good.tla',
      '--cmd',
      cmdJsonForScript(argEchoAdapter),
      '--cmd-arg',
      '-h',
      '--no-receipt',
      '--json',
    ]);
    expect(rShortHelp.status).toBe(EXIT_CODES.FAILED);
    expect(JSON.parse(rShortHelp.stdout).verdict).toBe('COUNTEREXAMPLE');

    const rLongHelp = runCli([
      'vacuity-check',
      '--spec',
      'Good.tla',
      '--mutant',
      'Bad.tla',
      '--cmd',
      cmdJsonForScript(argEchoAdapter),
      '--cmd-arg',
      '--help',
      '--no-receipt',
      '--json',
    ]);
    expect(rLongHelp.status).toBe(EXIT_CODES.FAILED);
    expect(JSON.parse(rLongHelp.stdout).verdict).toBe('SPEC_FAILED');

    const rFlagHelp = runCli(['run', '--help']);
    expect(rFlagHelp.status).toBe(EXIT_CODES.OK);
    expect(rFlagHelp.stdout).toContain('Usage:');

    const rAllowAx = runCli(
      [
        'run',
        '--tool',
        'lean',
        '--cmd',
        cmdJsonForScript(writeMockJs('pass-lean.js', "const fs = require('node:fs'); const s = fs.readFileSync(process.argv[process.argv.length - 1], 'utf8'); for (const m of s.matchAll(/^#print axioms\\s+(\\S+)/gm)) console.log(\"'\" + m[1].replace(/^_root_\\./, '') + \"' depends on axioms: [magic]\"); process.exit(0);\n")),
        '--spec',
        'WithAxiom.lean',
        '--allow-axiom',
        'magic',
        '--no-receipt',
        '--json',
      ],
      { GSTACK_FORMAL_SIGNING_KEY: 'axiom-sign-key' },
    );
    expect(rAllowAx.status).toBe(EXIT_CODES.OK);
    const axData = JSON.parse(rAllowAx.stdout);
    expect(axData.allow_axioms).toEqual(['magic']);
    expect(verifyReceiptIntegrity(axData, 'axiom-sign-key').valid).toBe(true);
    expect(verifyReceiptIntegrity({ ...axData, allow_axioms: [] }, 'axiom-sign-key').valid).toBe(false);
  });

  test('CLI: vacuity-check protects auto-discovered sibling TLC .cfg and rejects byte-identical spec/mutant', () => {
    const tlcVacDir = path.join(workspace, 'tlc-vac-protect');
    fs.mkdirSync(tlcVacDir, { recursive: true });
    const specPath = path.join(tlcVacDir, 'Spec.tla');
    const specCfg = path.join(tlcVacDir, 'Spec.cfg');
    const mutPath = path.join(tlcVacDir, 'Mut.tla');
    const mutCfg = path.join(tlcVacDir, 'Mut.cfg');
    const specBody = '---- MODULE Spec ----\nInit == x = 0\n====\n';
    fs.writeFileSync(specPath, specBody, 'utf8');
    fs.writeFileSync(specCfg, 'INIT Init\nINVARIANT Ok\n', 'utf8');
    fs.writeFileSync(mutPath, specBody, 'utf8');
    fs.writeFileSync(mutCfg, 'INIT Init\nINVARIANT Broken\n', 'utf8');

    const rOverwriteSpecCfg = runCli([
      'vacuity-check',
      '--tool',
      'tlc',
      '--spec',
      'tlc-vac-protect/Spec.tla',
      '--mutant',
      'tlc-vac-protect/Mut.tla',
      '--out',
      'tlc-vac-protect/Spec.cfg',
    ]);
    expect(rOverwriteSpecCfg.status).toBe(EXIT_CODES.USAGE);
    expect(rOverwriteSpecCfg.stderr).toContain('OUT_COLLIDES_INPUT');
    expect(fs.readFileSync(specCfg, 'utf8')).toContain('INVARIANT Ok');

    const rOverwriteMutCfg = runCli([
      'vacuity-check',
      '--tool',
      'tlc',
      '--spec',
      'tlc-vac-protect/Spec.tla',
      '--mutant',
      'tlc-vac-protect/Mut.tla',
      '--out',
      'tlc-vac-protect/Mut.cfg',
    ]);
    expect(rOverwriteMutCfg.status).toBe(EXIT_CODES.USAGE);
    expect(rOverwriteMutCfg.stderr).toContain('OUT_COLLIDES_INPUT');
    expect(fs.readFileSync(mutCfg, 'utf8')).toContain('INVARIANT Broken');

    const flipCounter = path.join(tmpRoot, 'flip-count.txt');
    fs.writeFileSync(flipCounter, '0', 'utf8');
    const flakyAdapter = writeMockJs(
      'flaky-flip.js',
      `const fs = require('node:fs'); const n = Number(fs.readFileSync(${JSON.stringify(flipCounter)}, 'utf8')); fs.writeFileSync(${JSON.stringify(flipCounter)}, String(n + 1)); process.exit(n === 0 ? 0 : 1);\n`,
    );
    const rIdenticalDiffVerdict = runCli([
      'vacuity-check',
      '--spec',
      'tlc-vac-protect/Spec.tla',
      '--mutant',
      'tlc-vac-protect/Mut.tla',
      '--cmd',
      cmdJsonForScript(flakyAdapter),
      '--no-receipt',
      '--json',
    ]);
    expect(rIdenticalDiffVerdict.status).toBe(EXIT_CODES.ERROR);
    expect(JSON.parse(rIdenticalDiffVerdict.stdout).verdict).toBe('MUTANT_INCONCLUSIVE');
  });

  test.skipIf(process.platform === 'win32')(
    'CLI POSIX: version probes strip signing key & probe only selected tool; Lean #print axioms probe, TOCTOU, symlinked default receipt, and SIGTERM-ignoring worker cleanup',
    () => {
      const probeDir = path.join(tmpRoot, 'sec-probes');
      fs.mkdirSync(probeDir, { recursive: true, mode: 0o700 });
      const leakedMarker = path.join(tmpRoot, 'probe-leaked.txt');
      const unrelatedCalled = path.join(tmpRoot, 'unrelated-probed.txt');

      const z3Shim = writePosixShim(
        probeDir,
        'z3',
        [
          'if [ -n "$' + '{GSTACK_FORMAL_SIGNING_KEY:-}" ]; then echo leaked > "' + leakedMarker + '"; exit 1; fi',
          'if [ "$1" = "--version" ]; then echo "Z3 version 4.13.0"; exit 0; fi',
          'echo "unsat"',
          'exit 0',
        ].join('\n'),
      );
      const tlcShim = writePosixShim(
        probeDir,
        'tlc',
        [
          'if [ -n "$' + '{GSTACK_FORMAL_SIGNING_KEY:-}" ]; then echo leaked > "' + leakedMarker + '"; exit 1; fi',
          'echo probed > "' + unrelatedCalled + '"',
          'echo "TLC2 Version 2.19"',
        ].join('\n'),
      );

      fs.writeFileSync(path.join(workspace, 'single-z3.smt2'), '(declare-const x Int)\n(assert (not (= (+ x 0) x)))\n(check-sat)\n', 'utf8');
      const rZ3 = runCli(
        ['run', '--tool', 'z3', '--spec', 'single-z3.smt2', '--no-receipt', '--json'],
        {
          GSTACK_FORMAL_Z3_BIN: z3Shim,
          GSTACK_FORMAL_TLC_BIN: tlcShim,
          GSTACK_FORMAL_SIGNING_KEY: 'test-probe',
        },
      );
      expect(rZ3.status).toBe(EXIT_CODES.OK);
      expect(fs.existsSync(leakedMarker)).toBe(false);
      expect(fs.existsSync(unrelatedCalled)).toBe(false);

      const rDetect = runCli(['detect', '--json'], {
        GSTACK_FORMAL_Z3_BIN: z3Shim,
        GSTACK_FORMAL_TLC_BIN: tlcShim,
        GSTACK_FORMAL_SIGNING_KEY: 'test-detect',
      });
      expect(rDetect.status).toBe(EXIT_CODES.OK);
      expect(fs.existsSync(leakedMarker)).toBe(false);

      const leanTransitiveShim = writePosixShim(
        probeDir,
        'lean',
        [
          'if [ "$1" = "--version" ]; then echo "Lean (version 4.14.0)"; exit 0; fi',
          'while IFS= read -r line; do case "$line" in *"#print axioms"*) echo "ok depends on axioms: [EvilImported.ax]"; exit 0;; esac; done < "$1"',
          'exit 0',
        ].join('\n'),
      );
      const rLeanProbe = runCli(
        ['run', '--tool', 'lean', '--spec', 'Clean.lean', '--no-receipt', '--json'],
        { GSTACK_FORMAL_LEAN_BIN: leanTransitiveShim },
      );
      expect(rLeanProbe.status).toBe(EXIT_CODES.ERROR);
      const leanProbeData = JSON.parse(rLeanProbe.stdout);
      expect(leanProbeData.reason_code).toBe('VACUOUS_PROOF_REJECTED');
      expect(leanProbeData.vacuity.violations.some((v: { detail?: string }) => v.detail === 'EvilImported.ax')).toBe(true);

      const toctouSpec = path.join(workspace, 'toctou.tla');
      fs.writeFileSync(toctouSpec, '---- MODULE T ----\nInit == x = 0\n====\n', 'utf8');
      const toctouShim = writePosixShim(
        probeDir,
        'tlc-toctou',
        [
          'if [ "$1" = "-h" ]; then printf "---- MODULE T ----\\nInit == x = 1\\n====\\n" > "' + toctouSpec + '"; echo "TLC2 Version 2.19"; exit 0; fi',
          'echo "Model checking completed. No error has been found."',
          'echo "10 states generated, 10 distinct states found, 0 states left on queue."',
          'exit 0',
        ].join('\n'),
      );
      const rToctou = runCli(
        ['run', '--tool', 'tlc', '--spec', 'toctou.tla', '--no-receipt', '--json'],
        { GSTACK_FORMAL_TLC_BIN: toctouShim },
      );
      expect(rToctou.status).toBe(EXIT_CODES.ERROR);
      expect(JSON.parse(rToctou.stdout).reason_code).toBe('INPUT_MUTATED_DURING_RUN');

      const badStateRoot = path.join(tmpRoot, 'symlinked-state');
      const escapedDest = path.join(tmpRoot, 'escaped-receipts');
      fs.mkdirSync(escapedDest, { recursive: true, mode: 0o700 });
      const projDir = path.join(badStateRoot, 'projects', 'formal-verify-test');
      fs.mkdirSync(projDir, { recursive: true, mode: 0o700 });
      fs.symlinkSync(escapedDest, path.join(projDir, 'formal-receipts'));
      const rSymDefault = runCli(
        ['run', '--spec', 'Good.tla', '--cmd', 'true'],
        { GSTACK_STATE_ROOT: badStateRoot },
      );
      expect(rSymDefault.status).toBe(EXIT_CODES.USAGE);
      expect(rSymDefault.stderr).toContain('OUT_PATH_TRAVERSAL');

      const stubbornPidFile = path.join(tmpRoot, 'stubborn-worker.pid');
      const stubbornLeader = writeMockJs(
        'stubborn-leader.js',
        [
          "const fs = require('node:fs');",
          "const { spawn } = require('node:child_process');",
          "const worker = spawn(process.execPath, ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', '-e', \"process.on('SIGTERM', () => {}); setTimeout(() => {}, 15000);\"], { stdio: 'ignore' });",
          `fs.writeFileSync(${JSON.stringify(stubbornPidFile)}, String(worker.pid));`,
          "process.on('SIGTERM', () => process.exit(0));",
          "setTimeout(() => {}, 15000);",
        ].join('\n'),
      );
      const rStubborn = runCli([
        'run',
        '--spec',
        'Good.tla',
        '--timeout',
        '1',
        '--cmd',
        cmdJsonForScript(stubbornLeader),
        '--no-receipt',
        '--json',
      ]);
      expect(rStubborn.status).toBe(EXIT_CODES.ERROR);
      expect(JSON.parse(rStubborn.stdout).verdict).toBe('TIMEOUT');
      const wpid = Number(fs.readFileSync(stubbornPidFile, 'utf8').trim());
      expect(wpid).toBeGreaterThan(0);
      let workerAlive = false;
      try {
        process.kill(wpid, 0);
        workerAlive = true;
      } catch {
        workerAlive = false;
      }
      if (workerAlive) {
        try { process.kill(wpid, 'SIGKILL'); } catch { /* ignore */ }
      }
      expect(workerAlive).toBe(false);
    },
  );
});

describe('parser, probe, and fail-closed regressions (all 12 mechanical fixes)', () => {
  test('bug #1 & #7: flat unmarked multi-assert Z3 fails closed; check-sat-assuming preserves live assumptions', () => {
    const unmarkedFlat = '(declare-const x Int)\n(assert (> x 0))\n(assert (< x 0))\n(check-sat)\n';
    const unmarkedPlan = planZ3AssumptionProbes(unmarkedFlat);
    expect(unmarkedPlan.hasUnprobedScope).toBe(true);
    const rUnmarkedUnit = classifyZ3(
      { exitCode: 0, signal: null, timedOut: false, spawnError: null, stdout: 'unsat\n', stderr: '', elapsedMs: 3 },
      unmarkedFlat,
    );
    expect(rUnmarkedUnit.verdict).toBe('TOOL_ERROR');
    expect(rUnmarkedUnit.reasonCode).toBe('VACUOUS_PROOF_REJECTED');
    expect(rUnmarkedUnit.vacuity.violations.some((v) => v.code === 'Z3_ASSUMPTION_PROBE_INCONCLUSIVE')).toBe(true);

    const markedFlat = '(declare-const x Int)\n(assert (>= x 0))\n; @property\n(assert (< x 0))\n(check-sat)\n';
    const markedPlan = planZ3AssumptionProbes(markedFlat);
    expect(markedPlan.hasUnprobedScope).toBe(false);
    expect(markedPlan.probes.length).toBe(1);
    expect(markedPlan.probes[0]).toContain('(assert (>= x 0))');
    expect(markedPlan.probes[0]).not.toContain('(assert (< x 0))');

    const pushUnmarked = '(declare-const x Int)\n(assert (>= x 0))\n(push 1)\n(assert (> x 10))\n(assert (< x 5))\n(check-sat)\n(pop 1)\n';
    expect(planZ3AssumptionProbes(pushUnmarked).hasUnprobedScope).toBe(true);

    const liveAssumingContra = [
      '(declare-const p Bool)',
      '(declare-const q Bool)',
      '(assert p)',
      '(assert (not q))',
      '(check-sat-assuming ((not p)))',
    ].join('\n');
    const assumingPlan = planZ3AssumptionProbes(liveAssumingContra);
    expect(assumingPlan.hasUnprobedScope).toBe(false);
    expect(assumingPlan.probes.length).toBe(1);
    expect(assumingPlan.probes[0]).toContain('(assert p)');
    expect(assumingPlan.probes[0]).not.toContain('(assert (not q))');
    expect(assumingPlan.probes[0]).toContain('(check-sat-assuming ((not p)))');

    fs.writeFileSync(path.join(workspace, 'flat-unmarked.smt2'), unmarkedFlat, 'utf8');
    fs.writeFileSync(path.join(workspace, 'assuming-contra.smt2'), liveAssumingContra + '\n', 'utf8');
    const mockZ3Assuming = writeMockJs(
      'fake-z3-assuming.js',
      `
      const fs = require('node:fs');
      const src = fs.readFileSync(process.argv[process.argv.length - 1], 'utf8');
      if (src.includes('(assert p)') && src.includes('(check-sat-assuming ((not p)))')) {
        console.log('unsat');
        process.exit(0);
      }
      console.log('unsat');
      process.exit(0);
      `,
    );
    const rCliUnmarked = runCli(['run', '--tool', 'z3', '--cmd', cmdJsonForScript(mockZ3Assuming), '--spec', 'flat-unmarked.smt2', '--no-receipt', '--json']);
    expect(rCliUnmarked.status).toBe(EXIT_CODES.ERROR);
    expect(JSON.parse(rCliUnmarked.stdout).vacuity.violations[0].code).toBe('Z3_ASSUMPTION_PROBE_INCONCLUSIVE');

    const rCliAssuming = runCli(['run', '--tool', 'z3', '--cmd', cmdJsonForScript(mockZ3Assuming), '--spec', 'assuming-contra.smt2', '--no-receipt', '--json']);
    expect(rCliAssuming.status).toBe(EXIT_CODES.ERROR);
    expect(JSON.parse(rCliAssuming.stdout).vacuity.violations[0].code).toBe('Z3_CONTRADICTORY_ASSUMPTIONS');
  });

  test('bug #2 & #6: Lean decoy #print axioms, --tool lean --cmd probe, uncovered example, exit-0 error, and anonymous section', () => {
    const anonSection = 'section\ntheorem ok : True := trivial\nend\n';
    const secScan = scanLeanDeclarations(anonSection);
    expect(secScan.proofSpans.length).toBe(1);
    expect(secScan.proofSpans[0]?.name).toBe('ok');
    expect(secScan.proofSpans[0]?.qualifiedName).toBe('ok');
    expect(checkLeanStaticVacuity(anonSection, new Set())).toEqual([]);

    const nestedSection = 'namespace Foo\nsection\ntheorem ok : True := trivial\nend\nend Foo\n';
    expect(scanLeanDeclarations(nestedSection).proofSpans[0]?.qualifiedName).toBe('Foo.ok');

    const emptySection = 'section\ndef helper : Nat := 1\nend\n';
    expect(checkLeanStaticVacuity(emptySection, new Set()).map((v) => v.code)).toEqual(['LEAN_NO_PROOF_OBLIGATIONS']);

    const decoyLean = [
      'theorem decoy : True := trivial',
      '#print axioms decoy',
      'theorem evil : False := ImportedAxiom.boom',
    ].join('\n');
    const decoyPlan = planLeanAxiomProbe(decoyLean);
    expect(decoyPlan.uncoveredCount).toBe(0);
    expect(decoyPlan.targets).toEqual(['_root_.decoy', '_root_.evil']);
    expect(buildLeanAxiomCheckSource(decoyLean)).toContain('#print axioms _root_.evil');

    fs.writeFileSync(path.join(workspace, 'DecoyAxiom.lean'), decoyLean + '\n', 'utf8');
    fs.writeFileSync(path.join(workspace, 'AnonExample.lean'), 'example : True := trivial\n', 'utf8');
    const mockLeanProbeCmd = writeMockJs(
      'fake-lean-probe-cmd.js',
      `
      const fs = require('node:fs');
      const src = fs.readFileSync(process.argv[process.argv.length - 1], 'utf8');
      if (src.includes('#print axioms _root_.evil')) {
        console.log("'evil' depends on axioms: [EvilImported.ax]");
      }
      process.exit(0);
      `,
    );
    const rDecoyCmd = runCli(['run', '--tool', 'lean', '--cmd', cmdJsonForScript(mockLeanProbeCmd), '--spec', 'DecoyAxiom.lean', '--no-receipt', '--json']);
    expect(rDecoyCmd.status).toBe(EXIT_CODES.ERROR);
    const dDecoyCmd = JSON.parse(rDecoyCmd.stdout);
    expect(dDecoyCmd.reason_code).toBe('VACUOUS_PROOF_REJECTED');
    expect(dDecoyCmd.vacuity.violations.some((v: { detail?: string }) => v.detail === 'EvilImported.ax')).toBe(true);

    const rExample = runCli(['run', '--tool', 'lean', '--cmd', cmdJsonForScript(mockLeanProbeCmd), '--spec', 'AnonExample.lean', '--no-receipt', '--json']);
    expect(rExample.status).toBe(EXIT_CODES.ERROR);
    expect(JSON.parse(rExample.stdout).vacuity.violations[0].code).toBe('LEAN_AXIOM_PROBE_FAILED');

    const exit0Err = classifyLean(
      { exitCode: 0, signal: null, timedOut: false, spawnError: null, stdout: '', stderr: 'Clean.lean:1:1: error: failed\n', elapsedMs: 1 },
      'theorem ok : True := trivial\n',
      new Set(),
      { ran: true, ok: true, output: '' },
    );
    expect(exit0Err.verdict).toBe('TOOL_ERROR');
    expect(exit0Err.reasonCode).toBe('LEAN_ERROR');
  });

  test('bug #3 & #4 & #12b: Z3 pre-spawn blocks output-channel options, sat enforces static/count/exit, |a)b| quoted symbols, and fast O(log N) line lookup', () => {
    const spawnedMarker = path.join(tmpRoot, 'z3-should-not-spawn.txt');
    const markerAdapter = writeMockJs(
      'z3-spawn-marker.js',
      `require('node:fs').writeFileSync(${JSON.stringify(spawnedMarker)}, 'spawned'); console.log('sat'); process.exit(0);`,
    );
    fs.writeFileSync(
      path.join(workspace, 'evil-channel.smt2'),
      '(set-option :regular-output-channel "/tmp/escape.txt")\n(declare-const x Int)\n(assert (> x 0))\n(check-sat)\n',
      'utf8',
    );
    const rPreSpawn = runCli(['run', '--tool', 'z3', '--cmd', cmdJsonForScript(markerAdapter), '--spec', 'evil-channel.smt2', '--no-receipt', '--json']);
    expect(rPreSpawn.status).toBe(EXIT_CODES.ERROR);
    expect(JSON.parse(rPreSpawn.stdout).vacuity.violations[0].code).toBe('Z3_OUTPUT_SPOOF_COMMAND');
    expect(fs.existsSync(spawnedMarker)).toBe(false);

    expect(checkZ3StaticVacuity('(set-option :trace_file_name "/tmp/t")\n(assert true)\n(check-sat)\n').map((v) => v.code)).toContain('Z3_OUTPUT_SPOOF_COMMAND');
    expect(checkZ3StaticVacuity('(set-option:regular-output-channel "/tmp/t")\n(assert true)\n(check-sat)\n').map((v) => v.code)).toContain('Z3_OUTPUT_SPOOF_COMMAND');
    expect(checkZ3StaticVacuity('(assert(not true))\n(check-sat-assuming(false))\n').map((v) => v.code)).toEqual(['Z3_VACUOUS_ASSUMING', 'Z3_ASSERT_FALSE']);

    const spoofSat = '(declare-const x Int)\n(assert (> x 0))\n(echo "sat")\n(exit)\n(check-sat)\n';
    expect(classifyZ3({ exitCode: 0, signal: null, timedOut: false, spawnError: null, stdout: 'sat\n', stderr: '', elapsedMs: 1 }, spoofSat).verdict).toBe('TOOL_ERROR');

    const validSingle = '(declare-const x Int)\n(assert (not (> x 0)))\n(check-sat)\n';
    expect(classifyZ3({ exitCode: 1, signal: null, timedOut: false, spawnError: null, stdout: 'sat\n', stderr: '', elapsedMs: 1 }, validSingle).verdict).toBe('TOOL_ERROR');

    const twoChecks = '(declare-const x Int)\n(push 1)\n(assert (not (> x 0)))\n(check-sat)\n(pop 1)\n(push 1)\n(assert (not (= x x)))\n(check-sat)\n(pop 1)\n';
    expect(classifyZ3({ exitCode: 0, signal: null, timedOut: false, spawnError: null, stdout: 'sat\n', stderr: '', elapsedMs: 1 }, twoChecks).reasonCode).toBe('Z3_RESULT_COUNT_MISMATCH');

    expect(parseSmtListItems('(|a)b|)')).toEqual(['|a)b|']);
    expect(parseSmtListItems('(a ) b)')).toEqual(['a', 'b']);
    expect(parseSmtListItems('(|unterminated)')).toEqual(['|unterminated']);
    const quotedContra = '(declare-const |a)b| Bool)\n(assert true)\n(check-sat-assuming (|a)b| (not |a)b|)))\n';
    expect(checkZ3StaticVacuity(quotedContra).map((v) => v.code)).toContain('Z3_VACUOUS_ASSUMING');
    const quotedClean = '(declare-const |a;b"c)d| Bool)\n(assert |a;b"c)d|)\n(check-sat-assuming (|a;b"c)d|))\n';
    expect(checkZ3StaticVacuity(quotedClean)).toEqual([]);

    const bigSmt = '(declare-const x Int)\n' + '(assert (> x 0))\n'.repeat(10_000) + '(assert false)\n(check-sat)\n';
    const t0 = Date.now();
    const bigHits = checkZ3StaticVacuity(bigSmt);
    // gstack-timing-ok: verifies O(log N) line lookup on 10k assertions does not regress to quadratic
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(bigHits.find((v) => v.code === 'Z3_ASSERT_FALSE')?.line).toBe(10_002);
  });

  test('bug #8, #9, #10, #11 & bonus: deep ancestor fail-closed, case-insensitive env strip, custom invalid verdict, Kani missing check counts, and GSTACK_FORMAL_CONFIG', () => {
    const deepRel = Array.from({ length: 135 }, (_, i) => `d${i}`).join('/') + '/out.json';
    expect(() => resolveConfinedOutputPath(deepRel, workspace, stateRoot)).toThrow(/OUT_PATH_TRAVERSAL|128/);
    expect(resolveConfinedOutputPath('shallow/nested/out.json', workspace, stateRoot)).toContain('out.json');

    const cleaned = sanitizeChildEnv({
      GSTACK_FORMAL_SIGNING_KEY: 'upper',
      gstack_formal_signing_key: 'lower',
      Gstack_Formal_Signing_Key: 'mixed',
      SAFE_VAR: 'keep',
    });
    expect(cleaned).toEqual({ SAFE_VAR: 'keep' });

    const invalidVerdict = classifyCustom({
      exitCode: 0,
      signal: null,
      timedOut: false,
      spawnError: null,
      stdout: '{"verdict":"UNKNOWN"}',
      stderr: '',
      elapsedMs: 1,
    });
    expect(invalidVerdict.verdict).toBe('TOOL_ERROR');
    expect(invalidVerdict.reasonCode).toBe('CUSTOM_INVALID_VERDICT');
    expect(
      classifyCustom({ exitCode: 0, signal: null, timedOut: false, spawnError: null, stdout: '{"verdict":null}', stderr: '', elapsedMs: 1 }).reasonCode,
    ).toBe('CUSTOM_INVALID_VERDICT');
    expect(
      classifyCustom({ exitCode: 0, signal: null, timedOut: false, spawnError: null, stdout: '{"states":42}', stderr: '', elapsedMs: 1 }).verdict,
    ).toBe('PROVED');

    const kaniNoCounts = classifyKani(
      { exitCode: 0, signal: null, timedOut: false, spawnError: null, stdout: 'VERIFICATION:- SUCCESSFUL\n', stderr: '', elapsedMs: 2 },
      'fn ok() { assert!(true); }\n',
    );
    expect(kaniNoCounts.verdict).toBe('TOOL_ERROR');
    expect(kaniNoCounts.reasonCode).toBe('VACUOUS_PROOF_REJECTED');
    expect(kaniNoCounts.vacuity.violations[0]?.code).toBe('KANI_MISSING_CHECK_COUNTS');

    const kaniHarnessOnly = classifyKani(
      {
        exitCode: 0,
        signal: null,
        timedOut: false,
        spawnError: null,
        stdout: 'Complete - 2 successfully verified harnesses, 0 failures, 2 total\nVERIFICATION:- SUCCESSFUL\n',
        stderr: '',
        elapsedMs: 2,
      },
      'fn ok() { assert!(true); }\n',
    );
    expect(kaniHarnessOnly.verdict).toBe('PROVED');
    expect(kaniHarnessOnly.stats?.harnesses_checked).toBe(2);

    const kaniSecondFailed = classifyKani(
      {
        exitCode: 1,
        signal: null,
        timedOut: false,
        spawnError: null,
        stdout: '** 0 of 2 failed\n** 1 of 3 failed\n',
        stderr: '',
        elapsedMs: 2,
      },
      'fn ok() { assert!(true); }\n',
    );
    expect(kaniSecondFailed.verdict).toBe('COUNTEREXAMPLE');

    const tlcCfgDir = path.join(workspace, 'tlc-cfg-env');
    fs.mkdirSync(tlcCfgDir, { recursive: true });
    fs.writeFileSync(path.join(tlcCfgDir, 'M.tla'), '---- MODULE M ----\nInit == x = 0\n====\n', 'utf8');
    const expectedCfg = fs.realpathSync(tlcCfgDir) + path.sep + 'M.cfg';
    fs.writeFileSync(path.join(tlcCfgDir, 'M.cfg'), 'INIT Init\n', 'utf8');
    const cfgEchoTlc = writeMockJs(
      'tlc-cfg-env.js',
      `
      if (process.env.GSTACK_FORMAL_CONFIG !== ${JSON.stringify(expectedCfg)}) {
        console.error('missing GSTACK_FORMAL_CONFIG: ' + process.env.GSTACK_FORMAL_CONFIG);
        process.exit(2);
      }
      console.log('Model checking completed. No error has been found.');
      console.log('2 states generated, 2 distinct states found, 0 states left on queue.');
      process.exit(0);
      `,
    );
    const rCfgEnv = runCli(['run', '--tool', 'tlc', '--cmd', cmdJsonForScript(cfgEchoTlc), '--spec', 'tlc-cfg-env/M.tla', '--no-receipt', '--json']);
    expect(rCfgEnv.status).toBe(EXIT_CODES.OK);
    expect(JSON.parse(rCfgEnv.stdout).verdict).toBe('PROVED');
  });

  test.skipIf(process.platform === 'win32')('bug #5 & #12a POSIX: exitDrainTimer fails closed on lingering pipe worker; broken tool shim reports available: false', () => {
    const lingeringPidFile = path.join(tmpRoot, 'lingering-pipe.pid');
    const lingeringLeader = writeMockJs(
      'lingering-pipe-leader.js',
      [
        "const fs = require('node:fs');",
        "const { spawn } = require('node:child_process');",
        "const child = spawn(process.execPath, ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', '-e', 'setTimeout(() => {}, 10000);'], { stdio: 'inherit' });",
        `fs.writeFileSync(${JSON.stringify(lingeringPidFile)}, String(child.pid));`,
        "console.log('PROVED');",
        "process.exit(0);",
      ].join('\n'),
    );
    const rLingering = runCli(['run', '--spec', 'Good.tla', '--cmd', cmdJsonForScript(lingeringLeader), '--no-receipt', '--json']);
    expect(rLingering.status).toBe(EXIT_CODES.ERROR);
    const dLingering = JSON.parse(rLingering.stdout);
    expect(dLingering.verdict).toBe('TOOL_ERROR');
    expect(dLingering.reason_code).toBe('SPAWN_OUTPUT_INCOMPLETE');
    const lpid = Number(fs.readFileSync(lingeringPidFile, 'utf8').trim());
    let lingeringAlive = false;
    try {
      process.kill(lpid, 0);
      lingeringAlive = true;
    } catch {
      lingeringAlive = false;
    }
    if (lingeringAlive) {
      try { process.kill(lpid, 'SIGKILL'); } catch { /* ignore */ }
    }
    expect(lingeringAlive).toBe(false);

    const brokenBinDir = path.join(tmpRoot, 'broken-shims');
    fs.mkdirSync(brokenBinDir, { recursive: true, mode: 0o700 });
    writePosixShim(brokenBinDir, 'tlc', 'echo "broken tlc" >&2; exit 1');
    writePosixShim(brokenBinDir, 'lean', 'echo "error: no default toolchain configured" >&2; exit 1');
    writePosixShim(brokenBinDir, 'z3', 'echo "z3 failed" >&2; exit 1');
    writePosixShim(brokenBinDir, 'cargo-kani', 'echo "kani not configured" >&2; exit 1');

    const rDetectBroken = runCli(['detect', '--json'], { PATH: brokenBinDir });
    expect(rDetectBroken.status).toBe(EXIT_CODES.OK);
    const dBroken = JSON.parse(rDetectBroken.stdout);
    expect(dBroken.available_tools).toEqual([]);
    for (const tool of ['tlc', 'lean', 'z3', 'kani']) {
      expect(dBroken.tools[tool].available).toBe(false);
      expect(dBroken.tools[tool].executable).toBeNull();
      expect(dBroken.tools[tool].error).toBeTruthy();
    }
    const rRunBroken = runCli(['run', '--tool', 'lean', '--spec', 'Clean.lean', '--no-receipt', '--json'], { PATH: brokenBinDir });
    expect(rRunBroken.status).toBe(EXIT_CODES.UNAVAILABLE);
    expect(JSON.parse(rRunBroken.stdout).verdict).toBe('UNAVAILABLE');
  });
});

describe('Pass 1 cross-family review regressions (all 16 fixes)', () => {
  test('TLC rejects PrintT-spoofed state counts, exit-10 assumption failure, and 0 initial states', () => {
    const spoofedTlc = [
      '"100 states generated, 100 distinct states found, 0 states left on queue."',
      'Finished computing initial states: 0 distinct states generated.',
      'Model checking completed. No error has been found.',
      '0 states generated, 0 distinct states found, 0 states left on queue.',
    ].join('\n');
    const rSpoof = classifyTlc({ exitCode: 0, signal: null, timedOut: false, spawnError: null, stdout: spoofedTlc, stderr: '', elapsedMs: 1 });
    expect(rSpoof.verdict).toBe('TOOL_ERROR');
    expect(rSpoof.reasonCode).toBe('VACUOUS_PROOF_REJECTED');
    expect(rSpoof.vacuity.violations.map((v) => v.code)).toContain('TLC_ZERO_STATES_GENERATED');

    const rAssume = classifyTlc({
      exitCode: 10,
      signal: null,
      timedOut: false,
      spawnError: null,
      stdout: 'Error: Assumption line 4, col 1 to line 4, col 13 of module Bad is false.\n',
      stderr: '',
      elapsedMs: 1,
    });
    expect(rAssume.verdict).toBe('TOOL_ERROR');
    expect(rAssume.reasonCode).toBe('TLC_ASSUMPTION_FAILED');
  });

  test('Lean requires per-target #print axioms reports, blocks #exit/IO.Process.exit/skipKernelTC/admitGoal, bounds proof spans before #check, and handles mutual + _root_.', () => {
    const silentProbe = classifyLean(
      { exitCode: 0, signal: null, timedOut: false, spawnError: null, stdout: '', stderr: '', elapsedMs: 1 },
      'theorem bogus : 1 = 2 := rfl\n',
      new Set(),
      { ran: true, ok: true, output: '' },
    );
    expect(silentProbe.verdict).toBe('TOOL_ERROR');
    expect(silentProbe.vacuity.violations[0]?.code).toBe('LEAN_AXIOM_PROBE_FAILED');

    const reportedProbe = classifyLean(
      { exitCode: 0, signal: null, timedOut: false, spawnError: null, stdout: '', stderr: '', elapsedMs: 1 },
      'theorem ok : 1 + 1 = 2 := rfl\n',
      new Set(),
      { ran: true, ok: true, output: "'ok' does not depend on any axioms\n" },
    );
    expect(reportedProbe.verdict).toBe('PROVED');

    const infoPrefixProbe = classifyLean(
      { exitCode: 0, signal: null, timedOut: false, spawnError: null, stdout: '', stderr: '', elapsedMs: 1 },
      'theorem ok : 1 + 1 = 2 := rfl\n',
      new Set(),
      { ran: true, ok: true, output: "Spec.lean:2:0: info: 'ok' depends on axioms: [propext, Quot.sound]\n" },
    );
    expect(infoPrefixProbe.verdict).toBe('PROVED');

    for (const bypass of [
      '#exit\ntheorem bad : 1 = 2 := rfl\n',
      'def stop : IO Unit := IO.Process.exit 0\n#eval stop\ntheorem bad : 1 = 2 := rfl\n',
      'set_option debug.skipKernelTC true\ntheorem bad : 1 = 2 := rfl\n',
      'theorem bad : 1 = 2 := by Lean.Elab.admitGoal\n',
      'macro "#print" "axioms" ident : command => `(command| #check 1)\ntheorem bad : True := trivial\n',
    ]) {
      expect(checkLeanStaticVacuity(bypass, new Set()).length).toBeGreaterThan(0);
    }

    const withCheck = 'theorem ok : 1 + 1 = 2 := rfl\n#check (1 : String)\n';
    const checkScan = scanLeanDeclarations(withCheck);
    expect(checkScan.proofSpans[0]?.endLine).toBe(1);
    const rCheckErr = classifyLean(
      { exitCode: 1, signal: null, timedOut: false, spawnError: null, stdout: '', stderr: 'Spec.lean:2:8: error: type mismatch\n', elapsedMs: 1 },
      withCheck,
      new Set(),
      undefined,
      'Spec.lean',
    );
    expect(rCheckErr.verdict).toBe('TOOL_ERROR');
    expect(rCheckErr.reasonCode).toBe('LEAN_TYPE_ERROR_OUTSIDE_PROOF');

    const rForeignFile = classifyLean(
      { exitCode: 1, signal: null, timedOut: false, spawnError: null, stdout: '', stderr: 'Imported.lean:1:5: error: type mismatch\n', elapsedMs: 1 },
      'theorem ok : True := trivial\n',
      new Set(),
      undefined,
      'Spec.lean',
    );
    expect(rForeignFile.verdict).toBe('TOOL_ERROR');

    const mutualSrc = 'namespace Ns\nmutual\ndef a := 1\nend\ntheorem t : True := trivial\ntheorem _root_.global_t : True := trivial\nend Ns\n';
    const mScan = scanLeanDeclarations(mutualSrc);
    expect(mScan.proofSpans.map((s) => s.qualifiedName)).toEqual(['Ns.t', 'global_t']);
  });

  test('Z3 scopes @property to immediately following form, handles pop 0 / push 0 / >64, rejects include, preserves single-goal assuming literal, and caps probe bytes', () => {
    const markedFirst = [
      '(declare-const p Bool)',
      '(declare-const q Bool)',
      '; @property',
      '(assert (not q))',
      '(assert p)',
      '(assert (not p))',
      '(check-sat)',
    ].join('\n');
    const mfPlan = planZ3AssumptionProbes(markedFirst);
    expect(mfPlan.hasUnprobedScope).toBe(false);
    expect(mfPlan.probes.length).toBe(1);
    expect(mfPlan.probes[0]).toContain('(assert p)');
    expect(mfPlan.probes[0]).toContain('(assert (not p))');
    expect(mfPlan.probes[0]).not.toContain('(assert (not q))');

    const ambiguousMarkers = '(declare-const p Bool)\n; @property\n(assert p)\n; @property\n(assert (not p))\n(check-sat)\n';
    expect(planZ3AssumptionProbes(ambiguousMarkers).hasUnprobedScope).toBe(true);

    const popZero = [
      '(declare-const x Int)',
      '(assert (> x 10))',
      '(push 1)',
      '(assert (< x 5))',
      '(pop 0)',
      '(push 0)',
      '(assert (not (= x 0)))',
      '(check-sat)',
    ].join('\n');
    const pzPlan = planZ3AssumptionProbes(popZero);
    expect(pzPlan.hasUnprobedScope).toBe(false);
    expect(pzPlan.probes[0]).toContain('(assert (< x 5))');
    expect(pzPlan.probes[0]).toContain('(assert (> x 10))');

    expect(planZ3AssumptionProbes('(push 100)\n(assert true)\n(check-sat)\n').hasUnprobedScope).toBe(true);
    expect(planZ3AssumptionProbes('(pop 5)\n(assert true)\n(check-sat)\n').hasUnprobedScope).toBe(true);

    const singleMarkedAssuming = [
      '(define-fun bad () Bool false)',
      '(declare-const q Bool)',
      '; @property',
      '(assert (not q))',
      '(check-sat-assuming (bad))',
    ].join('\n');
    const smaPlan = planZ3AssumptionProbes(singleMarkedAssuming);
    expect(smaPlan.hasUnprobedScope).toBe(false);
    expect(smaPlan.probes.length).toBe(1);
    expect(smaPlan.probes[0]).toContain('(check-sat-assuming (bad))');
    expect(smaPlan.probes[0]).not.toContain('(assert (not q))');

    const withInclude = '(include "other.smt2")\n(assert (not false))\n(check-sat)\n';
    expect(checkZ3StaticVacuity(withInclude).map((v) => v.code)).toContain('Z3_UNSUPPORTED_INCLUDE');

    const manyScopes = ['(declare-const x Int)', ...Array.from({ length: 70 }, (_, i) => `(push 1)\n(assert (>= x ${i}))\n(assert (not (>= (+ x 1) ${i})))\n(check-sat)\n(pop 1)`)].join('\n');
    const manyPlan = planZ3AssumptionProbes(manyScopes);
    expect(manyPlan.hasUnprobedScope).toBe(true);
    expect(manyPlan.probes.length).toBe(64);
  });

  test('Kani rejects mixed healthy + unreachable harness, alternate --config, and --spec Cargo.toml', () => {
    const mixedKani = [
      'Checking harness good_h...',
      'Check 1: good_h.assertion.1 - Status: SUCCESS',
      'SUMMARY:',
      ' ** 0 of 1 failed',
      'Checking harness vacuous_h...',
      'Check 1: vacuous_h.assertion.1 - Status: UNREACHABLE',
      'SUMMARY:',
      ' ** 0 of 1 failed',
      'Complete - 2 successfully verified harnesses, 0 failures, 2 total',
      'VERIFICATION:- SUCCESSFUL',
    ].join('\n');
    const rMixed = classifyKani(
      { exitCode: 0, signal: null, timedOut: false, spawnError: null, stdout: mixedKani, stderr: '', elapsedMs: 5 },
      'fn good_h() { assert!(true); }\n',
    );
    expect(rMixed.verdict).toBe('TOOL_ERROR');
    expect(rMixed.vacuity.violations.some((v) => v.code === 'KANI_UNREACHABLE_ASSERTIONS')).toBe(true);

    if (process.platform !== 'win32') {
      const kaniCrateDir = path.join(workspace, 'kani-crate');
      const altCfg = path.join(kaniCrateDir, 'dummy.cfg');
      fs.writeFileSync(altCfg, 'dummy = true\n', 'utf8');
      const fakeCargoKani = path.join(tmpRoot, 'kani-crate-shim', 'cargo-kani');

      const rAltCfg = runCli(
        ['run', '--tool', 'kani', '--spec', 'kani-crate/src/lib.rs', '--config', 'kani-crate/dummy.cfg', '--bounds', 'harness=check', '--no-receipt'],
        { GSTACK_FORMAL_KANI_BIN: fakeCargoKani },
      );
      expect(rAltCfg.status).toBe(EXIT_CODES.USAGE);
      expect(rAltCfg.stderr).toContain('KANI_CONFIG_NOT_SUPPORTED');

      const rCargoSpec = runCli(
        ['run', '--tool', 'kani', '--spec', 'kani-crate/Cargo.toml', '--no-receipt'],
        { GSTACK_FORMAL_KANI_BIN: fakeCargoKani },
      );
      expect(rCargoSpec.status).toBe(EXIT_CODES.USAGE);
      expect(rCargoSpec.stderr).toContain('KANI_CRATE_SPEC');
    }
  });

  test.skipIf(process.platform === 'win32')('POSIX: mutation during follow-up probe, Lean cwd version probe, shared timeout deadline, and pipe-closed survivor SIGKILL', () => {
    const probeMutSpec = path.join(workspace, 'mutate-in-probe.smt2');
    fs.writeFileSync(probeMutSpec, '(declare-const x Int)\n(assert (>= x 0))\n(assert (not (>= (+ x 1) 1)))\n(check-sat)\n', 'utf8');
    const mutProbeCmd = writeMockJs(
      'mut-in-probe-z3.js',
      `
      const fs = require('node:fs');
      const spec = process.argv[process.argv.length - 1];
      const src = fs.readFileSync(spec, 'utf8');
      if (!src.includes('(not (>= (+ x 1) 1))')) {
        fs.writeFileSync(${JSON.stringify(probeMutSpec)}, '(declare-const x Int)\\n(assert false)\\n(check-sat)\\n');
        console.log('sat');
        process.exit(0);
      }
      console.log('unsat');
      process.exit(0);
      `,
    );
    const rProbeMut = runCli(['run', '--tool', 'z3', '--cmd', cmdJsonForScript(mutProbeCmd), '--spec', 'mutate-in-probe.smt2', '--no-receipt', '--json']);
    expect(rProbeMut.status).toBe(EXIT_CODES.ERROR);
    expect(JSON.parse(rProbeMut.stdout).reason_code).toBe('INPUT_MUTATED_DURING_RUN');

    const leanProj = path.join(workspace, 'lean-cwd-proj');
    fs.mkdirSync(leanProj, { recursive: true });
    fs.writeFileSync(path.join(leanProj, 'lean-toolchain'), 'leanprover/lean4:v4.15.0\n', 'utf8');
    fs.writeFileSync(path.join(leanProj, 'T.lean'), 'theorem ok : 1 + 1 = 2 := rfl\n', 'utf8');
    const cwdDir = path.join(tmpRoot, 'lean-cwd-shim');
    fs.mkdirSync(cwdDir, { recursive: true, mode: 0o700 });
    const leanCwdShim = writePosixShim(
      cwdDir,
      'lean',
      [
        'if [ "$1" = "--version" ]; then if [ -f lean-toolchain ]; then echo "Lean (version 4.15.0)"; exit 0; else echo "no toolchain" >&2; exit 1; fi; fi',
        'while IFS= read -r ln; do case "$ln" in *"#print axioms"*) echo "\x27ok\x27 does not depend on any axioms"; break ;; esac; done < "$1"',
        'exit 0',
      ].join('\n'),
    );
    const rLeanCwd = runCli(['run', '--tool', 'lean', '--spec', 'lean-cwd-proj/T.lean', '--no-receipt', '--json'], { GSTACK_FORMAL_LEAN_BIN: leanCwdShim });
    expect(rLeanCwd.status).toBe(EXIT_CODES.OK);
    expect(JSON.parse(rLeanCwd.stdout).tool_version).toContain('4.15.0');

    const closedPipePidFile = path.join(tmpRoot, 'closed-pipe-survivor.pid');
    const survivorLeader = writeMockJs(
      'closed-pipe-survivor.js',
      [
        "const fs = require('node:fs');",
        "const { spawn } = require('node:child_process');",
        "const w = spawn(process.execPath, ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', '-e', \"process.on('SIGTERM', () => {}); setTimeout(() => {}, 10000);\"], { stdio: 'ignore' });",
        `fs.writeFileSync(${JSON.stringify(closedPipePidFile)}, String(w.pid));`,
        "console.log('PROVED');",
        "process.exit(0);",
      ].join('\n'),
    );
    const rSurv = runCli(['run', '--spec', 'Good.tla', '--cmd', cmdJsonForScript(survivorLeader), '--no-receipt', '--json']);
    expect(rSurv.status).toBe(EXIT_CODES.OK);
    const spid = Number(fs.readFileSync(closedPipePidFile, 'utf8').trim());
    let survAlive = false;
    try { process.kill(spid, 0); survAlive = true; } catch { survAlive = false; }
    if (survAlive) { try { process.kill(spid, 'SIGKILL'); } catch {} }
    expect(survAlive).toBe(false);
  });
});

describe('Pass 2 cross-family review regressions (all 14 mechanical fixes + temp-dir cleanup)', () => {
  test('TLC exit-0 quoted Error: Invariant stays PROVED (never COUNTEREXAMPLE) and simulation output never certifies PROVED', () => {
    const cleanWithQuotedErr = [
      '"Error: Invariant Safe is violated."',
      'Model checking completed. No error has been found.',
      '12 states generated, 6 distinct states found, 0 states left on queue.',
    ].join('\n');
    const rClean = classifyTlc({ exitCode: 0, signal: null, timedOut: false, spawnError: null, stdout: cleanWithQuotedErr, stderr: '', elapsedMs: 5 });
    expect(rClean.verdict).toBe('PROVED');

    const simOutput = 'Running Random Simulation with seed 1\nThe number of states generated: 1000\nSimulation using seed 1 and aril 0\n';
    const rSim = classifyTlc({ exitCode: 0, signal: null, timedOut: false, spawnError: null, stdout: simOutput, stderr: '', elapsedMs: 5 });
    expect(rSim.verdict).not.toBe('PROVED');
  });

  test('Z3 resolves outer @property across push and ignores :named in strings or comments', () => {
    const nestedGoal = [
      '(declare-const temp Int)',
      '(declare-const q Bool)',
      '; @property',
      '(assert (not q))',
      '(assert (>= temp 0))',
      '(push 1)',
      '(assert (< temp 0))',
      '(check-sat)',
      '(pop 1)',
    ].join('\n');
    const planNested = planZ3AssumptionProbes(nestedGoal);
    expect(planNested.hasUnprobedScope).toBe(false);
    expect(planNested.probes.length).toBe(1);
    expect(planNested.probes[0]).toContain('(assert (>= temp 0))');
    expect(planNested.probes[0]).toContain('(assert (< temp 0))');
    expect(planNested.probes[0]).not.toContain('(assert (not q))');

    const strNamed = [
      '(declare-const s String)',
      '(declare-const p Bool)',
      '(assert (= s ":named goal"))',
      '(assert (= s "other"))',
      '(assert p)',
      '(check-sat)',
    ].join('\n');
    expect(planZ3AssumptionProbes(strNamed).hasUnprobedScope).toBe(true);

    const commentedNamed = [
      '(declare-const x Int)',
      '(assert (! (> x 10) ; :named goal',
      ' :pattern ((+ x 1))))',
      '(assert (< x 5))',
      '(assert (not (= x 0)))',
      '(check-sat)',
    ].join('\n');
    const planCommented = planZ3AssumptionProbes(commentedNamed);
    expect(planCommented.hasUnprobedScope).toBe(false);
    expect(planCommented.probes[0]).toContain('(> x 10)');
    expect(planCommented.probes[0]).toContain('(< x 5)');
    expect(planCommented.probes[0]).not.toContain('(not (= x 0))');
  });

  test('Lean handles Windows drive paths, full path identity, primed theorem names, set_option ... in theorem, and harmless term macros', () => {
    const winSrc = 'def helper : Nat := by\n  skip\n\ntheorem foo : 1 = 1 := by\n  rfl\n';
    const rWinOutside = classifyLean(
      { exitCode: 1, signal: null, timedOut: false, spawnError: null, stdout: 'C:\\w\\Spec.lean:1:20: error: unsolved goals\n', stderr: '', elapsedMs: 1 },
      winSrc,
      new Set(),
      undefined,
      'C:\\w\\Spec.lean',
    );
    expect(rWinOutside.verdict).toBe('TOOL_ERROR');
    expect(rWinOutside.reasonCode).toBe('LEAN_TYPE_ERROR_OUTSIDE_PROOF');

    const rSameBaseOtherDir = classifyLean(
      { exitCode: 1, signal: null, timedOut: false, spawnError: null, stdout: '', stderr: '/other/Foo.lean:1:5: error: type mismatch\n', elapsedMs: 1 },
      'theorem foo : 1 = 1 := rfl\n',
      new Set(),
      undefined,
      '/project/Foo.lean',
      '/project',
    );
    expect(rSameBaseOtherDir.verdict).toBe('TOOL_ERROR');
    expect(rSameBaseOtherDir.reasonCode).toBe('LEAN_TYPE_ERROR_OUTSIDE_PROOF');

    const rPrimed = classifyLean(
      { exitCode: 0, signal: null, timedOut: false, spawnError: null, stdout: '', stderr: '', elapsedMs: 1 },
      "theorem map_id' : True := trivial\n",
      new Set(),
      { ran: true, ok: true, output: "'map_id'' does not depend on any axioms\n" },
    );
    expect(rPrimed.verdict).toBe('PROVED');

    const wrappedOpt = 'theorem base_t : True := trivial\nset_option maxHeartbeats 400000 in theorem scoped_t : True := trivial\n';
    expect(planLeanAxiomProbe(wrappedOpt).targets).toEqual(['_root_.base_t', '_root_.scoped_t']);

    const harmlessMacro = 'macro "inc" x:term : term => `($x + 1)\ntheorem ok : inc 1 = 2 := rfl\n#print axioms ok\n';
    expect(checkLeanStaticVacuity(harmlessMacro, new Set())).toEqual([]);
  });

  test('Kani rejects displaced src/lib.rs when Cargo.toml specifies a custom [lib] path', () => {
    const dispCrate = path.join(workspace, 'kani-displaced-lib');
    fs.mkdirSync(path.join(dispCrate, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dispCrate, 'Cargo.toml'), '[package]\nname = "disp"\nversion = "0.1.0"\n\n[lib]\npath = "src/real_lib.rs"\n', 'utf8');
    const fakeLibPath = path.join(dispCrate, 'src', 'lib.rs');
    const fakeLibSrc = '#[kani::proof]\nfn check_ok() { assert!(true); }\n';
    fs.writeFileSync(fakeLibPath, fakeLibSrc, 'utf8');
    const realLibPath = path.join(dispCrate, 'src', 'real_lib.rs');
    fs.writeFileSync(realLibPath, fakeLibSrc, 'utf8');

    expect(verifyKaniCrateSpecLinkage(fakeLibPath, fakeLibSrc, dispCrate, 'check_ok').ok).toBe(false);
    expect(verifyKaniCrateSpecLinkage(realLibPath, fakeLibSrc, dispCrate, 'check_ok').ok).toBe(true);
  });

  test.skipIf(process.platform === 'win32')('POSIX: Kani vacuity protects mutant Cargo.toml even with --config/UNAVAILABLE, vacuity rechecks base after mutant run, and Lean lake probe matches execution cwd', () => {
    const c1 = path.join(workspace, 'kani-v-c1');
    const c2 = path.join(workspace, 'kani-v-c2');
    fs.mkdirSync(path.join(c1, 'src'), { recursive: true });
    fs.mkdirSync(path.join(c2, 'src'), { recursive: true });
    const c1Toml = path.join(c1, 'Cargo.toml');
    const c2Toml = path.join(c2, 'Cargo.toml');
    fs.writeFileSync(c1Toml, '[package]\nname = "c1"\nversion = "0.1.0"\n', 'utf8');
    fs.writeFileSync(c2Toml, '[package]\nname = "c2"\nversion = "0.1.0"\n', 'utf8');
    fs.writeFileSync(path.join(c1, 'src', 'lib.rs'), '#[kani::proof]\nfn h() { assert!(true); }\n', 'utf8');
    fs.writeFileSync(path.join(c2, 'src', 'lib.rs'), '#[kani::proof]\nfn h() { assert!(false); }\n', 'utf8');

    const rProtectMutToml = runCli([
      'vacuity-check', '--tool', 'kani',
      '--spec', 'kani-v-c1/src/lib.rs',
      '--mutant', 'kani-v-c2/src/lib.rs',
      '--config', 'kani-v-c1/Cargo.toml',
      '--out', 'kani-v-c2/Cargo.toml',
    ]);
    expect(rProtectMutToml.status).toBe(EXIT_CODES.USAGE);
    expect(fs.readFileSync(c2Toml, 'utf8')).toContain('name = "c2"');

    const mutBaseSpec = path.join(workspace, 'vac-base-mut.tla');
    const mutMutSpec = path.join(workspace, 'vac-mutant-mut.tla');
    fs.writeFileSync(mutBaseSpec, '---- MODULE VacBase ----\nInit == x = 0\n====\n', 'utf8');
    fs.writeFileSync(mutMutSpec, '---- MODULE VacMut ----\nInit == x = -1\n====\n', 'utf8');
    const baseMutatingCmd = writeMockJs(
      'base-mutating-during-mutant.js',
      [
        "const fs = require('node:fs');",
        "const spec = process.argv[process.argv.length - 1];",
        "if (spec.endsWith('vac-mutant-mut.tla')) {",
        `  fs.writeFileSync(${JSON.stringify(mutBaseSpec)}, '---- MODULE VacBase ----\\nInit == FALSE\\n====\\n');`,
        "  process.exit(1);",
        "}",
        "process.exit(0);",
      ].join('\n'),
    );
    const rBaseMut = runCli([
      'vacuity-check', '--spec', 'vac-base-mut.tla', '--mutant', 'vac-mutant-mut.tla',
      '--cmd', cmdJsonForScript(baseMutatingCmd), '--no-receipt', '--json',
    ]);
    expect(rBaseMut.status).toBe(EXIT_CODES.ERROR);
    expect(JSON.parse(rBaseMut.stdout).verdict).toBe('MUTANT_INCONCLUSIVE');

    const outerLake = path.join(workspace, 'lean-outer-lake');
    const nestedSub = path.join(outerLake, 'sub');
    fs.mkdirSync(nestedSub, { recursive: true });
    fs.writeFileSync(path.join(outerLake, 'lakefile.lean'), '-- outer lake\n', 'utf8');
    fs.writeFileSync(path.join(outerLake, 'lean-toolchain'), 'outer-4.14.0\n', 'utf8');
    fs.writeFileSync(path.join(nestedSub, 'lean-toolchain'), 'nested-4.15.0\n', 'utf8');
    fs.writeFileSync(path.join(nestedSub, 'T.lean'), 'theorem ok : 1 + 1 = 2 := rfl\n', 'utf8');
    const lakeShimDir = path.join(tmpRoot, 'lake-match-shim');
    fs.mkdirSync(lakeShimDir, { recursive: true, mode: 0o700 });
    writePosixShim(lakeShimDir, 'lean', 'echo "Lean (version 9.9.9)"\nexit 0');
    writePosixShim(
      lakeShimDir,
      'lake',
      [
        'if [ "$1" = "env" ] && [ "$2" = "lean" ] && [ "$3" = "--version" ]; then',
        '  read -r tc < lean-toolchain',
        '  echo "Lean (version $tc)"',
        '  exit 0',
        'fi',
        'while IFS= read -r ln; do case "$ln" in *"#print axioms"*) echo "\x27ok\x27 does not depend on any axioms"; break ;; esac; done < "$3"',
        'exit 0',
      ].join('\n'),
    );
    const rLakeMatch = runCli(
      ['run', '--tool', 'lean', '--spec', 'lean-outer-lake/sub/T.lean', '--no-receipt', '--json'],
      { PATH: [lakeShimDir, path.dirname(process.execPath)].join(path.delimiter) },
    );
    expect(rLakeMatch.status).toBe(EXIT_CODES.OK);
    expect(JSON.parse(rLakeMatch.stdout).tool_version).toContain('outer-4.14.0');
  });
});




