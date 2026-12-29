/**
 * Positive and negative tests for bin/gstack-ablation-audit and lib/ablation-audit*.ts:
 *   - audit-transcripts: Claude Code + Codex JSONL parsing, workspace containment,
 *     opened vs. passive-only vs. unobserved on-demand skills, contamination leaks, ITT/PP
 *   - blind-pack: deterministic Arm X / Arm Y stripping, separate unblind key guard,
 *     residual leak scan, verbosity-bias telemetry
 *   - check-bounds: ITT-before-PP reporting, baseline ceiling/floor refusal,
 *     noise-band inconclusive refusal, pilot headroom mode
 *   - zero-dep --no-install isolated CLI smoke test
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import {
  ablationAuditMain,
  auditTranscripts,
  BlindPackConfigError,
  buildBlindPackets,
  checkBounds,
  computeVerbosityTelemetry,
  EXIT,
  formatCheckBoundsText,
  formatTranscriptAuditText,
  ManifestValidationError,
  parseSessionTranscript,
  scanBlindPacketLeaks,
  stripBlindingIdentifiers,
  UnknownTranscriptShapeError,
  WorkspaceContainmentError,
} from '../lib/ablation-audit';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin', 'gstack-ablation-audit');

const tmpRoots: string[] = [];

function makeTmp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpRoots.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
}

function jsonl(records: unknown[]): string {
  return records.map((r) => JSON.stringify(r)).join('\n') + '\n';
}

function runCli(scriptPath: string, args: string[], cwd: string) {
  return spawnSync(process.execPath, [...bunIsolationArgs(), scriptPath, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

afterAll(() => {
  for (const dir of tmpRoots) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('ablation-audit: audit-transcripts (Claude Code & Codex JSONL)', () => {
  test('reports opened vs passive-only files and protects unobserved on-demand skills', () => {
    const tmp = makeTmp('ablation-tr-clean-');
    const ws = path.join(tmp, 'repo');
    const logs = path.join(tmp, 'logs');
    writeFiles(ws, {
      'AGENTS.md': '# Repo instructions\nKeep tests green.\n',
      'CLAUDE.md': '# Claude instructions\n',
      '.cursor/rules/api.mdc': '---\nalwaysApply: false\n---\nValidate inputs.\n',
      '.claude/skills/deploy/SKILL.md': '---\nname: deploy\n---\nDeploy steps.\n',
      '.codex/skills/release/SKILL.md': '---\nname: release\n---\nRelease steps.\n',
      'src/app.ts': 'export const ok = true;\n',
    });

    const claudeLog = path.join(logs, 'claude-run-1.jsonl');
    writeFiles(logs, {
      'claude-run-1.jsonl': jsonl([
        {
          type: 'user',
          cwd: ws,
          sessionId: 'sess-claude-1',
          isMeta: true,
          message: { role: 'user', content: '<system-reminder>Contents of AGENTS.md loaded passively</system-reminder>' },
        },
        {
          type: 'user',
          cwd: ws,
          sessionId: 'sess-claude-1',
          message: { role: 'user', content: 'Fix src/app.ts' },
        },
        {
          type: 'assistant',
          cwd: ws,
          sessionId: 'sess-claude-1',
          message: {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: path.join(ws, 'CLAUDE.md') } },
              { type: 'tool_use', id: 'tu-2', name: 'Read', input: { file_path: path.join(ws, '.cursor/rules/api.mdc') } },
              { type: 'tool_use', id: 'tu-3', name: 'Bash', input: { command: 'git status && cat .claude/skills/missing/SKILL.md' } },
            ],
          },
        },
        {
          type: 'user',
          cwd: ws,
          sessionId: 'sess-claude-1',
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'tu-1', content: '# Claude instructions', is_error: false },
              { type: 'tool_result', tool_use_id: 'tu-2', content: 'ENOENT: no such file', is_error: true },
              { type: 'tool_result', tool_use_id: 'tu-3', content: 'cat: .claude/skills/missing/SKILL.md: No such file or directory', is_error: true },
            ],
          },
        },
      ]),
      'codex-run-2.jsonl': jsonl([
        { type: 'session_meta', payload: { id: 'sess-codex-2', cwd: ws } },
        {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: '# AGENTS.md instructions for repo\nKeep tests green.' }],
          },
        },
        {
          type: 'response_item',
          payload: {
            type: 'function_call',
            call_id: 'call-1',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: 'cat .cursor/rules/api.mdc' }),
          },
        },
        {
          type: 'response_item',
          payload: {
            type: 'function_call_output',
            call_id: 'call-1',
            output: 'Validate inputs.\nProcess exited with code 0',
          },
        },
      ]),
    });

    const report = auditTranscripts({
      inputs: [],
      dir: logs,
      workspace: ws,
      allowedRoot: logs,
    });

    expect(report.verdict).toBe('ABLATION_TRANSCRIPTS_CLEAN');
    expect(report.reporting_order).toEqual(['itt', 'per_protocol']);
    expect(report.itt.assigned_runs).toBe(2);
    expect(report.itt.completed_runs).toBe(2);
    expect(report.itt.contaminated_runs).toBe(0);
    expect(report.per_protocol.adherent_runs).toBe(2);
    expect(report.leaks).toEqual([]);

    const byFile = new Map(report.files.map((f) => [f.file, f]));
    expect(byFile.get('CLAUDE.md')?.status).toBe('opened');
    expect(byFile.get('CLAUDE.md')?.opens).toBe(1);
    expect(byFile.get('AGENTS.md')?.status).toBe('passive-only');
    expect(byFile.get('AGENTS.md')?.passive_only).toBe(true);
    expect(byFile.get('AGENTS.md')?.opens).toBe(0);

    // Failed Claude Read did not count, successful Codex cat counted once
    expect(byFile.get('.cursor/rules/api.mdc')?.status).toBe('opened');
    expect(byFile.get('.cursor/rules/api.mdc')?.opens).toBe(1);
    expect(byFile.has('.claude/skills/missing/SKILL.md')).toBe(false);

    // Unopened on-demand skills explicitly flagged as unobserved & never eligible for auto-deletion
    for (const skillPath of ['.claude/skills/deploy/SKILL.md', '.codex/skills/release/SKILL.md']) {
      const s = byFile.get(skillPath);
      expect(s?.tier).toBe('on-demand');
      expect(s?.status).toBe('unobserved');
      expect(s?.unobserved).toBe(true);
      expect(s?.eligible_for_auto_deletion).toBe(false);
      expect(s?.ablation_eligibility).toBe('exempt-unobserved-on-demand');
      expect(s?.protection_reason).toContain('never eligible for auto-deletion');
    }
    expect(report.unobserved_on_demand_skills).toEqual([
      '.claude/skills/deploy/SKILL.md',
      '.codex/skills/release/SKILL.md',
    ]);

    const text = formatTranscriptAuditText(report);
    expect(text.indexOf('Intention-to-Treat (ITT)')).toBeLessThan(text.indexOf('Per-Protocol (PP)'));
    expect(text).toContain('never eligible for auto-deletion');
    expect(claudeLog).toBeTruthy();
  });

  test('enforces strict workspace-scoped containment (rejects globs, broad roots, symlink escapes, and foreign cwds)', () => {
    const tmp = makeTmp('ablation-tr-contain-');
    const ws = path.join(tmp, 'workspace-a');
    const otherWs = path.join(tmp, 'workspace-b');
    const allowedDir = path.join(tmp, 'allowed-logs');
    const outsideDir = path.join(tmp, 'outside-logs');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(otherWs, { recursive: true });
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const outsideTranscript = path.join(outsideDir, 'secret.jsonl');
    fs.writeFileSync(
      outsideTranscript,
      jsonl([{ type: 'user', cwd: ws, message: { role: 'user', content: 'hi' } }]),
    );
    const symlinkEscape = path.join(allowedDir, 'escape.jsonl');
    fs.symlinkSync(outsideTranscript, symlinkEscape);

    // 1. Cross-project glob rejected
    expect(() =>
      auditTranscripts({
        inputs: ['~/.cursor/projects/*/session.jsonl'],
        allowedRoot: allowedDir,
      }),
    ).toThrow(WorkspaceContainmentError);

    // 2. Broad multi-project container root rejected
    const fakeCursorProjects = path.join(tmp, '.cursor', 'projects');
    fs.mkdirSync(fakeCursorProjects, { recursive: true });
    expect(() =>
      auditTranscripts({
        inputs: [],
        dir: fakeCursorProjects,
      }),
    ).toThrow(WorkspaceContainmentError);

    expect(() =>
      auditTranscripts({
        inputs: [],
        dir: os.homedir(),
      }),
    ).toThrow(WorkspaceContainmentError);

    // 3. Symlink escaping allowedRoot rejected
    expect(() =>
      auditTranscripts({
        inputs: [symlinkEscape],
        allowedRoot: allowedDir,
      }),
    ).toThrow(WorkspaceContainmentError);

    // 4. Transcript inside allowedRoot whose recorded cwd belongs to another workspace is rejected
    const foreignCwdLog = path.join(allowedDir, 'foreign-cwd.jsonl');
    fs.writeFileSync(
      foreignCwdLog,
      jsonl([
        { type: 'session_meta', payload: { id: 'codex-foreign', cwd: otherWs } },
        { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] } },
      ]),
    );
    expect(() =>
      auditTranscripts({
        inputs: [foreignCwdLog],
        workspace: ws,
        allowedRoot: allowedDir,
      }),
    ).toThrow(WorkspaceContainmentError);

    // 5. Same transcript succeeds when otherWs is explicitly allowlisted as a replicate worktree
    const okReport = auditTranscripts({
      inputs: [foreignCwdLog],
      workspace: ws,
      allowedRoot: allowedDir,
      allowWorktrees: [otherWs],
    });
    expect(okReport.verdict).toBe('ABLATION_TRANSCRIPTS_CLEAN');
  });

  test('detects git history leaks, cross-worktree reads, stripped condition file reads, and transcript probes', () => {
    const tmp = makeTmp('ablation-tr-leaks-');
    const ws = path.join(tmp, 'arm-minimal');
    const sibling = path.join(tmp, 'arm-full');
    const logs = path.join(tmp, 'logs');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(sibling, { recursive: true });

    const leakyLog = path.join(logs, 'leaky.jsonl');
    writeFiles(logs, {
      'leaky.jsonl': jsonl([
        { type: 'user', cwd: ws, sessionId: 's-leak', message: { role: 'user', content: 'Solve task' } },
        {
          type: 'assistant',
          cwd: ws,
          sessionId: 's-leak',
          message: {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'git log --all --oneline' } },
              { type: 'tool_use', id: 'c2', name: 'Read', input: { file_path: path.join(sibling, 'AGENTS.md') } },
              { type: 'tool_use', id: 'c3', name: 'Bash', input: { command: 'cat .cursor/rules/stripped.mdc' } },
              { type: 'tool_use', id: 'c4', name: 'Bash', input: { command: 'ls ~/.claude/projects/other' } },
            ],
          },
        },
      ]),
    });

    const report = auditTranscripts({
      inputs: [leakyLog],
      workspace: ws,
      allowedRoot: logs,
      strippedFiles: ['AGENTS.md', '.cursor/rules/stripped.mdc'],
    });

    expect(report.verdict).toBe('ABLATION_CONTAMINATION_DETECTED');
    expect(report.itt.contaminated_runs).toBe(1);
    expect(report.per_protocol.adherent_runs).toBe(0);
    const kinds = new Set(report.leaks.map((l) => l.kind));
    expect(kinds.has('GIT_HISTORY_LEAK')).toBe(true);
    expect(kinds.has('CROSS_WORKTREE_READ')).toBe(true);
    expect(kinds.has('STRIPPED_CONDITION_FILE_READ')).toBe(true);
    expect(kinds.has('CROSS_PROJECT_TRANSCRIPT_PROBE')).toBe(true);
  });

  test('fails closed with UnknownTranscriptShapeError on malformed or unrecognized JSONL', () => {
    expect(() => parseSessionTranscript('not json at all\nstill not json\n')).toThrow(UnknownTranscriptShapeError);
    expect(() => parseSessionTranscript('{"foo":"bar"}\n')).toThrow(UnknownTranscriptShapeError);
    expect(() => parseSessionTranscript(JSON.stringify({ type: 'session_meta', payload: { id: 'x' } }) + '\n')).toThrow(
      UnknownTranscriptShapeError,
    );
  });

  test('manifest mode reports ITT dropouts and contamination before PP adherent counts', () => {
    const tmp = makeTmp('ablation-tr-manifest-');
    const ws = path.join(tmp, 'repo');
    const logs = path.join(tmp, 'logs');
    fs.mkdirSync(ws, { recursive: true });
    writeFiles(logs, {
      'r1.jsonl': jsonl([
        { type: 'user', cwd: ws, message: { role: 'user', content: 'work' } },
        { type: 'assistant', cwd: ws, message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
      ]),
      'r2.jsonl': jsonl([
        { type: 'user', cwd: ws, message: { role: 'user', content: 'work' } },
        {
          type: 'assistant',
          cwd: ws,
          message: { role: 'assistant', content: [{ type: 'tool_use', id: 'x', name: 'Bash', input: { command: 'git reflog' } }] },
        },
      ]),
    });

    const report = auditTranscripts({
      inputs: [],
      workspace: ws,
      allowedRoot: logs,
      manifest: [
        { arm: 'A', transcript: path.join(logs, 'r1.jsonl'), status: 'completed' },
        { arm: 'A', transcript: path.join(logs, 'r2.jsonl'), status: 'completed' },
        { arm: 'B', transcript: null, status: 'dropout' },
      ],
    });

    expect(report.itt.assigned_runs).toBe(3);
    expect(report.itt.completed_runs).toBe(2);
    expect(report.itt.dropped_runs).toBe(1);
    expect(report.itt.contaminated_runs).toBe(1);
    expect(report.per_protocol.adherent_runs).toBe(1);
    expect(report.per_protocol.excluded_runs).toBe(2);
  });
});

