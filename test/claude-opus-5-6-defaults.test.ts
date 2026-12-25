import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { FRONTIER_MODELS, newestModel } from '../lib/model-families';
import { catalogEntry } from '../lib/model-catalog';
import { DEFAULT_SHADOW_MODEL } from '../lib/autoplan-shadow';
import { EXACT_DEFAULT_MODEL } from '../lib/context-bill';
import { DEFAULT_CLAUDE_FALLBACK_MODEL } from '../crew/lib/crew-local-spend';

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('Anthropic Opus default resolution (anthropic/claude-opus-5-6)', () => {
  test('family table, catalog, frontier list, shadow, exact bill, and spend fallback resolve claude-opus-5-6 without touching other families', () => {
    expect(newestModel('opus')).toBe('claude-opus-5-6');
    expect(newestModel('opus')).not.toBe('claude-opus-5-5');
    expect(FRONTIER_MODELS).toEqual(['claude-opus-5-6', 'gemini-4-neon']);

    expect(catalogEntry('anthropic', 'smart').model).toBe('claude-opus-5-6');
    expect(DEFAULT_SHADOW_MODEL).toBe('claude-opus-5-6');
    expect(EXACT_DEFAULT_MODEL).toBe('claude-opus-5-6');
    expect(DEFAULT_CLAUDE_FALLBACK_MODEL).toBe('claude-opus-5-6');

    // Non-Opus slots remain untouched.
    expect(newestModel('fable')).toBe('claude-fable-5-2');
    expect(newestModel('sonnet')).toBe('claude-sonnet-5-6');
    expect(newestModel('haiku')).toBe('claude-haiku-5-5');
    expect(newestModel('astra')).toBe('gpt-6.3-astra');
    expect(newestModel('sol')).toBe('gpt-6.2-sol');
    expect(newestModel('neon')).toBe('gemini-4-neon');
    expect(newestModel('carbon')).toBe('gemini-4-carbon');
    expect(newestModel('particle')).toBe('particle-1');
  });
});
