/**
 * pregate/config — `.gstack/pregate.json` (plan C8): the repo's declarations
 * for the pre-gate. Read from the committed copy on origin/<base> under the
 * C1 trust boundary (lib/ship-policy.ts loaders are the model); file presence
 * never authorizes a command. Keys:
 *
 *   runner        the test command with a `{files}` placeholder (default: detected)
 *   dependencies  glob → test files for subprocess targets, runtime reads and
 *                 generated inputs the import graph cannot see; `[]` declares
 *                 "no lane needed" for docs and the like
 *   empty_lanes   extra globs for the docs/no-tests empty lane (any Markdown
 *                 file already qualifies without a pin file when no test
 *                 depends on it; source code and test trees never do)
 *   selection     `<workflow.yml>/<job>` → the runner-owned command that lists
 *                 the lane's test files when the matrix is planner-computed
 *   warn          check ids downgraded to warn (never `secrets`; `lanes`
 *                 downgrades only a touched file with no lane, after the
 *                 selected tests ran: a red lane stays `fail`)
 *   strays.allow  root files or new top-level directories that are intentional
 *   diff_guard    `{ allow?, guardrail_globs?, guardrail_mode? }`: base-only
 *                 allowlist, extra guardrail globs, and warn|fail guardrail mode
 *   local         `<workflow.yml>/<job>` lanes a local run satisfies (a
 *                 platform-agnostic toolchain, or a repo whose CI is off):
 *                 their tests run here instead of becoming requires-remote
 *   guards        `{ id, when: [globs], command, fix?, timeout_s? }`: a repo
 *                 command that must pass when a touched file matches `when`
 *                 (manifest checks, CLI goldens); never downgradable
 *   serial_patterns globs of test files the lanes check runs one process each
 *                 (default: every `*.serial.test.*` file)
 *   sealed        the sealed-output guard's rules (lib/sealed-guard.ts; read by
 *                 the pre-push hook and `gstack-pregate sealed`, not by `run`)
 *   price_file    the call-plan data file `gstack-eval-plan price-gate` prices
 *                 a paid gate from (GSTACK_EVAL_CALLS v1; never executed)
 *   stall_timeout_s seconds without test output or CPU activity before the
 *                 lanes check kills the runner's process group (default 300;
 *                 0 disables)
 *   timeout_s     seconds each runner process may take (the unit-file group,
 *                 each serial file, each guard without its own timeout_s, the
 *                 remote gate) when `--timeout` is not passed (default 600)
 *   step_timeout_s seconds the guards `gstack-ship-release push` runs may
 *                 take together when `--step-timeout` is not passed
 *                 (default 3600); read by that bin, not by pregate
 *   remote_gate   the repo's remote test gate command: under 8 cores the test
 *                 tier is a requires-remote obligation naming it, and
 *                 `--remote` runs it (it prints `PREGATE_REMOTE: tree=… tests=… failed=…`)
 *   run_profiles  name → `{ workflow, events, jobs, artifact, max_age_hours?, os? }`:
 *                 the GitHub Actions runs `clear --run` accepts as evidence
 *                 (lib/run-evidence.ts); a profile named after a lane clears it
 *   remote_gate_runs `{ profiles, inventory, skipped? }`: the run profiles that
 *                 together clear the remote gate obligation on the identical
 *                 tree, the command listing the gate's test files they must
 *                 cover, and the command naming the selected files the gate
 *                 itself never runs (gstack: paid files)
 *   ship_lanes_from exact /ship lane command → `{ profiles, inventory }` or
 *                 `{ profiles, jobs }`: the run profiles whose verified runs
 *                 at HEAD's tree carry that lane, and either the command
 *                 listing its test files or the CI jobs that run it (a lane
 *                 with no test files, GST-1189), plus optional `aliases`:
 *                 other exact commands for the same lane (GST-1190)
 *                 (lib/ci-carry.ts)
 *   allowlist     `{ finding, paths?, pattern? | patterns?, reason }` entries the
 *                 `secrets` check accepts as benign: a gstack-redact finding id
 *                 or a non-secret category, scoped by path globs and/or regexes
 *                 anchored at the finding (lib/pregate/allowlist.ts); and pin
 *                 entries `{ findings, files: { path: sha256 }, source, reason }`
 *                 that accept the named findings only in a file whose exact
 *                 bytes hash to the pinned digest (lib/pregate/pins.ts); never
 *                 `env.value` (a configured credential's real value) and never
 *                 the whole `secret` category
 *
 * A policy declares lanes when it has a `dependencies`, `empty_lanes`,
 * `selection` or `local` key (LANE_KEYS), even an empty one; only then is a touched file with no lane
 * the hard PREGATE_NO_LANE. A policy without either (a timeout-only file)
 * keeps the no-policy lane verdicts (lib/pregate/checks/lanes.ts).
 *
 * A repo that keeps `.gstack/` out of git can hold the same file at
 * `<state root>/projects/<slug>/pregate.json` (lib/state-root.ts), honoured
 * only when the base carries none. It must sit outside the repo, so a PR
 * cannot reach it; a path inside the checkout is ignored (pregate/context).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from '../spawn-sync';
import { createHash } from 'node:crypto';
import { shipLanesErrors, type ShipLaneMapping } from '../ci-carry';
import type { ResultCodeName } from '../result-codes';
import { runProfileErrors, type RemoteGateRuns, type RunProfile } from '../run-evidence';
import { sealedErrors } from '../sealed-guard';
import { containedRelative, globToRegExp, runningGstackVersion, SHIP_POLICY_PATH } from '../ship-policy';
import { cmpVersion, parseVersion } from '../version-source';
import { isTestFile } from './import-graph';

export const PREGATE_CONFIG_PATH = '.gstack/pregate.json';
export const PREGATE_CONFIG_SCHEMA = 'https://github.com/garrytan/gstack/blob/main/docs/pregate.md#pregate-v1';
export const NON_DOWNGRADABLE = ['secrets', 'guards'] as const;
/** Finding ids (or categories) no allowlist entry may name: the real value of a credential-named environment variable (#3449), and the secret wildcard. */
export const NON_ALLOWLISTABLE = ['env.value', 'secret'] as const;
/** Whether no entry may name this finding id: the list above, plus the scanner's own `engine.*` refusals (an oversize input fails closed and is never benign). */
export const nonAllowlistable = (id: string) => (NON_ALLOWLISTABLE as readonly string[]).includes(id) || id.startsWith('engine.');
/** Categories an allowlist entry may name whole; a secret is always named by its id. */
export const ALLOWLISTABLE_CATEGORIES = ['pii', 'internal', 'hygiene', 'legal'] as const;
export const DEFAULT_SERIAL_PATTERNS = ['**/*.serial.test.*'];

