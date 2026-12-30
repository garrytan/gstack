/** /autoplan lists extras as choices for the owner; it never builds them on its own. */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const flat = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\s+/g, ' ');

describe('Plan judgment guidance: extras stay choices', () => {
  test('/autoplan: extras are listed as choices, never built or written to TODOS.md', () => {
    expect(flat('autoplan/SKILL.md')).toContain('Optional extras and TODOS.md additions go in the plan as choices, recommended off.');
  });
});
