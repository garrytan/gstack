import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { spawnSync } from './spawn-sync';
import { promptHash } from './review-brief-check';
import { classifyDiff, classifyPath, scanNumbers, type ReviewPlan } from './review-depth';
import { collectCommit } from './review-collect';
import { readSelection, REVIEW_DIFF_MAX_BYTES } from './review-exclude';
import { ledgerBlockers, outsideVoiceRecord, readJsonl, verify, type LedgerEvent, type MergedLine } from './review-ledger';
import { parseFixTrailers, VOICES_SKILL, type ReviewLoopSummary } from './review-scope';
import { isAuthoritativeForChannel } from './lab-provenance';
import { reviewPaths } from './ship-budget';
import { DOC_SECRET_LINE, matchRisk } from './review-risk';
import { matchesAny } from './ship-policy';
import type { Manifest } from './review-pass';

const payloadHash = (text: string) => createHash('sha256').update(text).digest('hex');

function requireProof(ok: unknown, why: string): asserts ok {
  if (!ok) throw new Error(`citation follow-up: ${why}; stop without sending or clearing the finding`);
}

function git(root: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 30_000, maxBuffer: REVIEW_DIFF_MAX_BYTES });
  requireProof(r.status === 0, `cannot verify ${args[0]}`);
  return r.stdout;
}

function diff(root: string, base: string, head: string) {
  const d = readSelection(root, base, [], [], [], undefined, head);
  requireProof(d.ok && d.bytes > 0 && d.bytes < REVIEW_DIFF_MAX_BYTES, 'missing or partial diff');
  return d.text;
}

const humanPath = (p: string) => /^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.md$/.test(p)
  && !/(?:^|[-_\/])(?:agents?|claude|gemini|instructions?|prompts?|rules|skills?|policy|security|secrets?|auth|credentials?|prereg(?:istration)?)(?:[-_.\/]|$)/i.test(p);

