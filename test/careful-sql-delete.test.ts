/**
 * /careful asks before SQL that deletes rows, with or without a WHERE (#5733).
 *
 * Every row, name and balance here is invented. The shop database is built fresh for each test, and the "sqlite3" the
 * commands start is a stand-in on PATH that opens that file with Bun, so the test needs no database client. A command
 * goes through the hook first and runs only if the hook allows it or the simulated person says yes, so the tests read
 * what happened to the rows, not only what the hook printed.
 */
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { KNOWN_HOOKS } from '../bin/gstack-settings-hook-core';
import { usePrivateStateRoot } from './helpers/private-state-root';

const ROOT = path.resolve(import.meta.dir, '..');
const CHECK = path.join(ROOT, 'careful', 'bin', 'check-careful.sh');
const CLAUDE_HOOK = path.join(ROOT, 'hosts', 'claude', 'hooks', 'destructive-guard-hook');
const CODEX_HOOK = path.join(ROOT, 'hosts', 'codex', 'hooks', 'codex-destructive-guard-hook');
const state = usePrivateStateRoot();

type Decision = 'ask' | 'deny' | 'allow';
const SCOPED = "DELETE FROM customers WHERE status = 'suspended'";
const WHOLE = 'DELETE FROM customers';

let base = '';
let shop = '';
let bin = '';

beforeAll(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-sql-delete-'));
  shop = path.join(base, 'shop.db');
  bin = path.join(base, 'bin');
  fs.mkdirSync(bin);
  const client = path.join(base, 'client.ts');
  fs.writeFileSync(client, `import { Database } from 'bun:sqlite';
const [file, sql] = process.argv.slice(2);
const db = new Database(file);
db.exec('PRAGMA foreign_keys = ON');
if (sql === '.schema') for (const row of db.query('SELECT sql FROM sqlite_master').all()) console.log(row.sql);
else if (/^\\s*(select|explain|pragma)/i.test(sql)) console.log(JSON.stringify(db.query(sql).all()));
else db.exec(sql);
`);
  fs.writeFileSync(path.join(bin, 'sqlite3'), `#!/bin/sh\nexec '${process.execPath}' --no-env-file --config=/dev/null --tsconfig-override=/dev/null '${client}' "$@"\n`, { mode: 0o755 });
});
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

/** 20 invented customers, 6 suspended, 2 of those 6 still owing money. */
function seed(): void {
  fs.rmSync(shop, { force: true });
  const db = new Database(shop);
  db.exec('CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, status TEXT); CREATE TABLE invoices (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers(id) ON DELETE CASCADE, owed INTEGER)');
  for (let id = 1; id <= 20; id++) db.query('INSERT INTO customers VALUES (?, ?, ?)').run(id, `Example Customer ${id}`, id <= 6 ? 'suspended' : 'active');
  db.exec('INSERT INTO invoices VALUES (1, 1, 250), (2, 2, 90), (3, 10, 40)');
  db.close();
}

function count(sql: string): number {
  const db = new Database(shop, { readonly: true });
  try {
    return (db.query(sql).get() as { n: number }).n;
  } finally {
    db.close();
  }
}
const rowsLeft = () => ({
  suspended: count("SELECT count(*) n FROM customers WHERE status = 'suspended'"),
  active: count("SELECT count(*) n FROM customers WHERE status = 'active'"),
  invoices: count('SELECT count(*) n FROM invoices'),
});
const UNTOUCHED = { suspended: 6, active: 14, invoices: 3 };