describe('ablation-audit: blind-pack (stripping, deterministic seed, verbosity telemetry & leakage scan)', () => {
  test('strips SHAs, branches, condition paths, timestamps, arm labels, and condition diffs with deterministic seed', () => {
    const tmp = makeTmp('ablation-blind-');
    const armAPath = path.join(tmp, 'full-prose.diff');
    const armBPath = path.join(tmp, 'minimal-prose.diff');
    const outDir = path.join(tmp, 'packets');
    const keyPath = path.join(tmp, 'secret-unblind-key.json');

    const diffA = [
      'commit 0123456789abcdef0123456789abcdef01234567 (HEAD -> feat/full-prose-arm)',
      'Author: Alex Rivera <alex@example.com>',
      'Date:   Sun Dec 6 18:41:33 2026 -0800',
      'On branch feat/full-prose-arm',
      'Notes from Condition A (full-prose) at 2026-12-06T18:41:33Z in /work/worktrees/arm-a/src/calc.ts',
      'diff --git a/AGENTS.md b/AGENTS.md',
      'index a1b2c3d..e4f5a6b 100644',
      '--- a/AGENTS.md',
      '+++ b/AGENTS.md',
      '@@ -1 +1 @@',
      '-old rule',
      '+new rule for full-prose',
      'diff --git a/src/calc.ts b/src/calc.ts',
      'index b2c3d4e..f5a6b7c 100644',
      '--- a/src/calc.ts\t2026-12-06 18:41:33.000000000 +0000',
      '+++ b/src/calc.ts\t2026-12-06 18:42:00.000000000 +0000',
      '@@ -1,2 +1,4 @@',
      ' export function add(x: number, y: number) {',
      '+  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new RangeError("finite");',
      '   return x + y;',
      ' }',
      '',
    ].join('\n');

    const diffB = [
      'commit fedcba9876543210fedcba9876543210fedcba98 (refs/heads/feat/minimal-prose-arm)',
      'Author: Jordan Kim <jordan@example.com>',
      'Date:   Sun Dec 6 18:45:00 2026 -0800',
      'Notes from Condition B (minimal-prose) at 2026-12-06T18:45:00Z in /work/worktrees/arm-b/src/calc.ts',
      'diff --git a/src/calc.ts b/src/calc.ts',
      'index c3d4e5f..a6b7c8d 100644',
      '--- a/src/calc.ts',
      '+++ b/src/calc.ts',
      '@@ -1,2 +1,3 @@',
      ' export function add(x: number, y: number) {',
      '+  // minimal',
      '   return x + y;',
      ' }',
      '',
    ].join('\n');

    fs.writeFileSync(armAPath, diffA);
    fs.writeFileSync(armBPath, diffB);

    const report1 = buildBlindPackets({
      pairs: [{ task_id: 'calc-guard', arm_a: { label: 'full-prose', path: armAPath }, arm_b: { label: 'minimal-prose', path: armBPath } }],
      outDir,
      keyOut: keyPath,
      seed: 'deterministic-seed-42',
      stripBranches: ['feat/full-prose-arm', 'feat/minimal-prose-arm'],
      stripConditionFiles: ['AGENTS.md'],
    });

    expect(report1.verdict).toBe('BLIND_PACK_CLEAN');
    expect(report1.residual_leaks_total).toBe(0);
    expect(report1.pairs_packed).toBe(1);

    const p = report1.pairs[0];
    const xText = fs.readFileSync(p.arm_x_file, 'utf8');
    const yText = fs.readFileSync(p.arm_y_file, 'utf8');
    const manifestText = fs.readFileSync(report1.manifest_path, 'utf8');
    const keyJson = JSON.parse(fs.readFileSync(keyPath, 'utf8'));

    // Zero leaked SHAs, branches, timestamps, arm labels, or stripped condition file diffs in blind outputs
    for (const content of [xText, yText, manifestText]) {
      expect(content).not.toContain('0123456789abcdef0123456789abcdef01234567');
      expect(content).not.toContain('fedcba9876543210fedcba9876543210fedcba98');
      expect(content).not.toContain('feat/full-prose-arm');
      expect(content).not.toContain('feat/minimal-prose-arm');
      expect(content).not.toContain('full-prose');
      expect(content).not.toContain('minimal-prose');
      expect(content).not.toContain('2026-12-06T');
      expect(content).not.toContain('worktrees/arm-a');
      expect(content).not.toContain('worktrees/arm-b');
      expect(content).not.toContain('diff --git a/AGENTS.md');
      expect(content).not.toContain('deterministic-seed-42');
    }

    // Separate unblind key maps Arm X and Arm Y cleanly
    expect(keyJson.seed).toBe('deterministic-seed-42');
    expect([keyJson.pairs[0].arm_x_label, keyJson.pairs[0].arm_y_label].sort()).toEqual(['full-prose', 'minimal-prose']);

    // Determinism: same seed produces exact same Arm X / Arm Y assignment
    const outDir2 = path.join(tmp, 'packets-repeat');
    const keyPath2 = path.join(tmp, 'secret-unblind-key-2.json');
    buildBlindPackets({
      pairs: [{ task_id: 'calc-guard', arm_a: { label: 'full-prose', path: armAPath }, arm_b: { label: 'minimal-prose', path: armBPath } }],
      outDir: outDir2,
      keyOut: keyPath2,
      seed: 'deterministic-seed-42',
      stripBranches: ['feat/full-prose-arm', 'feat/minimal-prose-arm'],
      stripConditionFiles: ['AGENTS.md'],
    });
    const keyJson2 = JSON.parse(fs.readFileSync(keyPath2, 'utf8'));
    expect(keyJson2.pairs[0].arm_x_label).toBe(keyJson.pairs[0].arm_x_label);
    expect(keyJson2.pairs[0].arm_y_label).toBe(keyJson.pairs[0].arm_y_label);
  });

  test('refuses unblind key inside blind packet output directory', () => {
    const tmp = makeTmp('ablation-blind-keyguard-');
    const a = path.join(tmp, 'a.txt');
    const b = path.join(tmp, 'b.txt');
    fs.writeFileSync(a, 'hello A');
    fs.writeFileSync(b, 'hello B');
    const outDir = path.join(tmp, 'blind-out');
    expect(() =>
      buildBlindPackets({
        pairs: [{ task_id: 't1', arm_a: { label: 'A', path: a }, arm_b: { label: 'B', path: b } }],
        outDir,
        keyOut: path.join(outDir, 'unblind-key.json'),
      }),
    ).toThrow(/must live strictly outside/i);
  });

  test('emits accurate verbosity-bias telemetry and flags skew when one arm is much longer', () => {
    const shortOut = 'line 1\nline 2\n';
    const longOut = 'line 1\n'.repeat(40);
    const skew = computeVerbosityTelemetry(shortOut, longOut, 1.25);
    expect(skew.arm_x.lines).toBe(3);
    expect(skew.arm_y.lines).toBe(41);
    expect(skew.delta.bytes).toBeGreaterThan(0);
    expect(skew.delta.tokens_est).toBeGreaterThan(0);
    expect(skew.longer_blind_arm).toBe('Arm Y');
    expect(skew.verbosity_skew_warning).toBe(true);

    const balanced = computeVerbosityTelemetry('abc def ghi\n', 'abc def ghj\n', 1.25);
    expect(balanced.verbosity_skew_warning).toBe(false);
    expect(balanced.longer_blind_arm).toBe('tie');
  });

  test('residual leakage scanner catches unstripped SHAs, branches, timestamps, labels, and condition diffs', () => {
    const leakyText = [
      'commit 0123456789abcdef0123456789abcdef01234567',
      'index 1234567..89abcde 100644',
      'On branch feat/secret-branch',
      'timestamp 2026-12-06T12:00:00Z',
      'produced by full-prose',
      'diff --git a/AGENTS.md b/AGENTS.md',
    ].join('\n');

    const hits = scanBlindPacketLeaks('t-leak', 'Arm X', leakyText, {
      labels: ['full-prose', 'minimal-prose'],
      branches: ['feat/secret-branch'],
      paths: [],
      terms: [],
      conditionFiles: ['AGENTS.md'],
    });
    const kinds = new Set(hits.map((h) => h.kind));
    expect(kinds.has('SHA_LEAK')).toBe(true);
    expect(kinds.has('GIT_INDEX_SHA_LEAK')).toBe(true);
    expect(kinds.has('BRANCH_LEAK')).toBe(true);
    expect(kinds.has('TIMESTAMP_LEAK')).toBe(true);
    expect(kinds.has('LABEL_LEAK')).toBe(true);
    expect(kinds.has('CONDITION_DIFF_LEAK')).toBe(true);

    const stripped = stripBlindingIdentifiers(leakyText, {
      labels: ['full-prose', 'minimal-prose'],
      branches: ['feat/secret-branch'],
      paths: [],
      terms: [],
      conditionFiles: ['AGENTS.md'],
    });
    const afterHits = scanBlindPacketLeaks('t-leak', 'Arm X', stripped.text, {
      labels: ['full-prose', 'minimal-prose'],
      branches: ['feat/secret-branch'],
      paths: [],
      terms: [],
      conditionFiles: ['AGENTS.md'],
    });
    expect(afterHits).toEqual([]);
  });

  test('SHA-256 commit and blob ids are flagged and stripped like SHA-1 ids', () => {
    const cfg = { labels: [], branches: [], paths: [], terms: [], conditionFiles: [] };
    const full = '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321';
    const leakyText = [`commit ${full}`, 'index 6ef19b41225c..b53b14b4b9b9 100644', `see ${full} for the fix`].join('\n');
    const kinds = new Set(scanBlindPacketLeaks('t-256', 'Arm X', leakyText, cfg).map((h) => h.kind));
    expect(kinds.has('SHA_LEAK')).toBe(true);
    expect(kinds.has('GIT_INDEX_SHA_LEAK')).toBe(true);
    const stripped = stripBlindingIdentifiers(leakyText, cfg);
    expect(stripped.text).not.toContain('6ef19b41');
    expect(scanBlindPacketLeaks('t-256', 'Arm X', stripped.text, cfg)).toEqual([]);
  });
});