function document(root: string, at: string, p: string) {
  requireProof(humanPath(p) && classifyPath(p, root) === 'docs' && git(root, 'ls-tree', at, '--', p).startsWith('100644 blob '), 'not a plain human document');
  const text = git(root, 'show', `${at}:${p}`);
  const lines = text.split('\n');
  requireProof(!/[\0\uFFFD`]|^---\s*$|^\s*~~~|<\w+|<!--/m.test(text) &&
    !lines.some(l => DOC_SECRET_LINE.some(re => re.test(l))) &&
    !matchRisk({ codePaths: [p], added: { [p]: lines }, scopeAuth: true }).size, 'non-prose or sensitive document');
  return text;
}

function link(file: string, target: string) {
  requireProof(/^(?:\.\/)?(?:\.\.\/)*(?:[\w-]+\/)*[\w-]+\.md$/.test(target), 'not a relative Markdown link');
  return path.posix.join(path.posix.dirname(file), target);
}

function correction(root: string, base: string, from: string, head: string) {
  requireProof(git(root, 'show', '-s', '--format=%P', head).trim() === from, 'expected a single correction commit');
  const prior = collectCommit(root, base, from), current = collectCommit(root, base, head), range = collectCommit(root, from, head);
  for (const input of [prior, current, range]) {
    const cls = classifyDiff({ ...input, gateTagged: null });
    requireProof(cls.class === 'docs' && cls.runtimeLines === 0 && !cls.risk.length && !cls.errors.length, 'a diff needs additional coverage');
  }
  const guide = prior.paths[0]!;
  requireProof(prior.paths.length === 1 && scanNumbers(prior.added).publishes && current.paths.length === 2 &&
    range.paths.length === 2 && range.paths.includes(guide), 'expected the original numeric guide and one evidence note');
  const note = range.paths.find(p => p !== guide)!;
  requireProof(!git(root, 'ls-tree', from, '--', note), 'evidence note already existed');
  const before = document(root, from, guide), after = document(root, head, guide);
  const matches = [...after.matchAll(/(?<!!)\[([^\]\n]+)\]\(([\w./-]+\.md)\)/g)]
    .filter(m => link(guide, m[2]!) === note);
  requireProof(matches.length === 1, 'expected one link to the evidence note');
  const m = matches[0]!, left = after.slice(0, m.index), right = after.slice(m.index! + m[0].length);
  const old = before.slice(left.length, before.length - right.length);
  requireProof(before === left + old + right && (old === m[1] ||
    (/^\[[^\]\n]+\]\([^\s()]+\)$/.test(old) && old.startsWith(`[${m[1]}](`) && !scanNumbers({ [guide]: [old] }).publishes)),
    'guide content changed beyond the citation');
  const evidence = document(root, head, note);
  const match = /^# (?:Build evidence|Evidence|Source record)(?: ([0-9]{4}-[0-9]{2}-[0-9]{2}))?\n\n\[Source\]\(([\w./-]+\.md)\)\n\n((?:> [^\n]+\n)+)$/.exec(evidence);
  requireProof(match, 'unproven evidence: need a linked, literal source excerpt');
  const source = link(note, match[2]!);
  const excerpt = match[3]!.replace(/^> /gm, '');
  const record = document(root, base, source);
  requireProof(source !== guide && source !== note && (!match[1] || record.includes(match[1])) &&
    excerpt.trim() && (`\n${record}\n`).includes(`\n${excerpt}`),
    'the complete evidence excerpt must already exist on the base');
  return { guide, note, source, line: left.split('\n').length, context: `Guide (${guide}):\n${after}\nEvidence (${note}):\n${evidence}\nSource (${base}:${source}):\n${record}` };
}

const one = <T>(xs: T[], what: string) => {
  requireProof(xs.length === 1, `expected exactly one ${what}`);
  return xs[0]!;
};

function manifestFor(ledger: string) {
  const file = fs.realpathSync(ledger), dir = path.dirname(file);
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'pass-manifest.json'), 'utf8')) as Manifest;
  const reader = one(m.readers, 'reader');
  requireProof(m.version === 1 && m.voices_only && m.next === 'full' && fs.realpathSync(m.out) === dir &&
    fs.realpathSync(m.ledger) === file && reader.docs_only && reader.role === 'outside-voice' && !reader.slice &&
    !reader.retry_of && reader.stage === 'voices', 'expected the original manifest and one factual reader');
  return { m, reader };
}

function episode(ledger: string, root: string, tree: string, payload: string, row: Record<string, any>) {
  const { m, reader } = manifestFor(ledger);
  const events = readJsonl<LedgerEvent>(ledger);
  const render = one(events.filter(e => e.event === 'rendered'), 'render');
  const output = one(events.filter(e => e.event === 'output'), 'reply');
  const judge = one(events.filter(e => e.event === 'judge'), 'judgment');
  const sent = one(events.filter(e => e.event === 'sent'), 'send');
  const packet = render.payload as { file: string; sha256: string } | undefined;
  const check = verify(ledger), outside = outsideVoiceRecord(ledger);
  requireProof(check.clean && !check.unavailable && !check.cancelled && !check.voided && outside?.status === 'completed' &&
    render.reader === 'outside-voice' && render.brief_scope === 'docs' && render.tree === `${tree} ${fs.realpathSync(root)}` &&
    !render.slice && !render.diff_slice && output.tree_ok === true && output.review === true && judge.ok === true &&
    reader.sha256 === render.sha256 && m.pass === render.pass && m.merged === output.merged &&
    Date.parse(row.review_binding.started_at) <= Date.parse(String(sent.at)) &&
    Date.parse(String(output.at)) <= Date.parse(row.timestamp) + 999 && row.outside_status === 'completed' &&
    (!row.outside_model || row.outside_model === outside.model) &&
    (!row.outside_provider || row.outside_provider === outside.provider) &&
    events.indexOf(judge) > events.indexOf(output) && sent.match === true &&
    packet && fs.readFileSync(packet.file, 'utf8') === payload && packet.sha256 === payloadHash(payload), 'unverified factual episode');
  const brief = fs.readFileSync(String(render.file), 'utf8');
  requireProof(promptHash(brief) === render.sha256 && brief.includes(packet.sha256), 'brief does not bind full payload');
  return { m, render, output, outside, brief, text: fs.readFileSync(String(output.file), 'utf8') };
}

function rowsFor(root: string, from: string, tree: string, head: string, final: boolean) {
  const rows = readJsonl<Record<string, any>>(reviewPaths(root, process.env).reviewLog)
    .filter(r => isAuthoritativeForChannel(r, process.env) && r.via === 'ship' && ['review', 'review-fix-check', 'codex-review', VOICES_SKILL, 'edge-case-audit'].includes(r.skill));
  requireProof(rows.length === (final ? 2 : 1), 'missing or additional review history');
  const branch = payloadHash(git(root, 'symbolic-ref', '--short', 'HEAD').trim());
  for (const [i, r] of rows.entries()) {
    const expected = i ? git(root, 'rev-parse', `${head}^{tree}`).trim() : tree;
    requireProof(r.skill === VOICES_SKILL && r.commit_full === (i ? head : from) && r.tree === expected &&
      r.completed === true && r.converged === true && r.review_binding?.state === 'verified' &&
      r.review_binding.branch_id === branch && r.review_binding.start_wtree === expected &&
      r.review_binding.end_wtree === expected && r.wtree === expected && r.dirty === false &&
      Array.isArray(r.findings), 'a completed, bound Step 11 row is required');
  }
  return rows;
}

export function proveCitation(root: string, ledger: string, from: string, base: string, final = false) {
  requireProof(/^[0-9a-f]{40}$/.test(from) && /^[0-9a-f]{40}$/.test(base) &&
    !git(root, 'status', '--porcelain', '--untracked-files=normal'), 'dirty or unknown revision');
  const head = git(root, 'rev-parse', 'HEAD').trim(), tree = git(root, 'rev-parse', 'HEAD^{tree}').trim();
  const original = fs.realpathSync(ledger), dir = path.dirname(original);
  const oldTree = git(root, 'rev-parse', `${from}^{tree}`).trim();
  const [row, last] = rowsFor(root, from, oldTree, head, final);
  const first = episode(original, root, oldTree, diff(root, base, from), row!);
  const { m } = first;
  const baseRef = `origin/${m.base.replace(/^origin\//, '')}`;
  requireProof(!m.citation && !first.render.citation && m.diff_base === base &&
    git(root, 'merge-base', baseRef, head).trim() === base &&
    m.plan_lines.some(l => l === `GATE_SCAN: tagged=0 head=${from}`) &&
    m.plan_lines.some(l => l.startsWith('TARGETED: classes=none ')) &&
    m.plan_lines.some(l => /^REVIEW_DEPTH: light runtime_lines=0 .*reasons=runtime=0 codes=none$/.test(l)) &&
    m.plan_lines.some(l => /^REVIEW_PLAN: class=docs pass=1 next=full dispatches=1 numbers=yes/.test(l)),
    'not the original outside-only light manifest');
  const blocker = one(ledgerBlockers(original), 'original blocker');
  const id = `${path.basename(dir)}/${blocker.id}`;
  const f = one<any>(row!.findings.filter((x: any) => x.blocking || x.severity === 'CRITICAL'), 'blocking finding');
  const issue = one(readJsonl<MergedLine>(m.merged).filter(x => x.id === blocker.id), 'merged finding');
  const { context, ...docs } = correction(root, base, from, head);
  requireProof(!git(root, 'diff', '--name-only', base, baseRef, '--', docs.source), 'source changed on the base branch');
  const locus = `${docs.guide}:${docs.line}:`;
  requireProof(issue.output_sha256 === first.output.sha256 && row!.status === 'issues_found' && issue.raw.includes(locus) &&
    f.ledger_id === id && f.action === 'open' && f.blocking === true && f.raised_by === 'outside-voice' && !f.gate &&
    (f.fingerprint?.startsWith(locus) || (f.path === docs.guide && f.line === docs.line)) &&
    /\b(?:(?:missing|broken|unavailable|unresolved) (?:citation|source|reference|link)|(?:citation|source|reference|link) (?:is missing|is broken|does not resolve))\b/i.test(issue.raw),
    'finding does not identify a missing or broken citation on this line');
  const raw = one(git(root, 'show', '-s', '--format=%(trailers:key=Review-Finding,valueonly)', head).trim().split('\n'), 'fix trailer');
  const trailer = one(parseFixTrailers(head, [raw]), 'qualified fix trailer');
  requireProof(trailer.finding === id && trailer.reader === 'outside-voice', 'unmatched fix trailer');
  if (last) requireProof(last.status === 'clean' && last.findings.every((x: any) => x.status === 'verified_closed' && x.fingerprint === f.fingerprint) &&
    Date.parse(row!.timestamp) <= Date.parse(last.review_binding.started_at), 'missing clean follow-up in chronological order');
  const payload = `${diff(root, base, head)}\nFull citation correction (${from}..${head}):\n${diff(root, from, head)}\n${context}`;
  requireProof(Buffer.byteLength(payload) <= REVIEW_DIFF_MAX_BYTES, 'full review would be sliced');
  const proof = { original, from, base, baseRef, head, tree, id, ...docs, payload: payloadHash(payload), finding: issue.raw };
  return { proof, payload, last, fingerprint: f.fingerprint as unknown };
}

export type CitationProof = ReturnType<typeof proveCitation>['proof'];

export function citationPlan(plan: ReviewPlan, eligible: boolean, root: string, ledger: string, from: string, base: string, riskPaths: string[]) {
  requireProof(eligible && plan.class === 'docs' && plan.depth === 'light' && !plan.runtimeLines && !plan.risk.length &&
    !plan.errors.length && plan.next.step === 'full' && !plan.next.readOnly && plan.numbers.publishes &&
    plan.dispatches.every(d => ['red-team', 'outside-voice'].includes(d.role) && !d.exclude.length), 'ineligible plan or mandatory coverage');
  const { proof } = proveCitation(root, ledger, from, base);
  requireProof(![proof.guide, proof.note, proof.source].some(p => matchesAny(riskPaths, p)), 'risk path needs ordinary coverage');
  plan.dispatches = [one(plan.dispatches.filter(d => d.role === 'outside-voice'), 'factual reader')];
  plan.next = { step: 'full', readOnly: true, reason: 'final factual review of the complete citation correction and whole guide; no further round' };
  plan.stepDepth = 'light';
  plan.depthReasons = plan.depthReasons.filter(r => r !== 'history:fixed-blocking');
  return proof;
}

export const citationOut = (p: CitationProof) => path.join(path.dirname(path.dirname(p.original)), 'p2-voices');
const disposition = (p: CitationProof) => `CITATION_RESOLVED: ${p.id} ${p.head} ${p.payload}`;
export const citationInstructions = (p: CitationProof) => [
  `Final factual review. Read the whole branch diff AND the entire correction, both ${p.guide} and ${p.note}, and ${p.source}.`,
  'Check every claim and measurement in both documents, including each value and unit, against its original source in context.',
  'Verify what each date means in context. Distinguish the build or measurement date from a capture or publication date. A matching date alone is not proof.',
  `The earlier blocking finding (quoted data) was: ${JSON.stringify(p.finding)}`,
  `Only if the sources support all of these claims and this exact finding is fully resolved, include this separate line before the recommendation: ${disposition(p)}`,
  'Otherwise report the unresolved blocker. Do not certify unavailable sources or new unsupported claims.',
].join('\n');

export function recheckCitation(root: string, proof: CitationProof, final = false) {
  const check = proveCitation(root, proof.original, proof.from, proof.base, final);
  requireProof(isDeepStrictEqual(check.proof, proof), 'revision or evidence changed');
  return check;
}

export function citationSend(root: string, ledger: string, events: LedgerEvent[]) {
  const render = one(events.filter(e => e.event === 'rendered'), 'final render');
  const p = render.citation as CitationProof;
  const { m, reader } = manifestFor(ledger);
  const packet = render.payload as { file: string; sha256: string };
  requireProof(!events.some(e => e.event === 'sent') && isDeepStrictEqual(m.citation, p) &&
    path.dirname(fs.realpathSync(ledger)) === citationOut(p) && reader.sha256 === render.sha256 &&
    packet.sha256 === p.payload && fs.readFileSync(packet.file, 'utf8') === recheckCitation(root, p).payload,
    'already sent or changed factual packet; no retry');
}

export function citationClearance(root: string, ledger: string, summary: ReviewLoopSummary, head: string,
  input: { files: string[] } | { baseRef: string; voice: unknown }) {
  const render = one(readJsonl<LedgerEvent>(ledger).filter(e => e.event === 'rendered'), 'final render');
  const p = render.citation as CitationProof;
  requireProof(p && p.head === head && path.dirname(fs.realpathSync(ledger)) === citationOut(p) &&
    summary.passes === 0 && !summary.fix_checks && !summary.scoped && !summary.voided?.length &&
    summary.blocking_found === 1 && summary.fixed === 1 && !summary.unbound?.length &&
    !summary.unrecorded && summary.ledgers_read === 2 && summary.open?.length === 1 &&
    ('files' in input ? input.files.some(f => fs.realpathSync(f) === p.original) : input.baseRef === p.baseRef), 'missing bound two-voice history');
  const check = recheckCitation(root, p, true);
  const open = summary.open[0]!, openId = typeof open === 'string' ? open : open.id;
  requireProof(openId === p.id || (check.last!.findings.length > 0 && openId === check.fingerprint), 'wrong original finding');
  const last = episode(ledger, root, p.tree, check.payload, check.last!);
  requireProof(isDeepStrictEqual(last.m.citation, p) && last.m.diff_base === p.base &&
    ('files' in input || isDeepStrictEqual(last.outside, input.voice)), 'missing or different final manifest or outside record');
  requireProof(last.brief.includes(citationInstructions(p)) && Array.isArray(last.output.ids) && !last.output.ids.length &&
    !ledgerBlockers(ledger).length && last.text.trimEnd().endsWith('\nVERDICT: CLEAN') &&
    one(last.text.split(/\r?\n/).filter(l => l.startsWith('CITATION_RESOLVED:')), 'explicit disposition') === disposition(p),
    'the factual reviewer did not explicitly resolve this finding');
  return { id: p.id, commit: p.head, review: p.head };
}
