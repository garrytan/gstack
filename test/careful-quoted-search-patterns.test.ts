import { describe, test, expect } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.resolve(import.meta.dir, '..');
const CAREFUL_SCRIPT = path.join(ROOT, 'careful', 'bin', 'check-careful.sh');

const HOOK_SPAWN_TIMEOUT_MS = 25_000;

function runCareful(command: string): { exitCode: number; output: any; raw: string } {
  const payload = { tool_input: { command } };
  const result = spawnSync('bash', [CAREFUL_SCRIPT], {
    input: JSON.stringify(payload),
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env },
    timeout: HOOK_SPAWN_TIMEOUT_MS,
  });
  if (result.error || result.signal) {
    throw new Error(`check-careful.sh did not exit on its own: ${result.signal ?? result.error?.message}`);
  }
  const raw = result.stdout.toString().trim();
  let output: any = {};
  try {
    output = JSON.parse(raw);
  } catch {}
  return { exitCode: result.status ?? 1, output, raw };
}

// #5700: a single-quoted or double-quoted search pattern is text, not a
// command. grep-family commands whose pattern mentions a deletion must not
// trip the destructive checks; real deletions keep their decisions.
describe('check-careful.sh quoted search patterns (#5700)', () => {
  const decide = (command: string): 'allow' | 'ask' | 'deny' => {
    const { exitCode, output } = runCareful(command);
    expect(exitCode).toBe(0);
    return (output.hookSpecificOutput?.permissionDecision as 'ask' | 'deny' | undefined) ?? 'allow';
  };

  test.each([
    ['grep recursive with quoted deletion example', "grep -r 'rm -rf tmp' docs/"],
    ['grep with quoted home-delete example', "grep 'rm -rf ~' notes.md"],
    ['rg with double-quoted root-delete example', 'rg "rm -rf /" src'],
    ['grep -e quoted pattern', "grep -e 'rm -rf x' f.txt"],
    ['git grep quoted pattern', "git grep 'rm -rf ~'"],
    ['rg with quoted equals-pattern', "rg 'query=rm -rf tmp' logs/"],
    ['grep with deletion example after -e mid-flags', "grep -i -e 'rm -rf x' -n f.txt"],
  ])('allows a quoted search pattern that mentions a delete: %s', (_label, command) => {
    expect(decide(command)).toBe('allow');
  });

  test.each([
    ['real recursive delete of a scratch path stays allowed', 'rm -rf /tmp/build', 'allow'],
    ['real root delete stays deny', 'rm -rf /', 'deny'],
    ['command substitution keeps its decision', 'echo $(rm -rf x)', 'ask'],
    ['unquoted second argument is not masked', 'grep pattern "quoted rm -rf" file', 'ask'],
    // Review on #5713: ag runs its --pager value through sh -c, so masking
    // that value would hide a real command from the guard.
    ['a searcher flag value the searcher executes stays deny', "ag --pager 'rm -rf ~' target", 'deny'],
  ])('preserves executable decisions: %s', (_label, command, expected) => {
    expect(decide(command)).toBe(expected);
  });
});
