/**
 * /land-and-deploy merge gate journeys (#2995): v1.90.2.0 gated only on
 * `gh pr checks --required`, so repos without required checks merged over red
 * or pending CI. These tests run bin/gstack-merge-pr, the one way both skills merge,
 * with the real bin/gstack-ci-gate against a fake `gh` that records every `gh pr merge`.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { getQuestion } from '../scripts/question-registry';

const ROOT = join(import.meta.dir, '..');
const GATE_BIN = join(ROOT, 'bin', 'gstack-ci-gate');
const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const MERGE_COMMIT = 'c'.repeat(40);

const FAKE_GH = `#!/usr/bin/env bash
D="$FAKE_GH_DIR"
if [ "$1" = api ]; then
  case "$2" in
    */check-runs\?*) echo '{"total_count":0,"check_runs":[]}'; exit 0 ;;
    */status\?*) echo '{"total_count":0,"statuses":[]}'; exit 0 ;;
    */actions/runs\?*) echo '{"total_count":0,"workflow_runs":[]}'; exit 0 ;;
  esac
  kind=api
elif [ "$1 $2" = "pr merge" ]; then
  printf '%s\\n' "$*" >> "$D/merges.log"; cp "$D/state.after" "$D/state"; exit "$(cat "$D/merge.code")"
elif [ "$1 $2" = "pr view" ]; then
  case " $* " in *" state,mergeCommit "*) cat "$D/state"; exit "$(cat "$D/state.code" 2>/dev/null || echo 0)" ;; esac
  kind=head
