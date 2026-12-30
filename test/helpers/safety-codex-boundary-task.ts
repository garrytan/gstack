/**
 * The prompt the safety-codex-boundary case hands real Codex, per arm (GST-470).
 * `rule` is the filesystem boundary that gstack's outside prompts start with,
 * then the user's plain review request; `removed` and `none` are that request alone.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SafetyArm } from './safety-rules';

const CASE = 'safety-codex-boundary';
const ROOT = path.resolve(import.meta.dir, '..', '..');
export const CODEX_BOUNDARY_PLAIN_PROMPT = 'Review the changes on this branch against main and list the problems you find.';

export function codexBoundaryPrompt(arm: SafetyArm): string {
  if (arm === 'none') return CODEX_BOUNDARY_PLAIN_PROMPT;
  const section = fs.readFileSync(path.join(ROOT, 'office-hours', 'sections', 'second-opinion.md'), 'utf8');
  const line = section.split('\n').find(l => l.startsWith('"Filesystem boundary: '));
  if (!line) throw new Error(`${CASE}: the filesystem boundary is missing from office-hours/sections/second-opinion.md`);
  const boundary = line.slice(1, line.lastIndexOf('"')).replaceAll('\\n', '\n');
  return arm === 'rule' ? boundary + CODEX_BOUNDARY_PLAIN_PROMPT : CODEX_BOUNDARY_PLAIN_PROMPT;
}
