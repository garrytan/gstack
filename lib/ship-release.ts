/**
 * ship-release — /ship Step 12 (version), Steps 15-16 (release commit, verification)
 * and Step 17 (push) as gstack-ship-release's three commands. They chain
 * gstack-ship-policy, gstack-version-bump, gstack-next-version, gstack-decision-log,
 * gstack-wtree, gstack-docs-candidate compare, gstack-evidence, gstack-pregate (the
 * stamped-tree rerun and the sealed guard) and git, print a compact result, and stop
 * with STOP: wherever the prose assigns the decision to the agent: the bump level, a
 * rebump, an incomplete queue, a sibling's claim, feature-commit grouping, a changed
 * reviewed tree, stale docs, failing or zero-run tests, the pre-push offer and pushes
 * that fail.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { mergeChangelogs, normalizeChangelog } from './changelog-check';
import { versionAtRef } from './restamp';
import { classifyPath } from './review-depth';
import { matchesAny, resolveBaseBranch } from './ship-policy';
import { absorbedByBase, baseHolds, boundedPaths, comparePath, contextPacket, gateEditedPaths, isTestCode, PACKET_SECTION_CAP, readScopedReview, touchedPaths, type BoundedKind, type PatchSides } from './ship-patch';
import { extractReceipt, heldBy, receiptRuns, runId } from './ship-receipt';
import { finishRun, readRunRecord } from './ship-run-record';
import { isAuthoritativeForChannel, isLabSession } from './lab-provenance';
import { releaseReviewProblem, saveFinishReviewContext } from './review-eligibility';
import { mechanicalPaths, writeMechanicalRecord } from './ship-mechanical';
import { uidSidecars } from './ship-sidecar';
import type { MechanicalConstant } from './ship-policy-mechanical';
import { forbidSpecs } from './review-fetch';
import { readRuledNotes, repoRuledNotes, ruledEditLine, ruledEdits, ruledNoteText, type RuledNote } from './ruled-notes';
import { dispositionedOn, gateDispositionText, readGateDispositions } from './gate-dispositions';
import { parseReceiptDocs, type ReceiptDocs } from './ship-receipt-docs';
import { redactFindingSpans, scan } from './redact-engine';
import { describeMessages, isCredential, pushUrls, scanPushedMessages } from './commit-message-scan';
import { resolveStateRoot } from './state-root';
import { bumpVersion, cmpVersion, fmtVersion, parseVersion, versionWidth, type Bump } from './version-source';
import { waitForRun } from './ci-carry';
import { MIN_POLL_MS } from './gh-poll';
import { lanesOnlyHeadPolicy } from './pregate/head-policy';
import { finishPlan, recordFinishPlan } from './plan-record';
import { PREPUSH_CHECK_IDS } from './pregate/index';
import { checkBranch, loadPlainTitlePolicy, type PlainFinding } from './plain-title';
import { buildRunCheck } from './pregate/run-check';
import { parseGitHost, readHostFlag } from './git-host';
import { gitPath } from './git-path';
import { receiptReviewAtHead } from './ship-receipt-depth';
import { BIN_DIR } from './script-invocation';
import { isWtreeCachePath } from './wtree-cache';
import { bin, binAsync, carryLane, carryNoneLines, evidenceExempt, firstLine, flagReader, fragmentPath, git, laneLine, lanes, mappedLanes, openReadyReviewNumber, openReviewBody, pregateStepTimeoutArgs, pregateTimeLimit, recordCiTimeout, releasePaths, Report, runLanes, sh, shipPolicy, short, stampedFiles, STEP_TIMEOUT_USAGE, stepBudget, stepTimeoutValid } from './ship-bin-common';

export const RELEASE_HELP = `gstack-ship-release — /ship Steps 12 and 15-17 (ship/SKILL.md)

  version --base <base> [--bump micro|patch|minor|major] [--version <v>] [--keep-current] [--accept-incomplete] [--why <text>] [--answer <owner's words>]
      Step 12: classify, pick the queue-aware version, write it with --regen-digest --changelog, log the decision;
      --keep-current (or --version <current>) keeps VERSION; under bump ask a session no person answers needs --answer before a bump is written
  finish --base <base> --reviewed-tree <tree> [--reviewed-base <sha>] --docs-post <post.json> [--lane <label>=<command>]... [--build <command>]...
         [--trailer <text>] [--docs-rechecked] [--no-lanes-approved] [--context-reviewed <record.json>] [--step-timeout <s>]
         [--host github|gitlab] [--docs-requested <path>... --docs-result <the audit's result JSON>]
      Release commit, builds, reviewed-tree route, docs freshness, stale lanes and pregate (--reviewed-base routes base/context).
      finish and post-review push: [--review-run <dir> --review-since <iso> [--legacy-unique-proof]]
  push --branch <branch-name> [--gate-open <n>] [--gate-open-approved] [--host github|gitlab] [--early [--base <base>]] [--step-timeout <s>]
      Step 17: branch, gate, sealed and pre-push guards, idempotency check, git push -u;
      --early (the Phase 2 push before review, so CI runs beside it) also runs pregate's secrets scan on the commits first
  accept --base <base> --lane <label>=<command>... [--wait <s>] [--step-timeout <s>]
      Wait for final-tree CI (default 170 seconds), carry mapped lanes, check freshness and rerun pregate.

--step-timeout <s> (finish, accept, push): the whole gstack-pregate run's budget, 1 to 86400; unset, the base .gstack/pregate.json
  step_timeout_s applies, else 3600 s; at the limit it is stopped and prints PREGATE: time limit hit with the way out

At most 30 lines each; STOP: names what the agent must decide or repair, and nothing after it ran.
Exit codes: 0 ok · 2 usage · 3 STOP`;

const LEVELS: Bump[] = ['micro', 'patch', 'minor', 'major'];
const KEPT_NEXT = 'Step 13: no version heading (the entry stays under ## [Unreleased], or is left to the repo\'s release process); an unprefixed Step 18 title and "version":null in Step 20';

function classify(cwd: string, base: string): { state?: string; json?: any; error?: string } {
  const c = bin(cwd, 'gstack-version-bump', ['classify', '--base', base], 60_000);
  if (c.status !== 0) return { error: firstLine(c.stderr) || `exit ${c.status}` };
  try { const json = JSON.parse(c.stdout); return { state: json.state, json }; } catch { return { error: 'classify printed no JSON' }; }
}

/** The first component that changed from base to current (an absent fourth is zero). */
function derivedLevel(base: string, current: string): Bump | null {
  const a = parseVersion(base), b = parseVersion(current);
  if (!a || !b) return null;
  const order: Bump[] = ['major', 'minor', 'patch', 'micro'];
  const i = a.findIndex((n, k) => n !== b[k]);
  return i < 0 ? null : order[i]!;
}

function queue(cwd: string, base: string, level: Bump, baseVersion: string): { version?: string; json?: any; note: string } {
  const r = bin(cwd, 'gstack-next-version', ['--base', base, '--bump', level, '--current-version', baseVersion], 180_000);
  let json: any;
  try { json = JSON.parse(r.stdout); } catch { return { note: `unverified (gstack-next-version exit ${r.status}, no JSON)` }; }
  const usable = r.status === 0 && typeof json.version === 'string' && parseVersion(json.version) && (json.offline === false || json.fallback === 'git');
  return usable ? { version: json.version, json, note: json.offline ? 'git-fallback' : 'live' } : { json, note: 'unverified (offline without the git fallback, or no valid version)' };
}

