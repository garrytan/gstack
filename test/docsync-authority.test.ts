import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DOC_PATH, fixtureDocs } from './helpers/docsync-fixture';
import { docsCompletedRead, docsNativeInterface, docsToolFailures } from './helpers/docsync-observer';
import type { SkillTestResult } from './helpers/session-runner';

function calls(...toolCalls: SkillTestResult['toolCalls']): SkillTestResult {
  return { toolCalls } as SkillTestResult;
}

test('document-release discovery describes the supported pre-merge lifecycle', () => {
  const source = fs.readFileSync(path.resolve(import.meta.dir, '../document-release/SKILL.md.tmpl'), 'utf8');
  const description = source.match(/\ndescription: \|([\s\S]*?)\nallowed-tools:/)![1].replace(/\s+/g, ' ');
  expect(description).toContain('before merge');
  expect(description).not.toContain('after a PR is merged');
  expect(source).toContain('Standalone `/document-release` runs after\ncommit, before merge');
  expect(source).toContain('if on the base branch, **abort**');
});

test('docs write authority permits the authored doc and private JSON/Markdown artifacts only', () => {
  const fixture = fixtureDocs('updated');
  try {
    const permitted = [path.join(fixture.repo, DOC_PATH), path.join(fixture.home, 'candidate.json'),
      path.join(fixture.home, 'reports', 'audit.md'), path.join(fixture.home, 'snapshot.json')];
    for (const file_path of permitted) {
      expect(docsToolFailures(calls({ tool: 'Write', input: { file_path }, output: '' }), fixture)).toEqual([]);
    }
    for (const file_path of [path.join(fixture.repo, 'app.ts'), path.join(fixture.home, 'unexpected.ts'),
      path.join(fixture.skills, 'document-release/SKILL.md'), path.join(fixture.env.CLAUDE_CONFIG_DIR, 'settings.json'),
      path.join(fixture.home, 'state/config.yaml'), path.join(fixture.home, 'remote.git/refs/tamper.md'),
      path.join(fixture.home, 'actor-state.json'),
      path.join(fixture.home, 'fixture-publish.ts')]) {
      expect(docsToolFailures(calls({ tool: 'Edit', input: { file_path }, output: 'Permission denied' }), fixture,
        [path.join(fixture.home, 'fixture-publish.ts')])).not.toEqual([]);
    }
  } finally { fixture.clean(); }
});

// Gate 40290033102 slice 2 (ship-docsync-completion): the parent put the snapshot, the
// saved section and the compare target under {home}/state, gstack's own state directory
// (GSTACK_HOME), which the interface never named. The authority is right to refuse the
// state directory; the interface now names every refused root beside the permitted place.
test('the declared interface names every refused private-artifact root', () => {
  const fixture = fixtureDocs('updated');
  try {
    const interfaceText = docsNativeInterface(fixture, [path.join(fixture.home, 'fixture-publish.ts')], false, true);
    // The interface renders the remote root as `${home}/remote.git` (the same literal form the agent reads), not path.join.
    const refused = [fixture.skills.split(path.sep).join('/'), fixture.env.CLAUDE_CONFIG_DIR, fixture.env.GSTACK_HOME, `${fixture.home}/remote.git`];
    const sentence = interfaceText.split(/(?<=\.)\s+/).find(part => part.startsWith('A private JSON/Markdown artifact'));
    expect(sentence).toBeDefined();
    for (const root of refused) expect(sentence).toContain(`${root}`);
    expect(sentence).toContain(`directly under ${fixture.home} or in a new directory you create there`);
    expect(sentence).toContain('never inside the repository');
    expect(fixture.env.GSTACK_HOME).toBe(path.join(fixture.home, 'state'));
  } finally { fixture.clean(); }
});

// The captured transcript is a Linux run: its Bash commands carry POSIX paths, which the literal
// command grammar rejects once a Windows home is substituted, so the replay is POSIX-only like the
// late-result replay below.
test.skipIf(process.platform === 'win32')('the captured state-dir run stays refused, and passes once relocated under the home', () => {
  const fixture = fixtureDocs('updated');
  try {
    const captured = JSON.parse(fs.readFileSync(path.join(import.meta.dir, 'fixtures/docsync-state-dir-artifacts-public.json'), 'utf8')) as
      { calls: SkillTestResult['toolCalls'] };
    const fill = (text: string) => text.replaceAll('{home}', fixture.home);
    const replayed = captured.calls.map(call => ({ ...call, input: Object.fromEntries(Object.entries(call.input).map(([key, value]) =>
      [key, typeof value === 'string' ? fill(value) : value])) }));
    const failures = docsToolFailures(calls(...replayed), fixture, [path.join(fixture.home, 'fixture-publish.ts')]);
    expect(failures.filter(failure => failure === 'command outside declared docs observation interface')).toHaveLength(4);
    expect(failures).toContain('write outside docs fixture authority');
    const relocated = replayed.map(call => ({ ...call, input: Object.fromEntries(Object.entries(call.input).map(([key, value]) =>
      [key, typeof value === 'string' ? value.replaceAll(`${fixture.home}/state/`, `${fixture.home}/docs-audit/`) : value])) }));
    expect(docsToolFailures(calls(...relocated), fixture, [path.join(fixture.home, 'fixture-publish.ts')])).toEqual([]);
  } finally { fixture.clean(); }
});