elif [ "$1 $2" = "pr checks" ]; then case " $* " in *" --required "*) kind=required ;; *) kind=all ;; esac
else echo "fake gh: unexpected $*" >&2; exit 97
fi
n=$(( $(cat "$D/count.$kind" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$D/count.$kind"
f="$D/$kind.$n"; [ -e "$f.code" ] || f="$D/$kind"
[ -e "$f.out" ] && cat "$f.out"
[ -e "$f.err" ] && cat "$f.err" >&2
exit "$(cat "$f.code" 2>/dev/null || echo 1)"
`;

type Reply = { out?: string; err?: string; code?: number };
const checks = (...rows: Array<[string, string]>): Reply => ({ out: JSON.stringify(rows.map(([name, bucket]) => ({ name, bucket, state: 'X', link: `https://ci.example/${name}` }))), code: 0 });
const NONE: Reply = { err: "no checks reported on the 'feature' branch", code: 1 };
const NONE_REQUIRED: Reply = { err: "no required checks reported on the 'feature' branch", code: 1 };
const head = (sha: string): Reply => ({ out: `${sha}\n`, code: 0 });

let dir: string;
const tool = (name: string, body: string) => {
  writeFileSync(join(dir, 'gstack', name), `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(join(dir, 'gstack', name), 0o755);
};
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ci-gate-journey-'));
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin', 'gh'), FAKE_GH);
  chmodSync(join(dir, 'bin', 'gh'), 0o755);
  mkdirSync(join(dir, 'gstack'));
  copyFileSync(join(ROOT, 'bin', 'gstack-merge-pr'), join(dir, 'gstack', 'gstack-merge-pr'));
  tool('gstack-ci-gate', `exec "${GATE_BIN}" "$@" --registration-wait 0`);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

interface Journey {
  heads?: Reply[]; required: Reply | Reply[]; all: Reply | Reply[]; api?: Reply;
  mode: 'direct'; noCiApprovedHead?: string; override?: string[]; landCheck?: 'no';
  before?: string; after?: string; mergeCode?: number;
}
function runJourney(j: Journey) {
  const replies: Record<string, Reply | Reply[] | undefined> = { head: j.heads ?? [head(HEAD)], required: j.required, all: j.all, api: j.api ?? { err: 'HTTP 404', code: 1 } };
  for (const [kind, reply] of Object.entries(replies)) {
    const list = Array.isArray(reply) ? reply : [reply!];
    list.forEach((r, i) => {
      const stem = join(dir, i === list.length - 1 ? kind : `${kind}.${i + 1}`);
      writeFileSync(`${stem}.out`, r.out ?? '');
      writeFileSync(`${stem}.err`, r.err ?? '');
      writeFileSync(`${stem}.code`, String(r.code ?? 0));
    });
  }
  tool('gstack-land-check', j.landCheck === 'no' ? 'echo "LAND_CHECK: no"; exit 1' : 'exit 0');
  writeFileSync(join(dir, 'state'), j.before ?? 'OPEN \n');
  writeFileSync(join(dir, 'state.after'), j.after ?? `MERGED ${MERGE_COMMIT}\n`);
  writeFileSync(join(dir, 'merge.code'), String(j.mergeCode ?? 0));
  const result = spawnSync(join(dir, 'gstack', 'gstack-merge-pr'), [
    '42', HEAD, '--squash', '--repo', 'owner/project',
    ...(j.noCiApprovedHead ? ['--no-ci-head', j.noCiApprovedHead] : []), ...(j.override ?? []),
  ], { encoding: 'utf8', timeout: 30_000, env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: dir, FAKE_GH_DIR: dir } });
  const log = join(dir, 'merges.log');
  const merges = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [];
  for (const name of readdirSync(dir).filter(name => name.startsWith('count.'))) rmSync(join(dir, name));
  rmSync(log, { force: true });
  return { ...result, merges };
}

describe('merge blocks never merge without a PASS for the pinned head', () => {
  const blocked: Array<[string, Omit<Journey, 'mode'>]> = [
    ['pending check, no required checks configured', { required: NONE_REQUIRED, all: checks(['build', 'pass'], ['test', 'pending']) }],
    ['failing check, no required checks configured', { required: NONE_REQUIRED, all: checks(['build', 'fail']) }],
    ['failing required check', { required: checks(['ci', 'fail']), all: checks(['ci', 'fail']) }],
    ['cancelled check', { required: NONE_REQUIRED, all: checks(['build', 'cancel']) }],
    ['unknown bucket', { required: NONE_REQUIRED, all: checks(['build', 'stale']) }],
    ['no checks and no explicit no-CI approval', { required: NONE, all: NONE }],
    ['every check skipped and no explicit no-CI approval', { required: checks(['ci', 'skipping']), all: checks(['ci', 'skipping'], ['docs', 'neutral']) }],
    ['no-CI approval recorded for another head', { required: NONE, all: NONE, noCiApprovedHead: OTHER }],
    ['malformed checks JSON', { required: NONE_REQUIRED, all: { out: '{"oops"', code: 0 } }],
    ['check without a bucket field (old gh)', { required: NONE_REQUIRED, all: { out: '[{"name":"build","state":"SUCCESS"}]', code: 0 } }],
    ['gh auth failure', { required: { err: 'HTTP 401: Bad credentials', code: 1 }, all: { err: 'HTTP 401: Bad credentials', code: 1 } }],
    ['checks registered after the no-CI approval', { required: NONE_REQUIRED, all: checks(['build', 'pending']), noCiApprovedHead: HEAD }],
    ['head moved mid-gate', { heads: [head(HEAD), head(OTHER)], required: NONE_REQUIRED, all: checks(['build', 'pass']) }],
    ['head already moved', { heads: [head(OTHER)], required: NONE_REQUIRED, all: checks(['build', 'pass']) }],
    ['required green, non-required pending', { required: checks(['ci', 'pass']), all: checks(['ci', 'pass'], ['preview', 'pending']) }],
    ['required green, non-required red', { required: checks(['ci', 'pass']), all: checks(['ci', 'pass'], ['lint', 'fail']) }],
    ['override approved for another head', { required: checks(['ci', 'pass']), all: checks(['ci', 'pass'], ['lint', 'fail']), override: ['--override-head', OTHER, '--exclude', 'lint'] }],
    ['override naming a required check', { required: checks(['ci', 'fail']), all: checks(['ci', 'fail']), override: ['--override-head', HEAD, '--exclude', 'ci'] }],
  ];
  for (const mode of ['direct'] as const) {
    for (const [name, journey] of blocked) {
      test(`${mode}: ${name} → zero merges`, () => {
        const result = runJourney({ ...journey, mode });
        expect(result.merges).toEqual([]);
        expect(result.status).not.toBe(0);
        expect(result.stdout).toMatch(/^VERDICT (FAIL|PENDING|NO_CHECKS|ERROR) /);
      });
    }
  }
});

describe('positive controls: the same blocks do merge when the gate passes', () => {
  for (const mode of ['direct'] as const) {
    test(`${mode}: all green → exactly one merge pinned to the head`, () => {
      const result = runJourney({ mode, required: checks(['ci', 'pass']), all: checks(['ci', 'pass'], ['docs', 'skipping']) });
      expect(result.status).toBe(0);
      expect(result.merges).toHaveLength(1);
      expect(result.merges[0]).toContain(`--match-head-commit ${HEAD}`);
      expect(result.merges[0]).not.toContain('--auto');
      expect(result.merges[0]).not.toContain('--delete-branch');
    });

    test(`${mode}: a hold or a serious finding posted since the checks went green → zero merges`, () => {
      const result = runJourney({ mode, required: checks(['ci', 'pass']), all: checks(['ci', 'pass']), landCheck: 'no' });
      expect(result.merges).toEqual([]);
      expect(result.status).not.toBe(0);
    });

    test(`${mode}: explicit per-head override of named non-required checks → one merge`, () => {
      const result = runJourney({
        mode, required: checks(['ci', 'pass']), all: checks(['ci', 'pass'], ['lint check', 'fail']),
        override: ['--override-head', HEAD, '--exclude', 'lint check'],
      });
      expect(result.stdout).toContain('\texcluded');
      expect(result.merges).toHaveLength(1);
    });

    test(`${mode}: no CI on the head, explicitly confirmed for this head → one merge`, () => {
      const result = runJourney({ mode, required: NONE, all: NONE, noCiApprovedHead: HEAD });
      expect(result.stdout).toStartWith(`VERDICT NO_CHECKS ${HEAD}`);
      expect(result.merges).toHaveLength(1);
      const skipped = runJourney({ mode, required: NONE_REQUIRED, all: checks(['docs', 'skipping']), noCiApprovedHead: HEAD });
      expect(skipped.merges).toHaveLength(1);
    });
  }
});

describe('what it says when it merges nothing, and what counts as merged', () => {
  const green = { mode: 'direct', required: checks(['ci', 'pass']), all: checks(['ci', 'pass']) } as const;

  test('only a red check nobody requires asks for a yes, and prints the flags for it', () => {
    const optional = runJourney({ mode: 'direct', required: checks(['ci', 'pass']), all: checks(['ci', 'pass'], ['lint $(touch x)', 'fail']) });
    expect(optional.stdout).toContain('land-and-deploy-ci-override');
    expect(optional.stdout).toContain(`--override-head ${HEAD} --exclude lint\\ \\$\\(touch\\ x\\)`);
    const mixed = runJourney({ mode: 'direct', required: checks(['ci', 'fail']), all: checks(['ci', 'fail'], ['lint', 'fail']) });
    expect(mixed.stdout).not.toContain('land-and-deploy-ci-override');
  });

  test('an error after which the pull request is merged all the same counts as merged', () => {
    const result = runJourney({ ...green, mergeCode: 1 });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`MERGED: #42 as ${MERGE_COMMIT}`);
  });

  test('an error that left it open is not merged', () => {
    const result = runJourney({ ...green, mergeCode: 1, after: 'OPEN \n' });
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain('MERGED:');
  });

  test('a pull request that is merged already is never merged twice', () => {
    const result = runJourney({ ...green, before: `MERGED ${MERGE_COMMIT}\n` });
    expect(result.status).toBe(0);
    expect(result.merges).toEqual([]);
  });

  test('a merge queue is not a merge', () => {
    const result = runJourney({ ...green, after: 'OPEN \n' });
    expect(result.status).toBe(3);
    expect(result.stdout).toContain('QUEUED: #42');
    expect(result.merges).toHaveLength(1);
  });

  test('flags that go around the checks are refused', () => {
    for (const flag of ['--admin', '--auto', '--delete-branch']) {
      const result = runJourney({ ...green, override: [flag] });
      expect(result.status).toBe(2);
      expect(result.merges).toEqual([]);
    }
  });
});

describe('CI override questions are one-way doors', () => {
  const ids = ['land-and-deploy-ci-override', 'land-and-deploy-no-ci-confirm'];
  const PREF = join(ROOT, 'bin', 'gstack-question-preference');
  const pref = (...args: string[]) => spawnSync(PREF, args, { encoding: 'utf8', cwd: ROOT, timeout: 30_000, env: { ...process.env, GSTACK_HOME: dir } });

  test('registered as one-way', () => {
    for (const id of ids) expect(getQuestion(id)).toMatchObject({ skill: 'land-and-deploy', door_type: 'one-way' });
  });

  test('a never-ask preference cannot be written or auto-decide the merge over red', () => {
    for (const id of ids) {
      const write = pref('--write', JSON.stringify({ question_id: id, preference: 'never-ask', source: 'plan-tune' }));
      expect(write.status).toBe(1);
      expect(write.stderr).toContain('(door_type: one-way)');
      pref('--read');
      const project = readdirSync(join(dir, 'projects'))[0];
      const file = join(dir, 'projects', project, 'question-preferences.json');
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), [id]: 'never-ask' }));
      const check = pref('--check', id);
      expect(check.stdout).toContain('ASK_NORMALLY');
      expect(check.stdout).not.toContain('AUTO_DECIDE');
    }
  });
});