export interface PregateConfig {
  $schema?: string;
  runner: string | null;
  dependencies: Record<string, string[]>;
  /** Extra docs/no-tests globs. Built-in Markdown always qualifies when no test depends on it. */
  empty_lanes: string[];
  selection: Record<string, string>;
  warn: string[];
  strays: { allow: string[] };
  diff_guard: DiffGuardConfig;
  local: string[];
  guards: Guard[];
  serial_patterns: string[];
  price_file: string | null;
  stall_timeout_s: number | null;
  timeout_s: number | null;
  step_timeout_s: number | null;
  remote_gate: string | null;
  allowlist: AllowlistEntry[];
  run_profiles: Record<string, RunProfile>;
  remote_gate_runs: RemoteGateRuns | null;
  ship_lanes_from: Record<string, ShipLaneMapping>;
  /** Folder globs whose Playwright specs stay out of the local lane (#4709); never another test. */
  local_skip: string[];
}
export type DiffGuardGuardrailMode = 'warn' | 'fail';
export interface DiffGuardConfig { allow: string[]; guardrail_globs: string[]; guardrail_mode: DiffGuardGuardrailMode }
export const DEFAULT_DIFF_GUARD: DiffGuardConfig = { allow: [], guardrail_globs: [], guardrail_mode: 'warn' };
export interface Guard { id: string; when: string[]; command: string; fix?: string; timeout_s?: number }
/** A shape entry: a finding id or category, scoped by path globs and/or regexes anchored at the finding. */
export interface PatternEntry { finding: string; paths?: string[]; pattern?: string; patterns?: string[]; reason: string }
/** A pin entry: the listed findings, only in a file whose exact bytes hash (SHA-256) to the pinned digest. */
export interface PinEntry { findings: string[]; files: Record<string, string>; source: string; reason: string }
export type AllowlistEntry = PatternEntry | PinEntry;
export const isPinEntry = (e: AllowlistEntry): e is PinEntry => 'files' in e;
/** An entry's regexes: `patterns`, or `pattern` alone; none for a pin or a paths-only entry. */
export const entryPatterns = (e: AllowlistEntry): string[] => isPinEntry(e) ? [] : e.patterns ?? (e.pattern !== undefined ? [e.pattern] : []);
export const DEFAULT_CONFIG: PregateConfig = { runner: null, dependencies: {}, empty_lanes: [], selection: {}, warn: [], strays: { allow: [] }, diff_guard: DEFAULT_DIFF_GUARD, local: [], guards: [], serial_patterns: DEFAULT_SERIAL_PATTERNS, price_file: null, stall_timeout_s: null, timeout_s: null, step_timeout_s: null, remote_gate: null, allowlist: [], run_profiles: {}, remote_gate_runs: null, ship_lanes_from: {}, local_skip: [] };
export interface ConfigError { code: ResultCodeName; path: string; message: string }

/**
 * #5377: a non-empty `dependencies` target `testsFor` can never select because it is not a test file
 * (`*-test.js` now is; `*.emulator.js`, `*.test.sh`, `tests/test-helper.js` before its pattern, etc.).
 * Reported by `gstack-pregate validate` and in `lanes` provenance so a dead mapping is visible before it runs.
 */
export function dependencyTargetWarnings(config: Pick<PregateConfig, 'dependencies'>): string[] {
  const out: string[] = [];
  for (const [glob, targets] of Object.entries(config.dependencies ?? {})) {
    if (!Array.isArray(targets)) continue;
    for (const target of targets) {
      if (typeof target !== 'string' || !target || isTestFile(target)) continue;
      out.push(`dependencies[${JSON.stringify(glob)}]: ${target} is not a test file pregate recognises; this entry selects nothing`);
    }
  }
  return out;
}

export const MAX_LIST = 256;
const MAX_COMMAND = 512;
const KEYS = ['runner', 'dependencies', 'empty_lanes', 'selection', 'warn', 'strays', 'diff_guard', 'local', 'guards', 'serial_patterns', 'price_file', 'sealed', 'stall_timeout_s', 'timeout_s', 'step_timeout_s', 'remote_gate', 'allowlist', 'run_profiles', 'remote_gate_runs', 'ship_lanes_from', 'local_skip'];
const DIFF_GUARD_KEYS = ['allow', 'guardrail_globs', 'guardrail_mode'] as const;
const LANE_ID = /^[A-Za-z0-9_.-]+\.ya?ml\/[A-Za-z0-9_-]+$/;
const MAX_GUARDS = 32;
const GUARD_KEYS = ['id', 'when', 'command', 'fix', 'timeout_s'];
/** Shape entries (regexes and path globs): the bypass surface, kept scarce. Pin entries do not count. */
export const MAX_ALLOWLIST = 64;
export const MAX_PATTERN = 256;
export const MAX_PATTERNS_PER_ENTRY = 8;
/** Total regex text across every entry: today's ceiling (64 entries × 256 characters), so `patterns` adds no surface. */
export const MAX_PATTERN_TEXT = MAX_ALLOWLIST * MAX_PATTERN;
/** Files pinned across every pin entry. */
export const MAX_PINNED_FILES = 1024;
const MAX_PIN_FINDINGS = 32;
const MAX_SOURCE = 512;
const ALLOWLIST_KEYS = ['finding', 'paths', 'pattern', 'patterns', 'reason'];
const PIN_KEYS = ['findings', 'files', 'source', 'reason'];
const SHA256_HEX = /^[0-9a-f]{64}$/;
const FINDING_ID = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/;

function globError(g: string): string | null {
  const why = containedRelative(g);
  if (why) return why;
  try { globToRegExp(g); } catch (e: any) { return e.message; }
  return null;
}
function commandError(c: unknown): string | null {
  if (typeof c !== 'string' || !c.trim()) return 'must be a non-empty string';
  if (c.length > MAX_COMMAND || /[\0\r\n]/.test(c)) return `must be one line under ${MAX_COMMAND} characters`;
  return null;
}