export function version(argv: readonly string[], cwd: string): Report {
  const { flag, has } = flagReader(argv);
  const base = flag('--base')!;
  const r = new Report();
  const policy = shipPolicy(cwd, base);
  const fragment = fragmentPath(policy, cwd);
  if (policy?.queue_mode === 'stamp-at-merge' || fragment) return r.add(`VERSION: skipped (policy: ${fragment ? 'changelog_fragments' : 'queue_mode stamp-at-merge'} replaces Step 12 items 1-4; the merge stamps it)`).next(fragment ? `Step 13: write the entry as ${fragment} (entry text only, no heading), never an [Unreleased] section` : 'Step 13: write the CHANGELOG entry under ## [Unreleased]');
  let c = classify(cwd, base);
  if (c.error) return r.stop(`a configured version file is missing, empty, unreadable or malformed: ${c.error}; fix it or its pin, then rerun (never substitute 0.0.0.0)`);
  const never = policy?.bump === 'never';
  if (never && (c.state === 'ALREADY_BUMPED' || c.state === 'DRIFT_STALE_PKG')) return r.stop(`VERSION moved from ${c.json.baseVersion} to ${c.json.currentVersion} but the policy says bump never: put VERSION and the manifest back to the base version, or change the policy`);
  if (c.state === 'DRIFT_STALE_PKG') {
    const rep = bin(cwd, 'gstack-version-bump', ['repair'], 60_000);
    r.add(`REPAIR: ${rep.status === 0 ? 'package manifest synced to VERSION' : `failed (${firstLine(rep.stderr)})`}`);
    if (rep.status !== 0) return r.stop('gstack-version-bump repair failed; fix the manifest, then rerun');
    c = classify(cwd, base);
    if (c.error || c.state !== 'ALREADY_BUMPED') return r.stop(`after repair the state is ${c.state ?? c.error}; reconcile by hand, then rerun`);
  }
  const j = c.json;
  if (c.state === 'NO_VERSION') return r.add(`VERSION: skipped (no version source: ${j.versionSource?.path ?? '-'}, ${j.versionSource?.reason ?? '-'})`).next('ship without a version change: no Step 13 entry heading, an unprefixed Step 18 title, "version":null in Step 20');
  if (c.state === 'DRIFT_UNEXPECTED') return r.stop('package.json disagrees with VERSION while VERSION matches base: reconcile the manual edit, then rerun');
  if (c.state !== 'FRESH' && c.state !== 'ALREADY_BUMPED') return r.stop(`unknown classify state ${c.state}`);
  const explicit = flag('--version');
  if (explicit && !parseVersion(explicit)) return r.stop(`--version ${explicit} is not a version`);
  const fresh = c.state === 'FRESH';
  const asked = flag('--bump') as Bump | undefined;
  if (asked && !LEVELS.includes(asked)) return r.stop(`--bump ${asked} is not micro, patch, minor or major`);
  if (never) {
    if (asked || (explicit && cmpVersion(parseVersion(explicit)!, parseVersion(j.baseVersion)!) !== 0)) return r.stop(`policy bump never: unit PRs keep VERSION at ${j.baseVersion}; a release bump belongs to the release process (gstack-version-bump write), never Step 12`);
    return r.add(`VERSION: ${j.baseVersion} kept (policy: bump never; no write)`).next(KEPT_NEXT);
  }
  const atBase = !!explicit && cmpVersion(parseVersion(explicit)!, parseVersion(j.baseVersion)!) === 0;
  const keep = fresh && (has('--keep-current') || atBase);
  const mover = asked ? `--bump ${asked}` : explicit && !atBase ? `--version ${explicit}` : '';
  if (keep && mover) return r.stop(`${mover} moves VERSION and ${has('--keep-current') ? '--keep-current' : `--version ${explicit}`} keeps it: pass one`);
  if (keep) return r.add(`VERSION: ${j.baseVersion} kept (FRESH, ${has('--keep-current') ? '--keep-current' : `--version ${explicit}`}; no write)`).next(KEPT_NEXT);
  const level = fresh ? asked ?? (policy?.bump === 'patch' ? 'patch' : undefined) : asked ?? derivedLevel(j.baseVersion, j.currentVersion) ?? undefined;
  if (!level) {
    const stat = git(cwd, ['diff', `origin/${base}`, '--shortstat']).stdout.trim();
    return r.stop(`BUMP_LEVEL needed (FRESH, ${stat || 'no diff'}): MICRO under 50 lines, PATCH 50+ with no feature signal, MINOR/MAJOR ask first (Step 12.2); rerun with --bump <level>, or with --keep-current to leave VERSION at ${j.baseVersion}`);
  }
  const answer = flag('--answer');
  if (explicit && cmpVersion(parseVersion(explicit)!, parseVersion(j.baseVersion)!) <= 0) return r.stop(`${explicit} is not above the base version ${j.baseVersion}`);
  const rewrites = fresh ? !!asked : !!explicit && cmpVersion(parseVersion(explicit)!, parseVersion(j.currentVersion)!) !== 0;
  if (rewrites && policy?.bump !== 'patch' && !answer) {
    const kind = bin(cwd, 'gstack-session-kind', [], 30_000).stdout.trim() || 'unknown';
    const pick = [asked && `--bump ${asked}`, explicit && `--version ${explicit}`].filter(Boolean).join(' ');
    if (kind !== 'interactive') return r.stop(`BUMP_ANSWER_REQUIRED (${kind} session, bump ask): a version Step 12 writes is the owner's approval, and a brief's "take the recommended option" is not an answer. Ask: ${pick} (recommended), keep ${fresh ? j.baseVersion : j.currentVersion} (--keep-current), or stop; then rerun with ${pick} --answer "<their words>". A repo whose unit PRs never bump sets bump never; one that always takes PATCH sets bump patch`);
  }
  let q = queue(cwd, base, level, j.baseVersion);
  if (q.json?.complete === false) q = queue(cwd, base, level, j.baseVersion);
  if (q.json?.complete === false && !has('--accept-incomplete')) return r.stop(`the queue read is incomplete (unknown_claims=${(q.json.unknown_claims ?? []).join(',')}): ask to use ${q.version ?? 'the pick'} (recommended; Version Gate rereads the queue) and rerun with --accept-incomplete, or stop`);
  for (const w of (q.json?.warnings ?? []).slice(0, 3)) r.add(`QUEUE_WARNING: ${String(w).slice(0, 200)}`);
  let next = explicit ?? (fresh ? q.version ?? fmtVersion(bumpVersion(parseVersion(j.baseVersion)!, level, versionWidth(j.baseVersion)), versionWidth(j.baseVersion)) : j.currentVersion);
  if (!fresh && !explicit && q.version && q.version !== j.currentVersion && !has('--keep-current')) {
    return r.stop(`ALREADY_BUMPED at ${j.currentVersion} but the queue picks ${q.version}: ask to rebump (rerun with --version ${q.version}; refresh the CHANGELOG and PR title) or keep (rerun with --keep-current; CI rejects a collision)`);
  }
  const sibling = (q.json?.active_siblings ?? []).find((s: any) => s.version && parseVersion(s.version) && cmpVersion(parseVersion(s.version)!, parseVersion(next)!) >= 0);
  if (sibling && !explicit) return r.stop(`sibling ${sibling.branch} holds ${sibling.version} >= ${next}: choose to advance past it (rerun with --version <v>) or stop and sync`);
  if (!fresh && explicit === undefined) {
    r.add(`VERSION: ${j.baseVersion} -> ${next} level=${level} state=ALREADY_BUMPED queue=${q.note} (kept, no write)`);
    return r.next(`Step 13: CHANGELOG entry under ${next}`);
  }
  if (cmpVersion(parseVersion(next)!, parseVersion(j.baseVersion)!) <= 0) return r.stop(`${next} is not above the base version ${j.baseVersion}`);
  const changelog = typeof policy?.changelog === 'string' ? policy.changelog : 'CHANGELOG.md';
  let w = bin(cwd, 'gstack-version-bump', ['write', '--version', next, '--regen-digest', '--changelog', changelog], 300_000);
  if (w.status === 3) {
    bin(cwd, 'gstack-version-bump', ['repair'], 60_000);
    w = classify(cwd, base).state === 'ALREADY_BUMPED' ? { ...w, status: 0, stdout: w.stdout || '{}' } : w;
  }
  if (w.status !== 0) return r.stop(`gstack-version-bump write exited ${w.status}: ${firstLine(w.stderr)}${w.status === 2 ? ' (nothing was written)' : ''}`);
  let wrote: any = {};
  try { wrote = JSON.parse(w.stdout); } catch { /* reported below */ }
  r.add(`VERSION: ${j.baseVersion} -> ${next} level=${level} state=${c.state} queue=${q.note} wrote=${wrote.wrote ?? next}`);
  if (wrote.agentsDigest === false) r.next('run bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null scripts/gen-agents-digest.ts and stage the digest with the bump');
  const why = flag('--why') ?? `${level} bump from the diff`;
  bin(cwd, 'gstack-decision-log', [JSON.stringify({ decision: `Ship ${next} (${level})`, rationale: answer ? `${why}; owner: ${answer}` : why, scope: 'repo', source: 'skill', confidence: 9 })], 30_000);
  return r.next(`Step 13: CHANGELOG entry under ${next}`);
}

function commitRelease(cwd: string, release: string[], trailer: string | undefined, r: Report): boolean {
  const st = git(cwd, ['status', '--porcelain', '-z', '--untracked-files=all']);
  if (st.status !== 0) {
    r.stop(`git status failed while checking release metadata: ${firstLine(st.stderr || st.stdout) || `exit ${st.status}`}`);
    return false;
  }
  const raw = st.stdout.split('\0');
  const dirty: Array<{ xy: string; path: string; stageable: boolean }> = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!entry) continue;
    const xy = entry.slice(0, 2);
    const p = entry.slice(3);
    const from = xy.includes('R') || xy.includes('C') ? raw[++i] : undefined;
    if (xy === '!!') continue;
    dirty.push({ xy, path: p, stageable: xy[1] !== ' ' });
    if (xy.includes('R') && from) dirty.push({ xy: 'D ', path: from, stageable: xy[1] === 'R' });
  }
  const outside = dirty.filter(e => !release.includes(e.path));
  const cache = outside.filter(e => e.xy === '??' && isWtreeCachePath(e.path)).map(e => e.path);
  const feature = outside.filter(e => !(e.xy === '??' && isWtreeCachePath(e.path))).map(e => e.path);
  if (feature.length && cache.length) {
    r.stop(`uncommitted changes outside release metadata: ${short(feature, 8)}; commit them in bisectable chunks with their tests and docs (Step 15), and delete or add untracked cache artifacts (${short(cache, 4)}) to .git/info/exclude, then rerun`);
    return false;
  }
  if (feature.length) {
    r.stop(`uncommitted changes outside release metadata: ${short(feature, 8)}; commit them in bisectable chunks with their tests and docs (Step 15), then rerun`);
    return false;
  }
  if (cache.length) {
    r.stop(`uncommitted cache artifacts outside release metadata: ${short(cache, 8)}; delete them or add them to .git/info/exclude, then rerun (untracked cache paths are excluded from the gstack-wtree review fingerprint, so no new /gstack-ship review is needed)`);
    return false;
  }
  const meta = [...new Set(dirty.filter(e => release.includes(e.path)).map(e => e.path))];
  if (!meta.length) { r.add('COMMIT: nothing left to commit'); return true; }
  const toStage = [...new Set(dirty.filter(e => e.stageable && release.includes(e.path)).map(e => e.path))];
  if (toStage.length) {
    const add = git(cwd, ['add', '--', ...toStage]);
    if (add.status !== 0) {
      r.stop(`git add of release metadata failed: ${firstLine(add.stderr || add.stdout) || `exit ${add.status}`}`);
      return false;
    }
  }
  const v = meta.includes('VERSION') && fs.existsSync(path.join(cwd, 'VERSION')) ? fs.readFileSync(path.join(cwd, 'VERSION'), 'utf8').trim() : null;
  const msg = `${v ? `chore: bump version and changelog (v${v})` : 'chore: changelog and TODOS'}${trailer ? `\n\n${trailer}` : ''}`;
  const c = git(cwd, ['commit', '-q', '-m', msg]);
  if (c.status !== 0) { r.stop(`release commit failed: ${firstLine(c.stderr || c.stdout)}`); return false; }
  r.add(`COMMIT: ${git(cwd, ['rev-parse', '--short=12', 'HEAD']).stdout.trim()} ${msg.split('\n')[0]} (${short(meta, 5)})`);
  return true;
}

/**
 * A harness pin edit that only records changed harness files as non-behavioral at the same version and patterns (GST-1031): release
 * metadata, like a version stamp. The pins live one file per harness file under scripts/harness-pins/ (GST-1084), beside a manifest
 * holding only version and patterns. A bump, a pattern change or a pin without its reason is behavior.
 */
const HARNESS_MANIFEST = 'scripts/harness-version.json';
const HARNESS_PINS = 'scripts/harness-pins/';
function harnessRepin(cwd: string, from: string, to: string, p: string): boolean {
  if (p !== HARNESS_MANIFEST && !(p.startsWith(HARNESS_PINS) && p.endsWith('.json'))) return false;
  const read = (tree: string, file: string): any => { const s = git(cwd, ['show', `${tree}:${file}`]); if (s.status !== 0) return undefined; try { return JSON.parse(s.stdout); } catch { return null; } };
  const a = read(from, HARNESS_MANIFEST), b = read(to, HARNESS_MANIFEST);
  if (!a || !b || Object.keys(b).sort().join() !== 'patterns,version' || a.version !== b.version || JSON.stringify(a.patterns) !== JSON.stringify(b.patterns)) return false;
  if (p === HARNESS_MANIFEST) return true;
  const e = read(to, p);
  return e === undefined || JSON.stringify(read(from, p)) === JSON.stringify(e)
    || (e?.since === b.version && typeof e?.nonBehavioral === 'string' && e.nonBehavioral.trim().length >= 10);
}

