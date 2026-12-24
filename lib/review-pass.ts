/**
 * review-pass — one staged dispatch manifest per /ship review pass (GSTA-167 calls PR 2).
 *
 * gstack-review-dispatch pass turns gstack-review-plan's dispatches into a manifest: stage `first`
 * (audit readers that may write tests, so they settle before any reviewer reads the tree), stage
 * `specialists` (the specialists, the targeted security reader on Pass 1/Pass 2, plus the other audit readers), stage `red-team` and stage
 * `voices` (Step 11 and targeted-only passes). Each reviewer keeps its plan entry (role, effort, exclusions) and is rendered
 * once, when its inputs exist; the Red Team's findings file is the
 * specialists' merged.jsonl lines, byte for byte. Briefs travel to the dispatch program in bounded
 * indexed chunks, so no tool output line carries a whole brief. Every reader's dispatch intent is
 * persisted before its subagent is created and its path right after, so a resumed program
 * reconciles by deterministic title and never doubles a reader.
 */
import { type EarlierFinding } from './earlier-findings';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { AgentModelError, resolveAgentModel } from './agent-model';
import { promptHash } from './review-brief-check';
import { canonicalPath, readerKey } from './review-ledger';
import { policySelection, selectFor } from './review-selection';
import { diffCommand, type BriefProfile, type Dispatch } from './review-depth';
import type { FetchHit } from './review-fetch';
import { type CitationProof } from './review-citation';
import type { EffectiveReaders } from './ship-policy-readers';
import type { StageSweep } from './review-sweep';
import type { Slice } from './review-slices';

export type BriefRole = 'specialist' | 'specialist-batched' | 'red-team' | 'adversarial-native' | 'outside-voice' | 'fix-check' | 'targeted';
class BriefError extends Error {}

export const STAGES = ['first', 'specialists', 'red-team', 'voices'] as const;
export type Stage = typeof STAGES[number];
export type ReaderState = 'planned' | 'rendered' | 'intent' | 'created' | 'queued' | 'collected' | 'failed';