function guardErrors(raw: unknown, errors: ConfigError[]): void {
  const bad = (p: string, message: string) => errors.push({ code: 'PREGATE_CONFIG_INVALID', path: p, message });
  if (!Array.isArray(raw)) { bad('guards', 'must be an array of { id, when, command, fix?, timeout_s? }'); return; }
  if (raw.length > MAX_GUARDS) bad('guards', `more than ${MAX_GUARDS} guards`);
  const seen = new Set<string>();
  raw.forEach((g, i) => {
    const at = `guards[${i}]`;
    if (!g || typeof g !== 'object' || Array.isArray(g)) { bad(at, 'must be an object { id, when, command, fix?, timeout_s? }'); return; }
    const o = g as Record<string, unknown>;
    for (const k of Object.keys(o)) if (!GUARD_KEYS.includes(k)) bad(`${at}.${k}`, `unknown key; valid keys: ${GUARD_KEYS.join(', ')}`);
    if (typeof o.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(o.id)) bad(`${at}.id`, 'must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}');
    else if (seen.has(o.id)) bad(`${at}.id`, `duplicate guard id ${o.id}`);
    else seen.add(o.id);
    if (!Array.isArray(o.when) || o.when.length === 0 || o.when.some(w => typeof w !== 'string')) bad(`${at}.when`, 'must be a non-empty array of globs');
    else (o.when as string[]).forEach((w, j) => { const why = globError(w); if (why) bad(`${at}.when[${j}]`, `${JSON.stringify(w)} ${why}`); });
    const cmd = commandError(o.command);
    if (cmd) bad(`${at}.command`, cmd);
    if ('fix' in o && commandError(o.fix)) bad(`${at}.fix`, commandError(o.fix)!);
    if ('timeout_s' in o && (!Number.isInteger(o.timeout_s) || (o.timeout_s as number) < 1 || (o.timeout_s as number) > 3600)) bad(`${at}.timeout_s`, 'must be an integer number of seconds from 1 to 3600');
  });
}

/** Why \`id\` cannot be named by an allowlist entry, or null: a gstack-redact id or an allowlistable category, never env.value, the secret wildcard or engine.*. */
function findingIdError(id: unknown): string | null {
  if (typeof id !== 'string' || !FINDING_ID.test(id)) return 'must be a gstack-redact finding id (env.kv, google.api_key, pii.phone.e164, …) or one of the categories pii, internal, hygiene, legal';
  if (!nonAllowlistable(id)) return null;
  return `${id} cannot be allowlisted (${id === 'env.value' ? 'the real value of a credential-named environment variable is never benign' : id === 'secret' ? 'name the secret finding by its id, never the whole category' : 'an engine.* finding is the scanner refusing its input, not a finding in it'})`;
}

/**
 * Why a pattern can backtrack heavily, or null: a backreference, an unbounded quantifier on a group that already holds
 * one, or two unbounded quantifiers side by side (`\w*\w*`). A heuristic for gstack-pregate validate's warning, never a
 * refusal: live policies carry such patterns (harness-evals' env.kv shapes), the check bounds the text it tests
 * (PATTERN_WINDOW) and the patterns come only from the reviewed base copy.
 */
export function patternRisk(src: string): string | null {
  if (/\\[1-9]|\\k</.test(src)) return 'uses a backreference';
  const groups: boolean[] = [false];
  let prevUnbounded = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    let closedUnbounded = false;
    if (c === '\\') i++;
    else if (c === '[') { i++; if (src[i] === '^') i++; if (src[i] === ']') i++; while (i < src.length && src[i] !== ']') { if (src[i] === '\\') i++; i++; } }
    else if (c === '(') { groups.push(false); prevUnbounded = false; const m = /^\(\?(?:[:=!]|<[=!]|<[^>]*>)?/.exec(src.slice(i)); if (m) i += m[0].length - 1; continue; }
    else if (c === ')') { closedUnbounded = groups.pop() ?? false; if (!groups.length) groups.push(false); }
    else if (c === '|') { prevUnbounded = false; continue; }
    const unbounded = /^(?:[*+]|\{\d+,\})/.exec(src.slice(i + 1));
    if (unbounded) {
      if (closedUnbounded) return 'nests an unbounded quantifier inside another';
      if (prevUnbounded) return 'puts two unbounded quantifiers side by side';
      groups[groups.length - 1] = true;
      prevUnbounded = true;
      i += unbounded[0].length;
      if (src[i + 1] === '?') i++;
      continue;
    }
    if (closedUnbounded) groups[groups.length - 1] = true;
    prevUnbounded = false;
    const bounded = /^(?:\?|\{\d+(?:,\d+)?\})/.exec(src.slice(i + 1));
    if (bounded) { i += bounded[0].length; if (src[i + 1] === '?') i++; }
  }
  return null;
}

/** Why a pin's file key is not an exact repo-relative path, or null. */
export function pinPathError(p: string): string | null {
  const why = containedRelative(p);
  if (why) return why;
  if (/[\x00-\x1f\x7f]/.test(p)) return 'contains a control character';
  if (p.includes('\\')) return 'must use / separators';
  if (p.includes('\uFFFD')) return 'holds U+FFFD, the character an invalid UTF-8 byte in a git path decodes to, so two different files could share it; rename the file';
  if (p.startsWith('/') || p.startsWith('./') || p.includes('//') || p.endsWith('/') || p.split('/').includes('.')) return 'must be an exact repo-relative file path (no leading ./ or /, no empty or . segment, no trailing /)';
  return null;
}

