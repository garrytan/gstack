import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { importFromRoot, resolveRegressionRoot } from './root';

interface ContractItemShape {
  id: string;
  kind: string;
  match?: string;
  task_name?: string;
}

interface ParsedContractShape {
  items: ContractItemShape[];
}

interface TranscriptShape {
  events: Array<{ kind: string; name?: string }>;
}

const ROOT = resolveRegressionRoot();
const { parseTranscript, parseContract, checkContract } = await importFromRoot<{
  parseTranscript: (text: string) => TranscriptShape;
  parseContract: (text: string) => { contract: ParsedContractShape } | { error: string } | null;
  checkContract: (
    transcript: TranscriptShape,
    skill: string,
    contract: ParsedContractShape,
  ) => { items: Array<{ id: string; status: string }> };
}>(ROOT, 'lib/skill-contract.ts');

function loadReviewContract(): { contract: ParsedContractShape; dispatchItem: ContractItemShape } {
  const reviewSkill = fs.readFileSync(path.join(ROOT, 'review', 'SKILL.md'), 'utf8');
  const parsed = parseContract(reviewSkill);
  if (!parsed || !('contract' in parsed)) throw new Error('Failed to parse review/SKILL.md contract');
  const dispatchItem = parsed.contract.items.find(item => item.kind === 'agent_dispatch');
  if (!dispatchItem || !dispatchItem.match) {
    throw new Error('review/SKILL.md contract missing agent_dispatch item');
  }
  return { contract: parsed.contract, dispatchItem };
}

const { contract: REVIEW_CONTRACT, dispatchItem: DISPATCH_ITEM } = loadReviewContract();
const DEFAULT_TASK_NAME = DISPATCH_ITEM.task_name ?? 'adversarial';
const DEFAULT_TASK_PATH = `/root/${DEFAULT_TASK_NAME}`;

function buildReviewRollout(opts: {
  namespace?: string;
  spawnArgs?: Record<string, unknown>;
  spawnOutput?: string;
  includeOutput?: boolean;
}): string {
  const records: unknown[] = [
    {
      type: 'session_meta',
      payload: { id: 'sess-reg-1', originator: 'codex_exec', cli_version: '0.170.0', source: 'exec' },
    },
    {
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'review this branch' }] },
    },
    {
      type: 'response_item',
      payload: {
        type: 'function_call',
        call_id: 'call_read',
        name: 'exec_command',
        arguments: JSON.stringify({ cmd: 'cat ~/.codex/skills/gstack-review/SKILL.md' }),
      },
    },
    {
      type: 'response_item',
      payload: { type: 'function_call_output', call_id: 'call_read', output: 'Process exited with code 0\n# review' },
    },
    {
      type: 'response_item',
      payload: {
        type: 'function_call',
        call_id: 'call_spawn_1',
        name: 'spawn_agent',
        ...(opts.namespace !== undefined ? { namespace: opts.namespace } : {}),
        arguments: JSON.stringify(
          opts.spawnArgs ?? {
            message: `${DISPATCH_ITEM.match}. Perform edge-case review of this diff.`,
            task_name: DEFAULT_TASK_NAME,
          },
        ),
      },
    },
  ];
  if (opts.includeOutput !== false) {
    records.push({
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: 'call_spawn_1',
        output: opts.spawnOutput ?? JSON.stringify({ task_name: DEFAULT_TASK_PATH }),
      },
    });
  }
  records.push({
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: '## Pre-Landing Review\n\nNo blocking findings.\n\nGate edits: none.\n' }],
    },
  });
  return records.map(r => JSON.stringify(r)).join('\n');
}

function dispatchStatus(rolloutText: string): { hasAgentEvent: boolean; status: string | undefined } {
  const transcript = parseTranscript(rolloutText);
  const hasAgentEvent = transcript.events.some(e => e.kind === 'tool_use' && e.name === 'Agent');
  const checked = checkContract(transcript, 'gstack-review', REVIEW_CONTRACT);
  const statuses = Object.fromEntries(checked.items.map(v => [v.id, v.status]));
  return { hasAgentEvent, status: statuses[DISPATCH_ITEM.id] };
}

describe('Behavioral regression contract: Codex rollout spawn_agent dispatch recognition (#4522 -> #4526)', () => {
  test('Codex collaboration namespace spawn_agent returning task_name satisfies the review agent_dispatch contract', () => {
    const rollout = buildReviewRollout({
      namespace: 'collaboration',
      spawnOutput: JSON.stringify({ task_name: DEFAULT_TASK_PATH }),
    });
    const res = dispatchStatus(rollout);
    expect(res.hasAgentEvent).toBe(true);
    expect(res.status).toBe('met');
  });

  test('multi_agent_v1 returning agent_id and unscoped spawn_agent returning either id satisfy the review agent_dispatch contract', () => {
    const v1 = buildReviewRollout({
      namespace: 'multi_agent_v1',
      spawnOutput: JSON.stringify({ agent_id: '019a-v1-agent' }),
    });
    expect(dispatchStatus(v1)).toEqual({ hasAgentEvent: true, status: 'met' });

    const unscopedV1 = buildReviewRollout({ spawnOutput: JSON.stringify({ agent_id: '019a-unscoped' }) });
    const unscopedCollab = buildReviewRollout({ spawnOutput: JSON.stringify({ task_name: DEFAULT_TASK_PATH }) });
    expect(dispatchStatus(unscopedV1)).toEqual({ hasAgentEvent: true, status: 'met' });
    expect(dispatchStatus(unscopedCollab)).toEqual({ hasAgentEvent: true, status: 'met' });
  });

  test('negative controls: failed collaboration spawn, wrong namespace, or mismatched id field never count as dispatch', () => {
    for (const badOutput of ['{"task_name":""}', 'spawn_agent failed: missing task_name', '{"nickname":"Ada"}']) {
      const r = buildReviewRollout({ namespace: 'collaboration', spawnOutput: badOutput });
      expect(dispatchStatus(r), badOutput).toEqual({ hasAgentEvent: false, status: 'missing' });
    }
    expect(dispatchStatus(buildReviewRollout({ namespace: 'collaboration', includeOutput: false }))).toEqual({
      hasAgentEvent: false,
      status: 'missing',
    });
    expect(
      dispatchStatus(
        buildReviewRollout({
          namespace: 'multi_agent_v1',
          spawnOutput: JSON.stringify({ task_name: DEFAULT_TASK_PATH }),
        }),
      ),
    ).toEqual({ hasAgentEvent: false, status: 'missing' });
    for (const ns of ['mcp__agents__', 'custom_plugin']) {
      const r = buildReviewRollout({
        namespace: ns,
        spawnOutput: JSON.stringify({ task_name: DEFAULT_TASK_PATH, agent_id: 'fake' }),
      });
      expect(dispatchStatus(r), ns).toEqual({ hasAgentEvent: false, status: 'missing' });
    }
  });
});
