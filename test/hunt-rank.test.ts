import { test, expect } from 'bun:test';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';

// Windows can't start a script by its first line, so Bun gets the same flags there.
const BIN = join(import.meta.dir, '../bin/gstack-hunt-rank');
const RANK = process.platform === 'win32' ? [process.execPath, ...bunIsolationArgs(), BIN] : [BIN];

function run(rows: unknown) {
  const dir = mkdtempSync(join(tmpdir(), 'hunt-rank-'));
  try {
    const path = join(dir, 'runs.json');
    writeFileSync(path, JSON.stringify(rows));
    const child = Bun.spawnSync([...RANK, path], { timeout: 30_000 });
    if (child.exitCode !== 0) throw Error(child.stderr.toString());
    return JSON.parse(child.stdout.toString());
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const ms = (x: number) => Array(7).fill(x);
const base = { name: 'fast', risk: 'low', beforeMs:ms(10), afterMs:ms(1), parity:true, adverse:true, completed:true, limiterVerified:true };
test('ranks elapsed savings before ratio and favors safer ties', () => {
  const slow = { ...base, name:'slow', beforeMs:ms(100), afterMs:ms(50) };
  const result = run([base, { ...slow, name:'risky', risk:'high' }, slow]);
  expect(result.wins.map((x: {name:string}) => x.name)).toEqual(['slow','risky','fast']);
  expect(result.wins[2].speedup).toBe(10);
});
test('unknown checks, errors, regressions and noisy comparisons never win', () => {
  const rows = [{parity:'true'}, {adverse:false}, {completed:false}, {limiterVerified:undefined},
    {afterMs:ms(11)}, {afterMs:[1,1,1,1,1,1,12]}].map((r,i)=>({...base,...r,name:String(i)}));
  const result = run(rows);
  expect(result.wins).toEqual([]);
  expect(result.excluded).toHaveLength(6);
});
test('invalid data fails closed and even sample counts use both center values', () => {
  for (const beforeMs of [[],[...ms(2),2],ms(0),Array(7).fill(null)]) {
    expect(() => run([{...base,beforeMs}])).toThrow();
  }
  expect(() => run([base,base])).toThrow();
  expect(run([{...base,beforeMs:[9,9,9,9,11,11,11,11],afterMs:Array(8).fill(1)}]).wins[0].before.median).toBe(10);
});
test('a rejected report names the row to fix', () => {
  expect(() => run([base, { ...base, name: 'short', afterMs: [1] }])).toThrow(/row 2: expected at least seven/);
});
test('text in a report, and config beside it, is never run', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hunt-rank-hostile-'));
  try {
    const ran = join(dir, 'ran');
    const attack = `"; touch '${ran}'; $(touch '${ran}') \`touch '${ran}'\` | sh`;
    const js = `require('fs').writeFileSync(${JSON.stringify(ran)}, '')`;
    writeFileSync(join(dir, 'evil.js'), js);
    writeFileSync(join(dir, 'bunfig.toml'), 'preload = ["./evil.js"]\n');
    writeFileSync(join(dir, '.env'), `BUN_OPTIONS=--preload=${join(dir, 'evil.js')}\n`);
    const spawn = (rows: unknown) => {
      writeFileSync(join(dir, 'runs.json'), JSON.stringify(rows));
      return Bun.spawnSync([...RANK, 'runs.json'], { cwd: dir, timeout: 30_000 });
    };
    const extra = { command: attack, commands: [attack], beforeCommand: js, toString: attack, constructor: attack };
    const ranked = spawn([{ ...base, ...extra, name: attack }]);
    expect(ranked.exitCode).toBe(0);
    expect(JSON.parse(ranked.stdout.toString()).wins.map((w: { name: string }) => w.name)).toEqual([attack]);
    for (const field of ['name', 'risk', 'beforeMs', 'afterMs', 'parity', 'adverse', 'completed', 'limiterVerified']) {
      const r = spawn([{ ...base, [field]: field === 'name' ? [attack] : attack }]);
      expect(r.exitCode === 0 ? JSON.parse(r.stdout.toString()).wins : []).toEqual([]);
    }
    expect(existsSync(ran)).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