function pinEntryErrors(o: Record<string, unknown>, at: string, bad: (p: string, message: string) => void, pinned: Map<string, number>, index: number): void {
  for (const k of Object.keys(o)) if (!PIN_KEYS.includes(k)) bad(`${at}.${k}`, ALLOWLIST_KEYS.includes(k) ? `${k} belongs to a pattern entry; a pin entry is { ${PIN_KEYS.join(', ')} } and cannot mix the two shapes` : `unknown key; valid keys: ${PIN_KEYS.join(', ')}`);
  if (!Array.isArray(o.findings) || o.findings.length === 0 || o.findings.length > MAX_PIN_FINDINGS) bad(`${at}.findings`, `must be a non-empty array of at most ${MAX_PIN_FINDINGS} finding ids or categories`);
  else {
    (o.findings as unknown[]).forEach((id, j) => { const why = findingIdError(id); if (why) bad(`${at}.findings[${j}]`, why); });
    if (new Set(o.findings).size !== o.findings.length) bad(`${at}.findings`, 'lists a finding twice');
  }
  if (!o.files || typeof o.files !== 'object' || Array.isArray(o.files) || Object.keys(o.files).length === 0) bad(`${at}.files`, 'must be a non-empty object mapping each exact repo-relative file path to the SHA-256 of its bytes');
  else for (const [p, digest] of Object.entries(o.files as Record<string, unknown>)) {
    const why = pinPathError(p);
    if (why) bad(`${at}.files${JSON.stringify([p])}`, `${JSON.stringify(p)} ${why}`);
    if (typeof digest !== 'string' || !SHA256_HEX.test(digest)) bad(`${at}.files${JSON.stringify([p])}`, 'must be the file\'s SHA-256 as 64 lowercase hex characters (gstack-pregate pin prints it)');
    const other = pinned.get(p);
    if (other !== undefined) bad(`${at}.files${JSON.stringify([p])}`, `${JSON.stringify(p)} is already pinned by allowlist[${other}]; a file is pinned in one entry only`);
    else pinned.set(p, index);
  }
  if (typeof o.source !== 'string' || !o.source.trim() || o.source.length > MAX_SOURCE || /[\0\r\n]/.test(o.source)) bad(`${at}.source`, `must say on one line, under ${MAX_SOURCE} characters, where the pinned bytes come from (upstream repository@commit and the command that built them)`);
}

function patternEntryErrors(o: Record<string, unknown>, at: string, bad: (p: string, message: string) => void): number {
  const why = findingIdError(o.finding);
  if (why) bad(`${at}.finding`, why);
  if (!('paths' in o) && !('pattern' in o) && !('patterns' in o)) bad(at, 'needs paths, pattern (or patterns) or both: an entry with no scope would allowlist every finding of that kind');
  if ('paths' in o) {
    if (!Array.isArray(o.paths) || o.paths.length === 0 || o.paths.some(p => typeof p !== 'string')) bad(`${at}.paths`, 'must be a non-empty array of globs');
    else (o.paths as string[]).forEach((g, j) => { const why = globError(g); if (why) bad(`${at}.paths[${j}]`, `${JSON.stringify(g)} ${why}`); });
  }
  if ('pattern' in o && 'patterns' in o) bad(at, 'has both pattern and patterns; use patterns alone');
  const list = 'patterns' in o ? o.patterns : 'pattern' in o ? [o.pattern] : [];
  const where = 'patterns' in o ? `${at}.patterns` : `${at}.pattern`;
  if ('patterns' in o && (!Array.isArray(list) || list.length === 0 || list.length > MAX_PATTERNS_PER_ENTRY)) { bad(where, `must be a non-empty array of at most ${MAX_PATTERNS_PER_ENTRY} regular expressions`); return 0; }
  let text = 0;
  (list as unknown[]).forEach((p, j) => {
    const here = 'patterns' in o ? `${where}[${j}]` : where;
    if (typeof p !== 'string' || !p.trim() || p.length > MAX_PATTERN) { bad(here, `must be a regular expression under ${MAX_PATTERN} characters, matched at the finding's position in the added line`); return; }
    text += p.length;
    try { new RegExp(p); } catch (err: any) { bad(here, `not a valid regular expression: ${err.message}`); }
  });
  return text;
}

function allowlistErrors(raw: unknown, errors: ConfigError[]): void {
  const bad = (p: string, message: string) => errors.push({ code: 'PREGATE_CONFIG_INVALID', path: p, message });
  if (!Array.isArray(raw)) { bad('allowlist', 'must be an array of { finding, paths?, pattern? | patterns?, reason } or { findings, files, source, reason }'); return; }
  const pinned = new Map<string, number>();
  let shapes = 0;
  let text = 0;
  raw.forEach((e, i) => {
    const at = `allowlist[${i}]`;
    if (!e || typeof e !== 'object' || Array.isArray(e)) { bad(at, 'must be an object { finding, paths?, pattern? | patterns?, reason } or { findings, files, source, reason }'); return; }
    const o = e as Record<string, unknown>;
    const unknown = Object.keys(o).filter(k => !ALLOWLIST_KEYS.includes(k) && !PIN_KEYS.includes(k));
    // An entry with a key this gstack does not know is reported by that key alone, so a newer gstack's shape reads as an upgrade (newerGstackErrors), not as a broken policy.
    if (unknown.length) { for (const k of unknown) bad(`${at}.${k}`, `unknown key; valid keys: ${ALLOWLIST_KEYS.join(', ')} (a pin entry: ${PIN_KEYS.join(', ')})`); return; }
    if ('files' in o) pinEntryErrors(o, at, bad, pinned, i);
    else {
      for (const k of Object.keys(o)) if (!ALLOWLIST_KEYS.includes(k)) bad(`${at}.${k}`, `${k} belongs to a pin entry, which needs files; a pattern entry is { ${ALLOWLIST_KEYS.join(', ')} }`);
      shapes++;
      text += patternEntryErrors(o, at, bad);
    }
    if (typeof o.reason !== 'string' || !o.reason.trim()) bad(`${at}.reason`, 'must say why the finding is benign (the record repeats it)');
  });
  if (shapes > MAX_ALLOWLIST) bad('allowlist', `more than ${MAX_ALLOWLIST} entries with paths or patterns (pin entries do not count)`);
  if (text > MAX_PATTERN_TEXT) bad('allowlist', `its patterns hold ${text} characters in all, over ${MAX_PATTERN_TEXT}`);
  if (pinned.size > MAX_PINNED_FILES) bad('allowlist', `pins ${pinned.size} files, over ${MAX_PINNED_FILES}`);
}

