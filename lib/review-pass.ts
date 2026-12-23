/**
 * review-pass — one staged dispatch manifest per /ship review pass (GSTA-167 calls PR 2).
 *
 * gstack-review-dispatch pass turns gstack-review-plan's dispatches into a manifest: stage `first`
 * (audit readers that may write tests, so they settle before any reviewer reads the tree), stage
 * `specialists` (the specialists, the targeted security reader on Pass 1/Pass 2, plus the other audit readers), stage `red-team` and stage
 * `voices` (Step 11 and targeted-only passes). Each reviewer keeps its plan entry (role, effort, exclusions) and is rendered
 * once, when its inputs exist, by lib/review-brief.ts; the Red Team's findings file is the
 * specialists' merged.jsonl lines, byte for byte. Briefs travel to the dispatch program in bounded
 * indexed chunks, so no tool output line carries a whole brief. Every reader's dispatch intent is
 * persisted before its subagent is created and its path right after, so a resumed program
 * reconciles by deterministic title and never doubles a reader.
 */
import { earlierFindingsText, type EarlierFinding } from './earlier-findings';
import { isRetiredRole } from './code-reviewers';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { AgentModelError, resolveAgentModel } from './agent-model';
import { newestModel } from './model-families';
import { BriefError, briefFile, checkoutRoot, checkoutTree, promptHash, renderBrief, sliceDiff, sliceNote, withWorkspace, type BriefRole, type SectionTexts, type Slots } from './review-brief';
import { REVIEW_DIFF_MAX_BYTES, disclosureDigest } from './review-exclude';
import { appendEvent, canonicalPath, readerKey } from './review-ledger';
import { policySelection, selectFor } from './review-selection';
import { SPECIALISTS, diffCommand, type BriefProfile, type Dispatch } from './review-depth';
import { TARGETED_RULES, parseClassList, targetedBriefSha, targetedRead } from './review-targeted';
import type { FetchHit } from './review-fetch';
import { citationInstructions, recheckCitation, type CitationProof } from './review-citation';
import type { EffectiveReaders } from './ship-policy-readers';
import type { StageSweep } from './review-sweep';
import type { Slice } from './review-slices';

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
/** Step 9.2.1's own first line: its probes are the parent's, so a QA subagent only refuses (C4-36, C5-36: "parent-only"). */
export const PARENT_ONLY_QA = 'Only the parent runs report-only discovery.';
const qaRefusal = (name: string) => new BriefError(`Step 9.2.1 is the parent's report-only discovery (ship/sections/review-army.md: "${PARENT_ONLY_QA}"), never an audit reader: ${name}`);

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
    let brief = '';
    try { brief = fs.readFileSync(e.prompt_file, 'utf8'); } catch { brief = ''; }
    if (/(^|-)qa(-|$)/.test(e.name) || brief.includes(PARENT_ONLY_QA)) throw qaRefusal(e.name);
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

/** The Red Team's findings file: the specialists' merged lines exactly as collect wrote them. */
export function specialistFindings(mergedFile: string): string {
  let text = '';
  try { text = fs.readFileSync(mergedFile, 'utf8'); } catch { return ''; }
  const lines = text.split('\n').filter(l => l.trim() && String((JSON.parse(l) as { reader?: unknown }).reader ?? '').startsWith('specialist'));
  return lines.length ? lines.join('\n') + '\n' : '';
}

/** Resolve a legacy red-team checklist path to cross-cutting.md when present, keeping legacy red-team.md readable in older checkouts. */
export function resolveLegacyChecklistPath(file: string): string {
  if (!fs.existsSync(file) && /(?:^|[\\/])review[\\/]specialists[\\/]red-team\.md$/.test(file)) {
    const neutral = file.replace(/red-team\.md$/, 'cross-cutting.md');
    if (fs.existsSync(neutral)) return neutral;
  }
  return file;
}

/** The file a plan's checklist name reads: the design specialist's is the generated review/design-checklist.md (#4410), every other one review/specialists/<name>.md. */
export function checklistFile(root: string, name: string, opts?: { lightReliability?: boolean }): string {
  const light = opts?.lightReliability === true;
  if (light && (name === 'security' || name === 'red-team' || name === 'cross-cutting')) {
    throw new BriefError(`checklist ${name} is forbidden under light-reliability brief profile`);
  }
  if (name !== 'red-team' && name !== 'cross-cutting' && name !== 'reliability' && name !== 'testing-reliability' && !(SPECIALISTS as readonly string[]).includes(name)) {
    throw new BriefError(`checklist not found: ${name} is none of ${SPECIALISTS.join(', ')}, cross-cutting, red-team, reliability, testing-reliability`);
  }
  if (name === 'design') return path.join(root, 'review/design-checklist.md');
  if (name === 'reliability') return path.join(root, 'review/specialists/reliability.md');
  if (name === 'testing-reliability' || (light && name === 'testing')) return path.join(root, 'review/specialists/testing-reliability.md');
  if (name === 'red-team' || name === 'cross-cutting') {
    const neutral = path.join(root, 'review/specialists/cross-cutting.md');
    if (fs.existsSync(neutral)) return neutral;
    const legacy = path.join(root, 'review/specialists/red-team.md');
    return fs.existsSync(legacy) ? legacy : neutral;
  }
  return path.join(root, `review/specialists/${name}.md`);
}

