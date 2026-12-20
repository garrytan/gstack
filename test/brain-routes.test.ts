/**
 * lib/brain-routes.ts: the memory route table and the round-trip classifier.
 *
 * Value: protects=each memory kind names a real writer, the gstack memory
 * source as its home and a real next-session reader, and every round-trip
 * observation maps to exactly one class with its exact repair; fails_when=a
 * writer/reader file moves, a class is folded into another, or a repair line
 * drifts from the command it must name; why_new=no contract existed between
 * where gstack writes and where it reads (#5671); seam=none
 *
 * Gate-tier, free: pure functions, no gbrain, no filesystem writes.
 */

import { describe, test, expect } from 'bun:test';
import { existsSync } from 'fs';
import { join } from 'path';
import {
  BRAIN_ROUTES,
  ROUND_TRIP_CLASSES,
  classifyRoundTrip,
  validateSlug,
} from '../lib/brain-routes';

const ROOT = join(import.meta.dir, '..');
const MEM = 'gstack-artifacts-e2euser';
const CODE = 'gstack-code-acme-app-281771c8';
const SLUG = 'ceo-plans/zorblaxput-billing-retries';

describe('BRAIN_ROUTES', () => {
  test('one route per memory kind, all homed in the gstack memory source and read through the pinned scope', () => {
    expect(BRAIN_ROUTES.map(r => r.kind)).toEqual([
      'plan-put', 'plan-file', 'learning', 'decision', 'retro', 'checkpoint',
    ]);
    for (const route of BRAIN_ROUTES) {
      expect(route.home).toBe('artifacts');
      expect(route.reader.scope).toBe('pinned');
    }
  });

  test('every writer and reader names a file that exists in this checkout', () => {
    const missing: string[] = [];
    for (const route of BRAIN_ROUTES) {
      for (const file of [route.writer, route.reader.path]) {
        if (!existsSync(join(ROOT, file))) missing.push(`${route.kind}: ${file}`);
      }
    }
    expect(missing).toEqual([]);
  });
});

describe('validateSlug', () => {
  test('accepts a gbrain slug', () => {
    expect(validateSlug(SLUG)).toBe(SLUG);
  });

  test.each([
    ['', 'slug is required'],
    ['   ', 'slug is required'],
    ['--source', 'invalid slug "--source": use letters, digits, ".", "_", "-" and "/", and do not start with "-"'],
    ['ceo-plans/a b', 'invalid slug "ceo-plans/a b": use letters, digits, ".", "_", "-" and "/", and do not start with "-"'],
    ['ceo-plans/a"; rm -rf ~', 'invalid slug "ceo-plans/a"; rm -rf ~": use letters, digits, ".", "_", "-" and "/", and do not start with "-"'],
  ])('refuses %j', (slug, message) => {
    expect(() => validateSlug(slug)).toThrow(message);
  });
});

describe('classifyRoundTrip', () => {
  test('ROUND_TRIP_CLASSES lists the six classes', () => {
    expect([...ROUND_TRIP_CLASSES]).toEqual([
      'found', 'wrong_source', 'scope_too_narrow', 'not_stored', 'no_memory_source', 'gbrain_unavailable',
    ]);
  });

  test('found: in the memory source and visible to the reader', () => {
    const v = classifyRoundTrip({ slug: SLUG, memorySource: MEM, foundIn: [MEM], readerSees: true });
    expect(v).toEqual({ class: 'found', slug: SLUG, memorySource: MEM, foundIn: [MEM], repair: 'Nothing to repair.' });
  });

  test('wrong_source: the page exists, but only outside the memory source', () => {
    const v = classifyRoundTrip({ slug: SLUG, memorySource: MEM, foundIn: [CODE], readerSees: true });
    expect(v.class).toBe('wrong_source');
    expect(v.foundIn).toEqual([CODE]);
    expect(v.repair).toBe(`Save it to the memory source: gbrain put "${SLUG}" --source ${MEM} < "<page-file>"`);
  });

  test('scope_too_narrow: in the memory source, but the reader in this directory cannot see it', () => {
    const v = classifyRoundTrip({ slug: SLUG, memorySource: MEM, foundIn: [MEM], readerSees: false });
    expect(v.class).toBe('scope_too_narrow');
    expect(v.repair).toBe(`Reads from this directory miss it; read it with: gbrain get "${SLUG}" --source ${MEM}`);
  });

  test('not_stored: no source holds the page', () => {
    const v = classifyRoundTrip({ slug: SLUG, memorySource: MEM, foundIn: [], readerSees: false });
    expect(v.class).toBe('not_stored');
    expect(v.repair).toBe(`Save it again: gbrain put "${SLUG}" --source ${MEM} < "<page-file>"`);
  });

  test('no_memory_source: no gstack memory source is registered, whatever else is seen', () => {
    const v = classifyRoundTrip({ slug: SLUG, memorySource: null, foundIn: [CODE], readerSees: true });
    expect(v.class).toBe('no_memory_source');
    expect(v.memorySource).toBeNull();
    expect(v.repair).toBe('Register the gstack memory source: run /setup-gbrain.');
  });

  test('gbrain_unavailable: unreadable gbrain output wins over every other observation', () => {
    const v = classifyRoundTrip({ slug: SLUG, memorySource: MEM, foundIn: null, readerSees: true, unavailableReason: 'gbrain sources list returned unreadable output' });
    expect(v.class).toBe('gbrain_unavailable');
    expect(v.foundIn).toEqual([]);
    expect(v.repair).toBe('Not checked: gbrain sources list returned unreadable output. Run gbrain doctor.');
  });

  test('gbrain_unavailable without a reason still names the cause', () => {
    const v = classifyRoundTrip({ slug: SLUG, memorySource: null, foundIn: null, readerSees: false });
    expect(v.class).toBe('gbrain_unavailable');
    expect(v.repair).toBe('Not checked: gbrain did not answer. Run gbrain doctor.');
  });

  test('page in the memory source and in another source: found, and both sources are reported', () => {
    const v = classifyRoundTrip({ slug: SLUG, memorySource: MEM, foundIn: [CODE, MEM], readerSees: true });
    expect(v.class).toBe('found');
    expect(v.foundIn).toEqual([CODE, MEM]);
  });

  test('page in two sources, neither of them the memory source: wrong_source names both', () => {
    const v = classifyRoundTrip({ slug: SLUG, memorySource: MEM, foundIn: [CODE, 'default'], readerSees: true });
    expect(v.class).toBe('wrong_source');
    expect(v.foundIn).toEqual([CODE, 'default']);
  });

  test('an empty slug is refused before any classification', () => {
    expect(() => classifyRoundTrip({ slug: '', memorySource: MEM, foundIn: [MEM], readerSees: true })).toThrow('slug is required');
  });

  test('the observation is not mutated', () => {
    const foundIn = [CODE, MEM];
    const obs = { slug: SLUG, memorySource: MEM, foundIn, readerSees: true };
    const v = classifyRoundTrip(obs);
    v.foundIn.push('x');
    expect(foundIn).toEqual([CODE, MEM]);
  });
});