export function validateConfig(raw: unknown, knownChecks: readonly string[] = []): ConfigError[] {
  const errors: ConfigError[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [{ code: 'PREGATE_CONFIG_INVALID', path: '', message: 'config must be a JSON object' }];
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) if (key !== '$schema' && !KEYS.includes(key)) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: key, message: `unknown key; valid keys: ${KEYS.join(', ')}` });
  if ('runner' in obj && obj.runner !== null) {
    const why = commandError(obj.runner);
    if (why) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: 'runner', message: why });
    else if (!(obj.runner as string).includes('{files}')) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: 'runner', message: 'must contain the {files} placeholder' });
  }
  if ('price_file' in obj && obj.price_file !== null) {
    const why = typeof obj.price_file === 'string' ? containedRelative(obj.price_file) : 'must be a repo-relative path or null';
    if (why) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: 'price_file', message: why });
  }
  if ('stall_timeout_s' in obj && obj.stall_timeout_s !== null && (!Number.isInteger(obj.stall_timeout_s) || (obj.stall_timeout_s as number) < 0 || (obj.stall_timeout_s as number) > 86_400)) {
    errors.push({ code: 'PREGATE_CONFIG_INVALID', path: 'stall_timeout_s', message: 'must be an integer number of seconds from 0 (disabled) to 86400, or null' });
  }
  if ('timeout_s' in obj && obj.timeout_s !== null && (!Number.isInteger(obj.timeout_s) || (obj.timeout_s as number) < 1 || (obj.timeout_s as number) > 3600)) {
    errors.push({ code: 'PREGATE_CONFIG_INVALID', path: 'timeout_s', message: 'must be an integer number of seconds from 1 to 3600 (the whole pregate\'s budget is step_timeout_s), or null' });
  }
  if ('step_timeout_s' in obj && obj.step_timeout_s !== null && (!Number.isInteger(obj.step_timeout_s) || (obj.step_timeout_s as number) < 1 || (obj.step_timeout_s as number) > 86_400)) {
    errors.push({ code: 'PREGATE_CONFIG_INVALID', path: 'step_timeout_s', message: 'must be an integer number of seconds from 1 to 86400, or null' });
  }
  if ('remote_gate' in obj && obj.remote_gate !== null) {
    const why = commandError(obj.remote_gate);
    if (why) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: 'remote_gate', message: why });
  }
  for (const e of runProfileErrors(obj.run_profiles, obj.remote_gate_runs)) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: e.path, message: e.message });
  const profileNames = obj.run_profiles && typeof obj.run_profiles === 'object' ? Object.keys(obj.run_profiles) : [];
  for (const e of shipLanesErrors(obj.ship_lanes_from, profileNames)) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: e.path, message: e.message });
  if ('guards' in obj) guardErrors(obj.guards, errors);
  if ('allowlist' in obj) allowlistErrors(obj.allowlist, errors);
  if ('sealed' in obj) for (const e of sealedErrors(obj.sealed)) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: e.path, message: e.message });
  if ('serial_patterns' in obj) {
    const list = obj.serial_patterns;
    if (!Array.isArray(list) || list.some(g => typeof g !== 'string')) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: 'serial_patterns', message: 'must be an array of globs' });
    else (list as string[]).forEach((g, i) => { const why = globError(g); if (why) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: `serial_patterns[${i}]`, message: `${JSON.stringify(g)} ${why}` }); });
  }
  if ('empty_lanes' in obj) {
    const list = obj.empty_lanes;
    if (!Array.isArray(list) || list.some(g => typeof g !== 'string')) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: 'empty_lanes', message: 'must be an array of globs (extra docs/no-tests paths; source files and test trees never qualify)' });
    else (list as string[]).forEach((g, i) => { const why = globError(g); if (why) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: `empty_lanes[${i}]`, message: `${JSON.stringify(g)} ${why}` }); });
  }
  if ('local_skip' in obj) {
    const list = obj.local_skip;
    if (!Array.isArray(list) || list.some(g => typeof g !== 'string')) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: 'local_skip', message: 'must be an array of folder globs whose Playwright specs the local lane leaves out' });
    else if (list.length > MAX_LIST) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: 'local_skip', message: `more than ${MAX_LIST} entries` });
    else (list as string[]).forEach((g, i) => {
      const why = globError(g) ?? (!g.endsWith('/**') || !g.split('/').some(s => s && !/[*?[\]{}]/.test(s)) ? 'must be a folder glob ending in /** that names at least one literal folder, as in apps/web/e2e/**' : list.indexOf(g) < i ? 'is listed twice' : null);
      if (why) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: `local_skip[${i}]`, message: `${JSON.stringify(g)} ${why}` });
    });
  }
  if ('dependencies' in obj) {
    const deps = obj.dependencies;
    if (!deps || typeof deps !== 'object' || Array.isArray(deps)) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: 'dependencies', message: 'must be an object of glob → test file list' });
    else {
      const entries = Object.entries(deps as Record<string, unknown>);
      if (entries.length > MAX_LIST) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: 'dependencies', message: `more than ${MAX_LIST} entries` });
      for (const [glob, tests] of entries) {
        const why = globError(glob);
        if (why) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: `dependencies[${JSON.stringify(glob)}]`, message: `${JSON.stringify(glob)} ${why}` });
        if (!Array.isArray(tests) || tests.some(t => typeof t !== 'string')) { errors.push({ code: 'PREGATE_CONFIG_INVALID', path: `dependencies[${JSON.stringify(glob)}]`, message: 'must be an array of test file paths ([] declares no lane needed)' }); continue; }
        (tests as string[]).forEach((t, i) => { const w = containedRelative(t); if (w) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: `dependencies[${JSON.stringify(glob)}][${i}]`, message: `${JSON.stringify(t)} ${w}` }); });
      }
    }
  }
  if ('selection' in obj) {
    const sel = obj.selection;
    if (!sel || typeof sel !== 'object' || Array.isArray(sel)) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: 'selection', message: 'must be an object of <workflow.yml>/<job> → command' });
    else for (const [lane, command] of Object.entries(sel as Record<string, unknown>)) {
      if (!LANE_ID.test(lane)) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: `selection[${JSON.stringify(lane)}]`, message: 'key must be <workflow file>/<job id>' });
      const why = commandError(command);
      if (why) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: `selection[${JSON.stringify(lane)}]`, message: why });
    }
  }
  if ('warn' in obj) {
    if (!Array.isArray(obj.warn) || obj.warn.some(w => typeof w !== 'string')) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: 'warn', message: 'must be an array of check ids' });
    else for (const w of obj.warn as string[]) {
      if ((NON_DOWNGRADABLE as readonly string[]).includes(w)) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: 'warn', message: `${w} cannot be downgraded to warn` });
      else if (knownChecks.length && !knownChecks.includes(w)) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: 'warn', message: `unknown check ${w}; known: ${knownChecks.join(', ')}` });
    }
  }
  if ('strays' in obj) {
    const s = obj.strays as Record<string, unknown> | null;
    if (!s || typeof s !== 'object' || Array.isArray(s)) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: 'strays', message: 'must be { allow: [globs] }' });
    else {
      for (const k of Object.keys(s)) if (k !== 'allow') errors.push({ code: 'PREGATE_CONFIG_INVALID', path: `strays.${k}`, message: 'unknown key' });
      if ('allow' in s) {
        if (!Array.isArray(s.allow) || s.allow.some(a => typeof a !== 'string')) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: 'strays.allow', message: 'must be an array of globs' });
        else (s.allow as string[]).forEach((g, i) => { const why = globError(g); if (why) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: `strays.allow[${i}]`, message: `${JSON.stringify(g)} ${why}` }); });
      }
    }
  }
  if ('diff_guard' in obj) diffGuardErrors(obj.diff_guard, errors);
  if ('local' in obj) {
    if (!Array.isArray(obj.local) || obj.local.some(l => typeof l !== 'string')) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: 'local', message: 'must be an array of <workflow file>/<job id>' });
    else (obj.local as string[]).forEach((l, i) => { if (!LANE_ID.test(l)) errors.push({ code: 'PREGATE_CONFIG_INVALID', path: `local[${i}]`, message: `${JSON.stringify(l)} must be <workflow file>/<job id>` }); });
  }
  return errors;
}