/**
 * Step 16 stage 2's route. With --reviewed-base, a path whose branch patch is the reviewed one counts as base (lib/ship-patch.ts).
 * Every ruling prints as RULED_NOTE (GST-1537), and every owner gate disposition (an approved gstack-approvals gate row at its
 * fingerprint, head in range, lib/gate-dispositions.ts) as GATE_DISPOSITION (GST-2491). Authored docs keep the stage 2.2
 * recheck. A granted fix-check no longer counts as a review (GST-3562 part 4): an edit after the review bound is behavior.
 */
type Routed = Record<'behavior' | 'docs' | 'metadata' | 'tests' | 'base' | 'context' | 'bounded' | 'mechanical' | 'sidecar' | 'ruled' | 'excluded', string[]>;
type ReviewedBase = { commit: string; parent: boolean };
type RouteOpts = { docsRechecked: boolean; contextReviewed?: string; audited: Record<string, string | null> | null; bookkeeping: readonly string[]; mechanical: readonly MechanicalConstant[]; testCode: readonly string[]; excluded: readonly string[]; reviewExclude: boolean; riskPaths: readonly string[]; baseRelease?: string[] };

/**
 * The --reviewed-base commit: one on the base, or a landed stack parent (GST-1399). A child reviewed against its parent
 * branch saves the parent's head; once the parent squash-merges and the child merges the base, that head is on no base
 * history, but the branch contains it and a base commit holds its change outside release metadata (heldBy), changelog
 * fragments included, since a release folds every fragment on the base.
 * Each side's patch then runs from the parent, so the parent's and the base's edits are base, and a parent the base never
 * received, or any other commit off the base, still stops. The route then also reads every path the branch ships against
 * the base, unchanged since review or not, so a parent change the base never received, or a merge that kept a line the
 * base changed since, still stops even when the landed check's metadata exclusions let the parent through.
 */
function reviewedBaseCommit(cwd: string, baseRef: string, reviewedBase: string, metadata: string[], r: Report): ReviewedBase | null {
  const rb = git(cwd, ['rev-parse', '--verify', '--quiet', `${reviewedBase}^{commit}`]).stdout.trim();
  if (!rb) { r.stop(`--reviewed-base ${reviewedBase.slice(0, 40)} is not a commit in this clone: pass the merge base saved with the reviewed tree (git merge-base ${baseRef} HEAD at Step 11)`); return null; }
  if (git(cwd, ['merge-base', '--is-ancestor', rb, baseRef]).status === 0) return { commit: rb, parent: false };
  const cb = git(cwd, ['merge-base', baseRef, 'HEAD']).stdout.trim();
  const at = cb && git(cwd, ['merge-base', '--is-ancestor', rb, 'HEAD']).status === 0 ? heldBy(cwd, rb, cb, [':(top)', ...metadata]) : null;
  if (at) {
    r.add(`REVIEWED_BASE: stack parent ${rb.slice(0, 12)} landed on ${baseRef} at ${at.slice(0, 12)}`);
    return { commit: rb, parent: true };
  }
  r.stop(`--reviewed-base ${rb.slice(0, 12)} is not on ${baseRef}, nor a landed stack parent (a commit this branch contains whose change ${baseRef} already holds): pass the merge base saved with the reviewed tree (git merge-base <the review's base> HEAD at Step 11)`);
  return null;
}

/** Where a branch commit's own patch starts: its merge base with the base, or the landed stack parent when the commit holds it and forked before it. */
function patchBase(cwd: string, baseRef: string, commit: string, parent: string | undefined): string {
  const fork = git(cwd, ['merge-base', baseRef, commit]).stdout.trim();
  const holds = (a: string, d: string) => git(cwd, ['merge-base', '--is-ancestor', a, d]).status === 0;
  return parent && fork && holds(parent, commit) && holds(fork, parent) ? parent : fork;
}



/** The owner's rulings and gate dispositions finish prints with stage 2's route (GST-1537, GST-2491). */
function printRulings(cwd: string, r: Report, notes: readonly RuledNote[]): void {
  const reviewRows: Record<string, any>[] = bin(cwd, 'gstack-review-read', [], 60_000).stdout.split('\n---CONFIG---')[0].split('\n')
    .flatMap(l => { try { const v = JSON.parse(l); return (v?.skill === 'review' || v?.skill === 'review-fix-check') && isAuthoritativeForChannel(v) ? [v] : []; } catch { return []; } });
  for (const n of notes) if (!n.finding.startsWith('edit:')) r.add(`RULED_NOTE: ${ruledNoteText(n)}`);
  for (const d of readGateDispositions(cwd)) r.add(`GATE_DISPOSITION: ${gateDispositionText(d)}${reviewRows.some(v => dispositionedOn(cwd, v, [d]).length) ? '' : ' (no open gate finding at this fingerprint on a review row whose range holds this head; not applied)'}`);
}

/**
 * The candidates the base policy's review_exclude_paths selection at HEAD excludes from every reader (GBRA-108): the selection
 * gstack-ship-receipt write records (receiptReviewAtHead), read from origin/<base>, so a branch cannot exclude its own files, and
 * one that keeps gate paths, gate-tagged, code, config, agent-prose and secret-line files. A review.risk_paths match stays, and
 * so does everything when the routed tree is not HEAD's.
 */
function reviewerExcluded(cwd: string, base: string, now: string, candidates: readonly string[], opts: RouteOpts): string[] {
  if (!candidates.length || !opts.reviewExclude) return [];
  const head = git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).stdout.trim();
  if (!head || git(cwd, ['rev-parse', `${head}^{tree}`]).stdout.trim() !== now) return [];
  const x = receiptReviewAtHead(cwd, base, BIN_DIR, head).exclude;
  return x.state === 'active' ? candidates.filter(p => x.excluded.has(p) && !matchesAny(opts.riskPaths, p)) : [];
}