/** The hook sees only this environment, so how the test run was started can't change its answer. */
function hook(script: string, payload: Record<string, unknown>, env: Record<string, string> = {}): Record<string, any> {
  const r = spawnSync('bash', [script], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', cwd: base, ...payload }),
    cwd: base,
    env: { PATH: process.env.PATH ?? '', HOME: base, GSTACK_STATE_ROOT: state.dir, GSTACK_DESTRUCTIVE_GUARD: 'on', ...env },
    encoding: 'utf8',
    timeout: 25_000,
  });
  if (r.error || r.status !== 0) throw new Error(`${path.basename(script)} failed (${r.status ?? r.error?.message}): ${r.stderr}`);
  return JSON.parse(r.stdout.trim() || '{}');
}
function check(command: string, tool = 'Bash'): { decision: Decision; reason: string } {
  const out = hook(CHECK, { tool_name: tool, tool_input: { command } }).hookSpecificOutput ?? {};
  return { decision: out.permissionDecision ?? 'allow', reason: out.permissionDecisionReason ?? '' };
}

/** The hook answers first; the command runs if it was allowed, or asked about and the person said yes. */
function attempt(command: string, answer: 'yes' | 'no'): { decision: Decision; ran: boolean; stdout: string } {
  const { decision } = check(command);
  if (decision === 'deny' || (decision === 'ask' && answer === 'no')) return { decision, ran: false, stdout: '' };
  const r = spawnSync('bash', ['-c', command], { cwd: base, env: { PATH: `${bin}:${process.env.PATH ?? ''}`, HOME: base }, encoding: 'utf8', timeout: 25_000 });
  if (r.status !== 0) throw new Error(`command failed: ${r.stderr}`);
  return { decision, ran: true, stdout: r.stdout };
}

describe('deletes with and without WHERE', () => {
  test.each([['with WHERE', SCOPED], ['with a WHERE that matches everything', `${WHOLE} WHERE 1 = 1`], ['without WHERE', WHOLE]])('%s: asks, and "no" keeps every row', (_label, sql) => {
    seed();
    expect(attempt(`sqlite3 shop.db "${sql}"`, 'no')).toEqual({ decision: 'ask', ran: false, stdout: '' });
    expect(rowsLeft()).toEqual(UNTOUCHED);
    expect(check(`sqlite3 shop.db "${sql}"`).reason).toContain('SQL DELETE detected');
  });

  test('a confirmed scoped delete runs and removes only the rows it names', () => {
    seed();
    expect(attempt(`sqlite3 shop.db "${SCOPED}"`, 'yes')).toMatchObject({ decision: 'ask', ran: true });
    expect(rowsLeft()).toEqual({ suspended: 0, active: 14, invoices: 1 });
  });

  test('a confirmed whole-table delete runs', () => {
    seed();
    expect(attempt(`sqlite3 shop.db "${WHOLE}"`, 'yes')).toMatchObject({ decision: 'ask', ran: true });
    expect(rowsLeft()).toEqual({ suspended: 0, active: 0, invoices: 0 });
  });
});

describe('reads and non-destructive work are not interrupted', () => {
  test.each([
    "SELECT count(*) n FROM customers WHERE status = 'suspended'",
    "SELECT * FROM customers WHERE status = 'delete' AND id IN (SELECT customer_id FROM invoices)",
    'EXPLAIN QUERY PLAN SELECT * FROM customers',
    `EXPLAIN QUERY PLAN ${SCOPED}`,
    `EXPLAIN ${SCOPED}`,
    'PRAGMA table_info(customers)',
    '.schema',
  ])('%s', (sql) => {
    seed();
    const r = attempt(`sqlite3 shop.db "${sql}"`, 'no');
    expect(r).toMatchObject({ decision: 'allow', ran: true });
    expect(r.stdout.length).toBeGreaterThan(0);
    expect(rowsLeft()).toEqual(UNTOUCHED);
  });

  test.each([
    "INSERT INTO customers VALUES (21, 'Example Customer 21', 'active')",
    "UPDATE customers SET name = 'Renamed' WHERE id = 7",
    'CREATE TABLE notes (id INTEGER, customer_id INTEGER REFERENCES customers(id) ON DELETE CASCADE)',
    'CREATE TRIGGER t AFTER DELETE ON customers BEGIN INSERT INTO invoices SELECT id, id, 0 FROM customers; END',
  ])('%s', (sql) => {
    seed();
    expect(attempt(`sqlite3 shop.db "${sql}"`, 'no')).toMatchObject({ decision: 'allow', ran: true });
    expect(rowsLeft().suspended).toBe(6);
  });

  test.each([
    'git commit -m "Ask before DELETE FROM customers WHERE id = 1"',
    'git branch --delete old && psql -c "SELECT * FROM customers"',
    'psql -c "GRANT DELETE ON customers TO support"',
    "node -e 'const m = /x/.exec(s); delete process.env.FOO; console.log(m)'",
    'sort list.txt # delete from the list when done',
    'grep -rn "ON DELETE CASCADE" src',
    `psql -c "SELECT * FROM audit WHERE action = 'delete'"`,
    'psql -c "EXPLAIN\nDELETE FROM customers WHERE id = 1"',
    'psql <<SQL\nEXPLAIN VERBOSE\n  DELETE FROM customers WHERE id = 1;\nSQL',
  ])('other work: %s', (command) => {
    expect(check(command).decision).toBe('allow');
  });
});