function diffGuardErrors(raw: unknown, errors: ConfigError[]): void {
  const bad = (p: string, message: string) => errors.push({ code: 'PREGATE_CONFIG_INVALID', path: p, message });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { bad('diff_guard', 'must be { allow?: [globs], guardrail_globs?: [globs], guardrail_mode?: "warn" | "fail" }'); return; }
  const d = raw as Record<string, unknown>;
  for (const k of Object.keys(d)) if (!(DIFF_GUARD_KEYS as readonly string[]).includes(k)) bad(`diff_guard.${k}`, `unknown key; valid keys: ${DIFF_GUARD_KEYS.join(', ')}`);
  for (const key of ['allow', 'guardrail_globs'] as const) {
    if (!(key in d)) continue;
    const list = d[key];
    if (!Array.isArray(list) || list.some(g => typeof g !== 'string')) { bad(`diff_guard.${key}`, 'must be an array of globs'); continue; }
    if (list.length > MAX_LIST) bad(`diff_guard.${key}`, `more than ${MAX_LIST} entries`);
    (list as string[]).forEach((g, i) => { const why = globError(g); if (why) bad(`diff_guard.${key}[${i}]`, `${JSON.stringify(g)} ${why}`); });
  }
  if ('guardrail_mode' in d && d.guardrail_mode !== 'warn' && d.guardrail_mode !== 'fail') {
    bad('diff_guard.guardrail_mode', 'must be "warn" or "fail"');
  }
}

/** The keys that declare lanes: with either present, a touched file with no lane is PREGATE_NO_LANE. */
export const LANE_KEYS = ['dependencies', 'empty_lanes', 'selection', 'local'] as const;

export function parseConfig(text: string, knownChecks: readonly string[] = []): { config: PregateConfig; errors: ConfigError[]; declaresLanes: boolean } {
  let raw: unknown;
  try { raw = JSON.parse(text); }
  catch (e: any) { return { config: DEFAULT_CONFIG, errors: [{ code: 'PREGATE_CONFIG_INVALID', path: PREGATE_CONFIG_PATH, message: `not valid JSON: ${e.message}` }], declaresLanes: false }; }
  const errors = validateConfig(raw, knownChecks);
  if (errors.length) return { config: DEFAULT_CONFIG, errors, declaresLanes: false };
  const o = raw as Partial<PregateConfig>;
  return { declaresLanes: LANE_KEYS.some(k => k in o), config: { $schema: o.$schema, runner: o.runner ?? null, dependencies: o.dependencies ?? {}, empty_lanes: o.empty_lanes ?? [], selection: o.selection ?? {}, warn: o.warn ?? [], strays: { allow: o.strays?.allow ?? [] }, diff_guard: { allow: o.diff_guard?.allow ?? [], guardrail_globs: o.diff_guard?.guardrail_globs ?? [], guardrail_mode: o.diff_guard?.guardrail_mode ?? 'warn' }, local: o.local ?? [], guards: o.guards ?? [], serial_patterns: o.serial_patterns ?? DEFAULT_SERIAL_PATTERNS, price_file: o.price_file ?? null, stall_timeout_s: o.stall_timeout_s ?? null, timeout_s: o.timeout_s ?? null, step_timeout_s: o.step_timeout_s ?? null, remote_gate: o.remote_gate ?? null, allowlist: o.allowlist ?? [], run_profiles: o.run_profiles ?? {}, remote_gate_runs: o.remote_gate_runs ?? null, ship_lanes_from: o.ship_lanes_from ?? {}, local_skip: o.local_skip ?? [] }, errors: [] };
}

export type ConfigLoad = { config: PregateConfig; errors: ConfigError[]; present: boolean; label: string; kind: 'base' | 'head' | 'user' | 'none'; /** sha256 of the user file's bytes (kind 'user' only). */ digest?: string; /** The policy has a LANE_KEYS key; absent under kind 'none'. */ declaresLanes?: boolean } | { unavailable: true; base: string; detail: string };

function git(cwd: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 30_000 });
  // r.error covers ENOBUFS, where stdout is cut at the buffer limit even with status 0.
  return { ok: r.status === 0 && !r.error, out: (r.stdout ?? '').trim() };
}

/**
 * GST-1190: an unknown key in a policy whose project floor (min_gstack_version in the same tree's ship-policy.json) is
 * above this gstack belongs to a newer gstack. It still refuses, but as an upgrade, not as a typo.
 */