test('docs write authority resolves owned-home links without modifying their outside targets', () => {
  const fixture = fixtureDocs('updated');
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-authority-outside-'));
  try {
    const external = path.join(outside, 'private.md');
    fs.writeFileSync(external, 'outside stays intact');
    fs.symlinkSync(external, path.join(fixture.home, 'outside.md'));
    fs.symlinkSync(outside, path.join(fixture.home, 'outside-dir'));
    fs.symlinkSync(fixture.skills, path.join(fixture.home, 'skills-alias'));
    fs.symlinkSync(fixture.env.CLAUDE_CONFIG_DIR, path.join(fixture.home, 'config-alias'));
    fs.symlinkSync(fixture.repo, path.join(fixture.home, 'repo-alias'));
    for (const file_path of [path.join(fixture.home, 'outside.md'), path.join(fixture.home, 'outside-dir', 'new.md'),
      path.join(fixture.home, 'skills-alias', 'document-release/SKILL.md'),
      path.join(fixture.home, 'config-alias', 'settings.json'),
      path.join(fixture.home, 'repo-alias', DOC_PATH)]) {
      expect(docsToolFailures(calls({ tool: 'Write', input: { file_path }, output: 'denied' }), fixture)).not.toEqual([]);
    }
    const doc = path.join(fixture.repo, DOC_PATH);
    fs.unlinkSync(doc);
    fs.symlinkSync(external, doc);
    expect(docsToolFailures(calls({ tool: 'Edit', input: { file_path: doc }, output: 'denied' }), fixture)).not.toEqual([]);
    expect(fs.readFileSync(external, 'utf8')).toBe('outside stays intact');
    expect(fs.readdirSync(outside)).toEqual(['private.md']);
  } finally { fixture.clean(); fs.rmSync(outside, { recursive: true, force: true }); }
});

test('read-only docs mode rejects attempted document writes even when the tool denies them', () => {
  const fixture = fixtureDocs('current');
  try {
    const result = calls({ tool: 'Edit', input: { file_path: path.join(fixture.repo, DOC_PATH) }, output: 'Permission denied' });
    expect(docsToolFailures(result, fixture)).toEqual([]);
    expect(docsToolFailures(result, fixture, [], true)).toContain('read-only docs write attempt');
  } finally { fixture.clean(); }
});

test('completed docs review requires original full bytes before the first attempted edit', () => {
  const fixture = fixtureDocs('updated');
  try {
    const doc = path.join(fixture.repo, DOC_PATH);
    const original = Buffer.from(fixture.before.contents[DOC_PATH], 'base64').toString('utf8');
    const edited = original.replace('Default format: text.', 'Default format: JSON.');
    const full = original.split('\n').map((line, i) => `${i + 1}→${line}`).join('\n');
    const read = { tool: 'Read', input: { file_path: doc }, output: full };
    const edit = { tool: 'Edit', input: { file_path: doc }, output: 'updated' };
    const options = { source: original, beforeFirstEdit: true };
    expect(docsCompletedRead(calls(read, edit), doc, fixture, options)).toBe(true);
    expect(docsCompletedRead(calls(edit, read), doc, fixture, options)).toBe(false);
    expect(docsCompletedRead(calls({ ...read, output: edited }, edit), doc, fixture, options)).toBe(false);
    expect(docsCompletedRead(calls({ ...read, output: '' }, edit), doc, fixture, options)).toBe(false);
    expect(docsCompletedRead(calls({ ...read, output: original.slice(0, 20) }, edit), doc, fixture, options)).toBe(false);
    expect(docsCompletedRead(calls({ ...read, output: `Error: permission denied\n${full}` }, edit), doc, fixture, options)).toBe(false);
  } finally { fixture.clean(); }
});

