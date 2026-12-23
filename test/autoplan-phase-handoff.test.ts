import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { initializePlan, prepareMethodology, createSnapshot, amendImplementation,
  extractImplementationPlan, checkPhaseImplementation } from '../bin/gstack-autoplan-snapshot';
import { autoplanPhaseCompletions } from './helpers/autoplan-phase-observer';
import { readPlanCountTranscript, type NativePublicToolEvent } from './helpers/plan-count-transcript';
import captured from './fixtures/autoplan-phase-handoff-6714.json';
import { expectMentions, expectTokens } from './helpers/prompt-structure';

const ROOT = resolve(import.meta.dir, '..');
const source = (file: string) => readFileSync(join(ROOT, file), 'utf8');
const owned: string[] = [];
afterEach(() => { for (const dir of owned.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'gstack-autoplan-handoff-')); owned.push(root);
  const input = join(root, 'input.md'), active = join(root, 'active.md'), restore = join(root, 'restore.md');
  writeFileSync(input, captured.originalImplementation);
  initializePlan(input, active, restore);
  const methodology = prepareMethodology('ceo', join(ROOT, 'plan-ceo-review/SKILL.md'), restore);
  const create = () => createSnapshot('ceo', active, restore, methodology.methodologyPath);
  const record = (block: string) => {
    const plan = readFileSync(active, 'utf8');
    writeFileSync(active, plan.slice(0, plan.indexOf('## Review record\n')) + '## Review record\n' + block + '\n');
  };
  return { root, active, create, record };
}

test('captured accepted CEO decisions remained outside the operative input', () => {
  const f = fixture(); f.record(captured.acceptedCeoBlock);
  const premature = f.create();
  expect(premature.sha256).toBe(captured.originalImplementationSha256);
  expect(premature.sourceBytes).toBe(4607);
  expect(readFileSync(premature.snapshotPath, 'utf8')).not.toContain('per-source deadline');
  expect(captured.acceptedCeoBlock).toContain('per-source deadline');
});

test('a Step 0 checkpoint applies full accepted bytes before a fresh voice snapshot', () => {
  const f = fixture(), step0 = f.create();
  f.record(captured.acceptedCeoBlock);
  amendImplementation('ceo', f.active, step0.snapshotPath);
  expect(checkPhaseImplementation('ceo', f.active, step0.snapshotPath, 'changed').recordedObligations.none).toBe(false);
  expect(extractImplementationPlan(readFileSync(f.active, 'utf8'))).toContain(captured.acceptedCeoBlock);
  const revised = captured.acceptedCeoBlock.replace('<!-- /autoplan-accepted:ceo -->',
    '- Synthetic accepted spec follow-up: verify the completed response.\n<!-- /autoplan-accepted:ceo -->');
  f.record(revised);
  amendImplementation('ceo', f.active, step0.snapshotPath);
  const voices = f.create();
  expect(voices.snapshotPath).not.toBe(step0.snapshotPath);
  expect(voices.sha256).not.toBe(captured.originalImplementationSha256);
  expect(readFileSync(voices.snapshotPath, 'utf8')).toContain(revised.split('\n').slice(1, -1).join('\n'));
  expect(readFileSync(step0.snapshotPath, 'utf8')).toBe(captured.originalImplementation);
  const final = revised.replace('<!-- /autoplan-accepted:ceo -->',
    '- Synthetic accepted full-review follow-up: retain the earlier spec fix.\n<!-- /autoplan-accepted:ceo -->');
  f.record(final);
  amendImplementation('ceo', f.active, voices.snapshotPath);
  expect(checkPhaseImplementation('ceo', f.active, voices.snapshotPath, 'changed').recordedObligations.none).toBe(false);
  expect(extractImplementationPlan(readFileSync(f.active, 'utf8'))).toContain(final);
});

test('no-change or a draft record does not invent an accepted amendment', () => {
  const f = fixture(), step0 = f.create();
  f.record('<!-- autoplan-accepted:ceo -->\nNone: existing requirements cover this phase.\n<!-- /autoplan-accepted:ceo -->');
  amendImplementation('ceo', f.active, step0.snapshotPath);
  expect(checkPhaseImplementation('ceo', f.active, step0.snapshotPath, 'unchanged').recordedObligations.none).toBe(true);
  expect(f.create().sha256).toBe(captured.originalImplementationSha256);
  f.record(captured.acceptedCeoBlock);
  expect(() => checkPhaseImplementation('ceo', f.active, step0.snapshotPath, 'changed')).toThrow();
  expect(f.create().sha256).toBe(captured.originalImplementationSha256);
});