/** Render one planned reader of a manifest into its brief file and ledger. */
export function renderReader(m: Manifest, r: PassReader, t: SectionTexts, diffFor: (base: string, r: PassReader) => string): PassReader {
  assertPassLedgerDir(m.out, m.ledger);
  if (isRetiredRole(r.role)) throw new BriefError(`${r.reader} is no longer a code reviewer, so gstack does not dispatch it; the red team and the outside voice are the readers this pass still needs`);
  const open = m.readers.filter(x => (x.stage === 'first' || x.stage === 'specialists') && x.state !== 'collected' && !isRetiredRole(x.role));
  if (r.stage === 'red-team' && open.length) throw new BriefError(`the Red Team renders after every earlier reader is collected; still open: ${open.map(x => x.reader).join(', ')}`);
  const briefs = path.join(m.out, 'briefs');
  fs.mkdirSync(briefs, { recursive: true, mode: 0o700 });
  const workdir = checkoutRoot();
  const tree = checkoutTree(workdir);
  if (!tree) throw new BriefError(`cannot read HEAD^{tree} and the toplevel of ${workdir}; a brief names the checkout its reply must prove`);
  renderOneReader(m, r, r.stage, t, diffFor, briefs, workdir, tree);
  return r;
}

/** Render every planned reader of a stage. The Red Team renders only after every earlier reader is collected. */
export function renderStage(m: Manifest, stage: Stage, t: SectionTexts, diffFor: (base: string, r: PassReader) => string): PassReader[] {
  assertPassLedgerDir(m.out, m.ledger);
  const open = m.readers.filter(r => (r.stage === 'first' || r.stage === 'specialists') && r.state !== 'collected' && !isRetiredRole(r.role));
  if (stage === 'red-team' && open.length) throw new BriefError(`the Red Team renders after every earlier reader is collected; still open: ${open.map(r => r.reader).join(', ')}`);
  const briefs = path.join(m.out, 'briefs');
  fs.mkdirSync(briefs, { recursive: true, mode: 0o700 });
  const done: PassReader[] = [];
  const workdir = checkoutRoot();
  const tree = checkoutTree(workdir);
  if (!tree) throw new BriefError(`cannot read HEAD^{tree} and the toplevel of ${workdir}; a brief names the checkout its reply must prove`);
  for (const r of m.readers.filter(x => x.stage === stage && x.state === 'planned' && !isRetiredRole(x.role))) {
    renderOneReader(m, r, stage, t, diffFor, briefs, workdir, tree);
    done.push(r);
  }
  return done;
}

