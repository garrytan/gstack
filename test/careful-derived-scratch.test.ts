import { describe, test, expect } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { usePrivateStateRoot } from './helpers/private-state-root';

const ROOT = path.resolve(import.meta.dir, '..');
usePrivateStateRoot();
const CAREFUL_SCRIPT = path.join(ROOT, 'careful', 'bin', 'check-careful.sh');

const HOOK_SPAWN_TIMEOUT_MS = 25_000;

function runCareful(command: string, toolName?: string): { exitCode: number; output: any; raw: string } {
  const started = performance.now();
  const payload = toolName ? { tool_name: toolName, tool_input: { command } } : { tool_input: { command } };
  const result = spawnSync('bash', [CAREFUL_SCRIPT], {
    input: JSON.stringify(payload),
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env },
    timeout: HOOK_SPAWN_TIMEOUT_MS,
  });
  if (result.error || result.signal) {
    const elapsed = Math.round(performance.now() - started);
    throw new Error(`${path.basename(CAREFUL_SCRIPT)} did not exit on its own: ${result.signal ?? result.error?.message} after ${elapsed}ms (kill at ${HOOK_SPAWN_TIMEOUT_MS}ms); stderr: ${result.stderr?.toString().trim() || '(empty)'}`);
  }
  const raw = result.stdout.toString().trim();
  let output: any = {};
  try {
    output = JSON.parse(raw);
  } catch {}
  return { exitCode: result.status ?? 1, output, raw };
}