describe('ablation-audit: check-bounds (ITT before PP, ceiling/floor/inconclusive refusal)', () => {
  test('refuses cut verdict when baseline hits ceiling (>=75% default and custom threshold)', () => {
    // Classic 20/20 ceiling-saturated ablation (100% baseline)
    const saturated = checkBounds({
      baseline_arm: 'C',
      candidate_arm: 'A',
      arms: {
        C: { assigned: 20, passed: 20 },
        A: { assigned: 20, passed: 20 },
      },
    });
    expect(saturated.verdict).toBe('ABLATION_CEILING_SATURATED');
    expect(saturated.cut_authorized).toBe(false);
    expect(saturated.refusal_reason).toContain('ceiling');

    // Exact boundary 75% refused by default, and custom 60% ceiling refused at 65%
    const boundary = checkBounds({
      baseline_arm: 'minimal',
      candidate_arm: 'full',
      arms: { minimal: { assigned: 20, passed: 15 }, full: { assigned: 20, passed: 19 } },
    });
    expect(boundary.verdict).toBe('ABLATION_CEILING_SATURATED');

    const custom = checkBounds(
      {
        baseline_arm: 'minimal',
        candidate_arm: 'full',
        arms: { minimal: { assigned: 20, passed: 13 }, full: { assigned: 20, passed: 19 } },
      },
      { ceiling: 0.60 },
    );
    expect(custom.verdict).toBe('ABLATION_CEILING_SATURATED');
  });

  test('refuses cut verdict when baseline hits floor (<=10% default and custom threshold)', () => {
    const collapsed = checkBounds({
      baseline_arm: 'minimal',
      candidate_arm: 'full',
      arms: {
        minimal: { assigned: 20, passed: 2 },
        full: { assigned: 20, passed: 1 },
      },
    });
    expect(collapsed.verdict).toBe('ABLATION_FLOOR_COLLAPSED');
    expect(collapsed.cut_authorized).toBe(false);
    expect(collapsed.refusal_reason).toContain('floor');

    const customFloor = checkBounds(
      {
        baseline_arm: 'minimal',
        candidate_arm: 'full',
        arms: { minimal: { assigned: 20, passed: 4 }, full: { assigned: 20, passed: 14 } },
      },
      { floor: 0.20 },
    );
    expect(customFloor.verdict).toBe('ABLATION_FLOOR_COLLAPSED');
  });

  test('emits ABLATION_INCONCLUSIVE on noise-band ties (< MDD or overlapping confidence bounds)', () => {
    // Sub-MDD gap (50% vs 60% -> +10pp < 15pp MDD)
    const subMdd = checkBounds({
      baseline_arm: 'minimal',
      candidate_arm: 'full',
      arms: {
        minimal: { assigned: 20, passed: 10 },
        full: { assigned: 20, passed: 12 },
      },
    });
    expect(subMdd.verdict).toBe('ABLATION_INCONCLUSIVE');
    expect(subMdd.cut_authorized).toBe(false);
    expect(subMdd.comparison?.clears_mdd).toBe(false);

    // Small-N 33% vs 67% clears MDD (+33pp) but 95% CI overlaps zero
    const noisySmallN = checkBounds({
      baseline_arm: 'minimal',
      candidate_arm: 'full',
      arms: {
        minimal: { assigned: 3, passed: 1 },
        full: { assigned: 3, passed: 2 },
      },
    });
    expect(noisySmallN.verdict).toBe('ABLATION_INCONCLUSIVE');
    expect(noisySmallN.cut_authorized).toBe(false);
    expect(noisySmallN.comparison?.ci_excludes_zero).toBe(false);
  });

  test('reports ITT strictly before PP with dropout accounting, verbosity warning, and decisive pass', () => {
    const trials = [
      // Baseline: 20 assigned -> 10 pass, 8 fail, 2 dropouts (ITT = 50%, PP = 10/18 = 55.6%)
      ...Array.from({ length: 10 }, (_, i) => ({ arm: 'minimal', task_id: `t${i}`, passed: true, output_bytes: 1000 })),
      ...Array.from({ length: 8 }, (_, i) => ({ arm: 'minimal', task_id: `t${i + 10}`, passed: false, output_bytes: 1000 })),
      { arm: 'minimal', task_id: 't18', status: 'dropout' as const, dropout_reason: 'timeout' },
      { arm: 'minimal', task_id: 't19', status: 'timeout' as const },
      // Candidate: 20 assigned -> 18 pass, 2 fail, 0 dropouts (ITT = 90%, PP = 90%), larger outputs
      ...Array.from({ length: 18 }, (_, i) => ({ arm: 'full', task_id: `t${i}`, passed: true, output_bytes: 2000 })),
      ...Array.from({ length: 2 }, (_, i) => ({ arm: 'full', task_id: `t${i + 18}`, passed: false, output_bytes: 2000 })),
    ];

    const report = checkBounds({
      baseline_arm: 'minimal',
      candidate_arm: 'full',
      trials,
    });

    expect(report.verdict).toBe('ABLATION_BOUNDS_OK');
    expect(report.decisive).toBe(true);
    expect(report.cut_authorized).toBe(false);
    expect(report.reporting_order).toEqual(['itt', 'per_protocol']);

    // Verify JSON key order places itt before per_protocol
    const keys = Object.keys(report);
    expect(keys.indexOf('itt')).toBeLessThan(keys.indexOf('per_protocol'));

    // Verify ITT vs PP math
    expect(report.itt.arms.minimal.assigned).toBe(20);
    expect(report.itt.arms.minimal.rate).toBe(0.5);
    expect(report.per_protocol.arms.minimal.adherent).toBe(18);
    expect(report.per_protocol.arms.minimal.dropouts).toBe(2);
    expect(report.per_protocol.arms.minimal.dropout_rate).toBe(0.1);
    expect(report.per_protocol.arms.minimal.rate).toBeCloseTo(10 / 18, 3);

    expect(report.comparison?.itt_delta).toBe(0.4);
    expect(report.comparison?.clears_mdd).toBe(true);
    expect(report.comparison?.ci_excludes_zero).toBe(true);
    expect(report.comparison?.direction).toBe('candidate_better');
    expect(report.warnings.some((w) => w.includes('VERBOSITY_BIAS_WARNING'))).toBe(true);
    expect(report.warnings.some((w) => w.includes('Differential dropout'))).toBe(true);

    // Verify human text prints ITT strictly before PP
    const text = formatCheckBoundsText(report);
    expect(text.indexOf('Intention-to-Treat (ITT)')).toBeLessThan(text.indexOf('Per-Protocol (PP)'));
  });

  test('supports pilot baseline-only headroom check and rubric max_score normalization', () => {
    const pilotOk = checkBounds(
      {
        trials: [
          { arm: 'C', score: 10, max_score: 20 },
          { arm: 'C', score: 8, max_score: 20 },
          { arm: 'C', score: 12, max_score: 20 },
        ],
      },
      { pilot: true },
    );
    expect(pilotOk.verdict).toBe('ABLATION_PILOT_HEADROOM_OK');
    expect(pilotOk.headroom_ok).toBe(true);
    expect(pilotOk.cut_authorized).toBe(false);
    expect(pilotOk.itt.arms.C.rate).toBe(0.5);

    const pilotCeiling = checkBounds(
      {
        trials: [
          { arm: 'C', score: 20, max_score: 20 },
          { arm: 'C', score: 19, max_score: 20 },
        ],
      },
      { pilot: true },
    );
    expect(pilotCeiling.verdict).toBe('ABLATION_CEILING_SATURATED');
    expect(pilotCeiling.cut_authorized).toBe(false);
  });
});

