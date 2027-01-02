#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
/**
 * free-reads — records which files each longer free test reads, so a pull
 * request runs only the tests its change can affect (scripts/lib/free-reads.ts,
 * docs/TESTING_INTERNALS.md#free-reads).
 *
 *   bun run scripts/free-reads.ts trace --part <i>/<n> --out <traces.json>
 *       On a fresh Linux checkout with its packages installed and nothing generated yet: runs the setup steps and then
 *       this part's test files under strace. Files the newest record already holds and nothing reached are skipped.
 *   bun run scripts/free-reads.ts publish --traces <dir>
 *       Joins the parts with the newest record and pushes the result as refs/gstack/free-reads/<unix seconds>-<commit>.
 *   bun run scripts/free-reads.ts fetch --before <ISO time> --out <file>
 *       The newest record pushed a minute or more before that time, so every machine of one run gets the same one.
 *       Writes nothing when there is none, and every test then runs; fails when GitHub can't be read.
 *   bun run scripts/free-reads.ts verdict --run <run id> --passed <true|false>
 *       After a complete run on main: a red one pauses the selection, a green one ends the pause. Kept as refs beside the
 *       records (<unix seconds>-paused-<run id>, -resumed-<run id>), so a record pushed at the same time can't undo it.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  carryForward, checkedOutFiles, FREE_READS_FILE, FREE_READS_REF, packFreeReads, readFreeReads, testReads, TRACED_MS,
  type FileList, type FreeReads, type SetupStep, type TestReads,
} from './lib/free-reads';
import { straceArgs, StraceReads, type Touched } from './lib/strace-reads';
import { buildShardArgs, collectFreeTestFiles, FREE_TEST_TIMEOUT_MS, loadFreeTestDurations, packShardsByDuration, runFreeShard } from './test-free-shards';

const ROOT = fs.realpathSync(path.resolve(import.meta.dir, '..'));
/** The steps that make the ignored files a free-suite machine has, as `.github/workflows/free-tests.yml` runs them. */
export const SETUP_STEPS: Record<string, string[]> = {
  'gen:skill-docs': ['bun', 'run', 'gen:skill-docs', '--host', 'all'],
  'vendor:xterm': ['bun', 'run', 'vendor:xterm'],
  'build-node-server': ['bash', 'browse/scripts/build-node-server.sh'],
  'build:gates': ['bun', 'run', 'build:gates'],
};
const SIDE_BY_SIDE = 4;
/** Tracing makes a test two to four times as slow. */
const SLOWER = 4;
const FILE_LIMIT_MS = 20 * 60_000;
const KEEP_DAYS = 7;
const SETTLED_MS = 60_000;

export interface Traces { commit: string; steps: Record<string, SetupStep>; tests: Record<string, TestReads> }

function git(args: string[], cwd = ROOT, input?: string | Uint8Array): string {
  const ran = spawnSync('git', args, { cwd, encoding: 'utf8', input, maxBuffer: 1 << 28, timeout: 120_000 });
  if (ran.status !== 0) throw new Error(`git ${args[0]} failed: ${ran.stderr || ran.error?.message}`);
  return ran.stdout;
}