function renderOneReader(m: Manifest, r: PassReader, stage: Stage, t: SectionTexts, diffFor: (base: string, r: PassReader) => string, briefs: string, workdir: string, tree: string): void {
    if (r.prompt_file) {
      let text: string;
      try { text = withWorkspace(fs.readFileSync(r.prompt_file, 'utf8'), workdir, m.fetch_policy); } catch { throw new BriefError(`cannot read ${r.reader}'s prompt file ${r.prompt_file}`); }
      const file = path.join(briefs, `${safe(r.reader)}.prompt.md`);
      fs.writeFileSync(file, text, { mode: 0o600 });
      Object.assign(r, { file, sha256: promptHash(text), bytes: Buffer.byteLength(text), chunks: chunkCount(text), state: 'rendered', tree });
      return;
    }
    const role = r.role!;
    const lightReliability = r.brief_profile === 'light-reliability';
    const slots: Slots = { name: r.name, diff_base: r.diff_base ?? m.diff_base, exclude: r.exclude, stack: m.stack, test_fw: m.test_fw, learnings: m.learnings ?? undefined,
      checklists: r.checklists?.map(n => checklistFile(m.checklist_root, n, { lightReliability })).join(','),
      ...(lightReliability ? { light_reliability: '1' } : {}),
      policy_exclude: r.policy_exclude, ...(m.disclosure ? { disclosure: m.disclosure, keep: r.keep?.map(shellQuote).join(' ') } : {}),
      ...(m.disclosure && r.excerpt_file ? { excerpt_file: r.excerpt_file.file, excerpt_bytes: String(r.excerpt_file.bytes), excerpt_sha256: r.excerpt_file.sha256, excerpt_files: String(r.excerpt_file.files) } : {}) };
    if (role === 'specialist') slots.checklist = checklistFile(m.checklist_root, r.name ?? '', { lightReliability });
    if (r.read_only) slots.read_only = '1';
    if (r.docs_only) slots.docs_only = '1';
    if (r.slice) Object.assign(slots, { slice: `${r.slice.index}/${r.slice.total}`, slice_items: r.slice.items, slice_tests: r.slice.tests, slice_files: String(r.slice.files), slice_bytes: String(r.slice.bytes) });
    let findingsSha: string | undefined;
    if (role === 'red-team') {
      const findings = specialistFindings(m.merged);
      fs.writeFileSync(path.join(briefs, 'specialist-findings.jsonl'), findings, { mode: 0o600 });
      findingsSha = promptHash(findings);
      const earlier = earlierFindingsText(m.earlier_open ?? []);
      Object.assign(slots, { checklist: checklistFile(m.checklist_root, 'cross-cutting'), findings: [findings.trim(), earlier].filter(Boolean).join('\n') });
    }
    let slice: Record<string, unknown> = {};
    if (role === 'outside-voice') {
      const s = sliceDiff(m.citation ? recheckCitation(workdir, m.citation).payload : diffFor(r.diff_base ?? m.diff_base, r), REVIEW_DIFF_MAX_BYTES);
      const diffFile = path.join(briefs, 'outside-voice.diff');
      fs.writeFileSync(diffFile, s.text, { mode: 0o600 });
      Object.assign(slots, { diff_file: diffFile, diff_bytes: String(s.bytes), diff_sha256: createHash('sha256').update(s.text).digest('hex'), ...(s.sliced ? { diff_slice: sliceNote(s, REVIEW_DIFF_MAX_BYTES) } : {}) });
      slice = { payload: { file: diffFile, sha256: slots.diff_sha256 }, ...(s.sliced ? { diff_slice: { kept: s.kept, files: s.files, bytes: s.bytes, total: s.total } } : {}) };
    }
    if (role === 'fix-check') {
      const read = (f: string | undefined, what: string) => { if (!f) return undefined; try { return fs.readFileSync(f, 'utf8'); } catch { throw new BriefError(`cannot read the fix-check ${what} ${f}`); } };
      const fc = m.fix_check!;
      Object.assign(slots, { fix_list: read(fc.fix_list, 'fix list'), hunks: read(fc.hunks, 'hunks'), tests: read(fc.tests, 'tests'), callers: read(fc.callers, 'callers') });
    }
    let targeted = {};
    if (role === 'targeted' || (role === 'adversarial-native' && r.classes?.length)) {
      const checklist = path.join(m.checklist_root, 'review/specialists/targeted.md');
      let brief: string;
      try { brief = fs.readFileSync(checklist, 'utf8'); } catch { throw new BriefError(`cannot read the targeted brief ${checklist}`); }
      Object.assign(slots, { checklist, brief, classes: (r.classes ?? []).join(','), diff_base: r.diff_base ?? m.diff_base });
      targeted = { classes: parseClassList(slots.classes!), rules: TARGETED_RULES, brief_sha: targetedBriefSha(checklist), diff_base: slots.diff_base, ...targetedRead(process.cwd(), slots.diff_base!) };
    }
    const citation = m.citation && role === 'outside-voice' ? m.citation : undefined;
    if (citation && (!r.docs_only || r.slice || r.retry_of)) throw new BriefError('citation correction requires one complete factual read');
    if (citation) slice.citation = citation;
    const text = withWorkspace(renderBrief(role, slots, t) + (citation ? `\n\n${citationInstructions(citation)}` : ''), workdir, m.fetch_policy, { verdict: true });
    const file = path.join(briefs, briefFile(role, r.name, r.slice));
    fs.writeFileSync(file, text, { mode: 0o600 });
    const sha = promptHash(text);
    const bytes = Buffer.byteLength(text);
    appendEvent(m.ledger, { event: 'rendered', reader: readerKey(role, r.name, r.slice), role, name: r.name ?? null, file, sha256: sha, bytes, pass: m.pass, stage, workdir, tree, verdict: 1, ...(r.docs_only ? { brief_scope: 'docs' } : {}), ...(r.retry_of ? { retry_of: r.retry_of } : {}), ...(r.brief_profile ? { brief_profile: r.brief_profile } : {}), ...(findingsSha ? { findings_sha256: findingsSha } : {}), ...targeted, ...slice, ...(disclosureDigest(m.disclosure) ? { exclude: disclosureDigest(m.disclosure) } : {}), ...(m.fetch_policy ? { readers: m.fetch_policy.digest } : {}), ...(r.slice ? { slice: r.slice } : {}) });
    Object.assign(r, { file, sha256: sha, bytes, chunks: chunkCount(text), state: 'rendered', tree, ...(findingsSha ? { findings_sha256: findingsSha } : {}) });
}