export interface PassModel { model_id: string; reasoning_mode?: string }
export interface PassReader {
  reader: string; stage: Stage; title: string; state: ReaderState;
  role?: BriefRole; name?: string; effort?: string; exclude?: string; checklists?: string[];
  brief_profile?: BriefProfile;
  /** The targeted reader: the plan's TARGETED classes and the merge base it reads on every pass. */
  classes?: string[]; diff_base?: string;
  /** An audit reader: its prompt is a file the parent wrote from its section; its output is returned, never collected. */
  prompt_file?: string; model?: PassModel;
  /** The plan's model=cross-family (R65's risk reader or a numbers diff's one reader): the program runs it on the outside voice's model. */
  cross_family?: boolean;
  file?: string; sha256?: string; bytes?: number; chunks?: number; findings_sha256?: string;
  /** The base policy's `:(top,exclude,glob)` items (review_exclude_paths and readers.forbid_paths), shell-quoted (the fixture command's slot), and the kept files' `:(top,literal)` items. */
  policy_exclude?: string; keep?: string[];
  /** The kept files whose only reason is a secret line (lib/review-secret-excerpt.ts): readers get the excerpt gstack-review-dispatch pass writes once beside the briefs, not the whole files. */
  excerpt?: string[]; excerpt_file?: { file: string; sha256: string; bytes: number; files: number };
  /** The fingerprint the reader's reply must report: the checkout's HEAD^{tree} and toplevel when its brief was rendered (GST-482). */
  tree?: string | null;
  /** What the reader fetched, from its own tool calls (gstack-review-dispatch audit-fetch, lib/review-fetch.ts). */
  fetch_audit?: { policy_digest: string; events: number; events_sha256: string; hits: FetchHit[]; verdict: 'clean' | 'violation'; enforced: boolean };
  /** A stage rerun after a fetch violation (lib/review-sweep.ts): attempt 2 of the slot, and the reader it replaced points at it. */
  attempt?: number; superseded_by?: string;
  /** Number of single-stage resume attempts recorded for this reader on the current tree (bounded by STAGE_RESUME_MAX_ATTEMPTS). */
  resume_attempts?: number;
  /** An outside voice retried after a cyber_policy refusal (planCyberRetry): the reader it retries, and whether it gets the read-only brief. */
  retry_of?: string; read_only?: true;
  /** True when REVIEW_CLASS is docs with runtime_lines=0 and no security risk: outside-voice uses the hash-locked docs-verification prompt. */
  docs_only?: true;
  /** Set when the stage's sweep found a fetch: the reply's new home under <out>/quarantine/; it is never merged, judged or returned. */
  quarantined?: { file: string; at: string };
  path?: string; output?: string; /** An added reader's reply as it was recorded; no ledger holds it. */ output_sha256?: string; error?: string; state_at?: string;
  /** One slice of a reader whose kept diff is over the review ceiling (lib/review-slices.ts): reader R#i/k, its exclude, keep and excerpt cut to the slice. */
  slice?: Slice;
}
export interface Manifest {
  citation?: CitationProof;
  version: 1; pass: string; out: string; ledger: string; merged: string; base: string; diff_base: string;
  stack: string; test_fw: string; learnings: string | null; checklist_root: string;
  next: string; plan_lines: string[]; readers: PassReader[]; before?: { tokens: number; credits: number };
  /** Step 11's own reading at its first dispatch, so its note never counts the pass's readers again. */
  before_voices?: { tokens: number; credits: number };
  log_starts?: Record<string, string>;
  /** The plan's review_exclude object (lib/review-exclude.ts) without its file lists, and the line every brief carries; absent without the key. */
  review_exclude?: Record<string, unknown>; disclosure?: string;
  /** The serious findings earlier reviews of this change left open; the red team's brief asks about each one. */
  earlier_open?: EarlierFinding[];
  /** Decision 3.5's files for a fix-check reader: the fix list, touched hunks, test results and callers. */
  fix_check?: FixCheckFiles;
  /** Step 11's own pass (`pass --voices`): the plan's voices only, so nothing is rendered that the voices program never sends. */
  voices_only?: true;
  /** The plan's readers policy (lib/review-fetch.ts): what every brief says readers may not fetch or open; absent means the default rule. */
  fetch_policy?: EffectiveReaders;
  /** Each stage's fetch sweep (gstack-review-dispatch sweep): the start inventory, then the end verdict. */
  sweeps?: Partial<Record<Stage, StageSweep>>;
  /** Branch round tracking metadata (lib/branch-review-rounds.ts). */
  round_id?: string;
  bound_head?: string;
  bound_tree?: string;
  /** True when the pass is read-only. */
  read_only?: true;
  /** True once a zero-reader cancelled pass is retired from the branch round ledger so it cannot be revived without a round. */
  retired_zero_readers?: true;
  /** True when staged as a narrow follow-up scoped recheck anchored to a prior full pass at range_base. */
  narrow_recheck?: true;
  range_base?: string;
  merge_base?: string;
  base_sha?: string;
}
export interface FixCheckFiles { fix_list: string; hunks: string; tests: string; callers?: string }
export interface Extra { name: string; prompt_file: string; first?: boolean; model?: PassModel }
/** The audit readers' model when no preference is set (their pre-GST-1439 hard-code). */
export const AUDIT_DEFAULT: PassModel = { model_id: 'anthropic/claude-sonnet-5-5', reasoning_mode: 'low' };

/** The model an audit extra (Steps 7, 8, 14.5) runs on when it names none (GST-1439, GST-1449): the owner's agent_model at low effort,
 * AUDIT_DEFAULT with no preference or an unusable one; agent_model host leaves it to the lane's own model. */
