/**
 * Which free test files a change can't affect.
 *
 * `.github/workflows/free-reads.yml` runs the longer test files of a commit of
 * main under strace and keeps, for each one that passed, every path of the
 * checkout it touched and every folder it listed (scripts/lib/strace-reads.ts),
 * next to that commit's complete file list. A later checkout compares its own
 * file list with that one. A test file is left out only when it passed there
 * and nothing it touched or listed is different here.
 *
 * Everything else runs: a file without a record, one that reads git's history,
 * one that failed while traced, and the whole suite when a file changed that
 * decides how tests run at all (INSTALLED, SUITE).
 */
import { spawnSync } from '../../lib/spawn-sync';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Touched } from './strace-reads';

export const FREE_READS_REF = 'refs/gstack/free-reads';
export const FREE_READS_FILE = 'free-reads.json.gz';
/** Shorter files cost less to run than to trace: they always run. */
export const TRACED_MS = 500;

/** path -> "<mode> <blob>" */
export type FileList = Record<string, string>;
/** A setup step and the ignored files it makes, such as the generated skill files of every host. `needs` names the earlier steps whose files it read, and theirs. */
export interface SetupStep extends Touched { made: string[]; needs: string[] }
/** `steps` names the setup steps whose files the test read; `always` says why the record can't leave it out. */
export interface TestReads extends Touched { steps?: string[]; always?: string }
export interface FreeReads {
  version: 1;
  commit: string;
  files: FileList;
  steps: Record<string, SetupStep>;
  tests: Record<string, TestReads>;
  /** Set on reading, when a complete run on main failed: until one passes again, nothing is left out. */
  paused?: string;
}
export interface PassedBefore { commit: string; files: string[] }

/** Packages, or how Bun loads each file: a trace from before says nothing any more. */
const INSTALLED = /^(package\.json|bun\.lock|bunfig\.toml|tsconfig[^/]*\.json|test-setup\.ts)$/;
/** How the free suite itself is run. */
const SUITE = /^(\.github\/workflows\/free-(tests|reads)\.yml|scripts\/(ci-free-plan\.sh|free-reads\.ts|test-free-shards\.ts|lib\/(free|shard|strace)-[^/]*\.ts))$/;
/** Reads a trace: one it read before its change may say something else now. */
const TRACE_READER = 'scripts/lib/strace-reads.ts';
const LOADER_SETTINGS = /(^|\/)(package\.json|bunfig\.toml|tsconfig[^/]*\.json|jsconfig\.json)$/;
const MODULE = /\.([cm]?[jt]sx?|json)$/;
const MODULE_ENDINGS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'];

export interface FileChanges { everything: string | null; installed: boolean; paths: Set<string>; folders: Set<string>; listed: string[] }

const parent = (file: string) => (file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '');
export function foldersOf(files: Iterable<string>): Set<string> {
  const folders = new Set<string>(['']);
  for (const file of files) for (let folder = parent(file); !folders.has(folder); folder = parent(folder)) folders.add(folder);
  return folders;
}

/** What is different between two file lists, as paths a test can have touched and folders it can have listed. */
export function fileChanges(before: FileList, after: FileList): FileChanges {
  const paths = new Set<string>();
  const folders = new Set<string>();
  const listed: string[] = [];
  let everything: string | null = null;
  let installed = false;
  const [foldersBefore, foldersAfter] = [foldersOf(Object.keys(before)), foldersOf(Object.keys(after))];
  for (const file of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (before[file] === after[file]) continue;
    paths.add(file);
    const added = before[file] === undefined;
    const loads = INSTALLED.test(file) || (added && LOADER_SETTINGS.test(file));
    installed ||= loads;
    if (loads || SUITE.test(file)) everything ??= `${file} ${added ? 'is new' : 'changed'}`;
    if (!added && after[file] !== undefined) continue;
    listed.push(file);
    folders.add(parent(file));
    for (let folder = parent(file); foldersBefore.has(folder) !== foldersAfter.has(folder); folder = parent(folder)) {
      paths.add(folder);
      folders.add(parent(folder));
    }
    // A new module can take the place of the one an import found until now.
    if (added && MODULE.test(file)) {
      const stem = file.replace(MODULE, '');
      for (const ending of MODULE_ENDINGS) paths.add(stem + ending).add(`${stem}/index${ending}`);
      if (stem.endsWith('/index')) for (const ending of MODULE_ENDINGS) paths.add(stem.slice(0, -'/index'.length) + ending);
    }
  }
  return { everything, installed, paths, folders, listed };
}

const reached = (reads: Touched, changes: FileChanges): string | null => {
  const file = reads.touch.find(entry => changes.paths.has(entry));
  if (file !== undefined) return file;
  const folder = reads.list.find(entry => changes.folders.has(entry));
  if (folder !== undefined) return `the files in ${folder || 'the top folder'}`;
  const listed = reads.git ? changes.listed.find(entry => !(reads.except ?? []).some(left => entry === left || entry.startsWith(`${left}/`))) : undefined;
  return listed !== undefined ? `the list of files in git: ${listed}` : null;
};

/** Why this test file has to run again, or null when it can be left out. */
export function whyItRuns(file: string, record: FreeReads, changes: FileChanges): string | null {
  const reads = Object.hasOwn(record.tests, file) ? record.tests[file]! : undefined;
  if (!reads) return 'no record';
  if (reads.always) return reads.always;
  if (reads.git === 'history') return 'it reads git history';
  if (changes.paths.has(file)) return file;
  for (const step of reads.steps ?? []) {
    const why = record.steps[step] ? reached(record.steps[step]!, changes) : 'no record';
    if (why) return `${step}: ${why}`;
  }
  return reached(reads, changes);
}

