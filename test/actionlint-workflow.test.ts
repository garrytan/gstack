/**
 * actionlint.yml's verdict (free): a ShellCheck note about tidiness warns, and
 * a broken workflow or any other note still fails the job. The step's own
 * script runs here against messages the pinned actionlint 1.7.11 and
 * ShellCheck 0.11.0 print; only the download and the two programs are stubs.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const wf = Bun.YAML.parse(fs.readFileSync(path.join(ROOT, '.github/workflows/actionlint.yml'), 'utf8')) as {
  jobs: { actionlint: { env: Record<string, string>; steps: { name?: string; run?: string }[] } };
};
const job = wf.jobs.actionlint;
const script = job.steps.find(s => s.name === 'Run actionlint')!.run!;

const SHELLCHECK = 'shellcheck reported issue in this script: ';
const TIDY = SHELLCHECK + 'SC2129:style:2:1: Consider using { cmd1; cmd2; } >> file instead of individual redirects';
const STUB = `#!/usr/bin/env bash
ignore='' format=''
while [ $# -gt 0 ]; do
  case "$1" in -ignore) ignore="$2"; shift ;; -format) format="$2"; shift ;; esac
  shift
done
[ "\${LINT_EXIT:-}" = "" ] || exit "$LINT_EXIT"
found=0
while IFS= read -r message; do
  [ -n "$message" ] || continue
  if [ -n "$ignore" ] && [[ "$message" =~ $ignore ]]; then continue; fi
  found=1
  if [ -z "$format" ]; then echo "a.yml:8:9: $message"; continue; fi
  line="\${format#'{{range $}}'}"; line="\${line%'\\n{{end}}'}"
  line="\${line/'{{.Filepath}}'/a.yml}"; line="\${line/'{{.Line}}'/8}"; line="\${line/'{{.Column}}'/9}"; line="\${line/'{{.Message}}'/"$message"}"
  case "$line" in *'{{'*|*'\\n'*) echo "format not understood: $line" >&2; exit 2 ;; esac
  echo "$line"
done <<< "$LINT_MESSAGES"
exit "$found"
`;

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function lint(messages: string[], env: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'actionlint-wf-'));
  dirs.push(dir);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const stub = (name: string, text: string) => fs.writeFileSync(path.join(bin, name), text, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'stub'), STUB, { mode: 0o755 });
  stub('curl', '#!/usr/bin/env bash\n[ -z "${DOWNLOAD_FAILS:-}" ] || exit 22\n');
  stub('sha256sum', '#!/usr/bin/env bash\ncat > /dev/null\n');
  stub('tar', `#!/usr/bin/env bash\ncp "${path.join(dir, 'stub')}" "$4/actionlint"\n`);
  return spawnSync('bash', ['-e', '-c', script], {
    encoding: 'utf8', timeout: 20_000,
    env: { PATH: bin + path.delimiter + process.env.PATH, RUNNER_TEMP: dir, ...job.env, LINT_MESSAGES: messages.join('\n'), ...env },
  });
}

describe.skipIf(process.platform === 'win32')('Workflow Lint', () => {
  // Value: protects=a pull request is not stopped by a note about tidiness, and the note stays visible; fails_when=a listed style note fails the job or
  //   disappears; why_new=the job treated every ShellCheck note as a failure; seam=stubbed download and programs; no_claim=what actionlint itself reports
  test('a tidiness note warns and the job passes', () => {
    const r = lint([TIDY]);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('::warning file=a.yml,line=8,col=9::' + TIDY);
  });

  // Value: protects=a broken or unsafe workflow file still stops the pull request; fails_when=a ShellCheck error, warning or info note, a style note about a
  //   check that never fails, a non-ShellCheck problem, or a lint that never ran passes; why_new=the job now ignores some notes; seam=as above; no_claim=as above
  test('a broken workflow, any other note, or a lint that did not run fails', () => {
    for (const message of [
      'unexpected key "step" for "job" section. expected one of "concurrency", "container", "steps"',
      '"github.event.pull_request.title" is potentially untrusted. avoid using it directly in inline scripts. ' + TIDY,
      SHELLCHECK + 'SC1073:error:1:1: Couldn\'t parse this if expression. Fix to allow more checks',
      SHELLCHECK + 'SC2046:warning:1:6: Quote this to prevent word splitting',
      SHELLCHECK + 'SC2086:info:1:8: Double quote to prevent globbing and word splitting',
      SHELLCHECK + "SC2015:info:9:41: Note that A && B || C is not if-then-else. C may run when A is true",
      SHELLCHECK + "SC2181:style:2:6: Check exit code directly with e.g. 'if ! mycmd;', not indirectly with $?",
      SHELLCHECK + "SC2161:style:1:6: Instead of '[ 1 ]', use 'true'",
      SHELLCHECK + 'SC2999:style:1:1: A code nobody has read yet',
    ]) {
      const r = lint([TIDY, message]);
      expect(r.status, message + '\n' + r.stdout + r.stderr).toBe(1);
      expect(r.stdout).toContain('a.yml:8:9: ' + message);
    }
    expect(lint([], { LINT_EXIT: '3' }).status).toBe(3);
    expect(lint([], { DOWNLOAD_FAILS: '1' }).status).toBe(22);
    expect(lint([]).status).toBe(0);
  });
});