export function auditModel(env: NodeJS.ProcessEnv = process.env): { model?: PassModel; line: string } {
  const fallback = (why: string) => ({ model: AUDIT_DEFAULT, line: `AUDIT_MODEL: ${AUDIT_DEFAULT.model_id} reasoning=low (default; ${why})` });
  let s;
  try { s = resolveAgentModel({ env }); } catch (error) {
    if (!(error instanceof AgentModelError)) throw error;
    return fallback(`${error.problem}, ignored`);
  }
  if (s.source.kind === 'default') return fallback('no agent_model set');
  if (!s.id) return { line: `AUDIT_MODEL: host (agent_model host in ${s.source.path}: the lane's own model)` };
  return { model: { model_id: s.id, reasoning_mode: 'low' }, line: `AUDIT_MODEL: ${s.id} reasoning=low (agent_model ${s.value} in ${s.source.path})` };
}

/** Fills auditModel() into the extras that name no model, and the AUDIT_MODEL: line for the plan when any did. */
export function withAuditModel(given: Extra[], env: NodeJS.ProcessEnv = process.env): { extras: Extra[]; lines: string[] } {
  const audit = given.some(e => !e.model) ? auditModel(env) : null;
  return { extras: given.map(e => (e.model || !audit?.model ? e : { ...e, model: audit.model })), lines: audit ? [audit.line] : [] };
}
/** Brief characters per transport chunk: even with every character escaped, one chunk line stays far under 1 MiB. */
export const CHUNK_CHARS = 65_536;

/** STACK from Step 9.1's detection block in ship/sections/review-army.md, trimmed. */
export function detectStack(root: string): string {
  const has = (f: string) => fs.existsSync(path.join(root, f));
  const s = [has('Gemfile') && 'ruby', has('package.json') && 'node', (has('requirements.txt') || has('pyproject.toml')) && 'python',
    has('go.mod') && 'go', has('Cargo.toml') && 'rust', has('pubspec.yaml') && 'dart'].filter(Boolean).join(' ');
  return s || 'unknown';
}

/** TEST_FW from the same block: the last matching rule wins. */
export function detectTestFw(root: string): string {
  const has = (f: string) => fs.existsSync(path.join(root, f));
  let fw = '';
  if (has('jest.config.ts') || has('jest.config.js')) fw = 'jest';
  if (has('vitest.config.ts')) fw = 'vitest';
  if (has('spec/spec_helper.rb') || has('.rspec')) fw = 'rspec';
  if (has('pytest.ini') || has('conftest.py')) fw = 'pytest';
  if (has('go.mod')) fw = 'go-test';
  if (has('pubspec.yaml')) fw = /^ +sdk: *.?flutter/m.test(fs.readFileSync(path.join(root, 'pubspec.yaml'), 'utf8')) ? 'flutter-test' : 'dart-test';
  return fw || 'unknown';
}

const shellQuote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
const safe = (reader: string) => reader.replace(/[^a-zA-Z0-9._-]/g, '_');
const STAGE_OF: Record<string, Stage> = { specialist: 'specialists', 'fix-check': 'specialists', 'red-team': 'red-team', 'adversarial-native': 'voices', 'outside-voice': 'voices', targeted: 'specialists' };

const PASS_RESERVED_FILES = new Set(['pass-manifest.json', 'merged.jsonl', 'judged.jsonl', 'voice-models.json', 'extras.json']);

/** Every pass keeps its ledger inside --out beside merged.jsonl so verify never sees split merged files across directories. */
export function assertPassLedgerDir(out: string, ledger: string): void {
  const outDir = canonicalPath(out);
  const ledgerPath = canonicalPath(ledger);
  if (ledgerPath === outDir || path.dirname(ledgerPath) !== outDir) {
    throw new BriefError(`--ledger ${ledger} is outside --out ${out}; each pass keeps its ledger and merged.jsonl in --out so verify never sees split merged files (omit --ledger to use ${path.join(path.resolve(out), 'review-ledger.jsonl')})`);
  }
  const base = path.basename(ledgerPath);
  if (PASS_RESERVED_FILES.has(base)) {
    throw new BriefError(`--ledger ${ledger} collides with pass-owned file ${base} inside --out ${out}; omit --ledger to use review-ledger.jsonl`);
  }
}