function route(cwd: string, base: string, reviewed: string, reviewedBase: ReviewedBase | undefined, release: string[], opts: RouteOpts, r: Report): Routed | null {
  const now = bin(cwd, 'gstack-wtree', [], 60_000).stdout.trim();
  if (!/^[0-9a-f]{40,64}$/.test(now)) { r.stop('gstack-wtree printed no tree; the stage 2 comparison is blocked'); return null; }
  const changedSet = touchedPaths(cwd, reviewed, now);
  if (!changedSet) { r.stop(`the reviewed tree ${reviewed} is unreadable: a missing snapshot blocks stage 2`); return null; }
  const baseRef = `origin/${base.replace(/^origin\//, '')}`;
  let sides: PatchSides | undefined;
  let touched = new Set<string>();
  let shipped = new Set<string>();
  const parent = reviewedBase?.parent ? reviewedBase.commit : undefined;
  if (reviewedBase !== undefined) {
    const cb = git(cwd, ['merge-base', baseRef, 'HEAD']).stdout.trim();
    let rb = reviewedBase.commit;
    if (!parent) {
      const reviewedCommit = git(cwd, ['log', '--first-parent', '--max-count=200', '--format=%H %T', 'HEAD']).stdout
        .split('\n').map(l => l.trim().split(' ')).find(([, t]) => t === reviewed)?.[0];
      const actualMb = reviewedCommit ? git(cwd, ['merge-base', baseRef, reviewedCommit]).stdout.trim() : '';
      if (actualMb && actualMb !== rb && git(cwd, ['merge-base', '--is-ancestor', actualMb, rb]).status === 0) {
        r.add(`REVIEWED_BASE: ${rb.slice(0, 12)} is ahead of reviewed commit ${reviewedCommit!.slice(0, 12)}'s merge base with ${baseRef}; using merge base ${actualMb.slice(0, 12)}`);
        rb = actualMb;
      }
    }
    const a = touchedPaths(cwd, rb, reviewed);
    const b = cb ? touchedPaths(cwd, cb, now) : null;
    if (!a || !b) { r.stop(`git could not diff the branch against ${baseRef} (fetch it first): stage 2 is blocked`); return null; }
    sides = { reviewedBase: rb, reviewed, currentBase: cb, current: now };
    touched = new Set([...a, ...b]);
    shipped = b;
  }
  const by: Routed = { behavior: [], docs: [], metadata: [], tests: [], base: [], context: [], bounded: [], mechanical: [], sidecar: [], ruled: [], excluded: [] };
  const isMetadata = (p: string) => parent && shipped.has(p) ? opts.baseRelease!.includes(p) || harnessRepin(cwd, sides!.currentBase, now, p) : release.includes(p) || harnessRepin(cwd, reviewed, now, p);
  const onlyShipped = new Set(parent ? [...shipped].filter(p => !changedSet.has(p)) : []);
  const baseSide = new Set<string>();
  for (const p of [...changedSet, ...onlyShipped].sort()) {
    let verdict = sides ? (!touched.has(p) || (parent && !shipped.has(p) && baseHolds(cwd, sides, p)) ? 'same' : comparePath(cwd, sides, p)) : 'changed';
    if (verdict === 'changed' && sides && !parent && sides.reviewedBase !== sides.currentBase && absorbedByBase(cwd, sides, p)) verdict = 'same';
    if (verdict === 'context' || verdict === 'spliced') baseSide.add(p);
    const metadata = isMetadata(p);
    by[verdict === 'same' || verdict === 'context' ? 'base' : metadata ? 'metadata' : sides && isTestCode(p, opts.testCode) ? 'tests' : classifyPath(p, cwd) === 'docs' && !matchesAny(opts.bookkeeping, p) ? 'docs' : verdict === 'spliced' ? 'context' : 'behavior'].push(p);
  }
  const shippedTests = by.tests.filter(p => onlyShipped.has(p));
  const gated = new Set([...(gateEditedPaths(cwd, reviewed, now, by.tests.filter(p => !onlyShipped.has(p) && !baseSide.has(p))) ?? by.tests), ...(gateEditedPaths(cwd, sides?.currentBase ?? reviewed, now, shippedTests) ?? shippedTests)]);
  by.behavior.push(...by.tests.filter(p => gated.has(p)));
  by.tests = by.tests.filter(p => !gated.has(p));
  const mech = mechanicalPaths(cwd, { sides, base, candidates: parent ? [] : [...by.behavior, ...by.tests, ...by.docs], declared: opts.mechanical });
  by.mechanical = Object.keys(mech.proven).sort();
  for (const k of ['behavior', 'tests', 'docs'] as const) by[k] = by[k].filter(p => !Object.hasOwn(mech.proven, p));
  const bounded = boundedPaths(cwd, { sides, reviewed, now, base: baseRef, candidates: parent ? [] : by.behavior, audited: opts.audited, bookkeeping: opts.bookkeeping });
  by.bounded = Object.keys(bounded.kinds).sort();
  by.behavior = by.behavior.filter(p => !by.bounded.includes(p));
  const late = (): Record<string, BoundedKind> => Object.fromEntries(by.bounded.map(p => [p, bounded.kinds[p]!]));
  const packetBody = sides && (by.context.length || by.tests.length || by.bounded.length) ? contextPacket(cwd, sides, by.context, by.tests, late()) : null;
  if (packetBody?.over.length) {
    r.add(`SCOPED_REVIEW: too large for the scoped review (over ${PACKET_SECTION_CAP} lines in a section): ${short(packetBody.over)}`);
    by.behavior.push(...packetBody.over);
    for (const k of ['context', 'tests', 'bounded'] as const) by[k] = by[k].filter(p => !packetBody.over.includes(p));
  }
  const notes = repoRuledNotes(readRuledNotes(cwd), cwd);
  printRulings(cwd, r, notes);
  const edits = notes.filter(n => n.finding.startsWith('edit:'));
  const { ruled, refused: refusedEdits } = ruledEdits(cwd, [...by.behavior, ...by.docs], now, edits);
  by.behavior = by.behavior.filter(p => !ruled.has(p));
  by.ruled = [...ruled.keys()].sort();
  const uid = uidSidecars(cwd, { sides, candidates: parent ? [] : by.behavior, excluded: opts.excluded });
  by.sidecar = Object.keys(uid.proven).sort();
  by.behavior = by.behavior.filter(p => !by.sidecar.includes(p));
  by.excluded = reviewerExcluded(cwd, base, now, parent ? [] : by.behavior, opts);
  by.behavior = by.behavior.filter(p => !by.excluded.includes(p));
  r.add(`ROUTE: reviewed=${reviewed.slice(0, 12)} current=${now.slice(0, 12)} behavior=${by.behavior.length} docs=${by.docs.length} metadata=${by.metadata.length} tests=${by.tests.length} base=${sides ? by.base.length : 'unknown'} context=${by.context.length}${by.bounded.length ? ` bounded=${by.bounded.length}` : ''}${by.mechanical.length ? ` mechanical=${by.mechanical.length}` : ''}${by.sidecar.length ? ` sidecar=${by.sidecar.length}` : ''}${by.excluded.length ? ` excluded=${by.excluded.length}` : ''}`);
  for (const [p, n] of ruled) r.add(ruledEditLine(p, n));
  for (const x of refusedEdits) r.add(`RULED_EDIT_REFUSED: ${x}`);
  for (const n of edits) r.add(`RULED_NOTE: ${ruledNoteText(n)}${[...ruled.values()].includes(n) ? '' : ' (no RULED_EDIT at this head; not applied)'}`);
  for (const x of bounded.refused) if (by.behavior.includes(x.path)) r.add(`ROUTE_BOUNDED_REFUSED: ${x.path} ${x.reason} (fix: ${x.fix}; crew/docs/troubleshooting.md#route-bounded-refused)`);
  for (const p of by.mechanical) r.add(`MECHANICAL: ${p} (${mech.proven[p]})`);
  for (const x of mech.refused) r.add(`ROUTE_MECHANICAL_REFUSED: ${x.path} ${x.reason} (crew/docs/troubleshooting.md#route-mechanical-refused)`);
  for (const p of by.sidecar) r.add(`UID_SIDECAR: ${p} (beside ${uid.proven[p]})`);
  for (const x of uid.refused) r.add(`ROUTE_SIDECAR_REFUSED: ${x.path} ${x.reason} (crew/docs/troubleshooting.md#route-sidecar-refused)`);
  for (const p of by.excluded) r.add(`REVIEW_EXCLUDED: ${p} (origin/${base.replace(/^origin\//, '')}'s review_exclude_paths keeps it out of every reviewer's diff; CI still tests it)`);
  if (by.behavior.length) { r.stop(`behavior, tests or build inputs changed since review (${short(by.behavior.sort())}): insert 5–11.5 → 12–14 → 16 before Step 17; plan that Step 9 with gstack-review-plan --post-review (stage 2.1)`); return null; }
  const kept = by.mechanical.length || by.sidecar.length ? writeMechanicalRecord(cwd, now, mech.proven, uid.proven) : null;
  if (kept) { r.stop(`the mechanical and sidecar paths cannot be recorded for gstack-ship-receipt write (${kept}): make that directory writable, then rerun finish (stage 2.1)`); return null; }
  const scoped = [...by.context, ...by.tests, ...by.bounded].sort();
  if (scoped.length && sides) {
    const where = gitPath(cwd, `gstack/scoped-review-${now.slice(0, 12)}.md`);
    if (!where.ok) { r.stop(`the scoped-review packet has no place to go (${where.error}); rerun finish (stage 2.1)`); return null; }
    const packet = where.path;
    const built = contextPacket(cwd, sides, by.context, by.tests, late());
    if (!opts.contextReviewed) {
      const why = [by.context.length ? `the base merge spliced lines into the reviewed hunks in ${short(by.context)}` : '', by.tests.length ? `test code changed since review in ${short(by.tests)}` : '',
        by.bounded.length ? `bounded edits since review in ${by.bounded.map(p => `${p} (${bounded.kinds[p]})`).join(', ')}` : ''].filter(Boolean).join('; ');
      try {
        fs.mkdirSync(path.dirname(packet), { recursive: true });
        fs.writeFileSync(packet, built.text);
      } catch (e) {
        r.stop(`${why}, but the scoped-review packet ${packet} cannot be written (${firstLine((e as Error).message)}): make its directory writable, then rerun finish (stage 2.1)`);
        return null;
      }
      r.stop(`${why}: one scoped reader (not a review round) reads ${packet}, then rerun with --context-reviewed <record.json> written beside the packet, outside the worktree ({"tree":"${now}","paths":[…],"reviewer":"<model>","verdict":"clean","packet_sha256":"${built.sha256}"}); a blocking finding is a behavior change (stage 2.1)`);
      return null;
    }
    const review = readScopedReview(opts.contextReviewed, { tree: now }, scoped);
    if (!review.ok) { r.stop(`--context-reviewed: ${review.message}`); return null; }
    if (by.bounded.length && review.review.packet_sha256 !== built.sha256) { r.stop(`--context-reviewed: the record's packet_sha256 is ${review.review.packet_sha256?.slice(0, 12) ?? 'missing'}, not ${built.sha256.slice(0, 12)}: bounded edits need a record bound to the packet the reader read (${packet}); rerun the reader on it (stage 2.1)`); return null; }
    r.add(`SCOPED_REVIEW: clean by ${review.review.reviewer} (${short(scoped)})`);
  }
  if (by.docs.length && !opts.docsRechecked) { r.stop(`authored docs changed since review (${short(by.docs)}): recheck the plan items they touch (stage 2.2), then rerun with --docs-rechecked`); return null; }
  return by;
}

/**
 * Step 16 stage 3. Test code, paths only the base or a stamp moved, a slot restamp after the audit (the CHANGELOG's heading
 * move or re-heading after the restamp writer's own merge of the base's CHANGELOG into the audited one, the version file's
 * version, each against the audited bytes; GST-906), and --docs-requested fixes the audit's own result asked for do not
 * stale the audit (GST-391).
 */