const ignoredFiles = () => new Set(git(['ls-files', '-z', '--others', '--ignored', '--exclude-standard']).split('\0').filter(file => file && !/(^|\/)node_modules\//.test(file)));
const traceCommand = (out: string, command: string[]) => {
  const sink = [process.execPath, '--no-env-file', '--config=/dev/null', import.meta.path, 'reduce', ROOT, out].map(part => `'${part}'`).join(' ');
  return { command: 'strace', args: [...straceArgs(`setsid ${sink}`), ...command] };
};
/** strace ends before the program that reads its lines has written what it found. */
async function touchedIn(file: string): Promise<Touched | null> {
  for (let waited = 0; waited < 60_000 && !fs.existsSync(file); waited += 100) await Bun.sleep(100);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as Touched : null;
}

async function traceSetup(dir: string, files: FileList): Promise<Record<string, SetupStep>> {
  const steps: Record<string, SetupStep> = {};
  let before = ignoredFiles();
  for (const [name, command] of Object.entries(SETUP_STEPS)) {
    const out = path.join(dir, `setup-${Object.keys(steps).length}.json`);
    const traced = traceCommand(out, command);
    const ran = spawnSync(traced.command, traced.args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'], timeout: FILE_LIMIT_MS });
    if (ran.status !== 0) throw new Error(`setup step ${name} failed while traced: ${ran.stderr.slice(-2_000)}`);
    const touched = await touchedIn(out);
    const after = ignoredFiles();
    const made = [...after].filter(file => !before.has(file)).sort();
    if (!touched || !made.length) throw new Error(`setup step ${name} ${touched ? 'made no file: start from a checkout where it has not run' : 'left no trace'}`);
    const { steps: needs = [], always, ...reads } = testReads(touched, files, steps, new Set([...before].filter(file => !Object.values(steps).some(step => step.made.includes(file)))), ROOT);
    if (always) throw new Error(`setup step ${name}: ${always}`);
    steps[name] = { ...reads, touch: reads.touch.filter(file => !after.has(file)), made, needs };
    before = after;
  }
  return steps;
}

async function trace(part: number, parts: number, out: string): Promise<void> {
  const commit = git(['rev-parse', 'HEAD']).trim();
  const files = checkedOutFiles(ROOT);
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-free-reads-'));
  const record = fetchRecord(new Date());
  const tests = collectFreeTestFiles();
  const durations = loadFreeTestDurations() ?? {};
  const known = record ? carryForward(record, commit, files, tests).tests : {};
  const missing = tests.filter(file => !Object.hasOwn(known, file) && (durations[file] ?? Infinity) >= TRACED_MS);
  const mine = packShardsByDuration(missing, parts, durations).shards[part - 1]!;
  console.log(`FREE_READS: ${Object.keys(known).length} files keep their record, ${missing.length} need a trace, ${mine.length} of them here`);
  const traces: Traces = { commit, steps: await traceSetup(dir, files), tests: {} };
  const setup = new Set(Object.values(traces.steps).flatMap(step => step.made));
  const ignored = new Set([...ignoredFiles()].filter(file => !setup.has(file)));
  const queue = [...mine].sort((a, b) => (durations[b] ?? Infinity) - (durations[a] ?? Infinity) || (a < b ? -1 : 1));
  const again: string[] = [];
  const next = async (retry: string[] | null): Promise<void> => {
    for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
      const said: string[] = [];
      const at = path.join(dir, `${file.replaceAll('/', '__')}.json`);
      const startedAt = Date.now();
      const outcome = await runFreeShard([file], 1, 1, {
        quiet: true, log: line => said.push(line), wallTimeoutMs: FILE_LIMIT_MS, rootDir: ROOT,
        commandFor: one => traceCommand(at, [process.execPath, ...buildShardArgs(one, { rootDir: ROOT }).map(arg => (arg === `--timeout=${FREE_TEST_TIMEOUT_MS}` ? `--timeout=${SLOWER * FREE_TEST_TIMEOUT_MS}` : arg))]),
      });
      const touched = outcome.status === 'timed-out' ? null : await touchedIn(at);
      const passed = outcome.status === 'passed' && touched !== null;
      traces.tests[file] = {
        ...testReads(touched ?? { touch: [], list: [] }, files, traces.steps, ignored, ROOT),
        ...(passed ? {} : { always: touched ? `it ${outcome.status === 'passed' ? 'left no trace' : 'failed while traced'}` : 'its trace did not finish' }),
      };
      fs.rmSync(at, { force: true });
      console.log(`${passed ? 'traced' : 'FAILED'} ${Math.round((Date.now() - startedAt) / 1000)} s ${file}${passed ? '' : `: ${traces.tests[file]!.always}\n${said.slice(-30).join('\n')}`}`);
      if (!passed) retry?.push(file);
    }
  };
  await Promise.all(Array.from({ length: SIDE_BY_SIDE }, () => next(again)));
  // A test with its own time limit may only have been too slow beside others.
  queue.push(...again);
  await next(null);
  fs.writeFileSync(out, JSON.stringify(traces));
  fs.rmSync(dir, { recursive: true, force: true });
}

const remote = () => git(['remote', 'get-url', 'origin']).trim();
interface KeptRef { ref: string; at: number; what: string; run?: string }

/** The records and pauses GitHub lists, newest first. */
export function keptRefs(listed: string): KeptRef[] {
  return listed.split('\n').flatMap(line => {
    const ref = line.split('\t')[1] ?? '';
    const named = ref.startsWith(`${FREE_READS_REF}/`) ? /^(\d+)-([0-9a-f]{12}|paused|resumed)(?:-(\d+))?$/.exec(ref.slice(FREE_READS_REF.length + 1)) : null;
    return named ? [{ ref, at: Number(named[1]) * 1000, what: named[2]!, ...(named[3] ? { run: named[3] } : {}) }] : [];
  }).sort((a, b) => b.at - a.at || (a.ref < b.ref ? 1 : -1));
}
const isRecord = (entry: KeptRef) => /^[0-9a-f]{12}$/.test(entry.what);
/** The run whose failure paused the selection, as of `before`. */
export function pausedBy(refs: readonly KeptRef[], before = Infinity): string | null {
  const last = refs.find(entry => !isRecord(entry) && entry.at <= before);
  return last?.what === 'paused' ? last.run ?? 'unknown' : null;
}
/** Old refs nobody needs: a run asks for the newest as of its push, which is at most days ago. */
export const outdated = (refs: readonly KeptRef[], now: number) => {
  const newest = [refs.find(isRecord), refs.find(entry => !isRecord(entry))];
  return refs.filter(entry => entry.at < now - KEEP_DAYS * 86_400_000 && !newest.includes(entry));
};

/** Three tries: a run whose machines can't all read the same record must not go on with different plans. */
function fetchRecord(before: Date): FreeReads | null {
  for (let attempt = 1; ; attempt += 1) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-free-reads-git-'));
    try {
      const refs = keptRefs(git(['ls-remote', remote(), `${FREE_READS_REF}/*`]));
      const chosen = refs.find(entry => isRecord(entry) && entry.at <= before.getTime());
      const paused = pausedBy(refs, before.getTime());
      if (!chosen) return null;
      git(['init', '-q', '--bare', dir]);
      git(['fetch', '-q', '--depth=1', remote(), chosen.ref], dir);
      const file = path.join(dir, FREE_READS_FILE);
      fs.writeFileSync(file, spawnSync('git', ['show', `FETCH_HEAD:${FREE_READS_FILE}`], { cwd: dir, maxBuffer: 1 << 28, timeout: 60_000 }).stdout);
      return { ...readFreeReads(file), ...(paused ? { paused: `a complete run on main failed: run ${paused}` } : {}) };
    } catch (error) {
      if (attempt === 3) throw error;
      Bun.sleepSync(attempt * 2_000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

function push(name: string, message: string, file?: Uint8Array): void {
  const entry = file ? `100644 blob ${git(['hash-object', '-w', '--stdin'], ROOT, file).trim()}\t${FREE_READS_FILE}\n` : '';
  const tree = git(['mktree'], ROOT, entry).trim();
  const commit = git(['-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com', 'commit-tree', tree, '-m', message]).trim();
  const now = Date.now();
  const old = outdated(keptRefs(git(['ls-remote', 'origin', `${FREE_READS_REF}/*`])), now);
  git(['push', '-q', 'origin', `${commit}:${FREE_READS_REF}/${Math.floor(now / 1000)}-${name}`, ...old.map(entry => `:${entry.ref}`)]);
}

/** The newest record moved to the traced commit, with the traces of every part in it. */
export function joinTraces(record: FreeReads | null, parts: Traces[], files: FileList, tests: readonly string[]): FreeReads {
  const commit = parts[0]?.commit;
  if (!commit || parts.some(part => part.commit !== commit)) throw new Error('the parts traced different commits');
  const moved = record ? carryForward(record, commit, files, tests) : { version: 1 as const, commit, files, steps: {}, tests: {} };
  return { ...moved, steps: parts[0]!.steps, tests: Object.assign({}, moved.tests, ...parts.map(part => part.tests)) };
}

function publish(dir: string): void {
  const parts = fs.readdirSync(dir).filter(name => name.endsWith('.json')).map(name => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as Traces);
  const record = joinTraces(fetchRecord(new Date()), parts, checkedOutFiles(ROOT, parts[0]?.commit), collectFreeTestFiles());
  push(record.commit.slice(0, 12), `What each free test reads at ${record.commit}`, packFreeReads(record));
  const always = Object.entries(record.tests).filter(([, reads]) => reads.always);
  const line = `FREE_READS: recorded ${Object.keys(record.tests).length} files at ${record.commit.slice(0, 12)}, ${parts.reduce((sum, part) => sum + Object.keys(part.tests).length, 0)} traced now, ${always.length} always run`;
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n\n${always.map(([file, reads]) => `- ${file}: ${reads.always}`).join('\n')}\n`);
}

function verdict(run: string, passed: boolean): void {
  if (!/^\d+$/.test(run)) throw new Error('--run must be a run id');
  const paused = pausedBy(keptRefs(git(['ls-remote', remote(), `${FREE_READS_REF}/*`])));
  if (passed === (paused === null)) { console.log(`FREE_READS: ${paused ? `stays paused since run ${paused}` : 'nothing to change'}`); return; }
  push(`${passed ? 'resumed' : 'paused'}-${run}`, `Run ${run} on main ${passed ? 'passed' : 'failed'}`);
  console.log(`FREE_READS: ${passed ? 'pull requests leave tests out again' : 'paused, every pull request runs every test until a complete run on main passes'} (run ${run})`);
}

async function reduce(root: string, out: string): Promise<void> {
  const reads = new StraceReads(root);
  const decoder = new TextDecoder();
  let rest = '';
  for await (const chunk of Bun.stdin.stream()) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n');
    rest = lines.pop()!;
    for (const line of lines) reads.line(line);
    for (const pid of reads.leftBehind()) try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  fs.writeFileSync(`${out}.tmp`, JSON.stringify(reads.finish()));
  fs.renameSync(`${out}.tmp`, out);
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  const need = (name: string): string => { const value = args[args.indexOf(name) + 1]; if (!args.includes(name) || !value) throw new Error(`${command}: ${name} <value> is required`); return value; };
  if (command === 'reduce') await reduce(args[0]!, args[1]!);
  else if (command === 'trace') {
    const [part, parts] = need('--part').split('/').map(Number);
    if (!(part! >= 1 && part! <= parts!)) throw new Error('--part must be <i>/<n>');
    await trace(part!, parts!, path.resolve(need('--out')));
  } else if (command === 'publish') publish(path.resolve(need('--traces')));
  else if (command === 'fetch') {
    const before = new Date(need('--before'));
    if (Number.isNaN(before.getTime())) throw new Error('--before must be a time');
    const record = fetchRecord(new Date(before.getTime() - SETTLED_MS));
    if (record) fs.writeFileSync(need('--out'), packFreeReads(record));
    console.error(`FREE_READS: ${record ? `the record of ${record.commit.slice(0, 12)}` : 'no record yet'}`);
  } else if (command === 'verdict') verdict(need('--run'), need('--passed') === 'true');
  else throw new Error('usage: free-reads.ts trace|publish|fetch|verdict (see the top of scripts/free-reads.ts)');
  process.exit(0);
}
