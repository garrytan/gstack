/**
 * AGENTS.md and CLAUDE.md are read again in every session, so together they stay
 * short. They had grown to 54,797 bytes, much of it outdated or already checked
 * by CI (#2096 set the first limit). Detail belongs in docs/.
 */
import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const LIMIT = 15_000;

test(`AGENTS.md and CLAUDE.md together stay under ${LIMIT} bytes`, () => {
  const size = (name: string) => fs.statSync(path.join(ROOT, name)).size;
  const total = size('AGENTS.md') + size('CLAUDE.md');
  expect(total, `${total} bytes: delete what is outdated or what CI catches anyway, and keep detail in docs/`).toBeLessThan(LIMIT);
});