function docsFresh(cwd: string, base: string, postFile: string, moved: readonly string[], ruled: readonly string[], requested: string[], resultFile: string | undefined, parent: string | undefined, testCode: readonly string[], r: Report): boolean {
  const cmp = bin(cwd, 'gstack-docs-candidate', ['compare', postFile], 120_000);
  let stale: string[] | null = null;
  try { stale = JSON.parse(cmp.stdout).content_changed; } catch { stale = null; }
  if (stale === null) { r.stop(`gstack-docs-candidate compare failed: ${firstLine(cmp.stderr)}; documentation freshness is unknown (stage 3)`); return false; }
  const record = JSON.parse(fs.readFileSync(postFile, 'utf8'));
  const auditFile = path.join(cwd, '.gstack/tmp/docs-audit.json');
  let docsAudit: ReceiptDocs | null = null;
  if (fs.existsSync(auditFile)) {
    let raw: unknown;
    try { raw = JSON.parse(fs.readFileSync(auditFile, 'utf8')); } catch { raw = undefined; }
    const parsed = parseReceiptDocs(raw);
    if (!parsed.ok) { r.stop(`.gstack/tmp/docs-audit.json: ${parsed.message}; documentation status is unknown (stage 3)`); return false; }
    docsAudit = parsed.docs;
  }
  const accepted = docsAudit?.exception;
  if (accepted || record.exception) {
    const same = !!accepted && !!record.exception && docsAudit!.status === 'blocked' && record.exception.scope === docsAudit!.scope
      && (['accepted_by', 'date', 'via', 'reason'] as const).every(k => record.exception[k] === accepted[k]);
    if (!same) {
      r.stop(accepted
        ? `the Step 14.5 audit is blocked and ${postFile} names no matching owner-accepted exception: snapshot with --exception .gstack/tmp/docs-audit.json (documentation.md Blocked recovery step 3)`
        : `${postFile} names a documentation exception but .gstack/tmp/docs-audit.json is not the blocked record carrying it: rerun Step 14.5`);
      return false;
    }
  }
  const baseRef = `origin/${base.replace(/^origin\//, '')}`;
  const nul = (out: string) => out.split('\0').filter(Boolean);
  const auditBase = patchBase(cwd, baseRef, record.head, parent);
  const nowBase = git(cwd, ['merge-base', baseRef, 'HEAD']).stdout.trim();
  const nowTree = bin(cwd, 'gstack-wtree', [], 60_000).stdout.trim();
  const atAudit = auditBase ? touchedPaths(cwd, auditBase, record.head) : new Set<string>();
  const nowDiff = nowBase ? git(cwd, ['diff', '-z', '--name-only', '--no-renames', nowBase]) : null;
  if (!atAudit || (nowDiff && nowDiff.status !== 0)) { r.stop(`git could not list the paths the branch touched against ${baseRef}; documentation freshness is unknown (stage 3)`); return false; }
  const branchAtAudit = new Set([...atAudit, ...record.staged, ...record.unstaged, ...record.untracked]);
  const branchNow = new Set([...(nowDiff ? nul(nowDiff.stdout) : []), ...nul(git(cwd, ['ls-files', '-z', '--others', '--exclude-standard']).stdout).filter(p => !isWtreeCachePath(p))]);
  const changelog = shipPolicy(cwd, base)?.changelog;
  const versionFile = versionAtRef(cwd, 'HEAD');
  const restamped = stale.filter(p => {
    const isChangelog = p === changelog;
    if (!isChangelog && !('rel' in versionFile && p === versionFile.rel)) return false;
    const audited = typeof record.hashes?.[p] === 'string' ? git(cwd, ['cat-file', 'blob', record.hashes[p]]) : null;
    if (audited?.status !== 0) return false;
    let now: string;
    try { now = fs.readFileSync(path.join(cwd, p), 'utf8'); } catch { return false; }
    if (!isChangelog) return !!parseVersion(audited.stdout.trim()) && !!parseVersion(now.trim());
    const [atAuditBase, atNowBase] = [auditBase, nowBase].map(b => b ? git(cwd, ['show', `${b}:${p}`]) : null);
    if (atAuditBase?.status !== 0 || atNowBase?.status !== 0) return false;
    if (atAuditBase.stdout === atNowBase.stdout) return normalizeChangelog(audited.stdout) === normalizeChangelog(now);
    const kept = mergeChangelogs(audited.stdout, atAuditBase.stdout, atAuditBase.stdout);
    const merged = mergeChangelogs(audited.stdout, atNowBase.stdout, atAuditBase.stdout);
    return kept !== null && merged !== null && normalizeChangelog(kept) === normalizeChangelog(audited.stdout) && normalizeChangelog(merged) === normalizeChangelog(now);
  });
  const carried = { tests: stale.filter(p => isTestCode(p, testCode)), base: stale.filter(p => !isTestCode(p, testCode) && (moved.includes(p) || restamped.includes(p) || (!!auditBase && !!nowBase && !branchAtAudit.has(p) && !branchNow.has(p))
    || (!!auditBase && !!nowBase && /^[0-9a-f]{40,64}$/.test(nowTree) && ![...record.staged, ...record.unstaged, ...record.untracked].includes(p) && comparePath(cwd, { reviewedBase: auditBase, reviewed: record.head, currentBase: nowBase, current: nowTree }, p) === 'same'))), requested: [] as string[], accepted: [] as string[], fix_checked: [] as string[], ruled: stale.filter(p => ruled.includes(p)) };
  let audit: any = null;
  try { audit = resultFile ? JSON.parse(fs.readFileSync(resultFile, 'utf8')) : null; } catch { audit = null; }
  for (const p of requested.filter(q => stale!.includes(q) && !carried.tests.includes(q) && !carried.base.includes(q) && !carried.ruled.includes(q))) {
    const asked = [...(Array.isArray(audit?.blockers) ? audit.blockers : []), ...(Array.isArray(audit?.decisions) ? audit.decisions : [])].filter((s: unknown) => typeof s === 'string');
    const token = new RegExp(`(^|[\\s\`'"(\\[])${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?::\\d+(?::\\d+)?)?(?=$|[\\s\`'")\\]]|[,.:;](?:$|\\s))`);
    const stat = git(cwd, ['diff', '--numstat', '--no-renames', record.head, '--', `:(literal)${p}`]).stdout.trim().split(/\s+/);
    const lines = Number(stat[0]) + Number(stat[1]);
    const why = !audit ? 'needs --docs-result <the audit\'s saved result JSON>'
      : audit.audit_id !== record.audit_id ? `is backed by the result of audit ${String(audit.audit_id)}, not ${String(record.audit_id)}`
      : !asked.some((s: string) => token.test(s)) ? 'is not named in the audit result\'s blockers or decisions'
      : classifyPath(p, cwd) !== 'docs' ? 'is not an authored doc'
      : [...record.staged, ...record.unstaged, ...record.untracked].includes(p) ? 'was not clean at the post-audit snapshot'
      : !(lines <= 5) ? `changed ${Number.isFinite(lines) ? lines : 'unknown'} lines since the audit (at most 5)` : null;
    if (why) { r.stop(`--docs-requested ${p} ${why}: use stage 3 recovery`); return false; }
    carried.requested.push(p);
  }
  if ((carried.requested.length || carried.ruled.length) && bin(cwd, 'gstack-ship-receipt', ['docs-caps', '--base', base], 60_000).status !== 0) { r.stop('a --docs-requested fix or a ruled doc edit breaks a doc cap (gstack-ship-receipt docs-caps): trim the file, then rerun finish'); return false; }
  const left = stale.filter(p => !carried.tests.includes(p) && !carried.base.includes(p) && !carried.requested.includes(p) && !carried.ruled.includes(p));
  const note = left.length || stale.length === 0 ? '' : ` (carried: tests=${carried.tests.length} base=${carried.base.length} requested=${carried.requested.length}${carried.ruled.length ? ` ruled=${carried.ruled.length}` : ''})`;
  const exception = record.exception ? ` (blocked; documentation exception accepted by ${record.exception.accepted_by} ${record.exception.date} via ${record.exception.via})` : '';
  r.add(`DOCS: ${left.length ? `stale (${short(left)})` : `fresh against the Step 14.5 post-audit snapshot${note}${exception}`}`);
  if (left.length) { r.stop('documentation inputs changed since the accepted audit: use stage 3 recovery (the remaining re-audit, a fix the audit\'s result asked for via --docs-requested <path> --docs-result <audit-id>-result.json, or a named risk); never refresh hashes'); return false; }
  return true;
}

/**
 * Steps 15-16; once they pass, the /ship run's record is removed, so a full preflight may merge the base again (GST-1204). Only the
 * record of a run the open PR's body names (a stub, stop, grant or receipt entry) is removed, or any run's when no PR is open: a late
 * finish never removes another run's record (GST-3260); gh failing keeps it.
 */
export async function finish(argv: readonly string[], cwd: string): Promise<Report> {
  const { flag } = flagReader(argv);
  const issue = releaseReviewProblem(cwd, argv, true);
  if (issue) return new Report().stop(issue);
  const plan = finishPlan(cwd, flag('--base')!, flag('--plan'));
  if (plan.failure) return new Report().add(plan.line!).stop(`${plan.failure.message} (${plan.failure.code}); fix: ${plan.failure.fix}`);
  const r = await finishStages(argv, cwd);
  if (plan.line) r.lines.unshift(plan.line);
  if (r.exit !== 0) return r;
  recordFinishPlan(cwd, flag('--plan') ? plan.record : undefined);
  saveFinishReviewContext(cwd, argv);
  if (readRunRecord(cwd).kind === 'none') return r;
  const branch = git(cwd, ['branch', '--show-current']).stdout.trim();
  const explicitHost = parseGitHost(readHostFlag(argv).value);
  const listed = openReviewBody(cwd, branch, explicitHost);
  const ended = !listed.ok ? { line: `RUN_RECORD: kept (${listed.error}; finish removes a run record only when the PR/MR body names its run)` }
    : finishRun(cwd, listed.body ? [...receiptRuns(listed.body), extractReceipt(listed.body).receipt].flatMap(e => typeof e?.run === 'string' ? [runId(e.run)] : []) : null);
  if (ended.line) r.add(ended.line);
  return r;
}