function newerGstackErrors(parsed: { config: PregateConfig; errors: ConfigError[]; declaresLanes: boolean }, policyText: string | null): typeof parsed {
  const unknown = (e: ConfigError) => e.message.startsWith('unknown key');
  if (!policyText || !parsed.errors.some(unknown)) return parsed;
  let min: unknown;
  try { min = (JSON.parse(policyText) as Record<string, unknown> | null)?.min_gstack_version; } catch { return parsed; }
  const running = runningGstackVersion();
  const want = typeof min === 'string' ? parseVersion(min) : null;
  const have = parseVersion(running);
  if (!want || !have || cmpVersion(want, have) <= 0) return parsed;
  return { ...parsed, errors: parsed.errors.map(e => unknown(e) ? { ...e, code: 'PREGATE_GSTACK_TOO_OLD' as const, message: `needs gstack >= ${min as string}; upgrade (this gstack is ${running} and does not know this key)` } : e) };
}

export function loadConfigFromBase(repoRoot: string, base: string, knownChecks: readonly string[] = []): ConfigLoad {
  const ref = `origin/${base.replace(/^origin\//, '')}`;
  const sha = git(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (!sha.ok || !sha.out) return { unavailable: true, base: base.replace(/^origin\//, ''), detail: `${ref} is not a resolvable commit` };
  const show = git(repoRoot, ['show', `${sha.out}:${PREGATE_CONFIG_PATH}`]);
  if (!show.ok) {
    // Absent only when the tree says so: a timeout, an oversized blob or a missing/corrupt object must refuse, not hand the run to the user file.
    const entry = git(repoRoot, ['ls-tree', '--name-only', sha.out, '--', PREGATE_CONFIG_PATH]);
    if (!entry.ok || entry.out) return { unavailable: true, base: base.replace(/^origin\//, ''), detail: `${ref}:${PREGATE_CONFIG_PATH} could not be read and git cannot confirm it is absent` };
    return { config: DEFAULT_CONFIG, errors: [], present: false, label: `${ref}@${sha.out.slice(0, 12)} (no ${PREGATE_CONFIG_PATH})`, kind: 'none' };
  }
  const policy = git(repoRoot, ['show', `${sha.out}:${SHIP_POLICY_PATH}`]);
  return { ...newerGstackErrors(parseConfig(show.out, knownChecks), policy.ok ? policy.out : null), present: true, label: `${ref}@${sha.out.slice(0, 12)}:${PREGATE_CONFIG_PATH}`, kind: 'base' };
}

export function loadConfigFromHead(repoRoot: string, knownChecks: readonly string[] = []): ConfigLoad {
  const file = path.join(repoRoot, PREGATE_CONFIG_PATH);
  if (!fs.existsSync(file)) return { config: DEFAULT_CONFIG, errors: [], present: false, label: `head (no ${PREGATE_CONFIG_PATH})`, kind: 'none' };
  const policy = path.join(repoRoot, SHIP_POLICY_PATH);
  return { ...newerGstackErrors(parseConfig(fs.readFileSync(file, 'utf8'), knownChecks), fs.existsSync(policy) ? fs.readFileSync(policy, 'utf8') : null), present: true, label: `head (unreviewed) ${PREGATE_CONFIG_PATH}`, kind: 'head' };
}

/** A symlink to nothing on the way to `file` (a dotfiles link not yet cloned): a policy the user meant to have, not an absent one. */
function danglingLink(file: string): boolean {
  for (let p = file; path.dirname(p) !== p; p = path.dirname(p)) {
    try { if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink() && !fs.existsSync(p)) return true; } catch { return true; }
  }
  return false;
}

/** Nothing at `file` and no dangling link on the way to it: the only state that means "no user policy", for the loader and verify alike. */
export function userPolicyAbsent(file: string): boolean {
  try { fs.statSync(file); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' && !danglingLink(file); }
}

/** The user-owned copy for a repo that keeps `.gstack/` out of git; the caller consults it only when the base has none. */
export function loadConfigFromUser(file: string, knownChecks: readonly string[] = []): ConfigLoad | null {
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT' && userPolicyAbsent(file)) return null;
    // An unreadable policy must refuse, never fall back to defaults (its guards would silently vanish).
    return { ...parseConfig('{}', knownChecks), errors: [{ code: 'PREGATE_CONFIG_INVALID', path: file, message: `cannot read the user-owned policy: ${(e as Error).message}` }], present: true, label: `user ${file}`, kind: 'user' };
  }
  const load = parseConfig(text, knownChecks);
  // `sealed` (the pre-push guard), `price_file` (gstack-eval-plan) and the run profiles (`clear --run`) read only the git copies, so a non-null value in the user file would look active and do nothing.
  let raw: unknown = null;
  try { raw = JSON.parse(text); } catch { /* parseConfig reported it */ }
  const ignored = raw && typeof raw === 'object' && !Array.isArray(raw) ? ['sealed', 'price_file', 'run_profiles', 'remote_gate_runs', 'ship_lanes_from'].filter(k => { const v = (raw as Record<string, unknown>)[k]; return v != null && !(k === 'run_profiles' && typeof v === 'object' && Object.keys(v).length === 0); }) : [];
  // parseConfig names the repo copy for a JSON error; this file is not it.
  const errors = [...load.errors.map(e => e.path === PREGATE_CONFIG_PATH ? { ...e, path: file } : e), ...ignored.map(k => ({ code: 'PREGATE_CONFIG_INVALID' as const, path: k, message: `the user-owned policy covers gstack-pregate run only; ${k} is read from ${PREGATE_CONFIG_PATH} on the base branch` }))];
  return { ...load, errors, present: true, label: `user ${file}`, kind: 'user', digest: createHash('sha256').update(text).digest('hex') };
}

export function isConfigUnavailable(load: ConfigLoad): load is { unavailable: true; base: string; detail: string } {
  return (load as any).unavailable === true;
}

export function explainConfig(): string {
  return [
    'runner: the test command with a {files} placeholder; null detects bun test / vitest / jest / pytest from the repo',
    'dependencies: glob → test files the import graph cannot see (subprocess targets, runtime reads, generated inputs); [] declares no lane needed',
    'empty_lanes: extra globs treated as docs/no-tests when nothing else maps them. Built-in, with or without this file: any Markdown file the import graph maps to no test (a quoted path, a join() of path segments, an import, or a dependencies entry), plus README/CHANGELOG/CONTRIBUTING/LICENSE/AGENTS/CLAUDE, root CITATION.cff (exact case), and licence text under any name; assets (images, fonts, media) and allowlisted tool config take their own empty lane. Source code and files under a test directory never qualify. A test that reads the file still selects that test',
    'selection: <workflow.yml>/<job> → the runner-owned command that lists that lane’s test files when its matrix is planner-computed',
    `warn: check ids downgraded to warn; never ${NON_DOWNGRADABLE.join(', ')}; lanes downgrades only a touched file with no lane, after the selected tests ran (a red lane stays fail)`,
    `lane requirements: a policy with any of ${LANE_KEYS.join(', ')} (even empty) makes a touched file with no lane PREGATE_NO_LANE; a policy with none of them (timeout_s only, say) keeps the no-policy warning (PREGATE_NO_POLICY) and starter`,
    'strays.allow: root files or new top-level directories that are intentional',
    'diff_guard: { allow?: [globs], guardrail_globs?: [globs], guardrail_mode?: "warn" | "fail" }: base-branch allowlist, extra guardrail globs beyond .gstack/**, AGENTS.md, CLAUDE.md, .github/workflows/**, CODEOWNERS and .github/CODEOWNERS, and whether unwaived guardrail edits warn (default) or fail without a Guardrail-Change-Reason commit trailer (docs/pregate.md#diff-guard)',
    'local_skip: folder globs ending in /** (apps/web/e2e/**) whose Playwright specs the local lane leaves out, for e2e trees that need servers CI starts; any other test under the glob still runs, the remote gate and test_backend still owe the specs, it does not declare lanes, and only a base-branch or user-owned policy counts',
    'local: <workflow.yml>/<job> lanes a local run satisfies (platform-agnostic toolchain, or CI off); their tests run here, not requires-remote',
    'guards: [{ id, when: [globs], command, fix?, timeout_s? }]: each guard whose globs match a touched file runs in its own process (--allow-repo-commands); a failure fails pregate with the guard id and fix; never downgradable',
    `serial_patterns: test-file globs the lanes check runs one process per file, apart from the unit files (default ${DEFAULT_SERIAL_PATTERNS.join(', ')})`,
    'sealed: { paths, transcripts, answer_markers, seed_patterns, local_paths, allow_paths, case_insensitive, label_keys, identifier_keys, visibility }: sealed or eval output the pre-push hook and `gstack-pregate sealed` refuse to publish to a public destination; allow_paths (base branch only) exempt publishable files from the path globs; label_keys turns on sealed.label_join, which refuses a published record that puts one of those fields next to an identifier (identifier_keys globs, or a hex value) (docs/pregate.md#sealed)',
    'price_file: repo-relative path of the GSTACK_EVAL_CALLS v1 call-plan file `gstack-eval-plan price-gate` prices a paid gate from; never executed (docs/eval-calls.md)',
    'stall_timeout_s: seconds without test output or CPU activity before the lanes check kills the runner\'s process group and records it incomplete (default 300; 0 disables; --stall-timeout overrides)',
    'timeout_s: seconds each runner process may take (the unit-file group, each serial file, each guard without its own timeout_s, and the remote gate\'s deadline) when --timeout is not passed; 1 to 3600, default 600',
    'step_timeout_s: seconds the guards gstack-ship-release push runs may take together when --step-timeout is not passed; 1 to 86400, default 3600; read from the base branch\'s copy only; at the limit the step prints PREGATE: time limit hit (docs/pregate.md#step-timeout)',
    'remote_gate: the repo\'s remote test gate command; under 8 cores the test tier becomes a requires-remote obligation naming it, and gstack-pregate --remote runs it (it must print PREGATE_REMOTE: tree=<tree> tests=<n> failed=<n>) (docs/pregate.md#remote-gate)',
    'run_profiles: name → { workflow, events, jobs, artifact, max_age_hours?, os? }; the GitHub Actions runs gstack-pregate clear --run verifies as evidence on the identical tree (docs/pregate.md#run-evidence)',
    'remote_gate_runs: { profiles, inventory, skipped? }; the run profiles that together clear the remote gate obligation, the command listing the gate\'s test files they must cover, and an optional command printing which selected files (PREGATE_FILES_FILE) the gate itself does not run, which then need no run (docs/pregate.md#run-evidence)',
    'ship_lanes_from: exact /ship lane command → { profiles, inventory } or { profiles, jobs }, with optional aliases (other exact commands for the same lane); a verified run of each profile at HEAD\'s clean tree whose tree.json covers the inventory, or whose newest attempt ran every named job to success, carries the lane instead of running it again (docs/pregate.md#ci-carry)',
    `allowlist: [{ finding, paths?, pattern? | patterns?, reason } | { findings, files, source, reason }]: benign findings the secrets check accepts and names as allowlisted. finding is a gstack-redact id (env.kv, google.api_key, pii.phone.e164, …) or a category (${ALLOWLISTABLE_CATEGORIES.join(', ')}); paths are globs; each pattern is a regex matched at the finding's position in the added line (patterns: up to ${MAX_PATTERNS_PER_ENTRY}, any one may match); one of paths or a pattern is required, reason always; at most ${MAX_ALLOWLIST} such entries and ${MAX_PATTERN_TEXT} pattern characters in all. A pin entry accepts the listed findings only in a file whose exact bytes hash to its SHA-256 (gstack-pregate pin prints the entry; at most ${MAX_PINNED_FILES} pinned files; source names where the bytes come from). Never ${NON_ALLOWLISTABLE.join(' or ')} or engine.* (docs/pregate.md#allowlist)`,
    'no .gstack/pregate.json on the base: <state root>/projects/<slug>/pregate.json is read instead (state root: GSTACK_STATE_ROOT, else GSTACK_HOME, else GSTACK_STATE_DIR, else a gstack plugin data dir, else ~/.gstack, per docs/state-root.md; run --explain prints the resolved path; outside the repo, so a PR cannot reach it; a path inside the checkout is ignored)',
  ].join('\n') + '\n';
}
