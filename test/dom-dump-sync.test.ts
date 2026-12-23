/** lib/dom-dump.js is generated from lib/dom-dump-script.ts; a hand edit or a stale copy must show. */
import { describe, test, expect } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { DOM_DUMP_FILE, DOM_DUMP_SCRIPT } from '../lib/dom-dump-script';

const ROOT = path.join(import.meta.dir, '..');
const GEN = path.join(ROOT, 'scripts', 'gen-skill-docs.ts');

function runGen(args: string[]) {
  return spawnSync(process.execPath, ['run', GEN, ...args], { cwd: ROOT, encoding: 'utf-8', timeout: 240_000 });
}

// gen-skill-docs prints repo-relative paths with the OS separator (Windows: `lib\\dom-dump.js`).
const fwd = (s: string) => s.replace(/\\/g, '/');

describe('gen-skill-docs writes lib/dom-dump.js', () => {
  test('--host claude --out-dir renders lib/dom-dump.js; a modified out-dir copy flips --dry-run to STALE', () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-assets-'));
    try {
      const claude = runGen(['--host', 'claude', '--out-dir', out]);
      expect(claude.status).toBe(0);
      expect(fwd(claude.stdout)).toContain('GENERATED: lib/dom-dump.js');
      const dump = fs.readFileSync(path.join(out, DOM_DUMP_FILE), 'utf-8');
      expect(dump).toContain(DOM_DUMP_SCRIPT);
      expect(dump).toBe(fs.readFileSync(path.join(ROOT, 'lib', 'dom-dump.js'), 'utf-8'));
      const fresh = runGen(['--host', 'claude', '--out-dir', out, '--dry-run']);
      expect(fwd(fresh.stdout)).toContain('FRESH: lib/dom-dump.js');
      fs.writeFileSync(path.join(out, 'lib', 'dom-dump.js'), '// tampered\n');
      const stale = runGen(['--host', 'claude', '--out-dir', out, '--dry-run']);
      expect(fwd(stale.stdout)).toContain('STALE: lib/dom-dump.js');
      expect(stale.status).not.toBe(0);
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  }, 300_000);
});
