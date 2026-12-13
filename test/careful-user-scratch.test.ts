import { describe, test, expect } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { usePrivateStateRoot } from './helpers/private-state-root';

// Opt-in scratch folders for the destructive-command check: careful-scratch.txt
// in the state root lists folders (/path, ~/path) and folder names
// (.superpowers) whose contents a delete may remove without asking. Every path
// here is a payload string; nothing is created or removed on disk.
const ROOT = path.resolve(import.meta.dir, '..');
const state = usePrivateStateRoot();
const CAREFUL_SCRIPT = path.join(ROOT, 'careful', 'bin', 'check-careful.sh');
const HOOK_SPAWN_TIMEOUT_MS = 25_000;
const HOME = '/home/tester';
const CWD = '/home/tester/code/app';
const LISTED = ['# scratch for agent runs', '.superpowers', '/home/tester/scratch', '~/runs'];

function writeScratch(lines: string[] | null, raw?: string): void {
  const file = path.join(state.dir, 'careful-scratch.txt');
  if (lines === null && raw === undefined) return;
  fs.writeFileSync(file, raw ?? lines!.join('\n') + '\n');
}

function decide(command: string, cwd = CWD): 'allow' | 'ask' | 'deny' {
  const result = spawnSync('bash', [CAREFUL_SCRIPT], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd }),
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, HOME },
    timeout: HOOK_SPAWN_TIMEOUT_MS,
  });
  if (result.error || result.signal) {
    throw new Error(`check-careful.sh did not exit: ${result.signal ?? result.error?.message}; stderr: ${result.stderr?.toString().trim()}`);
  }
  expect(result.status).toBe(0);
  const raw = result.stdout.toString().trim();
  const decision = JSON.parse(raw)?.hookSpecificOutput?.permissionDecision;
  return decision === 'ask' || decision === 'deny' ? decision : 'allow';
}

describe('check-careful.sh careful-scratch.txt', () => {
  test('with no file, listed-looking deletes still ask', () => {
    writeScratch(null);
    expect(decide('rm -rf .superpowers/sdd/task/harness')).toBe('ask');
    expect(decide('rm -rf /home/tester/scratch/job-1')).toBe('ask');
    expect(decide('rm -f /home/tester/code/other/.superpowers/notes.md')).toBe('ask');
  });

  const allowed: Array<[string, string?]> = [
    ['rm -rf .superpowers/sdd/task/harness'],
    ['rm -rf .superpowers'],
    ['rm -rf /home/tester/code/other/.superpowers/sdd/x'],
    ['rm -f /home/tester/code/other/.superpowers/notes.md'],
    ['rm -rf /home/tester/scratch/job-1'],
    ['rm -rf /home/tester/scratch/job-1/*'],
    ['rm -rf ~/runs/2026-12-12'],
    ['rm -rf /home/tester/scratch/job-1 .superpowers/tmp'],
    ['cd /home/tester/code/other && rm -rf .superpowers/sdd'],
    ['find /home/tester/scratch/job-1 -delete'],
    ['rm -rf pg/data', '/home/tester/code/app/.superpowers/sdd/task'],
  ];
  for (const [command, cwd] of allowed) {
    test(`listed scratch passes: ${command}${cwd ? ` (in ${cwd})` : ''}`, () => {
      writeScratch(LISTED);
      expect(decide(command, cwd)).toBe('allow');
    });
  }

  const asked: Array<[string, string?]> = [
    ['rm -rf /home/tester/scratch'], // a listed folder itself, not its contents
    ['rm -rf .superpowers/../src'],
    ['rm -rf $W/.superpowers/x'],
    ['rm -rf /home/tester/scratch/$X'], // $X may be ../..
    ['rm -rf /home/*/.superpowers'],
    ['rm -rf src/.superpowers-old'],
    ['rm -rf /home/tester/scratch/job-1 src'],
    ['cd /home/tester/code/other; rm -rf .superpowers/sdd'], // the cd may have failed
    ['cd /etc && rm -f .superpowers/x'],
    ['rm -rf /home/tester/code/app/.superpowers', '/home/tester/code/app/.superpowers/sdd/task'],
  ];
  for (const [command, cwd] of asked) {
    test(`still asks: ${command}${cwd ? ` (in ${cwd})` : ''}`, () => {
      writeScratch(LISTED);
      expect(decide(command, cwd)).toBe('ask');
    });
  }

  test('the HIGH tier never reads the file', () => {
    writeScratch(LISTED);
    expect(decide('rm -rf ~')).toBe('deny');
    expect(decide('rm -rf /')).toBe('deny');
  });

  // Each command here would pass if its entry loaded.
  const refused: Array<[string, string]> = [
    ['/', 'rm -rf /opt2/data/x'],
    ['/home', 'rm -rf /home/someone/x'],
    ['/home/tester', 'rm -rf /home/tester/notes'],
    ['~/Documents', 'rm -rf ~/Documents/old'],
    ['~/.ssh/keys', 'rm -rf ~/.ssh/keys/old'],
    ['/etc/app', 'rm -rf /etc/app/cache'],
    ['/home/tester/code', 'rm -rf /home/tester/code/lib'], // holds the session folder
    ['.git', 'rm -rf .git/hooks'],
    ['tmp*', 'rm -rf tmp*/x'],
  ];
  for (const [entry, command] of refused) {
    test(`entry ${entry} is skipped`, () => {
      writeScratch([entry]);
      expect(decide(command)).toBe('ask');
    });
  }

  test('blank lines, comments, padding and CRLF endings are tolerated', () => {
    writeScratch(null, '\r\n# agent scratch\r\n   .superpowers   \r\n\r\n');
    expect(decide('rm -rf .superpowers/sdd/x')).toBe('allow');
  });
});