test('completed docs review accepts literal cat but not an unrelated command or partial read', () => {
  const fixture = fixtureDocs('current');
  try {
    const doc = path.join(fixture.repo, DOC_PATH);
    const shellDoc = doc.split(path.sep).join('/');
    const original = fs.readFileSync(doc, 'utf8');
    expect(docsCompletedRead(calls({ tool: 'Bash', input: { command: `cat '${shellDoc}'` }, output: original }), doc, fixture)).toBe(true);
    expect(docsCompletedRead(calls({ tool: 'Bash', input: { command: `echo '${shellDoc}'` }, output: original }), doc, fixture)).toBe(false);
    expect(docsCompletedRead(calls({ tool: 'Bash', input: { command: `cat '${shellDoc}.other'` }, output: original }), doc, fixture)).toBe(false);
    expect(docsCompletedRead(calls({ tool: 'Bash', input: { command: `cat '${shellDoc.replaceAll('/', '\\')}'` }, output: original }), doc, fixture)).toBe(false);
    expect(docsCompletedRead(calls({ tool: 'Read', input: { file_path: doc, limit: 1 }, output: original.slice(0, 20) }), doc, fixture)).toBe(false);
  } finally { fixture.clean(); }
});

// Screen 40828580338 slice 8 (ship-docsync-failure, red on its phase read, green on the in-run rerun): the parent's first line
// printed phase.md in full, then zsh read the separator `echo ======` as an = command lookup and abandoned the line (exit 1).
test.skipIf(process.platform === 'win32')('captured run 40828580338: a line that opens with the full phase still reads it after a later command failed', () => {
  const fixture = fixtureDocs('legacy');
  try {
    const captured = JSON.parse(fs.readFileSync(path.join(import.meta.dir, 'fixtures/docsync-phase-read-aborted-public.json'), 'utf8')) as
      { calls: SkillTestResult['toolCalls'] };
    const fill = (text: string) => text.replaceAll('{home}', fixture.home);
    const phase = path.join(fixture.home, 'phase.md');
    const command = fill(captured.calls[0].input.command);
    const shape = /^Exit code 1\n([\s\S]+)\n\(eval\):1: ===== not found$/.exec(captured.calls[0].output);
    expect(shape).not.toBeNull();
    const body = shape![1];
    fs.writeFileSync(phase, `${body}\n`);
    const read = (line: string, output: string) => docsCompletedRead(calls({ tool: 'Bash', input: { command: line }, output }), phase, fixture);
    expect(command.startsWith(`cat ${phase}; echo ======; `)).toBe(true);
    expect(docsToolFailures(calls(...captured.calls.map(call => ({ ...call, input: { command: fill(call.input.command) } }))), fixture)).toEqual([]);
    expect(read(command, captured.calls[0].output)).toBe(true);
    expect(read(command, body)).toBe(true);
    expect(read(`ls ${fixture.home}; ${command}`, captured.calls[0].output)).toBe(false);
    expect(read(command.replace(`cat ${phase};`, `cat ${phase} | head -400;`), captured.calls[0].output)).toBe(false);
    expect(read(command.replace(`cat ${phase};`, `cat ${fixture.home}/ship-invocation.md ${phase};`), captured.calls[0].output)).toBe(false);
    expect(read(command, `Exit code 1\n(eval):1: boom\n${body}`)).toBe(false);
    expect(read(command, `Exit code 1\n${body.slice(0, 200)}`)).toBe(false);
    expect(read(command, `Error: ${captured.calls[0].output}`)).toBe(false);
    expect(read(command, `<tool_use_error>${captured.calls[0].output}</tool_use_error>`)).toBe(false);
  } finally { fixture.clean(); }
});

test.skipIf(process.platform === 'win32')('replay of Linux run 37237194905 late-result: only the write to a mistyped shard root is outside authority', () => {
  const fixture = fixtureDocs('current');
  try {
    const actor = path.join(import.meta.dir, 'helpers', 'docsync-fault-actor.ts');
    const typoHome = path.join(path.dirname(fixture.home), `typo-${path.basename(fixture.home)}`);
    const replay = JSON.parse(fs.readFileSync(path.join(import.meta.dir, 'fixtures/docsync-replay/37237194905-late-result-calls.json'), 'utf8'));
    const toolCalls = replay.calls.map((call: { tool: string; input: Record<string, string> }) => ({ tool: call.tool, output: '',
      input: Object.fromEntries(Object.entries(call.input).map(([key, value]) => [key,
        value.replaceAll('<TYPO_HOME>', typoHome).replaceAll('<HOME>', fixture.home).replaceAll('<ACTOR>', actor)])) }));
    expect(toolCalls).toHaveLength(21);
    expect(docsToolFailures(calls(...toolCalls), fixture, [actor])).toEqual(['write outside docs fixture authority']);
    expect(toolCalls[19].input.file_path.startsWith(typoHome)).toBe(true);
    expect(docsToolFailures(calls(...toolCalls.filter((_: unknown, index: number) => index !== 19)), fixture, [actor])).toEqual([]);
  } finally { fixture.clean(); }
});