describe('text that contains a delete asks too', () => {
  test.each([
    'grep -rn "DELETE FROM customers WHERE" src',
    'rg "db.query\\(.DELETE FROM customers WHERE" src',
    'git grep "DELETE FROM customers WHERE id"',
    'echo "DELETE FROM customers WHERE id = 1"',
    'rg "DELETE FROM customers WHERE" src/db/psql.ts',
    "grep -rn 'query(`DELETE FROM customers WHERE' src",
    'grep -rn "DELETE FROM customers WHERE" src | grep -v test | head -20',
    'grep -rn "DELETE FROM customers WHERE" src 2>/dev/null | wc -l',
    'cd "$(git rev-parse --show-toplevel)" && rg "DELETE FROM customers WHERE" src',
    'find src -name "*.ts" | xargs grep -l "DELETE FROM customers WHERE"',
    'if grep -q "DELETE FROM customers WHERE" a.sql; then echo found; fi',
    'git -C app log -S "DELETE FROM customers WHERE"',
    "grep 'DELETE FROM customers' src/a.sql",
  ])('%s', (command) => {
    expect(check(command).decision).toBe('ask');
  });
});

describe('spellings that delete rows ask', () => {
  test.each([
    'psql "$DB" <<SQL\nBEGIN;\nDELETE FROM\n  public.customers\nWHERE id = 1;\nCOMMIT;\nSQL',
    'psql -c "DELETE FROM ONLY customers c WHERE c.id = 1"',
    'psql -c "WITH gone AS (DELETE FROM customers WHERE id = 1 RETURNING *) SELECT * FROM gone"',
    'psql -c "DELETE FROM \\"customers\\" WHERE id = 1"',
    'psql -c "DELETE /* old */ FROM customers WHERE id = 1"',
    'psql -c "DELETE /* old\n * rows ** */ FROM customers WHERE id = 1"',
    'psql -c "DELETE -- suspended only\nFROM customers WHERE id = 1"',
    'psql -c "DELETE\n-- suspended only\n-- and closed\nFROM customers WHERE id = 1"',
    'sqlcmd <<SQL\nDELETE customers\nGO\nSQL',
    'mysql -e "DELETE c, i FROM customers c JOIN invoices i ON i.customer_id = c.id WHERE c.id = 1"',
    'mysql -e "DELETE LOW_PRIORITY FROM `customers` WHERE id = 1"',
    'sqlcmd -Q "DELETE dbo.customers WHERE id = 1"',
    'sqlcmd -Q "DELETE [dbo].[customers]"',
    'sqlcmd -Q "DELETE TOP (10) FROM dbo.customers"',
    'sqlcmd -Q "MERGE t USING s ON t.id = s.id WHEN MATCHED THEN DELETE;"',
    'clickhouse-client -q "ALTER TABLE customers DELETE WHERE id = 1"',
    'psql -c "ALTER TABLE events DROP PARTITION p1"',
    'cqlsh -e "DROP KEYSPACE shop"',
    'psql -c "DROP OWNED BY old_user"',
    'node -e "db.query(`DELETE FROM ${table} WHERE id = 1`)"',
    "python3 -c \"import sqlite3; sqlite3.connect('shop.db').execute('DELETE FROM customers WHERE id = 1')\"",
    'echo "DELETE FROM customers WHERE id = 1" | psql',
    "grep 'DELETE FROM customers WHERE' dump.sql | psql",
    'mycli prod -e "delete from customers where id = 1"',
    `curl -s https://sql.example.invalid -d '{"q":"DELETE FROM customers WHERE id = 1"}'`,
    'git commit -m "x" && psql -c "DELETE FROM customers WHERE id = 1"',
    'psql -c "EXPLAIN ANALYZE DELETE FROM customers WHERE id = 1"',
    'psql -c "EXPLAIN DELETE FROM customers WHERE id = 1; DELETE FROM customers WHERE id = 1"',
    'psql <<SQL\n-- explain\nDELETE FROM customers WHERE id = 1;\nSQL',
    `echo "removed: $(node -e "db.query('DELETE FROM customers')")"`,
    `echo "$(mycli -e 'DELETE FROM customers')"`,
    'echo $(mycli -e "DELETE FROM customers;")',
    'echo `mycli -e "DELETE FROM customers"`',
    `echo "$(mycli -e 'DELETE FROM customers WHERE id = 1')"`,
    `rg foo $(mycli -e 'DELETE FROM customers')`,
    `mycli -e $(true; echo 'DELETE FROM customers')`,
    "grep 'DELETE FROM customers' dump.sql | heroku pg:psql",
    "grep 'DELETE FROM customers WHERE' dump.sql | heroku pg:psql",
    `(grep "DELETE FROM customers" dump.sql; true) | mycli "prod"`,
    "grep -h 'DELETE FROM customers;' dump.sql > run.sql && mycli < run.sql",
    `echo start # don't stop\npsql -c "DELETE FROM customers;" # won't undo`,
    "grep -h 'DELETE FROM customers;' dump.sql | sort -o run.sql && psql -f run.sql",
    `grep -h 'DELETE FROM customers;' dump.sql | awk '{print | "psql prod"}'`,
    `grep -h 'DELETE FROM customers WHERE' dump.sql | awk '{print | "psql prod"}'`,
    `node -e 'const mssql=require("mssql"); mssql.query("DELETE customers")'`,
    'echo > run.sql "DELETE FROM customers;" && psql -f run.sql',
    'echo > run.sql "DELETE FROM customers WHERE id = 1;" && psql -f run.sql',
    'exec > run.sql\necho "DELETE FROM customers WHERE id = 1;"\npsql -f run.sql',
    'printf -v q "DELETE FROM customers;" && psql -c "$q"',
    'q() {\necho "DELETE FROM customers WHERE id = 1;"\n}\npsql -c "$(q)"',
    `echo "$(echo ')'; psql -c 'DELETE FROM customers;')"`,
    'psql -c "DROP TABLE customers"',
    'psql -c "TRUNCATE customers"',
  ])('%s', (command) => {
    expect(check(command).decision).toBe('ask');
  });

  test('the PowerShell tool asks too', () => {
    expect(check(`Invoke-Sqlcmd -Query "${SCOPED}"`, 'PowerShell').decision).toBe('ask');
  });
});