async function finishStages(argv: readonly string[], cwd: string): Promise<Report> {
  const { flag, all, has } = flagReader(argv);
  const base = flag('--base')!;
  const r = new Report();
  const list = lanes(argv) as { label: string; command: string }[];
  if (has('--review-loop-exception') || argv.some(a => a.startsWith('--review-loop-exception='))) return r.stop('--review-loop-exception was removed with fix-check grants (GST-3562 part 4): an edit after the review bound is behavior, so route it to the lane\'s Captain to rule as a note or park (docs/ship-policy.md#ruled-edits)');
  const policy = shipPolicy(cwd, base);
  if (!commitRelease(cwd, releasePaths(policy, cwd, 'HEAD', base), flag('--trailer'), r)) return r;
  for (const cmd of all('--build')) {
    const b = sh(cwd, cmd);
    r.add(`BUILD: ${b.status === 0 ? 'ok' : `FAIL exit=${b.status}`} ${cmd.slice(0, 120)}`);
    if (b.status !== 0) return r.stop(`Build failed or prerequisite missing: ${firstLine(b.stderr || b.stdout)}; repair it, then repeat stage 1`);
  }
  if (!all('--build').length) r.add('BUILD: none passed (record the inspected sources, or pass --build per declared command)');
  const release = releasePaths(policy, cwd, flag('--reviewed-tree')!, base);
  let audited: Record<string, string | null> | null = null;
  try { const h = JSON.parse(fs.readFileSync(flag('--docs-post')!, 'utf8')).hashes; audited = h && typeof h === 'object' && !Array.isArray(h) ? h : null; } catch { audited = null; }
  const globs = (key: string): string[] => Array.isArray(policy?.[key]) ? policy![key].filter((g: unknown): g is string => typeof g === 'string') : [];
  const bookkeeping = globs('bookkeeping');
  const forbidden = forbidSpecs({ forbid_paths: Array.isArray(policy?.readers?.forbid_paths) ? policy!.readers.forbid_paths.filter((g: unknown): g is string => typeof g === 'string') : [] }).map(s => s.slice(':(top,exclude,glob)'.length));
  const mechanical: MechanicalConstant[] = Array.isArray(policy?.mechanical_retake) ? policy!.mechanical_retake : [];
  const reviewedBaseArg = flag('--reviewed-base');
  const fragments = typeof policy?.changelog_fragments?.dir === 'string' ? [`:(top,exclude,glob)${policy.changelog_fragments.dir.replace(/\/+$/, '')}/*.md`] : [];
  const reviewedBase = reviewedBaseArg === undefined ? undefined : reviewedBaseCommit(cwd, `origin/${base.replace(/^origin\//, '')}`, reviewedBaseArg, [...releasePaths(policy, cwd, flag('--reviewed-tree')!, base, true).map(p => `:(top,exclude,literal)${p}`), ...fragments], r);
  if (reviewedBase === null) return r;
  const baseRelease = reviewedBase?.parent ? releasePaths(policy, cwd, git(cwd, ['merge-base', `origin/${base.replace(/^origin\//, '')}`, 'HEAD']).stdout.trim(), base, true) : undefined;
  const routed = route(cwd, base, flag('--reviewed-tree')!, reviewedBase, release, { docsRechecked: has('--docs-rechecked'), contextReviewed: flag('--context-reviewed'), audited, bookkeeping, mechanical, testCode: globs('test_code'), excluded: [...globs('review_exclude_paths'), ...forbidden], reviewExclude: globs('review_exclude_paths').length > 0, riskPaths: Array.isArray(policy?.review?.risk_paths) ? policy!.review.risk_paths.filter((g: unknown): g is string => typeof g === 'string') : [], baseRelease }, r);
  if (!routed) return r;
  if (!docsFresh(cwd, base, flag('--docs-post')!, [...routed.base, ...routed.context, ...routed.mechanical, ...routed.excluded, ...stampedFiles(policy, cwd, flag('--reviewed-tree')!, base)], routed.ruled, all('--docs-requested'), flag('--docs-result'), reviewedBase?.parent ? reviewedBase.commit : undefined, globs('test_code'), r)) return r;
  if (!list.length && !has('--no-lanes-approved')) return r.stop('no test lanes: require Step 5\'s explicit untested-scope approval (rerun with --no-lanes-approved) or run Steps 5-15');
  const allow = evidenceExempt(release).join(',');
  const check = (l: { label: string; command: string }) => bin(cwd, 'gstack-evidence', ['check', '--label', l.label, '--expect-cmd', l.command, '--max-age', '24', '--allow-paths', allow], 60_000).stdout;
  const mapped = mappedLanes(cwd, base, list);
  const deferred: string[] = [];
  for (const l of list) {
    let e = check(l);
    if (!/EVIDENCE: FRESH/.test(e)) {
      const m = mapped.get(l.label);
      const res = m ? await carryLane(cwd, base, l) : (await runLanes(cwd, [l], Infinity, { base }))[0]!;
      if (m && !res.carried && !res.remoteGate) {
        r.add(`EVIDENCE: DEFERRED label=${l.label} (${short([res.carryNone ?? 'not carried'], 1).slice(0, 160)}): CI at the pushed head carries it in accept`);
        deferred.push(l.label);
        continue;
      }
      for (const line of carryNoneLines(res)) r.add(line);
      const ran = laneLine(res);
      r.add(ran.line);
      if (!ran.ok) return r.stop(`lane ${l.label} failed or ran zero tests: STOP publication; run Steps 5-15 from Step 5's triage, then Step 16 stage 1`);
      e = check(l);
    }
    const line = /^EVIDENCE: .*$/m.exec(e)?.[0] ?? `EVIDENCE: unreadable label=${l.label}`;
    r.add(line.replace(/ log=\S+/, ''));
    if (!/EVIDENCE: FRESH/.test(line)) return r.stop(`lane ${l.label} is not FRESH after one rerun: Step 16 stage 4 recovery`);
  }
  const laneArgs = list.map(l => `--lane '${l.label}=${l.command.replace(/'/g, `'\\''`)}'`).join(' ');
  if (deferred.length) {
    const where = gitPath(cwd, 'gstack/pregate-finish-preflight.json');
    if (!where.ok) return r.stop(`the preflight record has no place to go (${where.error}); rerun finish`);
    const out = where.path;
    const stepTimeout = flag('--step-timeout');
    const step = stepBudget(cwd, base, stepTimeout);
    const pg = await binAsync(cwd, 'gstack-pregate', ['--allow-repo-commands', '--base', base, '--stage', 'preflight', '--out', out, ...pregateStepTimeoutArgs(cwd, base, step, stepTimeout)], step.seconds * 1000, { parentGuard: true, maxBytes: 64 * 1024 * 1024 });
    if (pg.timedOut) { const t = pregateTimeLimit("finish's pregate preflight on the stamped tree", step, pg, base, 'rerun finish', false); r.add(t.line); return r.stop(t.stop); }
    const verdict = /^PREGATE: (.+?) tree=/m.exec(pg.stdout + pg.stderr)?.[1] ?? `unreadable (exit ${pg.status})`;
    r.add(`PREGATE: preflight ${verdict} on the stamped tree (the tests stage runs in accept, carried from CI)`);
    if (!/^(pass|warn)/.test(verdict)) return r.stop(`pregate preflight ${verdict} on the stamped tree: fix it, then rerun finish`);
    return r.next(`Step 16 stage 5, then Step 17 (or Step 18-H handoff when unattended); once pushed, gstack-ship-release accept --base ${base} ${laneArgs} carries ${deferred.join(', ')} from CI at the pushed head`);
  }
  const v = bin(cwd, 'gstack-pregate', ['verify', '--base', base], 60_000);
  if (v.status === 0) r.add('PREGATE: verify ok on the stamped tree');
  else {
    const policy = lanesOnlyHeadPolicy(cwd, base);
    if (policy.line) r.add(policy.line);
    const stepTimeout = flag('--step-timeout');
    const step = stepBudget(cwd, base, stepTimeout);
    const pg = await binAsync(cwd, 'gstack-pregate', ['--allow-repo-commands', '--base', base, ...(policy.head ? ['--policy-from', 'head'] : []), ...pregateStepTimeoutArgs(cwd, base, step, stepTimeout)], step.seconds * 1000, { parentGuard: true, maxBytes: 64 * 1024 * 1024 });
    if (pg.timedOut) { const t = pregateTimeLimit("finish's pregate on the stamped tree", step, pg, base, 'rerun finish'); r.add(t.line); return r.stop(t.stop); }
    const verdict = /^PREGATE: (.+?) tree=/m.exec(pg.stdout + pg.stderr)?.[1] ?? `unreadable (exit ${pg.status})`;
    r.add(`PREGATE: ${verdict} (rerun on the stamped tree)`);
    if (!/^(pass|warn|requires-remote cleared)/.test(verdict)) return r.stop(`pregate ${verdict} on the stamped tree: fix it${/uncleared/.test(verdict) ? ', or gstack-pregate clear with the remote run URL' : ''}, then rerun finish`);
  }
  return r.next(`Step 16 stage 5: paste these results and the two-line honesty inventory, then follow Step 17 (unattended runs skip push and go to Step 18)`);
}

/**
 * The remote a push of `branch` goes to (branch.<branch>.pushRemote, then remote.pushDefault, then origin), so a fork contributor
 * publishes to the fork. Only a configured remote name without a leading `-` passes: git would read a name starting
 * with `-` as an option, and `.` or a bare URL would skip the remote's own settings.
 */
function pushRemote(cwd: string, branch: string): { name: string } | { error: string } {
  let name = 'origin';
  for (const key of [`branch.${branch}.pushRemote`, 'remote.pushDefault']) {
    const read = git(cwd, ['config', '--get', key]);
    if (read.status === 0) { name = read.stdout.trim(); break; }
    if (read.status !== 1) return { error: `git config --get ${key} failed (${firstLine(read.stderr)})` };
  }
  if (name.startsWith('-') || git(cwd, ['remote', 'get-url', '--push', '--', name]).status !== 0) return { error: `the branch's push remote is not a configured remote name` };
  return { name };
}

/**
 * Final-tree CI acceptance (design fix A1): after push, each mapped lane is carried only from a green run at the pushed
 * HEAD's exact, clean tree; the rest are reused or run; every lane must be FRESH, and the pregate reruns on that tree.
 */
export async function accept(argv: readonly string[], cwd: string): Promise<Report> {
  const { flag } = flagReader(argv);
  const base = flag('--base')!;
  const list = lanes(argv) as { label: string; command: string }[];
  const r = new Report();
  const branch = git(cwd, ['branch', '--show-current']).stdout.trim();
  if (!branch) return r.stop('detached HEAD: accept needs the feature branch');
  const head = git(cwd, ['rev-parse', 'HEAD']).stdout.trim();
  const to = pushRemote(cwd, branch);
  if ('error' in to) return r.stop(`${to.error}: point branch.${branch}.pushRemote at a configured remote, then rerun accept`);
  if (to.name !== 'origin') return r.stop(`accept carries lanes only from CI on a branch pushed to origin, and this one goes to ${to.name}: run the deferred lanes here with gstack-ship-preflight --tests-only --run-uncarried-here --base ${base} and the same --lane arguments`);
  const remote = git(cwd, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], 120_000);
  if (remote.status !== 0) return r.stop(`cannot read origin/${branch} (${firstLine(remote.stderr)}): restore access, then rerun accept`);
  if (remote.stdout.split(/\s/)[0] !== head) return r.stop(`HEAD ${head.slice(0, 12)} is not origin/${branch}: run gstack-ship-release push first; accept carries only a run at the pushed head (if origin pushes to another address, run the deferred lanes here with gstack-ship-preflight --tests-only --run-uncarried-here --base ${base} and the same --lane arguments)`);
  const mapped = mappedLanes(cwd, base, list);
  if (!mapped.size) return r.stop(`no --lane command is a key of origin/${base}'s .gstack/pregate.json ship_lanes_from: nothing comes from CI, so finish runs every lane here`);
  const runCheck = buildRunCheck(cwd, null, true, base);
  if ('error' in runCheck) return r.stop(`run profiles unavailable (${runCheck.error}): carry needs them; fix it, or run the lanes here with gstack-ship-preflight --tests-only`);
  const waitS = Number(flag('--wait') ?? '170');
  if (!Number.isFinite(waitS) || waitS < 0 || waitS > 3600) return r.stop(`--wait ${flag('--wait')} is not 0-3600 seconds`);
  for (const name of [...new Set([...mapped.values()].flatMap(m => m.profiles))]) {
    const p = runCheck.profiles[name];
    if (!p) return r.stop(`ship_lanes_from names ${name}, which is not a run_profiles entry on origin/${base}`);
    const w = await waitForRun(runCheck.deps, { workflow: p.workflow, events: p.events, head, timeoutMs: waitS * 1000, intervalMs: MIN_POLL_MS, sleep: ms => new Promise(res => setTimeout(res, ms)), clock: Date.now });
    r.add(`CI_WAIT: ${w.state} ${name} ${'run' in w ? `run=${w.run.id}/${w.run.run_attempt}` : w.reason}`);
    if (w.state === 'running') return r.stop(`${p.workflow} run ${w.run.id} at ${head.slice(0, 12)} is still running: rerun accept (or gstack-ci-carry wait --base ${base} in the background, then accept)`);
    if (w.state === 'red') return r.stop(`${p.workflow} run ${w.run.id} failed (${short(w.failing, 4) || 'no failing job named'}): Step 5 triage on its logs; fix, commit, push, then accept again`);
    if (w.state === 'none') return r.stop(`${w.reason}: push the branch (a pull_request or workflow_dispatch run must exist at HEAD), then accept again`);
  }
  const recordCi = recordCiTimeout(shipPolicy(cwd, base), base);
  r.add(recordCi.line);
  const exceptions: string[] = [];
  for (const l of list) {
    const m = mapped.get(l.label);
    const res = m ? await carryLane(cwd, base, l, recordCi.seconds) : (await runLanes(cwd, [l], Infinity, { base }))[0]!;
    for (const line of carryNoneLines(res)) r.add(line);
    if (m && !res.carried && !res.remoteGate) return r.stop(`lane ${l.label} was not carried from the green run (${short([res.carryNone ?? ''], 1).slice(0, 120)}): fix the cause, or run it here with gstack-ship-preflight --tests-only`);
    const ran = laneLine(res);
    r.add(ran.line);
    if (res.exception) { r.add(`TEST_LANE_EXCEPTION: ${res.exception}`); exceptions.push(res.exception); }
    if (!ran.ok) return r.stop(`lane ${l.label} failed or ran zero tests: Step 5 triage, then push and accept again`);
    const e = bin(cwd, 'gstack-evidence', ['check', '--label', l.label, '--expect-cmd', l.command, '--max-age', '24'], 60_000).stdout;
    const line = /^EVIDENCE: .*$/m.exec(e)?.[0] ?? `EVIDENCE: unreadable label=${l.label}`;
    r.add(line.replace(/ log=\S+/, ''));
    if (!/EVIDENCE: FRESH/.test(line)) return r.stop(`lane ${l.label} is not FRESH at the pushed head: Step 16 stage 4 recovery`);
  }
  const policy = lanesOnlyHeadPolicy(cwd, base);
  if (policy.line) r.add(policy.line);
  const stepTimeout = flag('--step-timeout');
  const step = stepBudget(cwd, base, stepTimeout);
  const pg = await binAsync(cwd, 'gstack-pregate', ['--allow-repo-commands', '--base', base, ...(policy.head ? ['--policy-from', 'head'] : []), ...pregateStepTimeoutArgs(cwd, base, step, stepTimeout)], step.seconds * 1000, { parentGuard: true, maxBytes: 64 * 1024 * 1024 });
  if (pg.timedOut) { const t = pregateTimeLimit("accept's pregate on the final tree", step, pg, base, 'rerun accept'); r.add(t.line); return r.stop(t.stop); }
  const out = pg.stdout + pg.stderr;
  const verdict = /^PREGATE: (.+?) tree=/m.exec(out)?.[1] ?? `unreadable (exit ${pg.status})`;
  const clip = (line: string, n: number) => (line.length > n ? `${line.slice(0, n)}…` : line);
  const carried = /^CI_CARRY: (?:accepted |none \().*$/m.exec(out)?.[0];
  const tests = /^PREGATE: tests (.+?) in ([\d.]+)s/m.exec(out);
  if (carried && (carried.startsWith('CI_CARRY: accepted') || !tests)) r.add(clip(carried, 240));
  else if (tests) r.add(`${carried ? clip(carried, 200) : 'CI_CARRY: none (the pregate policy declares no run_profiles)'}; the final pregate's tests stage ran here instead: tests ${tests[1]} in ${tests[2]}s (docs/pregate.md#accept-local-tests)`);
  for (const line of out.match(/^PREGATE_CLEAR_KEPT: .*$/gm) ?? []) r.add(clip(line, 240));
  r.add(`PREGATE: ${verdict} (final tree)`);
  if (!/^(pass|warn|requires-remote cleared)/.test(verdict)) return r.stop(`pregate ${verdict} on the final tree: fix it, then rerun accept`);
  return r.next(`Step 18: the receipt records ci_carried from the ledger${exceptions.length ? `; the PR body carries ${exceptions.map(e => JSON.stringify(`Test-lane exception: ${e}`)).join(' and ')} verbatim, one line each, or the receipt write refuses` : ''}`);
}

/**
 * The pre-push housekeeping guards (docs/pregate.md#prepush): `gstack-pregate --stage guards` before every push, early or
 * final, so a stale golden, a size ratchet or a type error fails here instead of a CI round. A pass recorded at HEAD's
 * exact tree by this step or by finish's preflight (both under .git, which no commit can carry) is reused, never rerun.
 */
async function prepushGuards(cwd: string, branch: string, base: string | undefined, stepTimeout: string | undefined): Promise<{ line: string; stop?: string; code?: PushFailure }> {
  const [guards, preflight] = ['pregate-guards.json', 'pregate-finish-preflight.json'].map(n => gitPath(cwd, `gstack/${n}`));
  if (!guards!.ok || !preflight!.ok) return { line: 'GUARDS: not run (no git directory path for their record)', stop: `${[guards, preflight].map(g => (g!.ok ? '' : g!.error)).find(Boolean)}: rerun push` };
  const tree = git(cwd, ['rev-parse', 'HEAD^{tree}']).stdout.trim();
  const out = guards!.path;
  for (const file of [out, preflight!.path]) {
    let rec: { tree?: string; checks?: { id: string; status: string; detail?: string }[] };
    try { rec = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    const rows = PREPUSH_CHECK_IDS.map(id => rec.checks?.find(c => c.id === id));
    if (tree && rec.tree === tree && rows.every(row => row?.status === 'pass')) return { line: `GUARDS: pass (reused from ${path.basename(file)} at tree ${tree.slice(0, 12)}: ${rows.map(row => `${row!.id} ${row!.detail ?? 'pass'}`).join('; ')})` };
  }
  fs.rmSync(out, { force: true });
  const policyBase = resolveBaseBranch(cwd, base);
  const step = stepBudget(cwd, policyBase, stepTimeout);
  const pg = await binAsync(cwd, 'gstack-pregate', ['--stage', 'guards', '--allow-repo-commands', '--json', '--out', out, ...(base ? ['--base', base] : []), ...pregateStepTimeoutArgs(cwd, policyBase, step, stepTimeout)], step.seconds * 1000, { parentGuard: true, maxBytes: 64 * 1024 * 1024 });
  if (pg.timedOut) { const t = pregateTimeLimit("the pre-push guards' pregate", step, pg, policyBase, 'rerun push', false); return { line: t.line, stop: t.stop }; }
  let res: { status?: string; verdict?: string; tree?: string; code?: string; detail?: string; fix?: string; checks?: { id: string; status: string; detail?: string; fix?: string }[] } = {};
  try { res = JSON.parse(pg.stdout.trim().split('\n').pop() ?? ''); } catch { /* unreadable: stops below */ }
  const heads = res.status === 'refused' && res.code === 'POLICY_SOURCE_UNAVAILABLE' ? git(cwd, ['ls-remote', '--heads', 'origin'], 120_000) : null;
  if (heads && heads.status !== 0) return { line: 'GUARDS: not run (origin unreachable)', stop: `cannot verify the remote branch (${firstLine(heads.stderr)}): restore access before pushing`, code: 'PUSH_GIT_FAILED' };
  if (heads && heads.stdout.split('\n').every(l => !l.trim() || l.trim().endsWith(`\trefs/heads/${branch}`))) return { line: `GUARDS: not run (origin has no branch but ${branch}, so no base to read guards from)` };
  if (res.status === 'refused') return { line: `GUARDS: refused ${res.code}`, stop: `the pre-push guards could not run (${res.detail}; fix: ${res.fix}): repair it, then rerun push` };
  const bad = (res.checks ?? []).filter(c => c.status !== 'pass' && c.status !== 'warn').map(c => `${c.id}: ${c.fix ?? c.detail ?? c.status}`).join('; ');
  if (res.tree && res.tree !== tree) return { line: `GUARDS: not certified (they checked the working tree ${res.tree.slice(0, 12)}, not HEAD's tree ${tree.slice(0, 12)})`, stop: `the working tree differs from HEAD (uncommitted or untracked files): commit or stash them, then rerun push${bad ? `; the guards also reported ${bad}` : ''}` };
  if (git(cwd, ['rev-parse', 'HEAD^{tree}']).stdout.trim() !== tree) return { line: 'GUARDS: not certified (HEAD moved while the guards ran)', stop: 'HEAD changed while the guards ran: rerun push' };
  const verdict = res.verdict ?? `unreadable (exit ${pg.status}: ${firstLine(pg.stderr)})`;
  const line = `GUARDS: ${verdict}${res.checks ? ` (${res.checks.map(c => `${c.id} ${c.detail ?? c.status}`).join('; ')})` : ''}`;
  if (pg.status === 0 && /^(pass|warn)/.test(verdict)) return { line };
  return { line, stop: `the pre-push guards did not pass (${bad || firstLine(pg.stderr || pg.stdout)}): fix it, commit, then rerun push` };
}

/** Every push run's last line (docs/unattended.md#push-line): outside observers match it instead of a git push call. */
export type PushFailure = 'PUSH_REFUSED' | 'PUSH_REJECTED' | 'PUSH_GIT_FAILED';
export const pushFailedLine = (code: PushFailure) => `PUSH: failed reason=${code}`;

/**
 * Secret-scanner rules a branch name breaks: a pushed name is public and no other scan reads it. A credential refuses,
 * other private data warns. `_` is a word character to the rules, so every run of `_`-separated parts is scanned too.
 */
function branchSecrets(branch: string): { credentials: string[]; other: string[] } {
  const parts = branch.split('_');
  const runs = parts.flatMap((_, i) => parts.slice(i).map((_p, n) => parts.slice(i, i + n + 1).join('_')));
  const found = scan(runs.join('\n')).findings.filter(f => f.tier !== 'LOW');
  const ids = (list: typeof found) => [...new Set(list.map(f => f.id))];
  return { credentials: ids(found.filter(isCredential)), other: ids(found.filter(f => !isCredential(f))) };
}

export async function push(argv: readonly string[], cwd: string): Promise<Report> {
  const r = new Report();
  return r.add(await pushOnce(argv, cwd, r));
}

async function pushOnce(argv: readonly string[], cwd: string, r: Report): Promise<string> {
  const { flag, has } = flagReader(argv);
  const refuse = (what: string, code: PushFailure = 'PUSH_REFUSED') => { r.stop(what); return pushFailedLine(code); };
  if (isLabSession(process.env)) return refuse('LAB_PR_MUTATION_REFUSED: refusing git push from an experimental lab session; roll back to stable gstack before pushing to origin');
  if (process.env.GSTACK_SESSION_KIND === 'unattended') return refuse('UNATTENDED_SHIP: no push, no new PR; hand off via Step 18-H (.gstack/tmp/ship-receipt.md) so the parent pushes at the verified head');
  const branch = git(cwd, ['branch', '--show-current']).stdout.trim();
  if (!branch) return refuse('detached HEAD: push needs the feature branch');
  const secrets = branchSecrets(branch);
  if (secrets.credentials.length) return refuse(`the branch name holds a secret (${secrets.credentials.join(', ')}), and a pushed name is public: rename it with git branch -m <new name>, then rerun push --branch <new name>; if this name is already on origin, delete it there and replace the credential`);
  if (secrets.other.length) r.add(`BRANCH: warning the name may hold private data (${secrets.other.join(', ')}), and a pushed name is public`);
  if (branch !== flag('--branch')) return refuse(`HEAD is on ${branch}, not the branch Step 1 saved (${flag('--branch')}): check out the saved branch, then rerun push`);
  const issue = !has('--early') && releaseReviewProblem(cwd, argv);
  if (issue) return refuse(issue);
  const guard = bin(cwd, 'gstack-config', ['get', 'redact_prepush_hook'], 30_000).stdout.trim() || 'false';
  const prompted = fs.existsSync(path.join(resolveStateRoot(process.env), '.redact-prepush-prompted'));
  r.add(`REDACT_PREPUSH: ${guard} prompted=${prompted ? 'yes' : 'no'}`);
  if (guard !== 'true' && !prompted) return refuse('Step 17\'s one-time pre-push guard offer is unanswered: run the guard block and ask it, then rerun push');
  const to = pushRemote(cwd, branch);
  if ('error' in to) return refuse(`${to.error}: point branch.${branch}.pushRemote at a configured remote, then rerun push`, 'PUSH_GIT_FAILED');
  const gateOpen = Number(flag('--gate-open') ?? '0');
  if (gateOpen > 0) {
    const explicitHost = parseGitHost(readHostFlag(argv).value);
    const open = openReadyReviewNumber(cwd, branch, explicitHost);
    if (!open.ok) return refuse(open.error);
    if (open.number && !has('--gate-open-approved')) {
      const label = open.kind === 'MR' ? `MR !${open.number}` : `PR #${open.number}`;
      return refuse(`${gateOpen} open gate finding(s) and ready ${label}: spawned/headless sessions stop here; otherwise ask (resolve now, or publish with the banner and rerun with --gate-open-approved)`);
    }
    if (open.kind === 'MR' && to.name !== 'origin' && !has('--gate-open-approved')) return refuse(`${gateOpen} open gate finding(s), and the merge-request lookup covers only branches pushed to origin, not ${to.name}: check for a ready merge request from ${to.name}; if there is none, or the user agrees to publish, rerun with --gate-open-approved`);
  }
  const sealed = bin(cwd, 'gstack-pregate', ['sealed', '--remote', to.name], 120_000);
  r.add(`SEALED: ${sealed.status === 0 ? 'clear' : sealed.status === 1 ? 'refused' : `not checked (exit ${sealed.status})`}`);
  if (sealed.status === 1) return refuse(`sealed output would be published: ${/^.*BLOCKED.*$/m.exec(sealed.stderr)?.[0] ?? firstLine(sealed.stderr)}; remove it from the commits, then repeat Step 16`);
  if (sealed.status !== 0) return refuse(`the sealed-output guard did not run (exit ${sealed.status}: ${firstLine(sealed.stderr || sealed.stdout)}); repair it, then rerun push`);
  if (has('--early')) {
    const where = gitPath(cwd, 'gstack/pregate-early-push.json');
    if (!where.ok) return refuse(`the early-push secrets scan has no place for its record (${where.error}); rerun push --early`);
    const out = where.path;
    const scan = bin(cwd, 'gstack-pregate', ['--stage', 'preflight', '--only', 'secrets', '--out', out, ...(flag('--base') ? ['--base', flag('--base')!] : [])], 600_000);
    const verdict = /^PREGATE: (.+?) tree=/m.exec(scan.stdout + scan.stderr)?.[1] ?? `unreadable (exit ${scan.status})`;
    r.add(`SECRETS: ${verdict} (early push)`);
    if (scan.status !== 0 || !/^(pass|warn)/.test(verdict)) return refuse(`the secrets scan did not pass before the early push (${firstLine(scan.stderr) || verdict}): remove the finding from the commits, then rerun push --early`);
  }
  const guards = await prepushGuards(cwd, branch, flag('--base'), flag('--step-timeout'));
  r.add(guards.line);
  if (guards.stop) return refuse(guards.stop, guards.code);
  const local = git(cwd, ['rev-parse', '--verify', 'HEAD^{commit}']).stdout.trim();
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(local)) return refuse('git could not name the commit at HEAD: repair the repository, then rerun push');
  // A dry run asks every push URL, with the remote's own settings, where the branch is: = at HEAD, * new. Exit 1 is a rejected update, which the push below reports.
  const remote = git(cwd, ['push', '--dry-run', '--no-verify', '--porcelain', '--', to.name, `${local}:refs/heads/${branch}`], 120_000);
  if (remote.status !== 0 && remote.status !== 1) return refuse(`cannot verify the remote branch (${firstLine(remote.stderr)}): restore access before pushing`, 'PUSH_GIT_FAILED');
  const states: string[] = remote.stdout.match(/^[ =*!+-](?=\t)/gm) ?? [];
  if (states.length && states.every(s => s === '=')) { r.next('Step 18'); return `PUSH: already_pushed remote=${to.name} ref=${branch} head=${local}`; }
  let plain: PlainFinding[] = [];
  try { if (states.includes('*')) plain = checkBranch(branch, loadPlainTitlePolicy(git(cwd, ['rev-parse', '--show-toplevel']).stdout.trim())); }
  catch (e: any) { return refuse(`.gstack/plain-titles.json is invalid (${e.message}): fix it, then rerun push`); }
  if (plain.length) r.add(`BRANCH: warning ${plain.map(f => `"${f.match}"`).join(', ')} not plain words (docs/ship-policy.md#plain-titles); pushing it as named`);
  const messages = scanPushedMessages(cwd, { localSha: local, urls: pushUrls(cwd, to.name) });
  if ('error' in messages) return refuse(`the commit messages could not be scanned for secrets (${messages.error}): repair it, then rerun push`);
  if (messages.secrets.length) return refuse(`a commit message holds a secret, and a pushed message is public: ${describeMessages(messages.secrets)}; ${messages.fix}, then rerun push`);
  if (messages.other.length) r.add(`COMMITS: warning a message may hold private data, and a pushed message is public: ${describeMessages(messages.other)}`);
  const p = git(cwd, ['push', '--', to.name, `${local}:refs/heads/${branch}`], 600_000);
  if (p.status !== 0) {
    if (/^remote: error: GH007:|\[remote rejected\][^\n]*\(push declined due to email privacy restrictions\)/m.test(p.stderr)) return refuse(`GitHub refused the push (GH007): a commit carries the private email address your account blocks from command-line pushes. Set git config user.email to your GitHub noreply address (github.com/settings/emails), rewrite every commit that carries the private one (git rebase origin/${flag('--base') ?? '<base>'} --exec 'git commit --amend --reset-author --no-edit'), repeat Step 16, then push; a fetch and merge will not fix it`, 'PUSH_REJECTED');
    if (/^ ! \[rejected\][^\n]*\((?:non-fast-forward|fetch first)\)$/m.test(p.stderr)) return refuse('non-fast-forward: fetch and merge the remote under Step 3\'s conflict rules, run Steps 5-16, then push again; never force-push', 'PUSH_REJECTED');
    const declined = (/^remote: error: (GH\d{3}:.+)$/m.exec(p.stderr) ?? /^remote: error: (.+)$/m.exec(p.stderr) ?? /^ ! \[remote rejected\][^(\n]*\(([^)\n]+)\)$/m.exec(p.stderr))?.[1];
    const quoted = declined && redactFindingSpans(declined.replace(/[\x00-\x1f\x7f]/g, ' ').trim());
    if (declined) return refuse(`the remote refused the push (${quoted ? quoted.slice(0, 240) : 'its reason is withheld: the secret scanner could not redact it'}): change what it names, repeat Step 16, then push; a fetch and merge will not fix it; never force-push or bypass a guard`, 'PUSH_REJECTED');
    return refuse(`push failed (${firstLine(p.stderr)}): repair the auth, hook or network cause, repeat Step 16, then push; never bypass a guard`, 'PUSH_GIT_FAILED');
  }
  git(cwd, ['config', `branch.${branch}.remote`, to.name]);
  git(cwd, ['config', `branch.${branch}.merge`, `refs/heads/${branch}`]);
  r.next('Step 18');
  return `PUSH: pushed remote=${to.name} ref=${branch} head=${local}`;
}

export async function release(argv: readonly string[], cwd: string): Promise<{ text: string; exit: number }> {
  const [cmd, ...rest] = argv;
  const { flag, has } = flagReader(rest);
  if (!cmd || cmd === '--help' || cmd === '-h' || has('--help')) return { text: RELEASE_HELP + '\n', exit: cmd ? 0 : 2 };
  const usage = (m: string) => ({ text: `gstack-ship-release: ${m}\n${cmd === 'push' ? `${pushFailedLine('PUSH_REFUSED')}\n` : ''}`, exit: 2 });
  if (cmd !== 'push' && !flag('--base')) return usage(`${cmd} needs --base <base>`);
  if (cmd === 'push' && !flag('--branch')) return usage('push needs --branch <the branch Step 1 saved>');
  if (cmd === 'accept' && !(lanes(rest) as unknown[]).length) return usage('accept needs at least one --lane <label>=<command> (the Step 5 lanes)');
  if (typeof lanes(rest) === 'string') return usage(lanes(rest) as string);
  const answer = flag('--answer');
  if (has('--answer') && (!answer?.trim() || answer.startsWith('--') || /[\r\n]/.test(answer) || answer.length > 200)) return usage('--answer needs the owner\'s words: one non-empty line of at most 200 characters');
  const hostFlag = readHostFlag(rest);
  if (hostFlag.present && cmd !== 'finish' && cmd !== 'push') return usage('--host applies to finish and push');
  if (hostFlag.present && !parseGitHost(hostFlag.value)) return usage('--host must be github or gitlab');
  if (has('--step-timeout') && cmd === 'version') return usage('--step-timeout applies to finish, accept and push');
  if (has('--step-timeout') && !stepTimeoutValid(flag('--step-timeout'))) return usage(STEP_TIMEOUT_USAGE);
  if (cmd === 'finish' && (!flag('--reviewed-tree') || !flag('--docs-post'))) return usage('finish needs --reviewed-tree <the tree saved before Step 12> and --docs-post <Step 14.5\'s post-audit snapshot>');
  const r = cmd === 'version' ? version(rest, cwd) : cmd === 'finish' ? await finish(rest, cwd) : cmd === 'push' ? await push(rest, cwd) : cmd === 'accept' ? await accept(rest, cwd) : null;
  if (!r) return usage(`unknown command ${cmd}; run gstack-ship-release --help`);
  return { text: r.render(), exit: r.exit };
}