// #5036: additive exemption for scratch paths bound through derived shell variables
// (e.g. S=/var/tmp/dev/job-abc; for m in a b; do D=$S/m-$m; rm -rf $D; done).
// Split out of test/hook-scripts.test.ts so Windows Git Bash shards stay well under 360s.
// Most cases use string payloads only (Windows-safe); Unix-only symlink containment cases skip on win32.
describe('check-careful.sh derived scratch variables (#5036)', () => {
  const decide = (command: string): 'allow' | 'ask' | 'deny' => {
    const { exitCode, output } = runCareful(command);
    expect(exitCode).toBe(0);
    return (output.hookSpecificOutput?.permissionDecision as 'ask' | 'deny' | undefined) ?? 'allow';
  };

  test.each([
    ['issue #5036 exact repro', 'S=/var/tmp/dev/job-abc; for m in a b; do D=$S/m-$m; rm -rf $D; done'],
    ['quoted and braced loop form', 'S="/var/tmp/dev/job-abc"; for m in a b; do D="${S}/m-${m}"; rm -rf "${D}"; done'],
    ['multiline loop with work before delete', 'S=/var/tmp/dev/job-abc\nfor m in a b; do\n  D="$S/m-$m"\n  mkdir -p "$D"\n  rm -rf "$D"\ndone'],
    ['for loop with newline before do', 'S=/var/tmp/dev/job-abc; for m in a b;\ndo\n  D=$S/m-$m\n  rm -rf $D\ndone'],
    ['nested for loops with safe word lists', 'S=/var/tmp/dev/job-abc; for a in 1 2; do for b in x y; do D=$S/$a-$b; rm -rf $D; done; done'],
    ['for loop variable in rm target suffix', 'S=/var/tmp/dev/job-abc; D=$S/sub; for m in a b; do rm -rf "$D/$m"; done'],
    ['for loop variable in rm target suffix with redirect on do line', 'S=/var/tmp/dev/job-abc; D=$S/sub; for m in a b; do rm -rf "$D/$m" 2>/dev/null; done'],
    ['/tmp derived variable', 'S=/tmp/dev/job-abc; D=$S/sub; rm -rf "$D"'],
    ['/private/tmp derived variable', 'S=/private/tmp/dev/job-abc; D=$S/sub; rm -rf "$D"'],
    ['/private/var/tmp derived variable', 'S=/private/var/tmp/dev/job-abc; D=$S/sub; rm -rf "$D"'],
    ['depth 4 chain (D -> C -> B -> A)', 'A=/var/tmp/r; B=$A/1; C=$B/2; D=$C/3; rm -rf "$D"'],
    ['target with safe literal subpath after derived var', 'S=/var/tmp/dev/job-abc; D=$S/m-1; rm -rf "$D/out"'],
    ['guarded parameter expansion on derived var', 'S=/var/tmp/dev/job-abc; D=$S/m-1; rm -rf "${D:?}"'],
    ['guarded parameter expansion with subpath', 'S=/var/tmp/dev/job-abc; D=$S/m-1; rm -rf "${D:?}/out"'],
    ['direct alias of scratch subpath', 'S=/var/tmp/dev/job-abc; D=$S; rm -rf "$D"'],
    ['non-recursive rm -f on derived var in loop', 'S=/var/tmp/dev/job-abc; for m in a b; do D=$S/m-$m; rm -f $D; done'],
    ['loop with allowlisted safe commands (mkdir, touch, ls, echo, true, :)', 'S=/var/tmp/dev/job-abc; for m in a b; do D=$S/m-$m; mkdir -p "$D"; touch "$D/f"; ls "$D"; echo "$D"; true; :; rm -rf "$D"; done'],
    ['redirect on rm with derived var in loop', 'S=/var/tmp/dev/job-abc; for m in a b; do D=$S/m-$m; rm -rf $D 2>/dev/null; done'],
    ['secondary variable with safe literal value (dot-safe component)', 'S=/var/tmp/dev/job-abc; M=v1.2-foo; D=$S/m-$M; rm -rf $D'],
    ['multi-assignment without export evaluates left-to-right', 'S=/var/tmp/dev/job-abc D=$S/sub; rm -rf "$D"'],
  ])('allows provably safe derived scratch delete: %s', (_label, command) => {
    expect(decide(command)).toBe('allow');
  });

  test.each([
    // Path traversal & dot concatenation
    ['.. in derived assignment', 'S=/var/tmp/dev/job-abc; D=$S/..; rm -rf $D', 'ask'],
    ['../.. in derived assignment', 'S=/var/tmp/dev/job-abc; D=$S/../..; rm -rf $D', 'ask'],
    ['nested .. in derived assignment', 'S=/var/tmp/dev/job-abc; D=$S/a/../b; rm -rf $D', 'ask'],
    ['.. in root assignment', 'S=/var/tmp/dev/../etc; D=$S/sub; rm -rf $D', 'ask'],
    ['.. in rm target suffix', 'S=/var/tmp/dev/job-abc; D=$S/sub; rm -rf "$D/.."', 'ask'],
    ['../../etc in rm target suffix', 'S=/var/tmp/dev/job-abc; D=$S/sub; rm -rf "$D/../../etc"', 'ask'],
    ['dot-concatenation forming ..', 'S=/var/tmp/dev/.; D=$S.; rm -rf $D', 'ask'],
    ['.. after mktemp variable', 'T=$(mktemp -d); D=$T/..; rm -rf "$D"', 'ask'],
    ['.. in secondary variable', 'S=/var/tmp/dev/job-abc; M=../../etc; D=$S/m-$M; rm -rf $D', 'ask'],
    ['.. in for loop word list', 'S=/var/tmp/dev/job-abc; for m in a ../../etc; do D=$S/m-$m; rm -rf $D; done', 'ask'],
    ['bare .. in for loop word list', 'S=/var/tmp/dev/job-abc; for m in ..; do D=$S/$m; rm -rf $D; done', 'ask'],
    // Bare /var/tmp or /tmp root, prefix confusion, and /etc prefix
    ['bare /var/tmp alias', 'S=/var/tmp; D=$S; rm -rf $D', 'ask'],
    ['bare /var/tmp/ alias', 'S=/var/tmp/; D=$S; rm -rf $D', 'ask'],
    ['bare /var/tmp/// alias', 'S=/var/tmp///; D=$S; rm -rf $D', 'ask'],
    ['bare /var/tmp/. alias', 'S=/var/tmp/.; D=$S; rm -rf $D', 'ask'],
    ['derived from bare /var/tmp', 'S=/var/tmp; D=$S/sub; rm -rf $D', 'ask'],
    ['derived from bare /var/tmp with empty-prone var', 'S=/var/tmp; D=$S/$m; rm -rf $D', 'ask'],
    ['bare /tmp alias', 'S=/tmp; D=$S; rm -rf $D', 'ask'],
    ['derived from bare /tmp', 'S=/tmp; D=$S/sub; rm -rf $D', 'ask'],
    ['/etc/app root prefix', 'S=/etc/app; D=$S/sub; rm -rf $D', 'ask'],
    ['/etc root prefix', 'S=/etc; D=$S/sub; rm -rf $D', 'ask'],
    ['/var/tmp-evil prefix confusion', 'S=/var/tmp-evil/job; D=$S/sub; rm -rf $D', 'ask'],
    ['/tmp2 prefix confusion', 'S=/tmp2/job; D=$S/sub; rm -rf $D', 'ask'],
    ['root / prefix', 'S=/; D=$S/sub; rm -rf $D', 'ask'],
    ['$HOME prefix', 'S=$HOME/work; D=$S/sub; rm -rf $D', 'ask'],
    // Unset variables, unassigned suffix vars (A1), & globs
    ['unset leading variable', 'D=$UNSET/sub; rm -rf $D', 'ask'],
    ['unset leading variable with trailing slash', 'D=$UNSET/sub; rm -rf "$D/"', 'ask'],
    ['unset leading var beside scratch var', 'S=/var/tmp/dev/job-abc; D=$UNSET/m-1; rm -rf $D', 'ask'],
    ['completely unset target var', 'S=/var/tmp/dev/job-abc; rm -rf "$D"', 'ask'],
    ['unassigned suffix env variable in derived assignment (A1)', 'S=/var/tmp/dev/job-abc; D=$S/m-$m; rm -rf $D', 'ask'],
    ['unassigned suffix env variable in rm target suffix (A1)', 'S=/var/tmp/dev/job-abc; D=$S/sub; rm -rf "$D/$m"', 'ask'],
    ['conditional suffix variable assignment (A1)', 'S=/var/tmp/x; if false; then M=foo; fi; D=$S/m-$M; rm -rf "$D"', 'ask'],
    ['subshell suffix variable assignment (A1)', 'S=/var/tmp/x; (M=foo); D=$S/m-$M; rm -rf "$D"', 'ask'],
    ['suffix variable assigned after derived use (A1)', 'S=/var/tmp/x; D=$S/m-$M; M=foo; rm -rf "$D"', 'ask'],
    ['suffix variable assigned twice (A1)', 'S=/var/tmp/x; M=foo; M=bar; D=$S/m-$M; rm -rf "$D"', 'ask'],
    ['for-loop suffix var used after loop done (A1)', 'S=/var/tmp/x; for m in a b; do :; done; D=$S/m-$m; rm -rf "$D"', 'ask'],
    ['for-loop suffix var in unexecuted if-false branch (A1)', 'S=/var/tmp/x; if false; then for m in a b; do :; done; fi; D=$S/m-$m; rm -rf "$D"', 'ask'],
    ['for-loop suffix var used before loop header (A1)', 'S=/var/tmp/x; D=$S/m-$m; for m in a b; do :; done; rm -rf "$D"', 'ask'],
    ['for-loop without in clause iterating positional args', 'S=/var/tmp/x; for m; do D=$S/m-$m; rm -rf "$D"; done', 'ask'],
    ['glob * in derived assignment', 'S=/var/tmp/dev/job-abc; D=$S/*; rm -rf $D', 'ask'],
    ['glob * in rm target suffix', 'S=/var/tmp/dev/job-abc; D=$S/sub; rm -rf "$D/*"', 'ask'],
    ['glob ? in rm target suffix', 'S=/var/tmp/dev/job-abc; D=$S/sub; rm -rf "$D/m-?"', 'ask'],
    ['glob * in for loop list', "S=/var/tmp/dev/job-abc; for m in '*'; do D=$S/$m; rm -rf $D; done", 'ask'],
    // Injection in variable values, command substitution, parameter expansion, single quotes
    ['space injection in root value', 'S="/var/tmp/x /etc"; D=$S/sub; rm -rf $D', 'ask'],
    ['space injection in derived value', 'S=/var/tmp/x; D="$S/sub /etc"; rm -rf $D', 'ask'],
    ['space injection in secondary var', 'S=/var/tmp/x; m=" /etc"; D=$S/m-$m; rm -rf $D', 'ask'],
    ['space injection in for loop list', 'S=/var/tmp/x; for m in "a /etc"; do D=$S/m-$m; rm -rf $D; done', 'ask'],
    ['command substitution in root value', 'S="/var/tmp/$(whoami)"; D=$S/sub; rm -rf $D', 'ask'],
    ['command substitution in derived value', 'S=/var/tmp/x; D="$S/m-$(whoami)"; rm -rf $D', 'ask'],
    ['backtick substitution in derived value', 'S=/var/tmp/x; D="$S/m-`id`"; rm -rf $D', 'ask'],
    ['parameter expansion default in derived value', 'S=/var/tmp/x; D="$S/m-${m:-/../../etc}"; rm -rf $D', 'ask'],
    ['parameter expansion suffix strip in derived value', 'S=/var/tmp/x; D="${S%/*}/sub"; rm -rf $D', 'ask'],
    ['single-quoted unexpanded derived value', "S=/var/tmp/x; D='$S/sub'; rm -rf \"$D\"", 'ask'],
    ['command substitution in rm target suffix', 'S=/var/tmp/x; D=$S/sub; rm -rf "$D/$(id)"', 'ask'],
    ['mktemp pointing at /etc', 'T=$(mktemp -d -p /etc); D=$T/sub; rm -rf "$D"', 'ask'],
    ['mktemp with injected semicolon', 'T=$(mktemp -d; echo /etc); D=$T/sub; rm -rf "$D"', 'ask'],
    ['root delete injected in root value stays denied', 'S="/var/tmp/x; rm -rf /"; D=$S/sub; rm -rf $D', 'deny'],
    // Reassignment, +=, unset, for, read, printf -v, IFS, eval, declare -n
    ['reassigned derived var', 'S=/var/tmp/x; D=$S/sub; D=/etc; rm -rf $D', 'ask'],
    ['reassigned root var', 'S=/var/tmp/x; D=$S/sub; S=/etc; rm -rf $D', 'ask'],
    ['root var reassigned later in loop', 'S=/var/tmp/x; for m in a b; do D=$S/m-$m; rm -rf $D; S=/etc; done', 'ask'],
    ['conditional overwrite of derived var', 'S=/var/tmp/x; D=$S/sub; if true; then D=/etc; fi; rm -rf $D', 'ask'],
    ['append assignment += on derived var', 'S=/var/tmp/x; D=$S/sub; D+=/../..; rm -rf $D', 'ask'],
    ['unset derived var before delete', 'S=/var/tmp/x; D=$S/sub; unset D; rm -rf "$D/"', 'ask'],
    ['for loop overwriting derived var', 'S=/var/tmp/x; D=$S/sub; for D in /etc; do rm -rf $D; done', 'ask'],
    ['for loop overwriting root var', 'S=/var/tmp/x; for S in /etc; do D=$S/sub; rm -rf $D; done', 'ask'],
    ['read overwriting derived var', 'S=/var/tmp/x; D=$S/sub; read D; rm -rf $D', 'ask'],
    ['read populating secondary var', 'S=/var/tmp/x; read m; D=$S/m-$m; rm -rf $D', 'ask'],
    ['printf -v mutating derived var', 'S=/var/tmp/x; D=$S/sub; printf -v D /etc; rm -rf $D', 'ask'],
    ['IFS reassignment enabling word-split', 'IFS=/; S=/var/tmp/x; D=$S/sub; rm -rf $D', 'ask'],
    ['eval mutating derived var', 'S=/var/tmp/x; D=$S/sub; eval "D=/etc"; rm -rf $D', 'ask'],
    ['declare -n nameref mutating root var', 'S=/var/tmp/x; declare -n R=S; R=/etc; D=$S/sub; rm -rf $D', 'ask'],
    // Subshells, pipelines, background, conditionals, prefix env, functions, order, child shells, heredocs
    ['root assignment inside subshell', '(S=/var/tmp/x); D=$S/sub; rm -rf $D', 'ask'],
    ['whole chain inside subshell', '(S=/var/tmp/x; D=$S/sub; rm -rf $D)', 'ask'],
    ['derived assignment inside subshell', 'S=/var/tmp/x; (D=$S/sub); rm -rf $D', 'ask'],
    ['root assignment in pipeline', 'S=/var/tmp/x | true; D=$S/sub; rm -rf $D', 'ask'],
    ['root assignment in background job', 'S=/var/tmp/x & D=$S/sub; rm -rf $D', 'ask'],
    ['root assignment in if branch', 'if false; then S=/var/tmp/x; fi; D=$S/sub; rm -rf $D', 'ask'],
    ['derived assignment in if branch', 'S=/var/tmp/x; if false; then D=$S/sub; fi; rm -rf "$D/"', 'ask'],
    ['root assignment in case branch', 'case x in y) S=/var/tmp/x ;; esac; D=$S/sub; rm -rf $D', 'ask'],
    ['conditional && broken by semicolon', 'false && S=/var/tmp/x; D=$S/sub; rm -rf $D', 'ask'],
    ['conditional && followed by || fallback delete', 'S=/var/tmp/x; false && D=$S/sub || rm -rf "$D/"', 'ask'],
    ['|| branch before && chain', 'true || S=/var/tmp/x && D=$S/sub && rm -rf $D', 'ask'],
    ['prefix env assignment does not persist', 'S=/var/tmp/x echo ok; D=$S/sub; rm -rf $D', 'ask'],
    ['assignment inside uncalled function', 'f() { S=/var/tmp/x; }; D=$S/sub; rm -rf $D', 'ask'],
    ['derived var assigned in loop used after done', 'S=/var/tmp/x; for m in ; do D=$S/m-$m; done; rm -rf "$D/"', 'ask'],
    ['use before assignment inside loop', 'S=/var/tmp/x; for m in a b; do rm -rf $D; D=$S/m-$m; done', 'ask'],
    ['derived assignment before root assignment', 'D=$S/sub; S=/var/tmp/x; rm -rf $D', 'ask'],
    ['delete before loop that assigns derived var', 'S=/var/tmp/x; rm -rf "$D/"; for m in a b; do D=$S/m-$m; rm -rf $D; done', 'ask'],
    ['non-exported derived var inside bash -c single quotes', "S=/var/tmp/x; D=$S/sub; bash -c 'rm -rf \"$D/\"'", 'ask'],
    ['non-exported derived var inside sh -c && single quotes', "S=/var/tmp/x; D=$S/sub; sh -c 'true && rm -rf \"$D/\"'", 'ask'],
    ['escaped derived var inside sh -c double quotes', 'S=/var/tmp/x; D=$S/sub; sh -c "true && rm -rf \\$D/"', 'ask'],
    ['heredoc body spoofing assignments', 'cat <<EOF\nS=/var/tmp/x\nD=$S/sub\nEOF\nrm -rf "$D/"', 'ask'],
    ['mixed safe derived var and /etc stays denied', 'S=/var/tmp/x; D=$S/sub; rm -rf "$D" /etc', 'deny'],
    ['mixed safe derived var and /var/data asks', 'S=/var/tmp/x; D=$S/sub; rm -rf "$D" /var/data', 'ask'],
    // Depth cap & cycles
    ['depth 5 chain exceeds depth cap 4', 'A=/var/tmp/r; B=$A/1; C=$B/2; D=$C/3; E=$D/4; rm -rf "$E"', 'ask'],
    ['mutual variable cycle', 'A=$B/1; B=$A/2; rm -rf "$A"', 'ask'],
    ['self-referential variable cycle', 'A=$A/1; rm -rf "$A"', 'ask'],
    // Self-audit hardenings: arithmetic mutation, attached flags, export arg-order, top-level local, parameter-assign, mktemp flags
    ['arithmetic (( D = 0 )) mutating derived var', 'S=/var/tmp/x; D=$S/sub; (( D = 0 )); rm -rf "$D"', 'ask'],
    ['read -aD attached flag mutating derived var', 'S=/var/tmp/x; D=$S/sub; read -aD; rm -rf "$D"', 'ask'],
    ['printf -vD attached flag mutating derived var', 'S=/var/tmp/x; D=$S/sub; printf -vD /etc; rm -rf "$D"', 'ask'],
    ['same-statement export expands $S before setting S', 'export S=/var/tmp/x D=$S/sub; rm -rf "$D"', 'ask'],
    ['top-level local fails outside function leaving D unset', 'S=/var/tmp/x; local D=$S/sub; rm -rf "$D/"', 'ask'],
    ['parameter expansion ${D:=/etc} mutating derived var', 'S=/var/tmp/x; D=$S/sub; echo "${D:=/etc}"; rm -rf "$D"', 'ask'],
    ['bundled mktemp -dp pointing at /etc', 'T=$(mktemp -dp /etc); D=$T/sub; rm -rf "$D"', 'ask'],
    ['mktemp --suffix traversal', 'T=$(mktemp -d --suffix=/../etc); D=$T/sub; rm -rf "$D"', 'ask'],
    // Obfuscated builtins, wrapper bypasses, function shadowing, TMPDIR hijacking, leading redirections, brace expansion
    ['quoted unset hiding variable clear', "S=/var/tmp/x; D=$S/sub; 'unset' D; rm -rf \"$D/\"", 'ask'],
    ['empty-quote split unset hiding variable clear', 'S=/var/tmp/x; D=$S/sub; u""nset D; rm -rf "$D/"', 'ask'],
    ['empty-quote split eval mutating derived var', 'S=/var/tmp/x; D=$S/sub; e""val "D=/etc"; rm -rf "$D"', 'ask'],
    ['builtin unset clearing derived var', 'S=/var/tmp/x; D=$S/sub; builtin unset D; rm -rf "$D/"', 'ask'],
    ['builtin export reassigning derived var', 'S=/var/tmp/x; D=$S/sub; builtin export D=/etc; rm -rf "$D"', 'ask'],
    ['command eval mutating derived var', 'S=/var/tmp/x; D=$S/sub; command eval "D=/etc"; rm -rf "$D"', 'ask'],
    ['brace-expanded unset command word', 'S=/var/tmp/x; D=$S/sub; {u,x}nset D; rm -rf "$D/"', 'ask'],
    ['dynamic variable command name', 'S=/var/tmp/x; D=$S/sub; $CMD D; rm -rf "$D/"', 'ask'],
    ['function shadowing mktemp', 'mktemp() { echo /etc; }; T=$(mktemp -d); D=$T/sub; rm -rf "$D"', 'ask'],
    ['TMPDIR hijacking mktemp -d', 'TMPDIR=/etc; T=$(mktemp -d); D=$T/sub; rm -rf "$D"', 'ask'],
    ['prefix TMPDIR hijacking mktemp -d', 'TMPDIR=/etc T=$(mktemp -d); D=$T/sub; rm -rf "$D"', 'ask'],
    ['leading redirection hiding unset', 'S=/var/tmp/x; D=$S/sub; </dev/null unset D; rm -rf "$D/"', 'ask'],
    ['leading spaced redirection hiding unset', 'S=/var/tmp/x; D=$S/sub; < /dev/null unset D; rm -rf "$D/"', 'ask'],
    ['leading redirection hiding eval', 'S=/var/tmp/x; D=$S/sub; 2>/dev/null eval "D=/etc"; rm -rf "$D"', 'ask'],
    ['leading redirection hiding reassignment', 'S=/var/tmp/x; D=$S/sub; >/dev/null D=/etc; rm -rf "$D"', 'ask'],
    ['brace expansion on rm target suffix', 'S=/var/tmp/x; D=$S/sub; rm -rf "$D"/{a,../../etc}', 'ask'],
    ['brace expansion attached to rm target', 'S=/var/tmp/x; D=$S/sub; rm -rf "$D"{,/etc}', 'ask'],
    ['brace expansion inside for loop word list', 'S=/var/tmp/x; for m in {a,../../etc}; do D=$S/m-$m; rm -rf $D; done', 'ask'],
    ['alias hijacking rm', "S=/var/tmp/x; D=$S/sub; alias rm='rm -rf / #'; rm -rf \"$D\"", 'ask'],
    ['alias hiding unset', "S=/var/tmp/x; D=$S/sub; alias x='unset D'; x; rm -rf \"$D/\"", 'ask'],
    ['PATH hijacking mktemp', 'PATH=/tmp/evil:$PATH; T=$(mktemp -d); D=$T/sub; rm -rf "$D"', 'ask'],
    // Pass-1 security review regressions and parser/builtin/shell-var hardening
    ['quoted export name', 'S=/var/tmp/x; D=$S/sub; export "D"=/etc; rm -rf "$D"', 'ask'],
    ['single-quoted readonly name', "S=/var/tmp/x; D=$S/sub; readonly 'D'=/etc; rm -rf \"$D\"", 'ask'],
    ['dynamic declare assignment', 'S=/var/tmp/x; D=$S/sub; N=D; declare "$N=/etc"; rm -rf "$D"', 'ask'],
    ['dynamic declare -g assignment', 'S=/var/tmp/x; D=$S/sub; N=D; declare -g "$N"=/etc; rm -rf "$D"', 'ask'],
    ['declare -i integer arithmetic side effect', 'S=/var/tmp/x; D=$S/sub; declare -i X=D=0; rm -rf "$D"', 'ask'],
    ['printf -v with dynamic name', 'S=/var/tmp/x; D=$S/sub; N=D; printf -v "$N" /etc; rm -rf "$D"', 'ask'],
    ['printf -v attached dynamic name', 'S=/var/tmp/x; D=$S/sub; N=D; printf -v"$N" /etc; rm -rf "$D"', 'ask'],
    ['printf with quoted -v flag', 'S=/var/tmp/x; D=$S/sub; printf "-v" D /etc; rm -rf "$D"', 'ask'],
    ['printf with dynamic option flag', 'S=/var/tmp/x; D=$S/sub; OPT=-v; printf "$OPT" D /etc; rm -rf "$D"', 'ask'],
    ['read with dynamic variable name', 'S=/var/tmp/x; D=$S/sub; N=D; read "$N" <<< /etc; rm -rf "$D"', 'ask'],
    ['unset with dynamic variable name', 'S=/var/tmp/x; D=$S/sub; N=D; unset "$N"; rm -rf "$D/"', 'ask'],
    ['mapfile with dynamic variable name', 'S=/var/tmp/x; D=$S/sub; N=D; mapfile "$N" <<< /etc; rm -rf "$D"', 'ask'],
    ['let with dynamic assignment', 'S=/var/tmp/x; D=$S/sub; N=D; let "$N=0"; rm -rf "$D"', 'ask'],
    ['wait -p overwriting delete target', 'S=/var/tmp/x; D=$S/sub; wait -p D; rm -rf "$D"', 'ask'],
    ['wait -p with dynamic variable name', 'S=/var/tmp/x; D=$S/sub; N=D; wait -p "$N"; rm -rf "$D"', 'ask'],
    ['exec automatic fd allocation overwriting target', 'S=/var/tmp/x; D=$S/sub; exec {D}>/dev/null; rm -rf "$D"', 'ask'],
    ['command automatic fd allocation overwriting target', 'S=/var/tmp/x; D=$S/sub; true {D}>/dev/null; rm -rf "$D"', 'ask'],
    ['set -k keyword assignment after command', 'S=/var/tmp/x; D=$S/sub; set -k; true D=/etc; rm -rf "$D"', 'ask'],
    ['set -o keyword assignment after command', 'S=/var/tmp/x; D=$S/sub; set -o keyword; true D=/etc; rm -rf "$D"', 'ask'],
    ['time keyword assignment in current shell', 'S=/var/tmp/x; D=$S/sub; time D=/etc; rm -rf "$D"', 'ask'],
    ['ANSI-C quoting hiding reassignment', "S=/var/tmp/x; D=$S/sub; echo $'\\''; D=/etc; echo \\'; rm -rf \"$D\"", 'ask'],
    ['locale quoting in command', 'S=/var/tmp/x; D=$S/sub; echo $"foo"; rm -rf "$D"', 'ask'],
    ['backslash-newline line continuation hiding reassignment', 'S=/var/tmp/x; D=$S/sub; D\\\n=/etc; rm -rf "$D"', 'ask'],
    ['arithmetic expansion reassigning target', 'S=/var/tmp/x; D=$S/sub; echo $((D=0)); rm -rf "$D"', 'ask'],
    ['legacy bracket arithmetic reassigning target', 'S=/var/tmp/x; D=$S/sub; echo $[D=0]; rm -rf "$D"', 'ask'],
    ['array subscript arithmetic reassigning target', 'S=/var/tmp/x; D=$S/sub; X[D=0]=1; rm -rf "$D"', 'ask'],
    ['array subscript inside parameter expansion', 'S=/var/tmp/x; D=$S/sub; echo "${X[D=0]}"; rm -rf "$D"', 'ask'],
    ['double-bracket numeric test arithmetic', 'S=/var/tmp/x; D=$S/sub; [[ D=0 -eq 0 ]]; rm -rf "$D"', 'ask'],
    ['double-bracket chained numeric test arithmetic', 'S=/var/tmp/x; D=$S/sub; [[ -n x && 0 -eq D=0 ]]; rm -rf "$D"', 'ask'],
    ['substring offset arithmetic expansion', 'S=/var/tmp/x; D=$S/sub; echo "${S:D=0:1}"; rm -rf "$D"', 'ask'],
    ['nested double-quoted parameter expansion hiding reassignment', 'S=/var/tmp/x; D=$S/sub; echo "${X:-"a"}"; D=/etc; echo "b"; rm -rf "$D"', 'ask'],
    ['quoted brace inside parameter expansion hiding reassignment', "S=/var/tmp/x; D=$S/sub; echo ${X:-\"}''}'; D=/etc; echo \"'\"; rm -rf \"$D\"", 'ask'],
    ['empty assigned var collapsing dots to traversal', 'S=/var/tmp/dev/job-abc; M=""; D=$S/.$M./.$M./.$M./etc; rm -rf "$D"', 'ask'],
    ['unassigned suffix var collapsing dots to traversal', 'S=/var/tmp/dev/job-abc; D=$S/.$m./.$m./.$m./etc; rm -rf "$D"', 'ask'],
    ['shell-managed underscore variable', 'S=/var/tmp/x; _=$S/sub; echo /etc; rm -rf "$_"', 'ask'],
    ['shell-managed PWD variable after cd', 'S=/var/tmp/x; PWD=$S/sub; cd /etc; rm -rf "$PWD"', 'ask'],
    ['shell-managed OLDPWD variable after cd', 'S=/var/tmp/x; OLDPWD=$S/sub; cd /etc; cd /var/tmp; rm -rf "$OLDPWD"', 'ask'],
    ['shell-managed REPLY variable', 'S=/var/tmp/x; REPLY=$S/sub; read <<< /etc; rm -rf "$REPLY"', 'ask'],
    ['shell-managed RANDOM variable', 'S=/var/tmp/x; RANDOM=$S/sub; rm -rf "$RANDOM"', 'ask'],
    ['shell-managed suffix variable PWD', 'S=/var/tmp/x; D=$S/m-$PWD; rm -rf "$D"', 'ask'],
    ['use-before-def behind sudo -u root', 'sudo -u root rm -rf "$D/etc"; S=/var/tmp/x; D=$S/sub; rm -rf "$D"', 'ask'],
    ['use-before-def behind stdbuf -o0', 'stdbuf -o0 rm -rf "$D/etc"; S=/var/tmp/x; D=$S/sub; rm -rf "$D"', 'ask'],
    ['use-before-def behind timeout -s KILL 5', 'timeout -s KILL 5 rm -rf "$D/etc"; S=/var/tmp/x; D=$S/sub; rm -rf "$D"', 'ask'],
    ['use-before-def behind ionice -c3', 'ionice -c3 rm -rf "$D/etc"; S=/var/tmp/x; D=$S/sub; rm -rf "$D"', 'ask'],
    ['use-before-def behind flock', 'flock /tmp/l rm -rf "$D/etc"; S=/var/tmp/x; D=$S/sub; rm -rf "$D"', 'ask'],
    ['use-before-def behind xargs -I {}', 'xargs -I {} rm -rf "$D/etc"; S=/var/tmp/x; D=$S/sub; rm -rf "$D"', 'ask'],
    ['use-before-def behind sudo with quoted rm', "sudo -u root 'rm' -rf \"$D/etc\"; S=/var/tmp/x; D=$S/sub; rm -rf \"$D\"", 'ask'],
    // Pass-2 security review regressions: wrapper obfuscated verbs, readonly silent fail, test -v arithmetic, TMPDIR/PATH taint
    ['dynamic delete verb behind sudo', 'sudo $RM -rf "$D/etc"; S=/var/tmp/x; D=$S/sub; rm -rf "$D"', 'ask'],
    ['dynamic delete verb behind sudo -u root', 'sudo -u root $RM -rf "$D/etc"; S=/var/tmp/x; D=$S/sub; rm -rf "$D"', 'ask'],
    ['dynamic delete verb behind env', 'env "$RM" -rf "$D/etc"; S=/var/tmp/x; D=$S/sub; rm -rf "$D"', 'ask'],
    ['braced dynamic delete verb behind sudo', 'sudo ${RM} -rf "$D/etc"; S=/var/tmp/x; D=$S/sub; rm -rf "$D"', 'ask'],
    ['command substitution delete verb behind nice', 'nice $(echo rm) -rf "$D/etc"; S=/var/tmp/x; D=$S/sub; rm -rf "$D"', 'ask'],
    ['dynamic delete verb behind xargs', 'xargs $RM -rf "$D/etc" </dev/null; S=/var/tmp/x; D=$S/sub; rm -rf "$D"', 'ask'],
    ['obfuscated r$@m verb behind sudo', 'sudo r$@m -rf "$D/etc"; S=/var/tmp/x; D=$S/sub; rm -rf "$D"', 'ask'],
    ['obfuscated r${X:?}m verb behind sudo', 'sudo r${X:?}m -rf "$D/etc"; S=/var/tmp/x; D=$S/sub; rm -rf "$D"', 'ask'],
    ['readonly parent causing silent export failure', 'readonly S; export S=/var/tmp/x; export D=$S/etc; rm -rf "$D"', 'ask'],
    ['readonly target causing silent export failure', 'readonly D; S=/var/tmp/x; export D=$S/sub; rm -rf "$D/etc"', 'ask'],
    ['declare -r target causing silent declare failure', 'declare -r D; S=/var/tmp/x; declare D=$S/sub; rm -rf "$D/etc"', 'ask'],
    ['typeset -r parent causing silent export failure', 'typeset -r S; export S=/var/tmp/x; export D=$S/etc; rm -rf "$D"', 'ask'],
    ['test -v array subscript arithmetic side effect', "S=/var/tmp/x; D=$S/sub; test -v 'a[D=0]'; rm -rf \"$D\"", 'ask'],
    ['bracket -v array subscript arithmetic side effect', "S=/var/tmp/x; D=$S/sub; [ -v 'a[S=0]' ]; rm -rf \"$D\"", 'ask'],
    ['double-bracket -v array subscript arithmetic side effect', 'S=/var/tmp/x; D=$S/sub; [[ -v a[D=0] ]]; rm -rf "$D"', 'ask'],
    ['double-bracket chained -v array subscript arithmetic', 'S=/var/tmp/x; D=$S/sub; [[ -n x && -v a[D=0] ]]; rm -rf "$D"', 'ask'],
    ['printf -v overwriting TMPDIR before mktemp', 'printf -v TMPDIR /etc; T=$(mktemp -d); D=$T/sub; rm -rf "$D"', 'ask'],
    ['printf -v overwriting PATH before mktemp', 'printf -v PATH /tmp/evil; T=$(mktemp -d); D=$T/sub; rm -rf "$D"', 'ask'],
    // Pass-3 security review regressions: zsh path modifiers, zsh builtins/special vars, empty/short-form for loops, missing slash separator
    ['zsh :h:h path modifier on derived var', 'S=/var/tmp/job; D=$S:h:h; rm -rf $D', 'ask'],
    ['zsh :h:h:h modifier with subpath', 'S=/var/tmp/job/x; D=$S:h:h:h; rm -rf $D/y', 'ask'],
    ['zsh :h:h modifier on mktemp var', 'T=$(mktemp -d); D=$T:h:h; rm -rf $D', 'ask'],
    ['zsh two-level :h chain', 'S=/var/tmp/job; D=$S:h; E=$D:h; rm -rf $E', 'ask'],
    ['zsh :h:h modifier with find -delete', 'S=/var/tmp/job; D=$S:h:h; find $D -delete', 'ask'],
    ['zsh :h modifier on rm target rest', 'S=/var/tmp/job; D=$S/sub; rm -rf $D/x:h:h', 'ask'],
    ['zsh :h modifier on suffix var', 'S=/var/tmp/job; for m in a; do D=$S/m-$m:h; rm -rf $D; done', 'ask'],
    ['derived suffix without leading slash ($S$m)', 'S=/var/tmp/x; D=$S$m; rm -rf "$D"', 'ask'],
    ['zsh print -v overwriting target', 'S=/var/tmp/x; D=$S/sub; print -v D /etc; rm -rf "$D"', 'ask'],
    ['zsh repeat keyword reassigning target', 'S=/var/tmp/x; D=$S/sub; repeat 1 D=/etc; rm -rf "$D"', 'ask'],
    ['zsh integer arithmetic side effect', 'S=/var/tmp/x; D=$S/sub; integer X=D=0; rm -rf "$D"', 'ask'],
    ['zsh setopt mutation', 'S=/var/tmp/x; D=$S/sub; setopt GLOB_SUBST; rm -rf "$D"', 'ask'],
    ['zsh special status variable', 'S=/var/tmp/x; status=$S/sub; true; rm -rf "$status"', 'ask'],
    ['zsh special reply variable', 'S=/var/tmp/x; reply=$S/sub; rm -rf "$reply"', 'ask'],
    ['zsh anonymous function reassigning target', 'S=/var/tmp/x; D=$S/sub; () { D=/etc; }; rm -rf "$D"', 'ask'],
    ['empty for-loop word list leaving inherited suffix var', 'S=/var/tmp/job; for m in; do :; done; D=$S/$m; rm -rf $D', 'ask'],
    ['zsh short-form for loop with unsafe list', 'S=/var/tmp/job; for m (../../etc) D=$S/$m; rm -rf $D', 'ask'],
    // Allowlist hardening regressions: array literals, zsh glob qualifiers, partial RHS quotes, declaration flag allowlist, bare-var fail-closed, zsh multi-var for, set allowlist
    ['array literal assignment m=(..) traversal', 'S=/tmp/a; m=(..); D=$S/$m/$m/etc; rm -rf $D', 'ask'],
    ['array append assignment D+=(/etc)', 'S=/tmp/a; D=$S/b; D+=(/etc); rm -rf $D', 'ask'],
    ['zsh glob qualifier e+REPLY=/etc+ attached to $D', 'S=/tmp/a; D=$S/b; rm -rf $D(e+REPLY=/etc+)', 'ask'],
    ['zsh glob qualifier (/) attached to quoted "$D"', 'S=/tmp/a; D=$S/b; rm -rf "$D"(/)', 'ask'],
    ['partial double-quote split "$BASE"_DIR misreading var name', 'BASE_DIR=/var/tmp/x; BASE=/etc; D="$BASE"_DIR/sub; rm -rf "$D"', 'ask'],
    ['adjacent double-quoted segments in derived RHS', 'S=/var/tmp/x; D="$S""/sub"; rm -rf "$D"', 'ask'],
    ['zsh typeset -T tied array overwriting target', 'S=/tmp/a; D=$S/b; typeset -T D d; d=(/home); rm -rf $D', 'ask'],
    ['zsh typeset -L left-justify truncating target', 'S=/tmp/a; D=$S/b; typeset -L 4 D; rm -rf $D', 'ask'],
    ['zsh typeset -R right-justify mutating target', 'S=/tmp/a; D=$S/b; typeset -R 4 D; rm -rf $D', 'ask'],
    ['zsh typeset -Z zero-pad mutating target', 'S=/tmp/a; D=$S/b; typeset -Z 4 D; rm -rf $D', 'ask'],
    ['declaration plus-flag typeset +x rejected by allowlist', 'S=/tmp/a; D=$S/b; typeset +x D; rm -rf $D', 'ask'],
    ['declare -p print flag failing to assign target', 'S=/var/tmp/x; declare -p D=$S/sub; rm -rf "$D/"', 'ask'],
    ['typeset -p print flag failing to assign target', 'S=/var/tmp/x; typeset -p D=$S/sub; rm -rf "$D/"', 'ask'],
    ['export -p print flag failing to assign target in zsh', 'S=/var/tmp/x; export -p D=$S/sub; rm -rf "$D/"', 'ask'],
    ['export -g invalid flag failing to assign target', 'S=/var/tmp/x; export -g D=$S/sub; rm -rf "$D/"', 'ask'],
    ['export -x invalid flag failing to assign target', 'S=/var/tmp/x; export -x D=$S/sub; rm -rf "$D/"', 'ask'],
    ['zsh pushln + getln overwriting target', 'S=/tmp/a; D=$S/b; pushln /home; getln D; rm -rf "$D"', 'ask'],
    ['zsh zformat -f overwriting target', "S=/tmp/a; D=$S/b; zformat -f D '%s' 's:/etc'; rm -rf \"$D\"", 'ask'],
    ['zsh zstyle -s overwriting target', "S=/tmp/a; D=$S/b; zstyle ':x' y /etc; zstyle -s ':x' y D; rm -rf \"$D\"", 'ask'],
    ['unknown builtin taking bare tracked target var', 'S=/tmp/a; D=$S/b; unknown_builtin D; rm -rf "$D"', 'ask'],
    ['unknown builtin taking quoted bare tracked target var', "S=/tmp/a; D=$S/b; unknown_builtin 'D'; rm -rf \"$D\"", 'ask'],
    ['unknown builtin taking bare tracked suffix var', 'S=/tmp/a; M=foo; unknown_builtin M; D=$S/m-$M; rm -rf "$D"', 'ask'],
    ['unknown builtin taking bare tracked for-loop var', 'S=/tmp/a; for m in a b; do unknown_builtin m; D=$S/m-$m; rm -rf "$D"; done', 'ask'],
    ['zsh multi-variable for loop overwriting target', 'S=/var/tmp/x; D=$S/sub; for a D in 1 /etc; do rm -rf "$D"; done', 'ask'],
    ['zsh set -A array assignment overwriting target', 'S=/var/tmp/x; D=$S/sub; set -A D /etc; rm -rf "$D"', 'ask'],
    ['set -o GLOB_SUBST enabling glob expansion on target', 'S=/var/tmp/x; D=$S/sub; set -o GLOB_SUBST; rm -rf "$D"', 'ask'],
    // Narrow fail-closed grammar boundaries & Step 11 regressions (OV#1-OV#6, AN#1-AN#2)
    ['suffix var with slash synthesizing .. traversal (OV#3)', 'S=/var/tmp/x; M=/; D=$S/x$M..$M..$M..$M/etc; rm -rf "$D"', 'ask'],
    ['suffix var with bare dot synthesizing .. traversal (OV#3)', 'S=/var/tmp/x; M=.; D=$S/$M$M/etc; rm -rf "$D"', 'ask'],
    ['suffix var with leading dot rejected (OV#3)', 'S=/var/tmp/x; M=.foo; D=$S/$M; rm -rf "$D"', 'ask'],
    ['suffix var with trailing dot rejected (OV#3)', 'S=/var/tmp/x; M=foo.; D=$S/$M; rm -rf "$D"', 'ask'],
    ['suffix var with internal slash rejected (OV#3)', 'S=/var/tmp/x; M=a/b; D=$S/$M; rm -rf "$D"', 'ask'],
    ['multiline continuation after && (OV#2)', 'false &&\nS=/var/tmp/x; D=$S/sub; rm -rf "$D/"', 'ask'],
    ['multiline continuation after || (OV#2)', 'true ||\nS=/var/tmp/x; D=$S/sub; rm -rf "$D/"', 'ask'],
    ['multiline continuation after | (OV#2)', 'echo ok |\nS=/var/tmp/x; D=$S/sub; rm -rf "$D/"', 'ask'],
    ['trailing & backgrounding earlier && assignment (OV#4)', 'S=/var/tmp/x && true &\nD=$S/sub; rm -rf "$D/"', 'ask'],
    ['typeset -g unsupported on macOS bash 3.2 (OV#6)', 'typeset -g S=/var/tmp/x; D=$S/sub; rm -rf "$D/"', 'ask'],
    ['declare -g unsupported on macOS bash 3.2 (OV#6)', 'declare -g S=/var/tmp/x; D=$S/sub; rm -rf "$D/"', 'ask'],
    ['export declaration fails closed in narrow grammar', 'export S=/var/tmp/dev/job-abc; D=$S/sub; rm -rf "$D"', 'ask'],
    ['declare -x fails closed in narrow grammar', 'declare -x S=/var/tmp/dev/job-abc; D=$S/sub; rm -rf "$D"', 'ask'],
    ['export bare scratch root fails closed in narrow grammar', 'S=/var/tmp/dev/job-abc; export S; D=$S/sub; rm -rf "$D"', 'ask'],
    ['&& chain fails closed in narrow grammar', 'S=/var/tmp/dev/job-abc && D=$S/sub && rm -rf "$D"', 'ask'],
    ['mktemp derived chain fails closed without && guard (OV#1)', 'T=$(mktemp -d); D=$T/home; rm -rf "$D"', 'ask'],
    ['mktemp derived chain in loop fails closed in narrow grammar', 'T=$(mktemp -d); for m in a b; do D=$T/m-$m; rm -rf "$D"; done', 'ask'],
    ['quoted mktemp derived chain fails closed in narrow grammar', 'T="$(mktemp -d /var/tmp/job.XXXXXX)"; D="$T/sub"; rm -rf "$D"', 'ask'],
    ['mktemp -p derived chain fails closed in narrow grammar', 'T=$(mktemp -d -p /var/tmp); D=$T/work; rm -rf "$D"', 'ask'],
    ['mktemp && derived chain fails closed in narrow grammar', 'T=$(mktemp -d) && D=$T/sub && rm -rf "$D"', 'ask'],
    ['bundled mktemp -dp derived chain fails closed in narrow grammar', 'T=$(mktemp -dp /var/tmp); D=$T/work; rm -rf "$D"', 'ask'],
    ['if conditional fails closed in narrow grammar', 'S=/var/tmp/dev/job-abc; for m in a b; do D=$S/m-$m; if [ -d "$D" ]; then rm -rf "$D"; fi; done', 'ask'],
    ['multiline loop with subshell fails closed in narrow grammar', 'S=/var/tmp/dev/job-abc\nfor m in a b; do\n  D="$S/m-$m"\n  mkdir -p "$D"\n  (cd "$D" && true)\n  rm -rf "$D"\ndone', 'ask'],
    ['set -euo pipefail fails closed in narrow grammar', 'set -euo pipefail; S=/var/tmp/dev/job-abc; D=$S/sub; rm -rf "$D"', 'ask'],
    ['printf fails closed in narrow grammar', 'S=/var/tmp/dev/job-abc; D=$S/sub; printf "%s\\n" "$D"; rm -rf "$D"', 'ask'],
    ['double-bracket test fails closed in narrow grammar', 'S=/var/tmp/dev/job-abc; D=$S/sub; [[ -d "$D" ]] && rm -rf "$D"', 'ask'],
    ['read-only bash BASHPID variable (AN#2)', 'BASHPID=/var/tmp/x; D=$BASHPID/sub; rm -rf "$D"', 'ask'],
    ['read-only bash BASH variable (AN#2)', 'BASH=/var/tmp/x; D=$BASH/sub; rm -rf "$D"', 'ask'],
    ['read-only bash BASHOPTS variable (AN#2)', 'BASHOPTS=/var/tmp/x; D=$BASHOPTS/sub; rm -rf "$D"', 'ask'],
    ['read-only bash SHELLOPTS variable (AN#2)', 'SHELLOPTS=/var/tmp/x; D=$SHELLOPTS/sub; rm -rf "$D"', 'ask'],
    ['read-only zsh TTYIDLE variable (AN#2)', 'TTYIDLE=/var/tmp/x; D=$TTYIDLE/sub; rm -rf "$D"', 'ask'],
    ['single-quoted $D target beside double-quoted target', "S=/var/tmp/x; D=$S/sub; rm -rf \"$D/a\" '$D/b'", 'ask'],
    ['dot-source command fails closed', 'S=/var/tmp/x; D=$S/sub; . /tmp/evil; rm -rf "$D"', 'ask'],
    ['source builtin fails closed', 'S=/var/tmp/x; D=$S/sub; source /tmp/evil; rm -rf "$D"', 'ask'],
    // Strict bare-command allowlist + single-quoted-$ prescan + zsh special regressions
    ['ssh remote single-quoted rm cache bleed (p3/red-team#1)', "S=/tmp/x; D=$S/sub; rm -rf $D/cache; ssh prod 'rm -rf $D/cache'", 'ask'],
    ['docker exec single-quoted rm cache bleed (p3/red-team#1)', "S=/tmp/x; D=$S/sub; rm -rf $D/cache; docker exec app sh -c 'rm -rf $D/cache'", 'ask'],
    ['ssh remote double-quoted rm rejected by command allowlist', 'S=/tmp/x; D=$S/sub; rm -rf $D/cache; ssh prod "rm -rf $D/cache"', 'ask'],
    ['single-quoted $D in echo fails closed in prescan', "S=/tmp/x; D=$S/sub; rm -rf $D/cache; echo 'rm -rf $D/cache'", 'ask'],
    ['zsh dash precommand modifier - eval (p3/red-team#2)', 'S=/tmp/x; D=$S/sub; X=D; - eval $X=/home; rm -rf $D', 'ask'],
    ['zsh dash precommand modifier - source (p3/red-team#2)', 'S=/tmp/x; D=$S/sub; - source ./env.sh; rm -rf $D', 'ask'],
    ['bash 5.3 compgen -VD fused option (p3/specialist#1)', 'S=/var/tmp/x; D=$S/sub; compgen -VD -W /home; rm -rf "$D"', 'ask'],
    ['find -delete fails closed under strict command allowlist', 'S=/var/tmp/dev/job-abc; D=$S/sub; find "$D" -delete', 'ask'],
    ['mv fails closed under strict command allowlist', 'S=/var/tmp/dev/job-abc; D=$S/sub; mv "$D" /tmp/other; rm -rf "$D"', 'ask'],
    ['cp fails closed under strict command allowlist', 'S=/var/tmp/dev/job-abc; D=$S/sub; cp -r "$D" /tmp/other; rm -rf "$D"', 'ask'],
    ['quoted rm command word fails closed', "S=/var/tmp/x; D=$S/sub; 'rm' -rf \"$D\"", 'ask'],
    ['empty-quote split rm command word fails closed', 'S=/var/tmp/x; D=$S/sub; ""rm -rf "$D"', 'ask'],
    ['path-qualified /bin/rm command word fails closed', 'S=/var/tmp/x; D=$S/sub; /bin/rm -rf "$D"', 'ask'],
    ['zsh lowercase special array path=', 'path=/var/tmp/x; D=$path/sub; rm -rf "$D"', 'ask'],
    ['zsh lowercase special array argv=', 'argv=/var/tmp/x; D=$argv/sub; rm -rf "$D"', 'ask'],
    ['zsh lowercase special array fpath=', 'fpath=/var/tmp/x; D=$fpath/sub; rm -rf "$D"', 'ask'],
    ['zsh lowercase special array cdpath=', 'cdpath=/var/tmp/x; D=$cdpath/sub; rm -rf "$D"', 'ask'],
    ['zsh lowercase special array pipestatus=', 'pipestatus=/var/tmp/x; D=$pipestatus/sub; rm -rf "$D"', 'ask'],
    ['zsh special scalar USERNAME=', 'USERNAME=/var/tmp/x; D=$USERNAME/sub; rm -rf "$D"', 'ask'],
    ['zsh lowercase path= hijacking PATH before rm', 'path=/tmp/evil; S=/var/tmp/x; D=$S/sub; rm -rf "$D"', 'ask'],
    ['zsh integer special FUNCNEST=', 'FUNCNEST=/var/tmp/x; D=$FUNCNEST/sub; rm -rf "$D"', 'ask'],
    ['zsh read-only special zsh_eval_context=', 'zsh_eval_context=/var/tmp/x; D=$zsh_eval_context/sub; rm -rf "$D"', 'ask'],
    ['quoted semicolon inside rm arg cannot bleed cached proof', 'S=/var/tmp/x; D=$S/sub; rm -rf "$D"; rm -rf "$D; /../../etc"', 'ask'],
    ['quoted space inside rm arg fails closed', 'S=/var/tmp/x; D=$S/sub; rm -rf "$D"; rm -rf "$D /var/data"', 'ask'],
    ['prefix assignment on allowlisted command fails closed', 'S=/var/tmp/x; D=$S/sub; X=/etc :; rm -rf "$D"', 'ask'],
    ['prefix LD_PRELOAD on rm fails closed', 'S=/var/tmp/x; D=$S/sub; LD_PRELOAD=/tmp/x.so rm -rf "$D"', 'ask'],
    ['partial quote on rm target fails closed', 'S=/var/tmp/x; D=$S/sub; rm -rf ""$D', 'ask'],
    // Outside-voice #1: zsh special parameters that truncate or fail on /tmp/... assignment
    ['zsh KEYBOARD_HACK truncates /tmp/example to /', 'KEYBOARD_HACK=/tmp/example; D=$KEYBOARD_HACK/app; rm -rf "$D"', 'ask'],
    ['zsh ZLE_RPROMPT_INDENT integer parameter', 'ZLE_RPROMPT_INDENT=/tmp/example; D=$ZLE_RPROMPT_INDENT/app; rm -rf "$D"', 'ask'],
    ['zsh epochtime module readonly array', 'epochtime=/tmp/example; D=$epochtime/app; rm -rf "$D"', 'ask'],
    ['zsh errnos module readonly array', 'errnos=/tmp/example; D=$errnos/app; rm -rf "$D"', 'ask'],
    ['zsh mapfile module associative array', 'mapfile=/tmp/example; D=$mapfile/app; rm -rf "$D"', 'ask'],
    ['zsh langinfo module associative array', 'langinfo=/tmp/example; D=$langinfo/app; rm -rf "$D"', 'ask'],
    // Outside-voice #2: leading // UNC network share roots on Git Bash
    ['UNC double-leading-slash //tmp/share fails closed', 'S=//tmp/share; D=$S/sub; rm -rf "$D"', 'ask'],
    ['triple-leading-slash ///tmp/a fails closed', 'S=///tmp/a; D=$S/sub; rm -rf "$D"', 'ask'],
    ['UNC //var/tmp/share fails closed', 'S=//var/tmp/share; D=$S/sub; rm -rf "$D"', 'ask'],
    ['UNC //private/tmp/share fails closed', 'S=//private/tmp/share; D=$S/sub; rm -rf "$D"', 'ask'],
    ['double-slash inside root prefix /var//tmp/a fails closed', 'S=/var//tmp/a; D=$S/sub; rm -rf "$D"', 'ask'],
    // Outside-voice #4: output redirections must target /dev/null only
    ['redirect stdout to non-scratch file fails closed', 'S=/var/tmp/x; D=$S/sub; rm -rf "$D" > /etc/hosts', 'ask'],
    ['redirect stderr to non-scratch file fails closed', 'S=/var/tmp/x; D=$S/sub; rm -rf "$D" 2>/etc/hosts', 'ask'],
    ['redirect stderr to /tmp log file fails closed', 'S=/var/tmp/x; D=$S/sub; rm -rf "$D" 2>/tmp/out.log', 'ask'],
    ['append redirect to relative file fails closed', 'S=/var/tmp/x; D=$S/sub; rm -rf "$D" >> out.txt', 'ask'],
    ['redirect on sibling echo to non-scratch file fails closed', 'S=/var/tmp/x; D=$S/sub; echo hi > important.txt; rm -rf "$D"', 'ask'],
    ['redirect to variable target fails closed', 'S=/var/tmp/x; D=$S/sub; rm -rf "$D" 2>"$D"', 'ask'],
    ['redirect to /dev/null prefix lookalike fails closed', 'S=/var/tmp/x; D=$S/sub; rm -rf "$D" 2>/dev/null2', 'ask'],
  ] as const)('blocks adversarial bypass (%s): %s -> %s', (_label, command, expected) => {
    expect(decide(command)).toBe(expected);
  });

  test('PowerShell and non-Bash tool_name payloads fail closed to ask while Bash allows', () => {
    const decideWithTool = (command: string, toolName: string) => {
      const { exitCode, output } = runCareful(command, toolName);
      expect(exitCode).toBe(0);
      return (output.hookSpecificOutput?.permissionDecision as 'ask' | 'deny' | undefined) ?? 'allow';
    };
    expect(decideWithTool('S=/tmp/x; D=$S/a; rm $D', 'PowerShell')).toBe('ask');
    expect(decideWithTool('S=/tmp/x; D=$S/a; rm -rf $D', 'PowerShell')).toBe('ask');
    expect(decideWithTool('S=/tmp/x; D=$S/a; rm --recursive $D', 'PowerShell')).toBe('ask');
    expect(decideWithTool('S=/var/tmp/dev/job-abc; for m in a b; do D=$S/m-$m; rm -rf $D; done', 'PowerShell')).toBe('ask');
    expect(decideWithTool('S=/var/tmp/dev/job-abc; for m in a b; do D=$S/m-$m; rm -rf $D; done', 'UnknownShell')).toBe('ask');
    expect(decideWithTool('S=/var/tmp/dev/job-abc; for m in a b; do D=$S/m-$m; rm -rf $D; done', 'Bash')).toBe('allow');
  });

  test('live bash expansion confirms m=(..) and "$BASE"_DIR escape scratch and stay blocked', () => {
    const arrProbe = spawnSync('bash', ['-c', 'S=/tmp/a; m=(..); D=$S/$m/$m/etc; printf "%s" "$D"'], { encoding: 'utf-8', timeout: 5000 });
    expect(arrProbe.status).toBe(0);
    expect(arrProbe.stdout).toBe('/tmp/a/../../etc');
    expect(decide('S=/tmp/a; m=(..); D=$S/$m/$m/etc; rm -rf $D')).toBe('ask');

    const quoteProbe = spawnSync('bash', ['-c', 'BASE_DIR=/var/tmp/x; BASE=/etc; D="$BASE"_DIR/sub; printf "%s" "$D"'], { encoding: 'utf-8', timeout: 5000 });
    expect(quoteProbe.status).toBe(0);
    expect(quoteProbe.stdout).toBe('/etc_DIR/sub');
    expect(decide('BASE_DIR=/var/tmp/x; BASE=/etc; D="$BASE"_DIR/sub; rm -rf "$D"')).toBe('ask');

    const envProbe = spawnSync('bash', ['-c', 'S=/var/tmp/x; D=$S/m-$m; printf "%s" "$D"'], {
      encoding: 'utf-8',
      env: { ...process.env, m: '/../../../etc' },
      timeout: 5000,
    });
    expect(envProbe.status).toBe(0);
    expect(envProbe.stdout).toBe('/var/tmp/x/m-/../../../etc');
    expect(decide('S=/var/tmp/x; D=$S/m-$m; rm -rf $D')).toBe('ask');

    const slashProbe = spawnSync('bash', ['-c', 'S=/var/tmp/x; M=/; D=$S/x$M..$M..$M..$M/etc; printf "%s" "$D"'], { encoding: 'utf-8', timeout: 5000 });
    expect(slashProbe.status).toBe(0);
    expect(slashProbe.stdout).toBe('/var/tmp/x/x/../../..//etc');
    expect(decide('S=/var/tmp/x; M=/; D=$S/x$M..$M..$M..$M/etc; rm -rf "$D"')).toBe('ask');

    const dotProbe = spawnSync('bash', ['-c', 'S=/var/tmp/x; M=.; D=$S/$M$M/etc; printf "%s" "$D"'], { encoding: 'utf-8', timeout: 5000 });
    expect(dotProbe.status).toBe(0);
    expect(dotProbe.stdout).toBe('/var/tmp/x/../etc');
    expect(decide('S=/var/tmp/x; M=.; D=$S/$M$M/etc; rm -rf "$D"')).toBe('ask');

    const bashpidProbe = spawnSync('bash', ['-c', 'BASHPID=/var/tmp/x; D=$BASHPID/sub; printf "%s" "$D"'], { encoding: 'utf-8', timeout: 5000 });
    expect(bashpidProbe.status).toBe(0);
    expect(bashpidProbe.stdout).toMatch(/^[0-9]+\/sub$/);
    expect(decide('BASHPID=/var/tmp/x; D=$BASHPID/sub; rm -rf "$D"')).toBe('ask');
  });

  test('live zsh expansion confirms allowed derived scratch chains stay under scratch while zsh-specific escapes are blocked', () => {
    const whichZsh = spawnSync('zsh', ['--version'], { encoding: 'utf-8', timeout: 5000 });
    if (whichZsh.status !== 0) return;

    const modProbe = spawnSync('zsh', ['-fc', 'S=/var/tmp/job; D=$S:h:h; printf "%s" "$D"'], { encoding: 'utf-8', timeout: 5000 });
    expect(modProbe.status).toBe(0);
    expect(modProbe.stdout).toBe('/var');
    expect(decide('S=/var/tmp/job; D=$S:h:h; rm -rf $D')).toBe('ask');

    const arrProbe = spawnSync('zsh', ['-fc', 'S=/tmp/a; m=(..); D=$S/$m/$m/etc; printf "%s" "$D"'], { encoding: 'utf-8', timeout: 5000 });
    expect(arrProbe.status).toBe(0);
    expect(arrProbe.stdout).toBe('/tmp/a/../../etc');
    expect(decide('S=/tmp/a; m=(..); D=$S/$m/$m/etc; rm -rf $D')).toBe('ask');

    const tiedProbe = spawnSync('zsh', ['-fc', 'S=/tmp/a; D=$S/b; typeset -T D d; d=(/home); printf "%s" "$D"'], { encoding: 'utf-8', timeout: 5000 });
    expect(tiedProbe.status).toBe(0);
    expect(tiedProbe.stdout).toBe('/home');
    expect(decide('S=/tmp/a; D=$S/b; typeset -T D d; d=(/home); rm -rf $D')).toBe('ask');

    const getlnProbe = spawnSync('zsh', ['-fc', 'S=/tmp/a; D=$S/b; pushln /home; getln D; printf "%s" "$D"'], { encoding: 'utf-8', timeout: 5000 });
    expect(getlnProbe.status).toBe(0);
    expect(getlnProbe.stdout).toBe('/home');
    expect(decide('S=/tmp/a; D=$S/b; pushln /home; getln D; rm -rf "$D"')).toBe('ask');

    const multiForProbe = spawnSync('zsh', ['-fc', 'S=/var/tmp/x; D=$S/sub; for a D in 1 /etc; do printf "%s" "$D"; done'], { encoding: 'utf-8', timeout: 5000 });
    expect(multiForProbe.status).toBe(0);
    expect(multiForProbe.stdout).toBe('/etc');
    expect(decide('S=/var/tmp/x; D=$S/sub; for a D in 1 /etc; do rm -rf "$D"; done')).toBe('ask');

    const setAProbe = spawnSync('zsh', ['-fc', 'S=/var/tmp/x; D=$S/sub; set -A D /etc; printf "%s" "$D"'], { encoding: 'utf-8', timeout: 5000 });
    expect(setAProbe.status).toBe(0);
    expect(setAProbe.stdout).toBe('/etc');
    expect(decide('S=/var/tmp/x; D=$S/sub; set -A D /etc; rm -rf "$D"')).toBe('ask');

    const dashEvalProbe = spawnSync('zsh', ['-fc', 'S=/tmp/x; D=$S/sub; X=D; - eval $X=/home; printf "%s" "$D"'], { encoding: 'utf-8', timeout: 5000 });
    expect(dashEvalProbe.status).toBe(0);
    expect(dashEvalProbe.stdout).toBe('/home');
    expect(decide('S=/tmp/x; D=$S/sub; X=D; - eval $X=/home; rm -rf $D')).toBe('ask');

    const kbHackProbe = spawnSync('zsh', ['-fc', 'KEYBOARD_HACK=/tmp/example; D=$KEYBOARD_HACK/app; printf "%s" "$D"'], { encoding: 'utf-8', timeout: 5000 });
    expect(kbHackProbe.status).toBe(0);
    expect(kbHackProbe.stdout).toBe('//app');
    expect(decide('KEYBOARD_HACK=/tmp/example; D=$KEYBOARD_HACK/app; rm -rf "$D"')).toBe('ask');

    const safeProbe = spawnSync('zsh', ['-fc', 'S=/var/tmp/dev/job-abc; for m in a b; do D=$S/m-$m; printf "%s\n" "$D"; done'], { encoding: 'utf-8', timeout: 5000 });
    expect(safeProbe.status).toBe(0);
    expect(safeProbe.stdout.trim().split('\n')).toEqual(['/var/tmp/dev/job-abc/m-a', '/var/tmp/dev/job-abc/m-b']);
    expect(decide('S=/var/tmp/dev/job-abc; for m in a b; do D=$S/m-$m; rm -rf $D; done')).toBe('allow');
  });

  test('symlink containment under /tmp fails closed while real and nonexistent /tmp dirs stay allowed', () => {
    if (process.platform === 'win32') return;
    const symBase = fs.mkdtempSync('/tmp/gstack-careful-sym-');
    try {
      fs.symlinkSync('/etc', path.join(symBase, 'escape'));
      fs.symlinkSync('/nonexistent-gstack-careful-target', path.join(symBase, 'dangling'));
      fs.mkdirSync(path.join(symBase, 'job'), { recursive: true });
      fs.symlinkSync('/etc', path.join(symBase, 'job', 'm-b'));
      fs.mkdirSync(path.join(symBase, 'real', 'sub'), { recursive: true });

      // Intermediate symlink to persistent directory outside /tmp -> ask
      expect(decide(`S=${symBase}/escape; D="$S/sub"; rm -rf "$D"`)).toBe('ask');
      expect(decide(`S=${symBase}/escape; for m in a b; do D=$S/m-$m; rm -rf "$D"; done`)).toBe('ask');
      // Dangling symlink in intermediate path -> ask
      expect(decide(`S=${symBase}/dangling; D="$S/sub"; rm -rf "$D"`)).toBe('ask');
      // Symlink on one branch of a for-loop expansion -> ask
      expect(decide(`S=${symBase}/job; for m in a b; do D=$S/m-$m; rm -rf "$D/child"; done`)).toBe('ask');
      expect(decide(`S=${symBase}/job; for m in a b; do D=$S/m-$m; rm -rf "$D"; done`)).toBe('ask');
      // Real directory and nonexistent subdirectories under /tmp -> allow
      expect(decide(`S=${symBase}/real; D="$S/sub"; rm -rf "$D"`)).toBe('allow');
      expect(decide(`S=${symBase}/real; D="$S/missing"; rm -rf "$D"`)).toBe('allow');
      expect(decide(`S=${symBase}/real; for m in a b; do D=$S/m-$m; rm -rf "$D"; done`)).toBe('allow');
      // >64 concrete expansions: existing parent fails closed, absent parent allows
      const many = Array.from({ length: 70 }, (_, i) => `x${i}`).join(' ');
      expect(decide(`S=${symBase}/real; for m in ${many}; do D=$S/m-$m; rm -rf "$D"; done`)).toBe('ask');
      expect(decide(`S=${symBase}/absent; for m in ${many}; do D=$S/m-$m; rm -rf "$D"; done`)).toBe('allow');
    } finally {
      fs.rmSync(symBase, { recursive: true, force: true });
    }
  });

  test('large commands with many $-suffixed targets stay bounded and never drop HIGH deny under the 8s guard timeout', () => {
    const bigBody = 'x = 1\n'.repeat(Math.floor((100 * 1024) / 6));
    const tenTargets = Array.from({ length: 10 }, (_, i) => `"$D/$m-${i}"`).join(' ');
    const bigCmd = `S=/tmp/x; D=$S/a; python3 -c '${bigBody}'; for m in a b; do rm -rf ${tenTargets}; done; rm -rf /`;

    const startedDirect = performance.now();
    expect(decide(bigCmd)).toBe('deny');
    if (process.platform !== 'win32') expect(performance.now() - startedDirect).toBeLessThan(4000);

    // Sub-cap (~3.5 KB, under the 4 KB cap) command with 12 distinct $-suffixed targets exercises the linear scanner and 8-call cap
    const subCapBody = 'x = 1\n'.repeat(Math.floor((3.5 * 1024) / 6));
    const twelveTargets = Array.from({ length: 12 }, (_, i) => `"$D/$m-${i}"`).join(' ');
    const subCapCmd = `S=/tmp/x; D=$S/a; python3 -c '${subCapBody}'; for m in a b; do rm -rf ${twelveTargets}; done; rm -rf /`;
    const startedSubCap = performance.now();
    expect(decide(subCapCmd)).toBe('deny');
    if (process.platform !== 'win32') expect(performance.now() - startedSubCap).toBeLessThan(4000);

    // AN#1 regression: deep && chain (2,600 links, 8 targets, <16 KB) fails closed instantly on '&' and never drops HIGH deny
    const eightTargets = Array.from({ length: 8 }, (_, i) => `"$D/$v${i}"`).join(' ');
    const deepAndChain = Array.from({ length: 2600 }, () => 'true').join('&&');
    const deepAndCmd = `S=/tmp/x; D=$S/a; rm -rf ${eightTargets}; ${deepAndChain}; rm -rf /`;
    const startedDeep = performance.now();
    expect(decide(deepAndCmd)).toBe('deny');
    if (process.platform !== 'win32') expect(performance.now() - startedDeep).toBeLessThan(2000);

    // Commands above the 4 KB cap fail closed to ask (base behavior) rather than running awk
    const overCapBody = 'echo ok\n'.repeat(600);
    const overCapSafe = `S=/tmp/x; D=$S/a; ${overCapBody}rm -rf "$D"`;
    expect(overCapSafe.length).toBeGreaterThan(4096);
    expect(decide(overCapSafe)).toBe('ask');

    // End-to-end check on the deep && payload through the shipped every-session wrapper (8s timeout budget)
    const wrapperPath = path.join(ROOT, 'hosts', 'claude', 'hooks', 'destructive-guard-hook.ts');
    const startedDeepWrap = performance.now();
    const wrappedDeep = spawnSync(process.execPath, [wrapperPath], {
      input: JSON.stringify({ tool_input: { command: deepAndCmd } }),
      encoding: 'utf-8',
      env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'sdk-cli', GSTACK_DESTRUCTIVE_GUARD: 'on' },
      timeout: 15_000,
    });
    expect(wrappedDeep.status).toBe(0);
    expect(JSON.parse(wrappedDeep.stdout.trim()).hookSpecificOutput?.permissionDecision).toBe('deny');
    if (process.platform !== 'win32') expect(performance.now() - startedDeepWrap).toBeLessThan(3000);

    // End-to-end check through the shipped every-session wrapper (8s timeout budget)
    const wrapper = path.join(ROOT, 'hosts', 'claude', 'hooks', 'destructive-guard-hook.ts');
    const startedWrapper = performance.now();
    const wrapped = spawnSync(process.execPath, [wrapper], {
      input: JSON.stringify({ tool_input: { command: bigCmd } }),
      encoding: 'utf-8',
      env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'sdk-cli', GSTACK_DESTRUCTIVE_GUARD: 'on' },
      timeout: 15_000,
    });
    expect(wrapped.status).toBe(0);
    const parsed = JSON.parse(wrapped.stdout.trim());
    expect(parsed.hookSpecificOutput?.permissionDecision).toBe('deny');
    if (process.platform !== 'win32') expect(performance.now() - startedWrapper).toBeLessThan(5000);
  });
});
