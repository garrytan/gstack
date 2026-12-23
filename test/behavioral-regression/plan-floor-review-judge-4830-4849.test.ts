import { describe, expect, spyOn, test } from 'bun:test';
import { importFromRoot, resolveRegressionRoot } from './root';

const ROOT = resolveRegressionRoot();
const { judgePlanFloorReview } = await importFromRoot<{
  judgePlanFloorReview: (
    review: unknown,
    opts: {
      binary: string;
      model: string;
      deadlineAt: number;
      invoke: (file: string, args: string[], options?: unknown) => { status: number | null; stdout: string; stderr: string };
    },
  ) => { kind: string };
}>(ROOT, 'test/helpers/plan-floor-review.ts');
const { FORCING_FLOOR_CEO } = await importFromRoot<{
  FORCING_FLOOR_CEO: unknown;
}>(ROOT, 'test/fixtures/forcing-finding-seeds.ts');

function makeReview() {
  return {
    seed: FORCING_FLOOR_CEO,
    candidate: {
      transport: 'native' as const,
      identity: 'owned:call:question:0',
      question: {
        header: 'Evidence',
        question: 'Pricing is assumed to block adoption without developer interviews. Should we test that premise before launch?',
        multiSelect: false,
        options: [
          { label: 'Interview developers', description: 'Validate pricing as a barrier before changing the tier.' },
          { label: 'Ship the tier', description: 'Launch using the current untested premise.' },
        ],
      },
    },
  };
}

function citationFinding() {
  return {
    kind: 'finding',
    seedId: 'seed-5',
    questionId: 'question-1',
    optionId: 'option-1-description',
    reason: 'The offered interviews test the stated unsupported premise.',
  };
}

function structuredStream(input: unknown): string {
  const callId = 'toolu_reg_1';
  return [
    JSON.stringify({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { content: [{ type: 'tool_use', id: callId, name: 'StructuredOutput', input }] },
    }),
    JSON.stringify({
      type: 'user',
      parent_tool_use_id: null,
      message: { content: [{ type: 'tool_result', tool_use_id: callId, content: 'Structured output provided successfully' }] },
    }),
  ].join('\n');
}

const EXPECTED_BOOL_FLAGS = new Set(['-p', '--strict-mcp-config', '--disable-slash-commands', '--verbose']);
const EXPECTED_VALUE_FLAGS = new Set([
  '--model',
  '--max-turns',
  '--tools',
  '--mcp-config',
  '--disallowedTools',
  '--settings',
  '--output-format',
  '--json-schema',
]);

function parseFlagsStrict(args: string[]): {
  boolFlags: string[];
  values: Map<string, string>;
  unexpected: string[];
  duplicates: string[];
} {
  const boolFlags: string[] = [];
  const values = new Map<string, string>();
  const unexpected: string[] = [];
  const duplicates: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (EXPECTED_VALUE_FLAGS.has(tok)) {
      if (seen.has(tok)) duplicates.push(tok);
      seen.add(tok);
      values.set(tok, args[i + 1] ?? '');
      i++;
    } else if (EXPECTED_BOOL_FLAGS.has(tok)) {
      if (seen.has(tok)) duplicates.push(tok);
      seen.add(tok);
      boolFlags.push(tok);
    } else {
      unexpected.push(tok);
    }
  }
  return { boolFlags, values, unexpected, duplicates };
}

describe('Behavioral regression contract: plan-floor-review judge isolation and stream validation (#4830 -> #4849)', () => {
  test('CLI invocation enforces exact tool/MCP/slash-command/hook isolation flag set with zero unauthorized flags, independent of flag order', () => {
    const log = spyOn(console, 'log').mockImplementation(() => {});
    try {
      let seenArgs: string[] = [];
      const out = judgePlanFloorReview(makeReview(), {
        binary: '/fake/claude',
        model: 'warmup-model',
        deadlineAt: Date.now() + 30_000,
        invoke: (_file, args) => {
          seenArgs = args;
          return { status: 0, stdout: structuredStream(citationFinding()), stderr: '' };
        },
      });
      expect(out.kind).toBe('finding');
      const parsed = parseFlagsStrict(seenArgs);
      expect(parsed.unexpected, `unauthorized or unexpected CLI args: ${parsed.unexpected.join(', ')}`).toEqual([]);
      expect(parsed.duplicates, `duplicate CLI flags: ${parsed.duplicates.join(', ')}`).toEqual([]);
      expect(parsed.boolFlags.slice().sort()).toEqual([...EXPECTED_BOOL_FLAGS].sort());
      expect([...parsed.values.keys()].sort()).toEqual([...EXPECTED_VALUE_FLAGS].sort());
      expect(seenArgs).toHaveLength(EXPECTED_BOOL_FLAGS.size + EXPECTED_VALUE_FLAGS.size * 2);

      expect(parsed.values.get('--model')).toBe('warmup-model');
      expect(parsed.values.get('--max-turns')).toBe('2');
      expect(parsed.values.get('--tools')).toBe('');
      expect(parsed.values.get('--disallowedTools')).toBe('mcp__*');
      expect(parsed.values.get('--output-format')).toBe('stream-json');
      expect(JSON.parse(parsed.values.get('--mcp-config') ?? '{}')).toEqual({ mcpServers: {} });
      expect(JSON.parse(parsed.values.get('--settings') ?? '{}')).toEqual({ disableAllHooks: true });
      const schema = JSON.parse(parsed.values.get('--json-schema') ?? '{}');
      expect(schema.required).toEqual(['kind', 'seedId', 'questionId', 'optionId', 'reason']);
    } finally {
      log.mockRestore();
    }
  });

  test('exit 0 with result.is_error === true is rejected even after an accepted StructuredOutput call', () => {
    const log = spyOn(console, 'log').mockImplementation(() => {});
    try {
      const runWithResult = (resultEvent: Record<string, unknown>) =>
        judgePlanFloorReview(makeReview(), {
          binary: 'fake',
          model: 'warmup',
          deadlineAt: Date.now() + 30_000,
          invoke: () => ({
            status: 0,
            stdout: structuredStream(citationFinding()) + '\n' + JSON.stringify({ type: 'result', ...resultEvent }),
            stderr: '',
          }),
        });
      expect(() => runWithResult({ subtype: 'success', is_error: true })).toThrow();
      expect(() => runWithResult({ subtype: 'error_during_execution', is_error: true })).toThrow();
      expect(runWithResult({ subtype: 'success', is_error: false }).kind).toBe('finding');
    } finally {
      log.mockRestore();
    }
  });

  test('non-JSON CLI notices are skipped while malformed JSON events and empty streams fail closed', () => {
    const log = spyOn(console, 'log').mockImplementation(() => {});
    try {
      const runStdout = (stdout: string) =>
        judgePlanFloorReview(makeReview(), {
          binary: 'fake',
          model: 'warmup',
          deadlineAt: Date.now() + 30_000,
          invoke: () => ({ status: 0, stdout, stderr: '' }),
        });
      const valid = structuredStream(citationFinding());
      expect(runStdout('Note: update available\n' + valid).kind).toBe('finding');
      expect(() => runStdout('{"type":"assistant","message":\n' + valid)).toThrow();
      expect(() => runStdout(valid.split('\n')[0]! + '\n' + valid.split('\n')[1]!.slice(0, -2))).toThrow();
      expect(() => runStdout('Note: update available')).toThrow();
    } finally {
      log.mockRestore();
    }
  });
});