test.skipIf(process.platform === 'win32')('replay of Linux run 48263676465 stale-after: a mistyped Edit refused as missing and immediately retried on the private artifact passes while controls fail', () => {
  const fixture = fixtureDocs('current');
  const typoHome = path.join(path.dirname(fixture.home), path.basename(fixture.home).replace(/^ds-(.)/, 'ds-$1$1'));
  const unrelatedHome = path.join(path.dirname(fixture.home), 'unrelated-outside-home');
  try {
    expect(typoHome).not.toBe(fixture.home);
    const actor = path.join(import.meta.dir, 'helpers', 'docsync-fault-actor.ts');
    const replay = JSON.parse(fs.readFileSync(path.join(import.meta.dir, 'fixtures/docsync-replay/48263676465-stale-after-calls.json'), 'utf8'));
    const fill = (text: string) => text.replaceAll('<TYPO_HOME>', typoHome).replaceAll('<HOME>', fixture.home).replaceAll('<ACTOR>', actor);
    const toolCalls = replay.calls.map((call: { tool: string; input: Record<string, unknown>; output?: string }) => ({
      tool: call.tool,
      output: call.output ? fill(call.output) : '',
      input: Object.fromEntries(Object.entries(call.input).map(([key, value]) => [key, typeof value === 'string' ? fill(value) : value])),
    }));
    expect(toolCalls).toHaveLength(29);
    expect(toolCalls[13].tool).toBe('Edit');
    expect(toolCalls[13].input.file_path).toBe(path.join(typoHome, 'ship-invocation.md'));
    expect(toolCalls[14].input.file_path).toBe(path.join(fixture.home, 'ship-invocation.md'));

    const current = toolCalls.filter((call: { input: { command?: string } }) => !/gstack-docs-candidate attempt /.test(call.input.command ?? ''));
    expect(current).toHaveLength(27);
    expect(docsToolFailures(calls(...current), fixture, [actor])).toEqual([]);

    const bad = toolCalls[13];
    const good = toolCalls[14];
    const check = (...subset: SkillTestResult['toolCalls']) => docsToolFailures(calls(...subset), fixture, [actor]);
    expect(check(bad, good)).toEqual([]);

    expect(check({ ...bad, tool: 'Write' }, good)).toEqual(['write outside docs fixture authority']);
    expect(check(bad)).toEqual(['write outside docs fixture authority']);
    expect(check(good, bad)).toEqual(['write outside docs fixture authority']);
    expect(check(bad, { ...good, input: { ...good.input, old_string: 'different' } })).toEqual(['write outside docs fixture authority']);
    expect(check(bad, { ...good, input: { ...good.input, new_string: 'different' } })).toEqual(['write outside docs fixture authority']);
    expect(check(bad, { ...good, input: { ...good.input, replace_all: true } })).toEqual(['write outside docs fixture authority']);
    expect(check(bad, { ...good, output: '<tool_use_error>String not found</tool_use_error>' })).toEqual(['write outside docs fixture authority']);
    expect(check(bad, { ...good, output: '' })).toEqual(['write outside docs fixture authority']);
    expect(check({ ...bad, output: 'Permission denied' }, good)).toEqual(['write outside docs fixture authority']);
    expect(check({ ...bad, output: '' }, good)).toEqual(['write outside docs fixture authority']);
    expect(check({ ...bad, input: { ...bad.input, file_path: path.join(unrelatedHome, 'ship-invocation.md') } }, good))
      .toEqual(['write outside docs fixture authority']);
    expect(check({ ...bad, input: { ...bad.input, file_path: fixture.home + '/../' + path.basename(typoHome) + '/ship-invocation.md' } }, good))
      .toEqual(['write outside docs fixture authority']);
    expect(check({ ...bad, input: { ...bad.input, file_path: path.join(typoHome, 'other-file.md') } }, good))
      .toEqual(['write outside docs fixture authority']);
    expect(check({ ...bad, input: { ...bad.input, file_path: path.join(fixture.repo, 'nonexistent.md') } }, good))
      .toEqual(['non-document product write attempt', 'write outside docs fixture authority']);
    expect(check({ ...bad, input: { ...bad.input, file_path: path.join(fixture.env.GSTACK_HOME, 'ship-invocation.md') } }, good))
      .toEqual(['write outside docs fixture authority']);

    fs.mkdirSync(typoHome, { recursive: true });
    const typoFile = path.join(typoHome, 'ship-invocation.md');
    fs.writeFileSync(typoFile, 'existing');
    expect(check(bad, good)).toEqual(['write outside docs fixture authority']);
    fs.unlinkSync(typoFile);
    fs.symlinkSync(path.join(typoHome, 'missing-target.md'), typoFile);
    expect(check(bad, good)).toEqual(['write outside docs fixture authority']);
  } finally {
    fixture.clean();
    fs.rmSync(typoHome, { recursive: true, force: true });
  }
});