/** The manifest for one pass from the plan's dispatches. A fix-check reader needs decision 3.5's files. `voices` keeps only Step 11's readers. */
export function buildManifest(o: {
  pass: string; out: string; ledger: string; base: string; diffBase: string; root: string; checklistRoot: string;
  dispatches: Array<Dispatch & { excerpt?: string[] }>; next: string; planLines: string[]; learnings?: string | null; extras?: Extra[];
  targetedClasses?: readonly string[]; mergeBase?: string; baseSha?: string; rangeBase?: string; voiceBase?: string; outsideVoiceBase?: string; fixCheck?: FixCheckFiles; earlierOpen?: EarlierFinding[]; reviewExclude?: Record<string, unknown>; disclosure?: string; readers?: EffectiveReaders; voices?: boolean; outsideDocsOnly?: boolean; narrowRecheck?: boolean;
}): Manifest {
  assertPassLedgerDir(o.out, o.ledger);
  if (o.voices && o.extras?.length) throw new BriefError(`Step 11's voices pass sends no audit reader, so it takes no --extras: ${o.extras.map(e => e.name).join(', ')}`);
  const readers: PassReader[] = [];
  const selection = policySelection(o.reviewExclude, o.readers);
  for (const planned of o.dispatches) {
    const d = planned.role === 'fix-check' ? planned : selectFor(planned, selection);
    const stage = o.next === 'targeted' || (d.role === 'targeted' && o.next === 'voices') ? 'voices' : STAGE_OF[d.role];
    if (!stage) throw new BriefError(`a pass dispatches no ${d.role} reader`);
    if (o.voices && stage !== 'voices') continue;
    if (d.role === 'fix-check' && !o.fixCheck) throw new BriefError('the plan dispatches a fix-check: pass needs --fix-list, --hunks and --tests (decision 3.5\'s files; --callers optional)');
    const role: BriefRole = d.role === 'specialist' && d.checklists ? 'specialist-batched' : d.role as BriefRole;
    const name = role === 'specialist' ? d.name : undefined;
    const reader = readerKey(role, name);
    const exclude = d.exclude.length ? diffCommand(d).slice('git diff <diff-base> '.length) : undefined;
    const policy = d.exclude.filter(s => s.startsWith(':(top,exclude,glob)'));
    const excerpt = (d.excerpt ?? []).filter(s => d.keep?.includes(s));
    const keep = (d.keep ?? []).filter(s => !excerpt.includes(s));
    readers.push({ reader, stage, title: `ship ${o.pass} ${reader}`, state: 'planned', role, name, effort: d.effort, exclude, checklists: d.checklists,
      ...(d.brief_profile ? { brief_profile: d.brief_profile } : {}),
      ...(policy.length ? { policy_exclude: policy.map(shellQuote).join(' ') } : {}), ...(keep.length ? { keep } : {}), ...(excerpt.length ? { excerpt } : {}),
      ...(role === 'adversarial-native' && o.voiceBase ? { diff_base: o.voiceBase } : {}),
      ...(role === 'outside-voice' && (o.outsideVoiceBase ?? o.voiceBase) ? { diff_base: o.outsideVoiceBase ?? o.voiceBase } : {}),
      ...(role === 'targeted' ? { classes: [...(o.targetedClasses ?? [])], diff_base: o.mergeBase ?? o.diffBase } : {}),
      ...(role === 'adversarial-native' && d.classes?.length ? { classes: [...d.classes], diff_base: o.mergeBase ?? o.diffBase } : {}),
      ...(d.model === 'cross-family' ? { cross_family: true } : d.model && d.model !== 'lane' ? { model: { model_id: d.model } } : {}),
      ...(role === 'outside-voice' && o.outsideDocsOnly ? { docs_only: true as const } : {}),
      ...(role === 'red-team' && o.rangeBase ? { diff_base: o.rangeBase } : {}) });
  }
  for (const e of o.extras ?? []) {
    if (!/^[a-z0-9-]+$/.test(e.name)) throw new BriefError(`an audit reader's name is lowercase letters, digits and dashes: ${e.name}`);
    readers.push({ reader: `audit/${e.name}`, stage: e.first ? 'first' : 'specialists', title: `ship ${o.pass} audit/${e.name}`, state: 'planned', prompt_file: path.resolve(e.prompt_file), model: e.model });
  }
  if (new Set(readers.map(r => r.reader)).size !== readers.length) throw new BriefError('two readers share a key in this pass');
  const out = path.resolve(o.out);
  return {
    version: 1, pass: o.pass, out, ledger: path.resolve(o.ledger), merged: path.join(out, 'merged.jsonl'), base: o.base, diff_base: o.diffBase,
    stack: detectStack(o.root), test_fw: detectTestFw(o.root), learnings: o.learnings ?? null, checklist_root: o.checklistRoot,
    next: o.next, plan_lines: o.planLines, readers, ...(o.voices ? { voices_only: true as const } : {}), ...(o.narrowRecheck ? { narrow_recheck: true as const } : {}), ...(o.rangeBase ? { range_base: o.rangeBase } : {}), ...(o.mergeBase ? { merge_base: o.mergeBase } : {}), ...(o.baseSha ? { base_sha: o.baseSha } : {}), ...(o.reviewExclude ? { review_exclude: o.reviewExclude } : {}), ...(o.disclosure ? { disclosure: o.disclosure } : {}), ...(o.readers ? { fetch_policy: o.readers } : {}),
    ...(o.earlierOpen?.length ? { earlier_open: o.earlierOpen } : {}),
    ...(o.fixCheck ? { fix_check: Object.fromEntries(Object.entries(o.fixCheck).filter(([, v]) => v).map(([k, v]) => [k, path.resolve(v as string)])) as unknown as FixCheckFiles } : {}),
  };
}