test('captured file summaries and real tool progress cannot replace missing parent messages', () => {
  expect(captured.observedOutcome).toBe('timeout');
  const transcript = { status: 'ready' as const, calls: [], assistantMessages: captured.assistantMessages };
  expect(autoplanPhaseCompletions(transcript, Date.parse('2026-09-15T12:29:00Z'))).toEqual([]);
  // Explicitly synthetic message; it proves only CEO, never the other three phases.
  const message = { sessionId: captured.assistantMessages[0]!.sessionId,
    timestamp: '2026-09-15T13:24:30Z', text: 'Phase 1 complete.' };
  expect(autoplanPhaseCompletions({ ...transcript, assistantMessages: [...transcript.assistantMessages, message] }, 0))
    .toEqual([{ phase: 1, ts: Date.parse(message.timestamp) }]);
  for (const text of ['# Phase 1 complete.', '> Phase 1 complete.', '```\nPhase 1 complete.\n```', 'I will send Phase 1 complete. later.']) {
    expect(autoplanPhaseCompletions({ ...transcript, assistantMessages: [{ ...message, text }] }, 0)).toEqual([]);
  }
});

test('compaction restores the exact dispatch field from the existing immutable manifest', () => {
  const f = fixture(), snapshot = f.create();
  const restored = JSON.parse(readFileSync(join(dirname(snapshot.snapshotPath), 'snapshot.json'), 'utf8'));
  expect(restored.nativeDispatchPrompt).toBe(snapshot.nativeDispatchPrompt);
  expect(restored.nativeDispatchPrompt).not.toContain(captured.originalImplementation);
  expect(createHash('sha256').update(readFileSync(snapshot.nativePromptPath)).digest('hex')).toBe(snapshot.nativePromptSha256);
});

test('captured parent text and a following tool can share a response without ending the turn', () => {
  const root = mkdtempSync(join(tmpdir(), 'gstack-autoplan-continuation-')); owned.push(root);
  const project = join(root, 'projects', 'fixture'); mkdirSync(project, { recursive: true });
  const [textEnvelope, toolEnvelope] = captured.nativeContinuation.records;
  expect(textEnvelope!.message.id).toBe(toolEnvelope!.message.id);
  expect(textEnvelope!.message.stop_reason).toBe('tool_use');
  expect(toolEnvelope!.message.stop_reason).toBe('tool_use');
  const file = join(project, `${textEnvelope!.sessionId}.jsonl`);
  const read = (rows: unknown[]) => {
    writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const tools: NativePublicToolEvent[] = [];
    const transcript = readPlanCountTranscript(root, root, event => tools.push(event));
    return { transcript, tools, hits: autoplanPhaseCompletions(transcript, 0) };
  };
  const start = Date.parse(textEnvelope!.timestamp);
  // Explicit synthetic phase text/input inside the captured public response envelope.
  // The actual original text made no completion claim and retains zero credit.
  const originals = captured.nativeContinuation.records.map(row => ({ ...row, cwd: root,
    message: { ...row.message, content: row.message.content.map(block => block.type === 'tool_use'
      ? { ...block, input: { command: 'true' } } : block) } }));
  expect(read(originals).hits).toEqual([]);
  const phases = [1, 2, 2.5, 3];
  const rows = phases.flatMap((phase, index) => {
    const id = `msg_synthetic_phase_${String(phase).replace('.', '_')}`;
    return [
      { ...textEnvelope, cwd: root, timestamp: new Date(start + index * 10).toISOString(),
        message: { ...textEnvelope!.message, id, content: [{ type: 'text', text: `Phase ${phase} complete.` }] } },
      { ...toolEnvelope, cwd: root, timestamp: new Date(start + index * 10 + 1).toISOString(),
        message: { ...toolEnvelope!.message, id, content: [{ type: 'tool_use', id: `next_${phase}`,
          name: 'Read', input: { file_path: join(root, 'next-phase.md') } }] } },
    ];
  });
  const result = read(rows);
  expect(result.hits.map(hit => hit.phase)).toEqual(phases);
  expect(result.tools).toHaveLength(4);
  expect(result.hits.every((hit, index) => hit.ts < Date.parse(result.tools[index]!.timestamp))).toBe(true);
  // Tool arguments, tool results and sidechain text are not parent announcements.
  expect(read([{ ...rows[1], message: { ...rows[1]!.message, content: [{ type: 'tool_use', id: 'source',
    name: 'Bash', input: { command: 'echo "Phase 1 complete."' } }] } }]).hits).toEqual([]);
  expect(read([{ ...rows[0], type: 'user', message: { role: 'user', content: [{ type: 'tool_result',
    tool_use_id: 'source', content: 'Phase 1 complete.' }] } }]).hits).toEqual([]);
  expect(read([{ ...rows[0], isSidechain: true }]).hits).toEqual([]);
  expect(read([{ ...rows[0], message: { ...rows[0]!.message,
    content: [{ type: 'text', text: 'Phase 2 skipped — no UI scope.' }] } }]).hits).toEqual([]);
});
