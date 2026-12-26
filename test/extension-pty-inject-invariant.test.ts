/**
 * Static invariant: web page text has one way into the side panel's terminal,
 * gstackSendPageText, which shows it to the person first (#1370). The raw
 * gstackInjectToTerminal has two callers: that function, and the Cleanup button
 * with a fixed text. browse/test/sidepanel-page-text.test.ts checks what the
 * person sees and what is sent; this stops a new caller from going around it.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';

const EXTENSION_DIR = join(import.meta.dir, '..', 'extension');
const CALL = /gstackInjectToTerminal\s*(?:\?\.)?\s*\(([^)]*)/g;

describe('extension/* PTY injection invariant (#1370)', () => {
  test('only the page-text review and the Cleanup button call gstackInjectToTerminal', () => {
    const calls: string[] = [];
    for (const file of readdirSync(EXTENSION_DIR).filter(name => name.endsWith('.js'))) {
      const content = readFileSync(join(EXTENSION_DIR, file), 'utf-8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
      for (const match of content.matchAll(CALL)) calls.push(`${file}: ${match[1]}`);
    }
    expect(calls.sort()).toEqual(['sidepanel-terminal.js: message', "sidepanel.js: cleanupPrompt + '\\n'"]);
  });

  test('the Cleanup text is fixed: nothing is filled into it', () => {
    const content = readFileSync(join(EXTENSION_DIR, 'sidepanel.js'), 'utf-8');
    const prompt = content.match(/const cleanupPrompt = \[([\s\S]*?)\]\.join\('\\n'\);/);
    expect(prompt).not.toBeNull();
    expect(prompt![1].replace(/'(?:[^'\\]|\\.)*'/g, '')).toMatch(/^[\s,]*$/);
  });

  test('inject function stays synchronous: callers use its boolean', () => {
    const content = readFileSync(join(EXTENSION_DIR, 'sidepanel-terminal.js'), 'utf-8');
    const match = content.match(/window\.gstackInjectToTerminal\s*=\s*(async\s+)?function/);
    expect(match).not.toBeNull();
    expect(match?.[1]).toBeUndefined();
  });
});