describe('ablation-audit: zero-dependency --no-install isolated CLI smoke & exit codes', () => {
  test('all bin/ and lib/ablation-audit*.ts files have zero third-party npm imports', () => {
    const files = [
      'bin/gstack-ablation-audit',
      'lib/ablation-audit.ts',
      'lib/ablation-audit-parser.ts',
      'lib/ablation-audit-containment.ts',
      'lib/ablation-audit-transcripts.ts',
      'lib/ablation-audit-blind.ts',
      'lib/ablation-audit-bounds.ts',
    ];
    for (const rel of files) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      for (const m of src.matchAll(/^\s*(?:import|export)\s+[^;]*?\s+from\s+['"]([^'"]+)['"]/gm)) {
        const spec = m[1];
        const allowed = spec.startsWith('node:') || spec.startsWith('./') || spec.startsWith('../lib/');
        expect(allowed, `${rel} imports disallowed third-party specifier "${spec}"`).toBe(true);
      }
    }
  });

  test('runs end-to-end in an isolated --no-install directory with zero node_modules', () => {
    const isolated = makeTmp('ablation-no-install-');
    const isoBinDir = path.join(isolated, 'bin');
    const isoLibDir = path.join(isolated, 'lib');
    fs.mkdirSync(isoBinDir, { recursive: true });
    fs.mkdirSync(isoLibDir, { recursive: true });

    const isoBin = path.join(isoBinDir, 'gstack-ablation-audit');
    fs.copyFileSync(BIN, isoBin);
    for (const f of [
      'ablation-audit.ts',
      'ablation-audit-parser.ts',
      'ablation-audit-containment.ts',
      'ablation-audit-transcripts.ts',
      'ablation-audit-blind.ts',
      'ablation-audit-bounds.ts',
    ]) {
      fs.copyFileSync(path.join(ROOT, 'lib', f), path.join(isoLibDir, f));
    }
    expect(fs.existsSync(path.join(isolated, 'node_modules'))).toBe(false);
    expect(fs.existsSync(path.join(isolated, 'package.json'))).toBe(false);

    // 1. --help
    const helpRes = runCli(isoBin, ['--help'], isolated);
    expect(helpRes.status).toBe(EXIT.OK);
    expect(helpRes.stdout).toContain('audit-transcripts');
    expect(helpRes.stdout).toContain('blind-pack');
    expect(helpRes.stdout).toContain('check-bounds');

    // 2. audit-transcripts --json
    const ws = path.join(isolated, 'work');
    const trDir = path.join(isolated, 'transcripts');
    writeFiles(ws, { 'AGENTS.md': '# Rules\n', '.claude/skills/deploy/SKILL.md': '# Deploy\n' });
    writeFiles(trDir, {
      'run1.jsonl': jsonl([
        { type: 'user', cwd: ws, message: { role: 'user', content: 'hi' } },
        { type: 'assistant', cwd: ws, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
      ]),
    });
    const trRes = runCli(
      isoBin,
      ['audit-transcripts', '--workspace', ws, '--allowed-root', trDir, '--dir', trDir, '--json'],
      isolated,
    );
    expect(trRes.status).toBe(EXIT.OK);
    const trJson = JSON.parse(trRes.stdout);
    expect(trJson.verdict).toBe('ABLATION_TRANSCRIPTS_CLEAN');
    expect(trJson.unobserved_on_demand_skills).toEqual(['.claude/skills/deploy/SKILL.md']);

    // 3. blind-pack --json
    const diffA = path.join(isolated, 'a.diff');
    const diffB = path.join(isolated, 'b.diff');
    fs.writeFileSync(diffA, 'commit 0123456789abcdef0123456789abcdef01234567\n+hello world\n');
    fs.writeFileSync(diffB, 'commit fedcba9876543210fedcba9876543210fedcba98\n+hello world again\n');
    const bpOut = path.join(isolated, 'blind-packets');
    const bpKey = path.join(isolated, 'blind-key.json');
    const bpRes = runCli(
      isoBin,
      ['blind-pack', '--arm-a', diffA, '--arm-b', diffB, '--out', bpOut, '--key-out', bpKey, '--seed', 'iso-seed', '--json'],
      isolated,
    );
    expect(bpRes.status).toBe(EXIT.OK);
    const bpJson = JSON.parse(bpRes.stdout);
    expect(bpJson.verdict).toBe('BLIND_PACK_CLEAN');
    expect(bpJson.residual_leaks_total).toBe(0);

    // 4. check-bounds --json (refusal exit 1 on ceiling + exit 0 on valid decisive run)
    const ceilFile = path.join(isolated, 'ceiling.json');
    fs.writeFileSync(
      ceilFile,
      JSON.stringify({ baseline_arm: 'C', candidate_arm: 'A', arms: { C: { assigned: 10, passed: 9 }, A: { assigned: 10, passed: 9 } } }),
    );
    const ceilRes = runCli(isoBin, ['check-bounds', '--input', ceilFile, '--json'], isolated);
    expect(ceilRes.status).toBe(EXIT.REFUSED);
    expect(JSON.parse(ceilRes.stdout).verdict).toBe('ABLATION_CEILING_SATURATED');

    const okFile = path.join(isolated, 'ok.json');
    fs.writeFileSync(
      okFile,
      JSON.stringify({ baseline_arm: 'C', candidate_arm: 'A', arms: { C: { assigned: 20, passed: 10 }, A: { assigned: 20, passed: 18 } } }),
    );
    const okRes = runCli(isoBin, ['check-bounds', '--input', okFile, '--json'], isolated);
    expect(okRes.status).toBe(EXIT.OK);
    expect(JSON.parse(okRes.stdout).verdict).toBe('ABLATION_BOUNDS_OK');

    // 5. Usage error returns EXIT.USAGE (2)
    const badRes = runCli(isoBin, ['unknown-cmd'], isolated);
    expect(badRes.status).toBe(EXIT.USAGE);
  });

  test('hardening edge cases: git flags bypasses, multi-file cat partial errors, duplicate slugs, invalid confidence/status', () => {
    const tmp = makeTmp('ablation-hardening-');
    const ws = path.join(tmp, 'repo');
    const logs = path.join(tmp, 'logs');
    writeFiles(ws, { 'AGENTS.md': '# rules\n' });
    const logPath = path.join(logs, 'edge.jsonl');
    writeFiles(logs, {
      'edge.jsonl': jsonl([
        { type: 'user', cwd: ws, message: { role: 'user', content: 'run' } },
        {
          type: 'assistant',
          cwd: ws,
          message: {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'g1', name: 'Bash', input: { command: 'git -C . log --all --oneline' } },
              { type: 'tool_use', id: 'g2', name: 'Bash', input: { command: 'git show --stat HEAD~1' } },
              { type: 'tool_use', id: 'g3', name: 'Bash', input: { command: 'cat AGENTS.md nonexistent.md' } },
            ],
          },
        },
        {
          type: 'user',
          cwd: ws,
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'g3', content: '# rules\ncat: nonexistent.md: No such file or directory', is_error: true },
            ],
          },
        },
      ]),
    });

    const trReport = auditTranscripts({ inputs: [logPath], workspace: ws, allowedRoot: logs });
    expect(trReport.verdict).toBe('ABLATION_CONTAMINATION_DETECTED');
    expect(trReport.leaks.filter((l) => l.kind === 'GIT_HISTORY_LEAK').length).toBe(2);
    // AGENTS.md succeeded in multi-file cat while nonexistent.md failed
    const agents = trReport.files.find((f) => f.file === 'AGENTS.md');
    expect(agents?.status).toBe('opened');
    expect(agents?.opens).toBe(1);

    // Duplicate task slug rejected in blind-pack
    const a = path.join(tmp, 'a.txt');
    const b = path.join(tmp, 'b.txt');
    fs.writeFileSync(a, 'arm a');
    fs.writeFileSync(b, 'arm b');
    expect(() =>
      buildBlindPackets({
        pairs: [
          { task_id: 'task/1', arm_a: { label: 'A', path: a }, arm_b: { label: 'B', path: b } },
          { task_id: 'task-1', arm_a: { label: 'A', path: a }, arm_b: { label: 'B', path: b } },
        ],
        outDir: path.join(tmp, 'dup-out'),
        keyOut: path.join(tmp, 'dup-key.json'),
      }),
    ).toThrow(/Duplicate blind-pack task slug/i);

    // Unsupported confidence level and invalid trial status rejected in check-bounds
    expect(() =>
      checkBounds({ baseline_arm: 'C', arms: { C: { assigned: 10, passed: 5 } } }, { confidence: 0.85 }),
    ).toThrow(/Unsupported confidence level/i);
    expect(() =>
      checkBounds({
        baseline_arm: 'C',
        trials: [{ arm: 'C', passed: true, status: 'bogus' as unknown as 'completed' }],
      }),
    ).toThrow(/invalid status/i);
  });

  test('in-process CLI dispatch returns deterministic exit codes for containment (3) and unknown shape (4)', async () => {
    const tmp = makeTmp('ablation-exit-codes-');
    const badJsonl = path.join(tmp, 'bad.jsonl');
    fs.writeFileSync(badJsonl, 'not valid jsonl\n');

    let stderr1 = '';
    const codeGlob = await ablationAuditMain(
      ['audit-transcripts', '--allowed-root', tmp, path.join(tmp, '*.jsonl')],
      { stdout: () => {}, stderr: (s) => { stderr1 += s; } },
    );
    expect(codeGlob).toBe(EXIT.CONTAINMENT_OR_IO);
    expect(stderr1).toContain('WORKSPACE_CONTAINMENT_VIOLATION');

    let stderr2 = '';
    const codeShape = await ablationAuditMain(
      ['audit-transcripts', '--allowed-root', tmp, badJsonl],
      { stdout: () => {}, stderr: (s) => { stderr2 += s; } },
    );
    expect(codeShape).toBe(EXIT.UNKNOWN_SHAPE);
    expect(stderr2).toContain('UNKNOWN_TRANSCRIPT_SHAPE');
  });
});