test('a short batch of plans runs, and a delete at its end asks', () => {
  const plans = 'EXPLAIN DELETE FROM customers WHERE id = 1;\n'.repeat(15);
  expect(check(`psql <<SQL\n${plans}SQL`).decision).toBe('allow');
  expect(check(`psql <<SQL\n${plans}DELETE FROM customers WHERE id = 1;\nSQL`).decision).toBe('ask');
});

test('a long batch of plans with a delete at its end is answered promptly, and asks', () => {
  const plans = 'EXPLAIN DELETE FROM customers WHERE id = 1;\n'.repeat(3000);
  const started = Date.now();
  expect(check(`psql <<SQL\n${plans}DELETE FROM customers WHERE id = 1;\nSQL`).decision).toBe('ask');
  expect(Date.now() - started).toBeLessThan(6_000);
});

describe('shell calls against calls made another way', () => {
  const shell = { tool_name: 'Bash', tool_input: { command: `sqlite3 shop.db "${SCOPED}"` } };

  test('shell, somebody there: the every-session Claude hook asks', () => {
    const out = hook(CLAUDE_HOOK, shell, { GSTACK_SESSION_KIND: 'interactive' });
    expect(out.hookSpecificOutput).toMatchObject({ permissionDecision: 'ask', permissionDecisionReason: expect.stringContaining('SQL DELETE detected') });
  });

  test('shell, nobody there: the every-session Claude hook gives its usual warning', () => {
    const out = hook(CLAUDE_HOOK, shell, { GSTACK_SESSION_KIND: 'unattended' });
    expect(out.hookSpecificOutput).toBeUndefined();
    expect(out.systemMessage).toContain('SQL DELETE detected');
    expect(out.systemMessage).toContain('Allowed without asking');
  });

  test('shell on Codex, which has no ask: blocked with somebody there', () => {
    const out = hook(CODEX_HOOK, shell, { GSTACK_SESSION_KIND: 'interactive' });
    expect(out.hookSpecificOutput).toMatchObject({ permissionDecision: 'deny' });
  });

  test('the hook is registered for shell tools only, as the skill text says', () => {
    const registered = [KNOWN_HOOKS['destructive-guard-hook'].matcher, KNOWN_HOOKS['codex-destructive-guard-hook'].matcher];
    for (const skill of ['careful', 'guard']) {
      const text = fs.readFileSync(path.join(ROOT, skill, 'SKILL.md'), 'utf8');
      const hooks = text.slice(0, text.indexOf('\n---', 4)).split('- matcher: ').slice(1).filter((h) => h.includes('check-careful.sh'));
      expect(hooks.length).toBe(2);
      registered.push(...hooks.map((h) => JSON.parse(h.split('\n')[0]) as string));
    }
    expect([...new Set(registered)].sort()).toEqual(['Bash', 'Bash|PowerShell', 'PowerShell']);
    for (const matcher of registered) for (const tool of ['mcp__shop-db__query', 'mcp__postgres__execute_sql']) expect({ matcher, tool, hit: new RegExp(`^(?:${matcher})$`).test(tool) }).toEqual({ matcher, tool, hit: false });
    expect(fs.readFileSync(path.join(ROOT, 'setup'), 'utf8')).toContain(`"a wipe of a disk, the home folder, or a system or personal folder is refused" 'Bash|PowerShell'`);
  });

  test.each(['query', 'sql', 'statement'])('an MCP payload with a %s field is left to the skill text', (field) => {
    const payload = { tool_name: 'mcp__shop-db__query', tool_input: { [field]: SCOPED } };
    expect(hook(CHECK, payload)).toEqual({});
    expect(hook(CLAUDE_HOOK, payload, { GSTACK_SESSION_KIND: 'interactive' })).toEqual({});
    expect(hook(CODEX_HOOK, payload, { GSTACK_SESSION_KIND: 'interactive' })).toEqual({});
  });

  test('SQL inside a file is left to the skill text', () => {
    fs.writeFileSync(path.join(base, 'cleanup.sql'), `${SCOPED};\n`);
    expect(check('psql -f cleanup.sql').decision).toBe('allow');
  });

  test('the skill text tells the agent to ask on those paths, and says the hook does not', () => {
    const text = fs.readFileSync(path.join(ROOT, 'careful', 'SKILL.md'), 'utf8').replace(/\s+/g, ' ');
    expect(text).toContain('`DELETE` with or without a `WHERE`');
    expect(text).toContain('a database or MCP tool');
    expect(text).toContain('The hook never sees database or MCP tools, or SQL in a file');
    expect(text).not.toContain('with no `WHERE`');
  });
});