/** The test files that passed on the record's commit and that nothing in this checkout can have changed, with the reason for each of the others. */
export function passedBefore(record: FreeReads, tests: readonly string[], files: FileList): { passed: PassedBefore; runs: Record<string, string> } {
  const changes = fileChanges(record.files, files);
  const everything = record.paused ?? changes.everything;
  const runs: Record<string, string> = {};
  for (const file of tests) {
    const why = everything ?? whyItRuns(file, record, changes);
    if (why) runs[file] = why;
  }
  return { passed: { commit: record.commit, files: tests.filter(file => !Object.hasOwn(runs, file)).sort() }, runs };
}

/** The record moved to a newer commit: every test and setup step nothing reached keeps its entry, the rest need a new trace. */
export function carryForward(record: FreeReads, commit: string, files: FileList, tests: readonly string[]): FreeReads {
  const changes = fileChanges(record.files, files);
  const fresh = changes.installed || changes.paths.has(TRACE_READER);
  const steps = fresh ? {} : Object.fromEntries(Object.entries(record.steps).filter(([, step]) => !reached(step, changes)));
  const kept = tests.filter(file => !fresh && Object.hasOwn(record.tests, file)
    && !changes.paths.has(file) && !reached(record.tests[file]!, changes) && (record.tests[file]!.steps ?? []).every(step => steps[step]));
  return { version: 1, commit, files, steps, tests: Object.fromEntries(kept.map(file => [file, record.tests[file]!])) };
}

/** One trace as a record entry. `ignored` lists the ignored files there were before any test ran. */
export function testReads(touched: Touched, files: FileList, setup: Readonly<Record<string, SetupStep>>, ignored: ReadonlySet<string>, root: string): TestReads {
  const links = Object.keys(files).filter(file => files[file]!.startsWith('120000 ')).map(link => [link, path.relative(root, fs.realpathSync(path.join(root, link)))] as const);
  const made = new Map(Object.entries(setup).flatMap(([name, step]) => step.made.map(file => [file, name] as const)));
  const touch = new Set<string>();
  const steps = new Set<string>();
  let unexplained: string | undefined;
  for (const file of touched.touch) {
    for (const [link, target] of links) if (file === link || file.startsWith(`${link}/`)) touch.add(target + file.slice(link.length));
    const step = made.get(file);
    if (step !== undefined) for (const name of [step, ...setup[step]!.needs]) steps.add(name);
    else if (ignored.has(file)) unexplained ??= file;
    else touch.add(file);
  }
  const list = [...new Set(touched.list.flatMap(folder => [folder, ...links.filter(([link]) => folder === link || folder.startsWith(`${link}/`)).map(([link, target]) => target + folder.slice(link.length))]))];
  return {
    touch: [...touch].sort(), list: list.sort(), ...(touched.git ? { git: touched.git } : {}), ...(touched.except ? { except: touched.except } : {}),
    ...(steps.size ? { steps: [...steps].sort() } : {}), ...(unexplained ? { always: `it reads ${unexplained}, which is not in git` } : {}),
  };
}

function git(root: string, args: string[], timeout = 30_000): string {
  const ran = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28, timeout });
  if (ran.status !== 0) throw new Error(`git ${args[0]} failed: ${ran.stderr || ran.error?.message}`);
  return ran.stdout;
}

/** The files of the commit this checkout stands on. */
export function checkedOutFiles(root: string, commit = 'HEAD'): FileList {
  const files: FileList = {};
  for (const entry of git(root, ['ls-tree', '-r', '-z', commit]).split('\0')) {
    const tab = entry.indexOf('\t');
    if (tab > 0) { const [mode, , blob] = entry.slice(0, tab).split(' '); files[entry.slice(tab + 1)] = `${mode} ${blob}`; }
  }
  return files;
}

/** Paths repeat across thousands of entries, so the file keeps each once and names it by its place. */
export function packFreeReads(record: FreeReads): Uint8Array {
  const places = new Map<string, number>();
  const place = (file: string) => places.get(file) ?? (places.set(file, places.size), places.size - 1);
  const pack = (reads: Record<string, Touched>) => Object.fromEntries(Object.entries(reads).map(([name, entry]) =>
    [name, { ...entry, touch: entry.touch.map(place), list: entry.list.map(place), ...('made' in entry ? { made: (entry as SetupStep).made.map(place) } : {}) }]));
  const body = { ...record, steps: pack(record.steps), tests: pack(record.tests) };
  return gzipSync(JSON.stringify({ ...body, paths: [...places.keys()] }));
}

export function unpackFreeReads(bytes: Uint8Array): FreeReads {
  const { paths, ...body } = JSON.parse(gunzipSync(bytes).toString('utf8')) as FreeReads & { paths: string[] };
  if (body.version !== 1 || !/^[0-9a-f]{40}$/.test(body.commit) || !Array.isArray(paths)) throw new Error('not a free-reads record of version 1');
  const unpack = (places: unknown) => (places as number[]).map(place => { const file = paths[place]; if (file === undefined) throw new Error('a free-reads record names a path it does not hold'); return file; });
  for (const entry of [...Object.values(body.steps), ...Object.values(body.tests)]) {
    entry.touch = unpack(entry.touch);
    entry.list = unpack(entry.list);
    if ('made' in entry) entry.made = unpack(entry.made);
  }
  return body;
}

export const readFreeReads = (file: string): FreeReads => unpackFreeReads(fs.readFileSync(file));
