/**
 * /design-html and the user's files: the rule it starts with, and a screenshot
 * command that picks its own new folder (test/gstack-render-cli.test.ts runs it).
 *
 * Value: protects=a new page or its screenshots never replace a file the user has, an earlier page included; fails_when=the rule loses the check, the question or the save-beside fallback, or the screenshot command gets a path of the model's choosing; why_new=the skill has replaced users' files twice; seam=none, reads the generated page; no_claim=whether a model follows the rule
 */
import { expect, test } from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';

const SKILL = fs.readFileSync(path.resolve(import.meta.dir, '..', 'design-html', 'SKILL.md'), 'utf-8');

test('the rule comes before the first step: check the path, ask, or save beside it', () => {
  const rule = SKILL.slice(SKILL.indexOf('# Build the page'), SKILL.indexOf('\n1. '));
  expect(rule).toMatch(/before you write, move or copy to a path, check that nothing is there/i);
  expect(rule).toMatch(/an earlier page included/i);
  expect(rule).toMatch(/ask: replace it, or save beside it\?/i);
  expect(rule).toMatch(/nobody can answer, save beside it/i);
});

test('its screenshot command names no file to write, so it cannot land on one', () => {
  const commands = [...SKILL.matchAll(/^.*gstack-render\.ts (.+)$/gm)].map((m) => m[1]);
  expect(commands).toEqual(['<page.html or address> --screens']);
});