/**
 * After a provider refuses the outside voice under cyber_policy, retry once on the newest Claude Opus reworded as a
 * read-only correctness review, then once on Gemini 4 Carbon unchanged — never silently falling back to GPT Astra
 * or resending the same brief to another OpenAI model.
 */
export const CYBER_RETRIES: ReadonlyArray<{ name: string; model: PassModel; read_only?: true }> = [
  { name: 'opus-read-only', model: { model_id: `anthropic/${newestModel('opus')}`, reasoning_mode: 'high' }, read_only: true },
  { name: 'gemini-4-carbon', model: { model_id: 'google/gemini-4-carbon', reasoning_mode: 'high' } },
];

/**
 * Plan the next bounded cyber_policy retry attempt after `refused`, which the refused reader then points at; null once the
 * chain is spent. A step whose model family is in `taken` (the lane's and the native voice's, from the pass's voice-models.json)
 * is skipped, since Step 11 refuses an outside voice of either family; any unmodified retry step is also skipped when its
 * provider already refused an unmodified brief (directly or via a `retry_of` ancestor), and `docs_only` fails closed when
 * no refused provider is known so an identical prompt is never resent. With no step left, the second-family read is missing
 * (never silently falling back to GPT Astra).
 */
export function planCyberRetry(
  m: Manifest,
  refused: PassReader,
  taken: ReadonlyArray<string> = [],
  refusedModelId?: string,
  readerModels?: Readonly<Record<string, string | undefined>>,
): PassReader | null {
  const takenFamilies = new Set(taken.map(t => t.split('/')[0]!.toLowerCase()));
  const providerOf = (id?: string) => (id && id.includes('/') ? id.split('/')[0]!.toLowerCase() : undefined);
  const modelOf = (node: PassReader) => (node === refused ? refusedModelId : undefined) ?? node.model?.model_id ?? readerModels?.[node.reader];
  const refusedProvider = providerOf(modelOf(refused));
  const unmodifiedRefusedProviders = new Set<string>();
  const visited = new Set<string>();
  for (let cur: PassReader | undefined = refused; cur && !visited.has(cur.reader); cur = cur.retry_of ? m.readers.find(x => x.reader === cur!.retry_of) : undefined) {
    visited.add(cur.reader);
    const p = providerOf(modelOf(cur));
    if (!cur.read_only && p) unmodifiedRefusedProviders.add(p);
  }
  const step = CYBER_RETRIES.slice(CYBER_RETRIES.findIndex(x => x.name === refused.name) + 1)
    .find(x => {
      const provider = x.model.model_id.split('/')[0]!.toLowerCase();
      if (takenFamilies.has(provider)) return false;
      const useReadOnly = Boolean(x.read_only && !refused.docs_only);
      if (!useReadOnly) {
        if (unmodifiedRefusedProviders.has(provider)) return false;
        if (refused.docs_only && !refusedProvider && unmodifiedRefusedProviders.size === 0) return false;
      }
      return true;
    });
  if (!step || refused.role !== 'outside-voice') return null;
  const reader = readerKey('outside-voice', step.name);
  const existing = m.readers.find(x => x.reader === reader);
  if (existing) return existing.quarantined ? null : existing;
  const { file: _f, sha256: _s, bytes: _b, chunks: _c, findings_sha256: _fs, tree: _t, path: _p, output: _o, output_sha256: _os, error: _e, state_at: _a, quarantined: _q, fetch_audit: _fa, attempt: _at, superseded_by: _sb, model: _m, cross_family: _cf, read_only: _ro, ...plan } = refused;
  const useReadOnly = Boolean(step.read_only && !refused.docs_only);
  const next: PassReader = { ...plan, reader, name: step.name, title: `ship ${m.pass} ${reader}`, state: 'planned', model: { ...step.model }, retry_of: refused.reader, ...(useReadOnly ? { read_only: true as const } : {}) };
  refused.superseded_by = reader;
  m.readers.push(next);
  return next;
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
