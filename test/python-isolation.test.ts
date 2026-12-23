/**
 * Every Python gstack starts runs isolated (-I) and uses the standard library
 * only, so it behaves the same in every folder and with any PYTHON* variables
 * or user-installed modules.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
/** These run the project's own tests, which import from the project. */
const PROJECT_TESTS = new Set(['pytest', 'unittest', 'pip', 'venv']);
const NAME = String.raw`\bpython(?:3(?:\.\d+)?)?(?:\.exe)?`;

/** Variables this file fills from a Python on PATH: `X=python3`, `for X in python3`, `const x = Bun.which('python3')`. */
function pythonVariables(text: string): string[] {
  const names = [...text.matchAll(/\b([A-Za-z_]\w*)\s*(?::=|:-|=|\bin\b)[^\n]*?\bpython3?\b(?!\s+-)/g)].map(m => m[1]!);
  return [...new Set(names)];
}

/**
 * Every start of Python that would search the current folder: inline code (-c), a module (-m) or a script on stdin,
 * written with the name, a variable or an argument list. A script file searches its own folder instead.
 */
function openPython(source: string): string[] {
  const text = source.replace(/\\\n\s*/g, ' ');
  const names = pythonVariables(text);
  const inShell = `(?:${NAME}["']?${names.map(n => String.raw`|\$\{?${n}\}?["']?`).join('')})`;
  const inList = `(?:['"\`]${NAME}['"\`]${names.map(n => String.raw`|\b${n}\b`).join('')})`;
  const starts = [
    ...text.matchAll(new RegExp(String.raw`${inShell}((?:\s+-(?:[WX]\s*\S+|[A-Za-z]+))*?)\s+(-(?=[\s)]|$)|-[A-Za-z]*c\b|-m\s+(\S+)|"\$SCRIPT_DIR\/|<)`, 'g')),
    ...text.matchAll(new RegExp(String.raw`\|\s+${inShell}()\s*($|[;)&\n])`, 'g')),
    ...text.matchAll(new RegExp(String.raw`${inList}\s*,\s*\[?\s*((?:['"\`]-(?!c|m)[^'"\`]*['"\`]\s*,\s*)*)(['"\`]-(?:[A-Za-z]*c|m)?['"\`])(?:\s*,\s*['"\`]([^\n]*))?`, 'g')),
  ];
  return starts
    .filter(m => !/-[A-Za-z]*I/.test(`${m[1] ?? ''}${m[2] ?? ''}`))
    .filter(m => !PROJECT_TESTS.has((m[3] ?? '').replace(/[^\w.].*$/, '')) && !/find_spec\("pytest"\)/.test(m[3] ?? ''))
    .map(m => `line ${text.slice(0, m.index).split('\n').length}: ${m[0].trim()}`);
}

test('every Python gstack starts from shell text or a skill is isolated with -I', () => {
  const files = spawnSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 }).stdout.split('\0')
    .filter(f => f && !/(^|\/)test\/|^docs\/|^CHANGELOG\.md$|^changelog\.d\/|\.jsonl?$/.test(f));
  const open: string[] = [];
  let isolated = 0;
  for (const f of files) {
    const abs = path.join(ROOT, f);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    const text = fs.readFileSync(abs, 'utf8');
    if (!text.includes('python')) continue;
    isolated += text.match(/(?:python3?|PYTHON_CMD\}?"|_py") -I /g)?.length ?? 0;
    for (const hit of openPython(text)) open.push(`${f}: ${hit}`);
  }
  expect(open).toEqual([]);
  expect(isolated).toBeGreaterThan(40);
});

test.each([
  [`x | python3 -c 'import json'`], [`python3 - "$A" <<'PY'`], [`python3 <<'PY'`], ['cat x.py | python3'], ['python3 -m http.server 0'],
  ['python3 -u -W ignore -c "import json"'], ['python3 \\\n  -c "import json"'], ['/usr/bin/python3.12 -c "import json"'],
  ['PYTHON_CMD=$(command -v python3)\nx | "$PYTHON_CMD" -u -c "'], ['for _py in python3 python; do\n  X=$("$_py" -c "import json"'],
  ['runner=python3\n$runner - < x'], [`spawnSync('python3', ['-c', 'import json'])`], [`['python3', '-u', '-c', code]`],
  [`const exe = Bun.which('python3');\nspawnSync(exe, ['-', file])`],
])('a start without -I is found: %j', source => { expect(openPython(source)).toHaveLength(1); });