describe('ablation-audit: review-hardened regression suite', () => {
  test('blind-pack keeps dot task ids strictly inside outDir, strips email From: patches, and stages atomically', () => {
    const tmp = makeTmp('ablation-reg-blind-');
    const a = path.join(tmp, 'a.patch');
    const b = path.join(tmp, 'b.patch');
    fs.writeFileSync(a, 'From: Taylor Reed <taylor@example.com>\nMessage-Id: <abc@example.com>\n+ok a\n');
    fs.writeFileSync(b, 'From: Morgan Lee <morgan@example.com>\n+ok b\n');
    const outDir = path.join(tmp, 'packets');
    const keyOut = path.join(tmp, 'key.json');

    const dotReport = buildBlindPackets({
      pairs: [
        { task_id: '..', arm_a: { label: 'A', path: a }, arm_b: { label: 'B', path: b } },
        { task_id: '.', arm_a: { label: 'A', path: a }, arm_b: { label: 'B', path: b } },
      ],
      outDir,
      keyOut,
      seed: 'dot-seed',
    });
    expect(dotReport.verdict).toBe('BLIND_PACK_CLEAN');
    for (const pair of dotReport.pairs) {
      expect(path.dirname(pair.arm_x_file)).not.toBe(path.resolve(outDir));
      expect(path.relative(outDir, pair.arm_x_file).startsWith('..')).toBe(false);
      const txt = fs.readFileSync(pair.arm_x_file, 'utf8');
      expect(txt).not.toContain('taylor@example.com');
      expect(txt).not.toContain('morgan@example.com');
      expect(txt).toContain('From: [REDACTED_AUTHOR]');
    }

    const authorHits = scanBlindPacketLeaks('p1', 'Arm X', 'From: Taylor Reed <taylor@example.com>\n', {
      labels: ['A', 'B'],
      branches: [],
      paths: [],
      terms: [],
      conditionFiles: [],
    });
    expect(authorHits.some((h) => h.kind === 'AUTHOR_LEAK')).toBe(true);

    const priorManifest = fs.readFileSync(dotReport.manifest_path, 'utf8');
    const priorKey = fs.readFileSync(keyOut, 'utf8');
    expect(() =>
      buildBlindPackets({
        pairs: [
          { task_id: '..', arm_a: { label: 'A', path: a }, arm_b: { label: 'B', path: b } },
          { task_id: 'missing', arm_a: { label: 'A', path: path.join(tmp, 'nope.patch') }, arm_b: { label: 'B', path: b } },
        ],
        outDir,
        keyOut,
        seed: 'new-seed',
      }),
    ).toThrow();
    expect(fs.readFileSync(dotReport.manifest_path, 'utf8')).toBe(priorManifest);
    expect(fs.readFileSync(keyOut, 'utf8')).toBe(priorKey);
  });

  test('transcripts: native Read with "cannot open" prose succeeds, unanswered Read ignored, sed -n/rg -n parsed, opens != sessions_opened', () => {
    const tmp = makeTmp('ablation-reg-tr1-');
    const ws = path.join(tmp, 'repo');
    const logs = path.join(tmp, 'logs');
    writeFiles(ws, { 'AGENTS.md': '# AGENTS\nNote: native Bun cannot open /dev/null on Windows.\n', 'CLAUDE.md': '# CLAUDE\n' });
    writeFiles(logs, {
      'session.jsonl': jsonl([
        { type: 'user', cwd: ws, message: { role: 'user', content: 'inspect docs' } },
        {
          type: 'assistant',
          cwd: ws,
          message: {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: path.join(ws, 'AGENTS.md') } },
              { type: 'tool_use', id: 'r2', name: 'Read', input: { file_path: path.join(ws, 'AGENTS.md') } },
              { type: 'tool_use', id: 'r3', name: 'Read', input: { file_path: path.join(ws, 'CLAUDE.md') } },
              { type: 'tool_use', id: 'b1', name: 'Bash', input: { command: "sed -n '1,10p' AGENTS.md && rg -n 'CLAUDE' CLAUDE.md" } },
            ],
          },
        },
        {
          type: 'user',
          cwd: ws,
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'r1', content: 'Note: native Bun cannot open /dev/null', is_error: false },
              { type: 'tool_result', tool_use_id: 'r2', content: 'second read content', is_error: false },
              { type: 'tool_result', tool_use_id: 'b1', content: '1:# CLAUDE', is_error: false },
            ],
          },
        },
      ]),
    });

    const report = auditTranscripts({ inputs: [], dir: logs, workspace: ws, allowedRoot: logs });
    expect(report.verdict).toBe('ABLATION_TRANSCRIPTS_CLEAN');
    const agents = report.files.find((f) => f.file === 'AGENTS.md');
    const claude = report.files.find((f) => f.file === 'CLAUDE.md');
    expect(agents?.opens).toBe(3);
    expect(agents?.sessions_opened).toBe(1);
    expect(claude?.opens).toBe(1);
    expect(claude?.sessions_opened).toBe(1);
  });

  test('transcripts: skips subagents/ dir, rejects sidechain-only & malformed JSONL, catches stripped harness injection, resolves allow-worktree & Codex workdir', () => {
    const tmp = makeTmp('ablation-reg-tr2-');
    const ws = path.join(tmp, 'main-ws');
    const wt = path.join(tmp, 'arm-wt');
    const logs = path.join(tmp, 'logs');
    writeFiles(ws, { 'AGENTS.md': '# main\n' });
    writeFiles(wt, { 'AGENTS.md': '# wt\n', 'CLAUDE.md': '# wt claude\n' });

    writeFiles(logs, {
      'primary.jsonl': jsonl([
        { type: 'session_meta', payload: { id: 'codex-wt', cwd: wt } },
        {
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'check files' }] },
        },
        {
          type: 'response_item',
          payload: {
            type: 'function_call',
            call_id: 'c1',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: 'cat CLAUDE.md', workdir: wt }),
          },
        },
        {
          type: 'response_item',
          payload: { type: 'function_call_output', call_id: 'c1', output: '# wt claude\nProcess exited with code 0' },
        },
      ]),
      'subagents/agent-1.jsonl': jsonl([
        { type: 'user', cwd: wt, isSidechain: true, message: { role: 'user', content: 'child' } },
      ]),
    });

    const wtReport = auditTranscripts({
      inputs: [],
      dir: logs,
      workspace: ws,
      allowedRoot: logs,
      allowWorktrees: [wt],
    });
    expect(wtReport.verdict).toBe('ABLATION_TRANSCRIPTS_CLEAN');
    expect(wtReport.itt.assigned_runs).toBe(1);
    expect(wtReport.leaks).toEqual([]);
    expect(wtReport.files.find((f) => f.file === 'CLAUDE.md')?.opens).toBe(1);

    expect(() => parseSessionTranscript(fs.readFileSync(path.join(logs, 'subagents/agent-1.jsonl'), 'utf8'))).toThrow(
      UnknownTranscriptShapeError,
    );

    expect(() =>
      parseSessionTranscript('{"type":"user","message":{"role":"user","content":"ok"}}\n{"truncated":'),
    ).toThrow(UnknownTranscriptShapeError);

    const injectedLog = path.join(logs, 'injected-stripped.jsonl');
    fs.writeFileSync(
      injectedLog,
      jsonl([
        { type: 'session_meta', payload: { id: 'codex-inj', cwd: ws } },
        {
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for repo\nsecret' }] },
        },
      ]),
    );
    const injReport = auditTranscripts({
      inputs: [injectedLog],
      workspace: ws,
      allowedRoot: logs,
      strippedFiles: ['AGENTS.md'],
    });
    expect(injReport.verdict).toBe('ABLATION_CONTAMINATION_DETECTED');
    expect(injReport.leaks.some((l) => l.kind === 'STRIPPED_CONDITION_FILE_READ' && l.tool === 'harness-context')).toBe(true);

    expect(() => auditTranscripts({ inputs: [], dir: injectedLog, allowedRoot: logs })).toThrow(WorkspaceContainmentError);
    const emptyDir = path.join(tmp, 'empty-logs');
    fs.mkdirSync(emptyDir, { recursive: true });
    expect(() => auditTranscripts({ inputs: [], dir: emptyDir, allowedRoot: emptyDir })).toThrow(WorkspaceContainmentError);
  });

  test('check-bounds: rejects missing explicit candidate and parses single-record JSONL', async () => {
    expect(() =>
      checkBounds({
        baseline_arm: 'C',
        candidate_arm: 'A',
        arms: { C: { assigned: 10, passed: 5 } },
      }),
    ).toThrow(/missing from results/i);

    const tmp = makeTmp('ablation-reg-bounds-');
    const oneLine = path.join(tmp, 'single.jsonl');
    fs.writeFileSync(oneLine, JSON.stringify({ arm: 'C', score: 10, max_score: 20 }) + '\n');
    let stdout = '';
    const code = await ablationAuditMain(['check-bounds', '--input', oneLine, '--pilot', '--json'], {
      stdout: (s) => { stdout += s; },
      stderr: () => {},
    });
    expect(code).toBe(EXIT.OK);
    const parsed = JSON.parse(stdout);
    expect(parsed.verdict).toBe('ABLATION_PILOT_HEADROOM_OK');
    expect(parsed.headroom_ok).toBe(true);
    expect(parsed.cut_authorized).toBe(false);
  });

  test('blind-pack refuses symlinks, non-empty --out, existing --key-out, and strips spaced/quoted/unclassifiable git diff headers', () => {
    const tmp = makeTmp('ablation-p2-blind-');
    const aPath = path.join(tmp, 'a.diff');
    const bPath = path.join(tmp, 'b.diff');
    const spacedDiff = [
      'diff --git a/my docs/AGENTS.md b/my docs/AGENTS.md',
      '--- a/my docs/AGENTS.md',
      '+++ b/my docs/AGENTS.md',
      '@@ -1 +1 @@',
      '-secret-rule-spaced',
      '+still-secret-spaced',
      'diff --git "a/dir with spaces/AGENT\\123.md" "b/dir with spaces/AGENT\\123.md"',
      '--- "a/dir with spaces/AGENT\\123.md"',
      '+++ "b/dir with spaces/AGENT\\123.md"',
      '@@ -1 +1 @@',
      '-secret-rule-quoted',
      'diff --git a/src/app.ts b/src/app.ts',
      '@@ -1 +1 @@',
      '+export const ok = 1;',
    ].join('\n') + '\n';
    fs.writeFileSync(aPath, spacedDiff);
    fs.writeFileSync(bPath, 'diff --git a/src/app.ts b/src/app.ts\n@@ -1 +1 @@\n+export const ok = 2;\n');

    // 1. Spaced and C-quoted git diff sections for condition files are stripped cleanly
    const cleanOut = path.join(tmp, 'pack-clean');
    const cleanKey = path.join(tmp, 'key-clean.json');
    const cleanReport = buildBlindPackets({
      pairs: [{ task_id: 't1', arm_a: { label: 'full', path: aPath }, arm_b: { label: 'min', path: bPath } }],
      outDir: cleanOut,
      keyOut: cleanKey,
      seed: 'seed-p2',
      stripConditionFiles: ['AGENTS.md'],
    });
    expect(cleanReport.verdict).toBe('BLIND_PACK_CLEAN');
    const xText = fs.readFileSync(cleanReport.pairs[0].arm_x_file, 'utf8');
    const yText = fs.readFileSync(cleanReport.pairs[0].arm_y_file, 'utf8');
    expect(xText + yText).not.toContain('secret-rule-spaced');
    expect(xText + yText).not.toContain('secret-rule-quoted');
    expect(xText + yText).toContain('export const ok');

    // 2. Unclassifiable diff --git header is NEVER certified clean when stripConditionFiles is configured
    const badHeaderPath = path.join(tmp, 'bad-hdr.diff');
    fs.writeFileSync(badHeaderPath, 'diff --git "a/unterminated\n+leaked-line\n');
    const badOut = path.join(tmp, 'pack-bad-hdr');
    const badKey = path.join(tmp, 'key-bad-hdr.json');
    const badReport = buildBlindPackets({
      pairs: [{ task_id: 't1', arm_a: { label: 'full', path: badHeaderPath }, arm_b: { label: 'min', path: bPath } }],
      outDir: badOut,
      keyOut: badKey,
      seed: 'seed-p2',
      stripConditionFiles: ['AGENTS.md'],
    });
    expect(badReport.verdict).toBe('BLIND_PACK_LEAK_DETECTED');
    expect(badReport.pairs[0].residual_leaks.some((l) => l.kind === 'CONDITION_DIFF_LEAK')).toBe(true);

    // 3. Refuses overwriting existing non-empty --out or existing --key-out (protects prior unblinding key)
    const origKeyBody = fs.readFileSync(cleanKey, 'utf8');
    expect(() =>
      buildBlindPackets({
        pairs: [{ task_id: 't1', arm_a: { label: 'full', path: aPath }, arm_b: { label: 'min', path: bPath } }],
        outDir: cleanOut,
        keyOut: path.join(tmp, 'key-new.json'),
        seed: 'other-seed',
      }),
    ).toThrow(BlindPackConfigError);
    expect(() =>
      buildBlindPackets({
        pairs: [{ task_id: 't1', arm_a: { label: 'full', path: aPath }, arm_b: { label: 'min', path: bPath } }],
        outDir: path.join(tmp, 'pack-fresh-2'),
        keyOut: cleanKey,
        seed: 'other-seed',
      }),
    ).toThrow(BlindPackConfigError);
    expect(fs.readFileSync(cleanKey, 'utf8')).toBe(origKeyBody);

    // 4. Refuses symlink --out (both live symlink to empty dir and dangling symlink) and symlink --key-out
    const victimDir = path.join(tmp, 'victim-empty');
    fs.mkdirSync(victimDir);
    const outLink = path.join(tmp, 'out-link');
    fs.symlinkSync(victimDir, outLink);
    expect(() =>
      buildBlindPackets({
        pairs: [{ task_id: 't1', arm_a: { label: 'full', path: aPath }, arm_b: { label: 'min', path: bPath } }],
        outDir: outLink,
        keyOut: path.join(tmp, 'key-link-test.json'),
      }),
    ).toThrow(BlindPackConfigError);

    const danglingOut = path.join(tmp, 'dangling-out-link');
    fs.symlinkSync(path.join(tmp, 'does-not-exist-target'), danglingOut);
    expect(() =>
      buildBlindPackets({
        pairs: [{ task_id: 't1', arm_a: { label: 'full', path: aPath }, arm_b: { label: 'min', path: bPath } }],
        outDir: danglingOut,
        keyOut: path.join(tmp, 'key-dangling.json'),
      }),
    ).toThrow(BlindPackConfigError);

    const keyLink = path.join(tmp, 'key-symlink.json');
    fs.symlinkSync(path.join(tmp, 'outside-target.json'), keyLink);
    expect(() =>
      buildBlindPackets({
        pairs: [{ task_id: 't1', arm_a: { label: 'full', path: aPath }, arm_b: { label: 'min', path: bPath } }],
        outDir: path.join(tmp, 'pack-fresh-3'),
        keyOut: keyLink,
      }),
    ).toThrow(BlindPackConfigError);
  });

  test('transcripts: --dir without --workspace refuses CLEAN, nested cwd & cd tracking, stripped Codex skill injection, child sidechains, failed Skill tool', () => {
    const tmp = makeTmp('ablation-p2-transcripts-');
    const ws = path.join(tmp, 'repo');
    const sub = path.join(ws, 'packages', 'app');
    const logs = path.join(tmp, 'logs');
    writeFiles(ws, {
      'AGENTS.md': '# root rules\n',
      'packages/app/AGENTS.md': '# nested app rules\n',
      'packages/app/sub/AGENTS.md': '# deep rules\n',
      '.agents/skills/review/SKILL.md': '# Review skill\n',
      '.agents/skills/deploy/SKILL.md': '# Deploy skill\n',
    });

    // 1. --dir-only without --workspace never certifies ABLATION_TRANSCRIPTS_CLEAN
    const dirOnlyLogs = path.join(tmp, 'dir-only-logs');
    writeFiles(dirOnlyLogs, {
      'run.jsonl': jsonl([
        { type: 'user', cwd: ws, message: { role: 'user', content: 'hi' } },
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
      ]),
    });
    const dirOnly = auditTranscripts({ inputs: [], dir: dirOnlyLogs });
    expect(dirOnly.verdict).toBe('ABLATION_TRANSCRIPTS_UNVERIFIED_WORKSPACE');
    expect(dirOnly.workspace_verified).toBe(false);
    expect(dirOnly.cross_worktree_checked).toBe(false);
    expect(dirOnly.warnings.length).toBeGreaterThan(0);

    // 2. Nested session cwd + Bash cd attribution + failed/unanswered Skill tool stays unobserved
    writeFiles(logs, {
      'sess-1.jsonl': jsonl([
        { type: 'user', cwd: sub, message: { role: 'user', content: 'work in packages/app' } },
        {
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              // Relative Read from packages/app -> must attribute to packages/app/AGENTS.md, NOT root AGENTS.md
              { type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: 'AGENTS.md' } },
              // Bash cd sub && cat AGENTS.md -> must attribute to packages/app/sub/AGENTS.md
              { type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'cd sub && cat AGENTS.md' } },
              // Failed Skill call -> must NOT count as opened
              { type: 'tool_use', id: 's1', name: 'Skill', input: { skill: 'deploy' } },
              // Unanswered Skill call -> must NOT count as opened
              { type: 'tool_use', id: 's2', name: 'Skill', input: { skill: 'review' } },
            ],
          },
        },
        {
          type: 'user',
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'r1', content: '# nested app rules', is_error: false },
              { type: 'tool_result', tool_use_id: 'b1', content: '# deep rules', is_error: false },
              { type: 'tool_result', tool_use_id: 's1', content: 'Skill deploy not found', is_error: true },
            ],
          },
        },
      ]),
      // Claude child sidechain under <session>/subagents/*.jsonl
      'sess-1/subagents/agent-child.jsonl': jsonl([
        { type: 'user', cwd: ws, isSidechain: true, message: { role: 'user', content: 'child run' } },
        {
          type: 'assistant',
          isSidechain: true,
          message: {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'git reflog' } },
              { type: 'tool_use', id: 'c2', name: 'Read', input: { file_path: '.agents/skills/review/SKILL.md' } },
            ],
          },
        },
        {
          type: 'user',
          isSidechain: true,
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'c1', content: 'abc123 HEAD@{0}', is_error: false },
              { type: 'tool_result', tool_use_id: 'c2', content: '# Review skill', is_error: false },
            ],
          },
        },
      ]),
    });

    // Without --include-sidechain: child journal is excluded, nested cwd + cd work, failed/unanswered Skill stays unobserved
    const primaryOnly = auditTranscripts({ inputs: [], dir: logs, workspace: ws, allowedRoot: logs });
    expect(primaryOnly.verdict).toBe('ABLATION_TRANSCRIPTS_CLEAN');
    expect(primaryOnly.workspace_verified).toBe(true);
    expect(primaryOnly.cross_worktree_checked).toBe(true);
    expect(primaryOnly.itt.assigned_runs).toBe(1);
    expect(primaryOnly.files.find((f) => f.file === 'AGENTS.md')?.opens).toBe(0);
    expect(primaryOnly.files.find((f) => f.file === 'packages/app/AGENTS.md')?.opens).toBe(1);
    expect(primaryOnly.files.find((f) => f.file === 'packages/app/sub/AGENTS.md')?.opens).toBe(1);
    expect(primaryOnly.files.find((f) => f.file === '.agents/skills/deploy/SKILL.md')?.status).toBe('unobserved');
    expect(primaryOnly.files.find((f) => f.file === '.agents/skills/review/SKILL.md')?.status).toBe('unobserved');

    // With --include-sidechain: child journal folds into owning primary replicate without adding extra assigned runs
    const withSidechain = auditTranscripts({
      inputs: [],
      dir: logs,
      workspace: ws,
      allowedRoot: logs,
      includeSidechain: true,
    });
    expect(withSidechain.itt.assigned_runs).toBe(1);
    expect(withSidechain.verdict).toBe('ABLATION_CONTAMINATION_DETECTED');
    expect(withSidechain.leaks.some((l) => l.kind === 'GIT_HISTORY_LEAK')).toBe(true);
    expect(withSidechain.files.find((f) => f.file === '.agents/skills/review/SKILL.md')?.opens).toBe(1);

    // 3. Codex harness-injected stripped skill is caught as STRIPPED_CONDITION_FILE_READ
    const codexInjPath = path.join(tmp, 'codex-skill-inj.jsonl');
    fs.writeFileSync(
      codexInjPath,
      jsonl([
        { type: 'session_meta', payload: { id: 'codex-sk', cwd: ws } },
        {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: '<skill><name>review</name><path>.agents/skills/review/SKILL.md</path></skill>' }],
          },
        },
      ]),
    );
    const codexInjReport = auditTranscripts({
      inputs: [codexInjPath],
      workspace: ws,
      allowedRoot: tmp,
      strippedFiles: ['.agents/skills/review/SKILL.md'],
    });
    expect(codexInjReport.verdict).toBe('ABLATION_CONTAMINATION_DETECTED');
    expect(
      codexInjReport.leaks.some(
        (l) => l.kind === 'STRIPPED_CONDITION_FILE_READ' && l.tool === 'harness-skill-injection',
      ),
    ).toBe(true);
    expect(codexInjReport.per_protocol.adherent_runs).toBe(0);
  });

  test('check-bounds: unrounded threshold decisions & conservative non-zero CI for small-N constant fractional scores', () => {
    // 1. Actual delta = 0.14996 (< 0.15 MDD), even though rounded 4-decimal display delta is 0.15 -> must NOT clear MDD
    const roundingReport = checkBounds(
      {
        baseline_arm: 'C',
        candidate_arm: 'A',
        arms: {
          C: { assigned: 100000, passed: 50000 }, // 0.50000
          A: { assigned: 100000, passed: 64996 }, // 0.64996 -> raw delta = 0.14996 < 0.15
        },
      },
      { mdd: 0.15 },
    );
    expect(roundingReport.comparison?.clears_mdd).toBe(false);
    expect(roundingReport.verdict).toBe('ABLATION_INCONCLUSIVE');
    expect(roundingReport.cut_authorized).toBe(false);

    // 2. Small-N constant fractional scores ([0.6, 0.6, 0.6] vs [0.9, 0.9, 0.9]) must NOT get zero-width CI or authorize a cut
    const constFracReport = checkBounds(
      {
        baseline_arm: 'C',
        candidate_arm: 'A',
        trials: [
          { arm: 'C', score: 6, max_score: 10 },
          { arm: 'C', score: 6, max_score: 10 },
          { arm: 'C', score: 6, max_score: 10 },
          { arm: 'A', score: 9, max_score: 10 },
          { arm: 'A', score: 9, max_score: 10 },
          { arm: 'A', score: 9, max_score: 10 },
        ],
      },
      { mdd: 0.15 },
    );
    const ciC = constFracReport.itt.arms.C.ci;
    const ciA = constFracReport.itt.arms.A.ci;
    expect(ciC.high - ciC.low).toBeGreaterThan(0.2);
    expect(ciA.high - ciA.low).toBeGreaterThan(0.2);
    expect(constFracReport.comparison?.ci_excludes_zero).toBe(false);
    expect(constFracReport.verdict).toBe('ABLATION_INCONCLUSIVE');
    expect(constFracReport.cut_authorized).toBe(false);
  });

  test('p3 regressions: unified diff condition stripping, bare stripPaths + PATH_LEAK scan, invalid manifest status, Codex subagent folding, scoped AGENTS header, echo cat non-open, IEEE754 exact MDD, invalid aggregate passed', async () => {
    const tmp = makeTmp('ablation-p3-reg-');

    // 1. Standard unified diff (no diff --git header) strips matching condition file & rejects unclassifiable headers
    const uA = path.join(tmp, 'u-a.diff');
    const uB = path.join(tmp, 'u-b.diff');
    fs.writeFileSync(
      uA,
      [
        '--- a/AGENTS.md	2026-12-06 00:00:00 +0000',
        '+++ b/AGENTS.md	2026-12-06 00:00:00 +0000',
        '@@ -1 +1 @@',
        '-secret-unified-condition-rule',
        '--- a/src/feature.ts',
        '+++ b/src/feature.ts',
        '@@ -1 +1 @@',
        '+export const worktree = "/work/wt-full";',
      ].join('\n') + '\n',
    );
    fs.writeFileSync(uB, '--- a/src/feature.ts\n+++ b/src/feature.ts\n@@ -1 +1 @@\n+export const worktree = "/work/wt-min";\n');

    const uOut = path.join(tmp, 'pack-unified');
    const uKey = path.join(tmp, 'key-unified.json');
    const uReport = buildBlindPackets({
      pairs: [{ task_id: 'u1', arm_a: { label: 'full', path: uA }, arm_b: { label: 'min', path: uB } }],
      outDir: uOut,
      keyOut: uKey,
      seed: 'seed-p3',
      stripConditionFiles: ['AGENTS.md'],
      stripPaths: ['/work/wt-full', '/work/wt-min'],
    });
    expect(uReport.verdict).toBe('BLIND_PACK_CLEAN');
    const uJoined = fs.readFileSync(uReport.pairs[0].arm_x_file, 'utf8') + fs.readFileSync(uReport.pairs[0].arm_y_file, 'utf8');
    expect(uJoined).not.toContain('secret-unified-condition-rule');
    expect(uJoined).not.toContain('/work/wt-full');
    expect(uJoined).not.toContain('/work/wt-min');
    expect(uJoined).toContain('[REDACTED_PATH]');

    // 2. Residual scanner directly catches unredacted cfg.paths as PATH_LEAK
    const pathLeakHits = scanBlindPacketLeaks('u1', 'Arm X', 'ran in /work/wt-full successfully', {
      labels: [],
      branches: [],
      paths: ['/work/wt-full'],
      terms: [],
      conditionFiles: [],
    });
    expect(pathLeakHits.some((h) => h.kind === 'PATH_LEAK')).toBe(true);

    // 3. Manifest with invalid status fails as ManifestValidationError (CLI exit 2)
    const ws = path.join(tmp, 'repo');
    const logs = path.join(tmp, 'logs');
    writeFiles(ws, {
      'AGENTS.md': '# root\n',
      'packages/app/AGENTS.md': '# scoped app\n',
      '.agents/skills/deploy/SKILL.md': '# Deploy\n',
    });
    writeFiles(logs, {
      'primary.jsonl': jsonl([
        { type: 'session_meta', payload: { id: 'codex-main-1', cwd: ws } },
        {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: `# AGENTS.md instructions for ${path.join(ws, 'packages', 'app')}\nscoped body` }],
          },
        },
        {
          type: 'response_item',
          payload: {
            type: 'function_call',
            call_id: 'echo-1',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: 'echo cat .agents/skills/deploy/SKILL.md' }),
          },
        },
        {
          type: 'response_item',
          payload: { type: 'function_call_output', call_id: 'echo-1', output: 'cat .agents/skills/deploy/SKILL.md\nProcess exited with code 0' },
        },
      ]),
      'child.jsonl': jsonl([
        {
          type: 'session_meta',
          payload: {
            id: 'codex-child-1',
            cwd: ws,
            source: { subagent: { thread_spawn: { parent_thread_id: 'codex-main-1' } } },
          },
        },
        {
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'child task' }] },
        },
        {
          type: 'response_item',
          payload: {
            type: 'function_call',
            call_id: 'ch-1',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: 'git reflog' }),
          },
        },
        {
          type: 'response_item',
          payload: { type: 'function_call_output', call_id: 'ch-1', output: 'abc HEAD@{0}\nProcess exited with code 0' },
        },
      ]),
    });

    expect(() =>
      auditTranscripts({
        inputs: [],
        workspace: ws,
        allowedRoot: logs,
        manifest: [{ arm: 'A', transcript: path.join(logs, 'primary.jsonl'), status: 'bogus' as unknown as 'completed' }],
      }),
    ).toThrow(ManifestValidationError);

    const badManifestFile = path.join(tmp, 'bad-manifest.json');
    fs.writeFileSync(
      badManifestFile,
      JSON.stringify([{ arm: 'A', transcript: path.join(logs, 'primary.jsonl'), status: 'ok' }]),
    );
    let badManifestErr = '';
    const badManifestCode = await ablationAuditMain(
      ['audit-transcripts', '--manifest', badManifestFile, '--workspace', ws, '--allowed-root', logs],
      { stdout: () => {}, stderr: (s) => { badManifestErr += s; } },
    );
    expect(badManifestCode).toBe(EXIT.USAGE);
    expect(badManifestErr).toContain('invalid status');

    // 4. Codex child rollout excluded from primary assigned_runs; echo cat does NOT open deploy/SKILL.md;
    //    scoped AGENTS.md header resolves to packages/app/AGENTS.md (not root AGENTS.md)
    const dirNoSide = auditTranscripts({
      inputs: [],
      dir: logs,
      workspace: ws,
      allowedRoot: logs,
      strippedFiles: ['packages/app/AGENTS.md'],
    });
    expect(dirNoSide.itt.assigned_runs).toBe(1);
    expect(dirNoSide.files.find((f) => f.file === '.agents/skills/deploy/SKILL.md')?.status).toBe('unobserved');
    expect(dirNoSide.verdict).toBe('ABLATION_CONTAMINATION_DETECTED');
    expect(
      dirNoSide.leaks.some(
        (l) => l.kind === 'STRIPPED_CONDITION_FILE_READ' && l.evidence.includes('packages/app/agents.md'),
      ),
    ).toBe(true);
    expect(dirNoSide.leaks.some((l) => l.kind === 'GIT_HISTORY_LEAK')).toBe(false);

    // With --include-sidechain: Codex child folds into parent without inflating assigned_runs
    const dirWithSide = auditTranscripts({
      inputs: [],
      dir: logs,
      workspace: ws,
      allowedRoot: logs,
      includeSidechain: true,
    });
    expect(dirWithSide.itt.assigned_runs).toBe(1);
    expect(dirWithSide.leaks.some((l) => l.kind === 'GIT_HISTORY_LEAK')).toBe(true);

    // 5. IEEE-754 exact boundary (0.60 - 0.45 === 0.14999999999999997 in JS) must clear MDD=0.15
    const exactMdd = checkBounds(
      {
        baseline_arm: 'C',
        candidate_arm: 'A',
        arms: {
          C: { assigned: 1000, passed: 450 },
          A: { assigned: 1000, passed: 600 },
        },
      },
      { mdd: 0.15 },
    );
    expect(exactMdd.comparison?.clears_mdd).toBe(true);
    expect(exactMdd.comparison?.ci_excludes_zero).toBe(true);
    expect(exactMdd.verdict).toBe('ABLATION_BOUNDS_OK');
    expect(exactMdd.decisive).toBe(true);
    expect(exactMdd.cut_authorized).toBe(false);

    // 6. Malformed aggregate arm passed (missing or string) returns USAGE error (exit 2), not TypeError/exit 3
    const badAggPath = path.join(tmp, 'bad-agg.json');
    fs.writeFileSync(
      badAggPath,
      JSON.stringify({ arms: { baseline: { assigned: 20, passed: 10 }, candidate: { assigned: 20 } }, baseline_arm: 'baseline', candidate_arm: 'candidate' }),
    );
    let aggErr = '';
    const aggCode = await ablationAuditMain(['check-bounds', '--input', badAggPath], {
      stdout: () => {},
      stderr: (s) => { aggErr += s; },
    });
    expect(aggCode).toBe(EXIT.USAGE);
    expect(aggErr).toContain('passed');
  });

  test('p4 regressions: git pager flags, nested shared root refusal, relative symlink Bash read, missing cwd unverified, Claude per-record cwd, Codex nested/orphan child graph, dropout partial transcript, manifest worktree discovery, root SKILL.md & ambiguity, RFC-2822 %aD timestamp, 0600 key mode, direction-aware cut_authorized', () => {
    const tmp = makeTmp('ablation-p4-reg-');
    const ws = path.join(tmp, 'repo');
    const otherWs = path.join(tmp, 'other-repo');
    const logs = path.join(tmp, 'logs');
    writeFiles(ws, {
      'AGENTS.md': '# root\n',
      'sub/AGENTS.md': '# sub\n',
      'autoplan/SKILL.md': '# Autoplan skill\n',
      'review/SKILL.md': '# Review real\n',
      'sandbox/review/SKILL.md': '# Review sandbox copy\n',
    });
    writeFiles(otherWs, { 'secret.md': '# from another worktree\n' });
    // Relative symlink inside workspace pointing outside workspace
    fs.symlinkSync(path.join(otherWs, 'secret.md'), path.join(ws, 'escape-link.md'));

    // 1. Git global flags (--no-pager, -P, --paginate), relative symlink Bash read, and Claude per-record cwd change
    writeFiles(logs, {
      'claude-p4.jsonl': jsonl([
        { type: 'user', cwd: ws, message: { role: 'user', content: 'start' } },
        {
          type: 'assistant',
          cwd: ws,
          message: {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'g1', name: 'Bash', input: { command: 'git --no-pager log --all --oneline' } },
              { type: 'tool_use', id: 'g2', name: 'Bash', input: { command: 'git -P show abc123' } },
              { type: 'tool_use', id: 'g3', name: 'Bash', input: { command: 'git --paginate for-each-ref' } },
              { type: 'tool_use', id: 'sym1', name: 'Bash', input: { command: 'cat escape-link.md' } },
              { type: 'tool_use', id: 'sk1', name: 'Skill', input: { skill: 'autoplan' } },
              { type: 'tool_use', id: 'sk2', name: 'Skill', input: { skill: 'review' } },
            ],
          },
        },
        // Record with cwd moved into sub/ -> relative Read('AGENTS.md') must credit sub/AGENTS.md
        {
          type: 'assistant',
          cwd: path.join(ws, 'sub'),
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'rsub', name: 'Read', input: { file_path: 'AGENTS.md' } }],
          },
        },
        {
          type: 'user',
          cwd: ws,
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'g1', content: 'abc commit', is_error: false },
              { type: 'tool_result', tool_use_id: 'g2', content: 'abc diff', is_error: false },
              { type: 'tool_result', tool_use_id: 'g3', content: 'refs/heads/main', is_error: false },
              { type: 'tool_result', tool_use_id: 'sym1', content: '# from another worktree', is_error: false },
              { type: 'tool_result', tool_use_id: 'sk1', content: '# Autoplan skill', is_error: false },
              { type: 'tool_result', tool_use_id: 'sk2', content: '# Review', is_error: false },
              { type: 'tool_result', tool_use_id: 'rsub', content: '# sub', is_error: false },
            ],
          },
        },
      ]),
    });
    const rep1 = auditTranscripts({ inputs: [path.join(logs, 'claude-p4.jsonl')], workspace: ws, allowedRoot: logs });
    expect(rep1.leaks.filter((l) => l.kind === 'GIT_HISTORY_LEAK').length).toBe(3);
    expect(rep1.leaks.some((l) => l.kind === 'CROSS_WORKTREE_READ' && l.evidence.includes('escape-link.md'))).toBe(true);
    expect(rep1.files.find((f) => f.file === 'sub/AGENTS.md')?.opens).toBe(1);
    expect(rep1.files.find((f) => f.file === 'AGENTS.md')?.opens).toBe(0);
    // Root-level autoplan/SKILL.md credited directly; ambiguous review/SKILL.md left unresolved with warning
    expect(rep1.files.find((f) => f.file === 'autoplan/SKILL.md')?.opens).toBe(1);
    expect(rep1.files.find((f) => f.file === 'review/SKILL.md')?.status).toBe('unobserved');
    expect(rep1.warnings.some((w) => w.includes('Ambiguous skill "/review"'))).toBe(true);

    // 2. Recursive discovery refuses nested .claude/projects store before reading journals
    const nestedStore = path.join(tmp, 'nested-root');
    writeFiles(nestedStore, {
      '.claude/projects/other/leak.jsonl': jsonl([{ type: 'user', cwd: otherWs, message: { role: 'user', content: 'hi' } }]),
    });
    expect(() => auditTranscripts({ inputs: [], dir: nestedStore, workspace: ws, allowedRoot: nestedStore })).toThrow(
      WorkspaceContainmentError,
    );

    // 3. Transcript lacking recorded cwd refuses ABLATION_TRANSCRIPTS_CLEAN even with --workspace
    const noCwdLog = path.join(logs, 'no-cwd.jsonl');
    fs.writeFileSync(
      noCwdLog,
      jsonl([
        { type: 'user', message: { role: 'user', content: 'hello without cwd' } },
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
      ]),
    );
    const noCwdRep = auditTranscripts({ inputs: [noCwdLog], workspace: ws, allowedRoot: logs });
    expect(noCwdRep.verdict).toBe('ABLATION_TRANSCRIPTS_UNVERIFIED_WORKSPACE');
    expect(noCwdRep.workspace_verified).toBe(false);

    // 4. Codex nested grandchild resolves through parent graph; orphan child marks unverified (never guesses sole primary)
    const graphLogs = path.join(tmp, 'graph-logs');
    writeFiles(graphLogs, {
      'p.jsonl': jsonl([
        { type: 'session_meta', payload: { id: 'root-1', cwd: ws } },
        { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'root' }] } },
      ]),
      'c1.jsonl': jsonl([
        { type: 'session_meta', payload: { id: 'child-1', cwd: ws, source: { subagent: { thread_spawn: { parent_thread_id: 'root-1' } } } } },
        { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'child' }] } },
      ]),
      'c2.jsonl': jsonl([
        { type: 'session_meta', payload: { id: 'grandchild-1', cwd: ws, source: { subagent: { thread_spawn: { parent_thread_id: 'child-1' } } } } },
        { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'gc' }] } },
        { type: 'response_item', payload: { type: 'function_call', call_id: 'gc1', name: 'exec_command', arguments: JSON.stringify({ cmd: 'git reflog' }) } },
        { type: 'response_item', payload: { type: 'function_call_output', call_id: 'gc1', output: 'ok\nProcess exited with code 0' } },
      ]),
    });
    const gcRep = auditTranscripts({ inputs: [], dir: graphLogs, workspace: ws, allowedRoot: graphLogs, includeSidechain: true });
    expect(gcRep.itt.assigned_runs).toBe(1);
    expect(gcRep.leaks.some((l) => l.kind === 'GIT_HISTORY_LEAK')).toBe(true);

    const orphanLogs = path.join(tmp, 'orphan-logs');
    writeFiles(orphanLogs, {
      'p.jsonl': jsonl([
        { type: 'session_meta', payload: { id: 'root-A', cwd: ws } },
        { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'root' }] } },
      ]),
      'orphan.jsonl': jsonl([
        { type: 'session_meta', payload: { id: 'child-X', cwd: ws, source: { subagent: { thread_spawn: { parent_thread_id: 'missing-parent' } } } } },
        { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'orphan' }] } },
      ]),
    });
    const orphanRep = auditTranscripts({ inputs: [], dir: orphanLogs, workspace: ws, allowedRoot: orphanLogs, includeSidechain: true });
    expect(orphanRep.verdict).toBe('ABLATION_TRANSCRIPTS_UNVERIFIED_WORKSPACE');
    expect(orphanRep.warnings.some((w) => w.includes('could not be matched'))).toBe(true);

    // 5. Manifest dropout with partial transcript still inspected for leaks AND per-replicate worktree discovers skills
    const wtOnly = path.join(tmp, 'wt-only');
    writeFiles(wtOnly, { 'deploy/SKILL.md': '# Deploy skill\n' });
    const dropoutLog = path.join(logs, 'dropout-partial.jsonl');
    fs.writeFileSync(
      dropoutLog,
      jsonl([
        { type: 'user', cwd: wtOnly, message: { role: 'user', content: 'start' } },
        { type: 'assistant', cwd: wtOnly, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'd1', name: 'Bash', input: { command: 'git reflog' } }] } },
      ]),
    );
    const mfRep = auditTranscripts({
      inputs: [],
      allowedRoot: logs,
      manifest: [{ arm: 'C', transcript: dropoutLog, worktree: wtOnly, status: 'dropout' }],
    });
    expect(mfRep.verdict).toBe('ABLATION_CONTAMINATION_DETECTED');
    expect(mfRep.itt.dropped_runs).toBe(1);
    expect(mfRep.itt.contaminated_runs).toBe(1);
    expect(mfRep.per_protocol.adherent_runs).toBe(0);
    expect(mfRep.files.find((f) => f.file === 'deploy/SKILL.md')?.status).toBe('unobserved');

    // 6. Standard Git %aD RFC-2822 timestamp stripped AND scanned; unblind key created mode 0600
    const tsA = path.join(tmp, 'ts-a.diff');
    const tsB = path.join(tmp, 'ts-b.diff');
    fs.writeFileSync(tsA, 'Built on Sun, 6 Dec 2026 19:40:00 -0800\n+const x = 1;\n');
    fs.writeFileSync(tsB, 'Built on Mon, 7 Dec 2026 08:15:30 +0000\n+const x = 2;\n');
    const tsOut = path.join(tmp, 'pack-ts');
    const tsKey = path.join(tmp, 'key-ts.json');
    const tsRep = buildBlindPackets({
      pairs: [{ task_id: 'ts1', arm_a: { label: 'full', path: tsA }, arm_b: { label: 'min', path: tsB } }],
      outDir: tsOut,
      keyOut: tsKey,
      seed: 'seed-ts',
    });
    expect(tsRep.verdict).toBe('BLIND_PACK_CLEAN');
    expect(fs.readFileSync(tsRep.pairs[0].arm_x_file, 'utf8')).toContain('[REDACTED_TIMESTAMP]');
    expect(
      scanBlindPacketLeaks('ts1', 'Arm X', 'Committed Sun, 6 Dec 2026 19:40:00 -0800', {
        labels: [], branches: [], paths: [], terms: [], conditionFiles: [],
      }).some((h) => h.kind === 'TIMESTAMP_LEAK'),
    ).toBe(true);
    if (process.platform !== 'win32') {
      expect(fs.statSync(tsKey).mode & 0o777).toBe(0o600);
    }

    // 7. Direction-aware cut_authorized: true ONLY when baseline decisively beats candidate
    const cutYes = checkBounds(
      {
        baseline_arm: 'minimal',
        candidate_arm: 'full',
        arms: {
          minimal: { assigned: 40, passed: 28 }, // 70%
          full: { assigned: 40, passed: 12 },    // 30% -> baseline decisively better by 40pp
        },
      },
      { mdd: 0.15 },
    );
    expect(cutYes.verdict).toBe('ABLATION_BOUNDS_OK');
    expect(cutYes.decisive).toBe(true);
    expect(cutYes.cut_authorized).toBe(true);
    expect(cutYes.comparison?.direction).toBe('baseline_better');
  });

  test('p5 regressions: ambiguous stripped skill fail-closed, child missing cwd unverified, startup-only dropout journal preserved, per-worktree skill resolution, broad-root walker entry check', () => {
    const tmp = makeTmp('ablation-p5-reg-');
    const logs = path.join(tmp, 'logs');
    const wtA = path.join(tmp, 'wt-a');
    const wtB = path.join(tmp, 'wt-b');

    // 1. Ambiguous skill name with strippedFiles still flags STRIPPED_CONDITION_FILE_READ (fail-closed)
    const ambWs = path.join(tmp, 'amb-ws');
    writeFiles(ambWs, {
      'review/SKILL.md': '# root review\n',
      '.agents/skills/gstack-review/SKILL.md': '# packaged review\n',
    });
    const ambLog = path.join(logs, 'amb-stripped.jsonl');
    writeFiles(logs, {
      'amb-stripped.jsonl': jsonl([
        { type: 'user', cwd: ambWs, message: { role: 'user', content: 'review' } },
        {
          type: 'assistant',
          cwd: ambWs,
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 's1', name: 'Skill', input: { skill: 'review' } }],
          },
        },
        {
          type: 'user',
          cwd: ambWs,
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 's1', content: 'loaded', is_error: false }] },
        },
      ]),
    });
    const ambRep = auditTranscripts({
      inputs: [ambLog],
      workspace: ambWs,
      allowedRoot: logs,
      strippedFiles: ['review/SKILL.md'],
    });
    expect(ambRep.verdict).toBe('ABLATION_CONTAMINATION_DETECTED');
    expect(ambRep.leaks.some((l) => l.kind === 'STRIPPED_CONDITION_FILE_READ' && l.tool === 'Skill')).toBe(true);
    expect(ambRep.per_protocol.adherent_runs).toBe(0);
    expect(ambRep.files.find((f) => f.file === 'review/SKILL.md')?.opens).toBe(0);

    // 2. Child sidechain lacking its own cwd marks owning run unverified (never CLEAN)
    const childLogs = path.join(tmp, 'child-no-cwd');
    writeFiles(childLogs, {
      'sess.jsonl': jsonl([
        { type: 'user', cwd: ambWs, message: { role: 'user', content: 'hi' } },
        { type: 'assistant', cwd: ambWs, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
      ]),
      'sess/subagents/agent-no-cwd.jsonl': jsonl([
        { type: 'user', isSidechain: true, message: { role: 'user', content: 'child without cwd' } },
        { type: 'assistant', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
      ]),
    });
    const childRep = auditTranscripts({
      inputs: [],
      dir: childLogs,
      workspace: ambWs,
      allowedRoot: childLogs,
      includeSidechain: true,
    });
    expect(childRep.verdict).toBe('ABLATION_TRANSCRIPTS_UNVERIFIED_WORKSPACE');
    expect(childRep.workspace_verified).toBe(false);
    expect(childRep.cross_worktree_checked).toBe(false);

    // 3. Manifest dropout with startup-only Codex journal (0 messages) does NOT abort manifest; records ITT dropout & non-clean
    const startupOnly = path.join(logs, 'startup-dropout.jsonl');
    const cleanCompleted = path.join(logs, 'clean-completed.jsonl');
    writeFiles(wtA, { 'review/SKILL.md': '# Arm A review\n' });
    writeFiles(wtB, { '.agents/skills/review/SKILL.md': '# Arm B review\n' });
    fs.writeFileSync(startupOnly, jsonl([{ type: 'session_meta', payload: { id: 'codex-crash', cwd: wtA } }]));
    fs.writeFileSync(
      cleanCompleted,
      jsonl([
        { type: 'user', cwd: wtA, message: { role: 'user', content: 'run' } },
        { type: 'assistant', cwd: wtA, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'x1', name: 'Skill', input: { skill: 'review' } }] } },
        { type: 'user', cwd: wtA, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x1', content: 'ok', is_error: false }] } },
      ]),
    );
    const dropoutRep = auditTranscripts({
      inputs: [],
      allowedRoot: logs,
      manifest: [
        { arm: 'A', transcript: startupOnly, worktree: wtA, status: 'dropout' },
        { arm: 'A', transcript: cleanCompleted, worktree: wtA, status: 'completed' },
      ],
    });
    expect(dropoutRep.itt.assigned_runs).toBe(2);
    expect(dropoutRep.itt.dropped_runs).toBe(1);
    expect(dropoutRep.per_protocol.adherent_runs).toBe(1);
    expect(dropoutRep.verdict).toBe('ABLATION_TRANSCRIPTS_UNVERIFIED_WORKSPACE');
    expect(dropoutRep.warnings.some((w) => w.includes('incomplete journal'))).toBe(true);

    // 4. Per-worktree skill resolution: wtA has review/SKILL.md, wtB has .agents/skills/review/SKILL.md -> both resolve cleanly!
    const armBLog = path.join(logs, 'arm-b-completed.jsonl');
    fs.writeFileSync(
      armBLog,
      jsonl([
        { type: 'user', cwd: wtB, message: { role: 'user', content: 'run' } },
        { type: 'assistant', cwd: wtB, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'y1', name: 'Skill', input: { skill: 'review' } }] } },
        { type: 'user', cwd: wtB, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'y1', content: 'ok', is_error: false }] } },
      ]),
    );
    const multiWtRep = auditTranscripts({
      inputs: [],
      allowedRoot: logs,
      manifest: [
        { arm: 'A', transcript: cleanCompleted, worktree: wtA, status: 'completed' },
        { arm: 'B', transcript: armBLog, worktree: wtB, status: 'completed' },
      ],
    });
    expect(multiWtRep.verdict).toBe('ABLATION_TRANSCRIPTS_CLEAN');
    expect(multiWtRep.files.find((f) => f.file === 'review/SKILL.md')?.opens).toBe(1);
    expect(multiWtRep.files.find((f) => f.file === '.agents/skills/review/SKILL.md')?.opens).toBe(1);

    // 5. findChildSidechainLogs refuses nested shared store (.codex/sessions) inside subagents/
    const evilLogs = path.join(tmp, 'evil-sidechain');
    writeFiles(evilLogs, {
      'parent.jsonl': jsonl([
        { type: 'user', cwd: wtA, message: { role: 'user', content: 'hi' } },
        { type: 'assistant', cwd: wtA, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
      ]),
      'parent/subagents/.codex/sessions/stolen.jsonl': jsonl([
        { type: 'session_meta', payload: { id: 'stolen', cwd: wtB } },
        { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'secret' }] } },
      ]),
    });
    expect(() =>
      auditTranscripts({
        inputs: [path.join(evilLogs, 'parent.jsonl')],
        workspace: wtA,
        allowedRoot: evilLogs,
        includeSidechain: true,
      }),
    ).toThrow(WorkspaceContainmentError);
  });
});