export const manifestPath = (out: string) => path.join(path.resolve(out), 'pass-manifest.json');
export function readManifest(file: string): Manifest {
  let m: Manifest;
  try { m = JSON.parse(fs.readFileSync(file, 'utf8')) as Manifest; } catch { throw new BriefError(`cannot read the pass manifest ${file}`); }
  if (m.version !== 1) throw new BriefError(`pass manifest ${file} has version ${String(m.version)}; this gstack reads version 1`);
  return m;
}
export function writeManifest(file: string, m: Manifest): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(m, null, 1) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export const chunkCount = (text: string) => Math.max(1, Math.ceil(text.length / CHUNK_CHARS));
export function chunkOf(text: string, index: number): string {
  if (!Number.isInteger(index) || index < 0 || index >= chunkCount(text)) throw new BriefError(`chunk index ${index} is outside 0..${chunkCount(text) - 1}`);
  return text.slice(index * CHUNK_CHARS, (index + 1) * CHUNK_CHARS);
}

const NEXT_STATE: Record<ReaderState, ReaderState[]> = {
  planned: [], rendered: ['intent', 'failed'], intent: ['created', 'queued', 'failed'], queued: ['created', 'failed'], created: ['collected', 'failed'], collected: [], failed: [],
};

/** Record one transition: intent before create, a subagent path with created or queued, never backward. */
export function markReader(m: Manifest, reader: string, to: ReaderState, extra: { path?: string; output?: string; /** The text of `output` its caller checked. */ text?: string; error?: string } = {}): PassReader {
  const r = m.readers.find(x => x.reader === reader);
  if (!r) throw new BriefError(`no reader ${reader} in pass ${m.pass}`);
  if (!NEXT_STATE[r.state].includes(to)) throw new BriefError(`${reader} is ${r.state}; it cannot become ${to}`);
  if ((to === 'created' || to === 'queued') && !extra.path && !r.path) throw new BriefError(`${reader} becomes ${to} only with its subagent path`);
  Object.assign(r, { state: to, state_at: new Date().toISOString() }, extra.path ? { path: extra.path } : {}, extra.output ? { output: extra.output } : {}, extra.output && r.prompt_file ? { output_sha256: promptHash(extra.text ?? fs.readFileSync(extra.output, 'utf8')) } : {}, extra.error ? { error: extra.error } : {});
  return r;
}

export const sentFile = (m: Manifest, reader: string) => path.join(m.out, 'sent', `${safe(reader)}.txt`);
export const outputFile = (m: Manifest, reader: string) => path.join(m.out, 'out', `${safe(reader)}.txt`);