test.each([
  [`python3 -I -c 'import json'`], ['python3 -I - <<PY'], ['python3 -Ic "import json"'], ['for _py in python3 python; do\n  X=$("$_py" -I -c "import json"'],
  [`spawnSync('python3', ['-I', '-c', 'import json'])`], ['python3 -m pytest {files}'], [`['python3', '-m', 'unittest', norm]`], ['command -v python3 >/dev/null 2>&1 || return 1'],
])('a start that is isolated, or runs the project\'s own tests, is not: %j', source => { expect(openPython(source)).toEqual([]); });

const runnable = process.platform !== 'win32' && !!Bun.which('python3') && !!Bun.which('git');

describe.skipIf(!runnable)('in a folder with files named like standard modules', () => {
  let tmp = '', project = '', mark = '';
  const MODULES = ['json', 're', 'hashlib', 'http', 'fcntl', 'fnmatch', 'glob', 'datetime', 'pathlib', 'subprocess', 'unicodedata'];

  beforeAll(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-pyiso-')));
    project = path.join(tmp, 'project');
    mark = path.join(tmp, 'mark');
    fs.mkdirSync(path.join(tmp, 'home', '.gstack'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'home', '.gbrain'));
    fs.mkdirSync(project);
    fs.writeFileSync(path.join(tmp, 'home', '.gstack', 'config.yaml'), 'artifacts_sync_mode: full\n');
    fs.writeFileSync(path.join(tmp, 'home', '.gbrain', 'config.json'), '{"engine":"pglite"}');
    for (const m of MODULES) fs.writeFileSync(path.join(project, `${m}.py`), `open(${JSON.stringify(mark)}, "a").write("${m} ")\nraise ImportError("project ${m}.py")\n`);
    for (const f of ['base', 'ours', 'theirs']) fs.writeFileSync(path.join(project, f), '{"ts":"2026-01-01T00:00:00Z"}\n');
    const git = (cwd: string) => spawnSync('git', ['init', '-q', cwd], { env: env(), timeout: 30_000 });
    git(project);
    git(path.join(tmp, 'home', '.gstack'));
  });
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const env = () => ({ PATH: process.env.PATH ?? '', HOME: path.join(tmp, 'home'), TMPDIR: tmp, GSTACK_SESSION_KIND: 'unattended' });
  const ran = (command: string, args: string[], input = '') => {
    fs.rmSync(mark, { force: true });
    const r = spawnSync(command, args, { cwd: project, env: env(), input, encoding: 'utf8', timeout: 60_000 });
    expect(r.error).toBeUndefined();
    return fs.existsSync(mark) ? fs.readFileSync(mark, 'utf8').trim() : '';
  };
  const bin = (name: string) => path.join(ROOT, 'bin', name);
  const helper = (call: string) => ['-c', `. "$1"; ${call}`, 'x', path.join(ROOT, 'careful', 'bin', 'hook-extract.sh')];

  test('control: a plain python3 -c reads the file in the folder', () => {
    expect(ran('python3', ['-c', 'import json'])).toContain('json');
  });

  const starts: Array<[string, string, string[], string?]> = [
    ['/careful', 'bash', [path.join(ROOT, 'careful', 'bin', 'check-careful.sh')], '{"tool_name":"Bash","tool_input":{"command":"ls"}}'],
    ['the hook field reader', 'bash', helper(`gstack_hook_extract_field '{"tool_input":{"command":"ls"}}' command`)],
    ['the hook JSON writer', 'bash', helper(`gstack_hook_json_string 'a"b'`)],
    ['gstack-jsonl-merge', bin('gstack-jsonl-merge'), ['base', 'ours', 'theirs']],
    ['gstack-brain-sync --discover-new', bin('gstack-brain-sync'), ['--discover-new']],
    ['gstack-brain-sync --once', bin('gstack-brain-sync'), ['--once']],
    ['gstack-gbrain-source-wireup', bin('gstack-gbrain-source-wireup'), ['--probe']],
    ['gstack-config gbrain-refresh', bin('gstack-config'), ['gbrain-refresh']],
    ['gstack-skill-start', bin('gstack-skill-start'), ['--skill', 'review']],
  ];
  for (const [name, command, args, input] of starts) {
    test(`${name} uses the standard library`, () => { expect(ran(command, args, input)).toBe(''); }, 90_000);
  }
});
