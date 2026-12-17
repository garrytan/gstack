/**
 * ship-queue-land-direct — B1's merge step, behind `gstack-ship-queue land --pr <n> --pin <sha>` under the base
 * policy's merge: direct (docs/ship-policy.md#land-direct). The PR merges at its own green head: no train and no stamp
 * commit. It refuses unless the /ship receipt and the READY note are bound to the pin, the pin is the PR's head, the
 * diff leaves VERSION, the manifest version and the CHANGELOG at its merge base
 * (versions are set at release), every check at the pin is green with none pending and each required check present,
 * and GitHub reports the PR mergeable and clean. Then land takes the land lock and re-fetches the base. When the base
 * moved past the pin's merge base, the checks at the pin never saw the tree that would land (GST-1316), so land builds
 * the pin merged onto the base tip and runs the base policy's land.merged_checks there (lib/land-merged-checks.ts;
 * repo commands, so only under --allow-repo-commands and never under --dry-run), refusing on a conflict or a failure;
 * with no list it prints a STALE_BASE: warn line and lands. Then gh pr merge --match-head-commit <pin> with the message
 * lib/squash-message.ts builds (subject `<title> (#<n>)`, so the checked title is main's history title, and a body of
 * the PR body's opening lines plus the branch's trailers; `--squash`, or `--merge` under history: merge-only or a
 * land.merge_commit_paths match), a check
 * that the merge commit's tree is the pin merged onto that commit's parent (its merged checks rerun when that parent is
 * neither the base land checked nor in the pin), a land note on refs/notes/gstack-trains, and the lock's release. A
 * rerun after GitHub merged goes straight to the tree check.
 */
import { MIN_POLL_MS, pollDelayMs } from './gh-poll';
import { mergedChecksFor } from './land-docs-only';
import { landMergedCi } from './land-merged-ci';
import { changedCheckouts, closeLandProc, formatChangedGitPaths, guardLandGitDir, killStrays, mergedCommit, runMergedChecks, type MergedRun } from './land-merged-checks';
import { landPlan, readyPlan } from './plan-record';
import { classifyRelease, RELEASE_BRANCH } from './release-stamp';
import { versionAtRef } from './restamp';
import type { ShipPolicy } from './ship-policy';
import { ciAtHead, loadBasePolicy, type QueueContext, type StepOutput } from './ship-queue';
import { git, queueHooksOff, type QueueFailure } from '../crew/lib/ship-queue-gate';
import { acquireLandLock, DIRECT_LOCK_TTL_MS, lockLabel, ownsLock, readLock, type HeldLandLock, type LandLock } from '../crew/lib/ship-queue-land-lock';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { activeFreeze, loadReady, persist, rebuildFromNotes, repoIdentity, type FreezeRecord } from '../crew/lib/ship-queue-train-record';
import { builtCacheRoot, builtExcludeLines, warmBuiltCacheForPin } from './review-built';
import { resolveStateRoot } from './state-root';
import { bindShippedReceipt, type VerifiedEmergencyBinding } from './ship-receipt-depth';
import { gateAcceptance } from './gate-dispositions';
import { extractReceipt } from './ship-receipt';
import { appendEmergencyAudit, assertSafeEmergencyMergeArgs, consumeEmergencyNonce, formatEmergencyShipLine, isEmergencyAuditRecorded, receiptEmergencyShip, resolveHostedRepo, verifyEmergencyApproval, verifyResumedEmergencyBlock } from './emergency-ship';
import { landMessage, mergeArgs, messageLines, sectionText } from './squash-message';

interface DirectPr { state: string; baseRefName?: string; headRefName: string; headRefOid: string; isCrossRepository: boolean; body: string; title?: string; mergeable?: string; mergeStateStatus?: string; mergeCommit?: { oid: string } | null }
export interface DirectOptions { pr: string; pin: string; body?: string; dryRun?: boolean; allowRepoCommands?: boolean; breakLock?: boolean; repair?: boolean; now?: () => Date; acceptGateDispositions?: readonly string[]; acceptEmergencyApproval?: string }

/**
 * The pin's /ship receipt bound to it, and every owner gate disposition the approval store applies at the pin accepted by the
 * lander (lib/gate-dispositions.ts gateAcceptance, re-derived from the store and the signed rows ready copied into the READY note at
 * the pin, never from the receipt or the body): the one check land --pin and verify --pin share, so the two cannot drift
 * (docs/ship-policy.md#gate-dispositions).
 */
export function pinAcceptance(ctx: QueueContext, info: Pick<DirectPr, 'body' | 'headRefName'>, pr: string, pin: string, accepted: readonly string[], acceptEmergencyApproval?: string, now?: Date): { lines: string[]; failure?: QueueFailure; emergency?: VerifiedEmergencyBinding } {
  const receipt = bindShippedReceipt(ctx.repoRoot, `origin/${ctx.base}`, info.body ?? '', pr, [pin], false, acceptEmergencyApproval ? { acceptEmergencyApproval, branch: info.headRefName, repo: resolveHostedRepo(ctx.repoRoot, ctx.gh), now } : undefined);
  const lines = [receipt.line, ...(receipt.depthLine ? [receipt.depthLine] : []), ...(receipt.targetedLine ? [receipt.targetedLine] : []), ...(receipt.ok && receipt.emergencyLine ? [receipt.emergencyLine] : [])];
  if (!receipt.ok) return { lines, failure: { code: receipt.code, message: receipt.message, fix: `run /gstack-ship at the pin, then gstack-ship-queue ready --pr ${pr}` } };
  const noted = loadReady(repoIdentity(ctx.repoRoot).keys, pr, pin)?.gate_dispositions;
  const gates = gateAcceptance({ cwd: ctx.repoRoot, branch: info.headRefName, pin, body: info.body ?? '', receipt: receipt.receipt, accepted, noted });
  return { lines: [...lines, ...gates.lines], ...(receipt.emergency ? { emergency: receipt.emergency } : {}), ...(gates.failure ? { failure: gates.failure } : {}) };
}

/**
 * `gstack-ship-queue verify --pr <n> --pin <sha> [--accept-gate-disposition <id>]...`: land's pre-merge acceptance for a lander
 * that merges some other way (a pinned REST merge). Read-only: it fetches, binds the receipt and checks the gate dispositions
 * with pinAcceptance, prints each GATE_DISPOSITION line, and exits 0 only when every one is accepted. It merges nothing.
 */
export function verifyPin(ctx: QueueContext, o: { pr: string; pin: string; acceptGateDispositions: readonly string[]; acceptEmergencyApproval?: string }): StepOutput {
  const root = ctx.repoRoot, run = 'none';
  const fail = (lines: string[], failure: QueueFailure): StepOutput => ({ ok: false, lines, failure, run });
  if (!git(root, ['fetch', '-q', 'origin', ctx.base]).ok) return fail([], { code: 'QUEUE_NOT_READY', message: `cannot fetch origin/${ctx.base}`, fix: 'fix the fetch, then rerun verify' });
  const info = view(ctx, o.pr);
  if ('code' in info) return fail([], info);
  const lines = [`VERIFY_PIN: #${o.pr} pin=${o.pin} (read-only; merges nothing)`];
  if (info.isCrossRepository) return fail(lines, { code: 'QUEUE_TRAIN_UNTRUSTED', message: `#${o.pr} is a fork head` });
  if (info.state !== 'OPEN') return fail(lines, { code: 'QUEUE_NOT_READY', message: `#${o.pr} is ${info.state}` });
  if (o.acceptEmergencyApproval) {
    if (info.baseRefName !== ctx.base) return fail(lines, { code: 'QUEUE_NOT_READY', message: `#${o.pr} targets ${info.baseRefName}, not ${ctx.base}` });
    if (RELEASE_BRANCH.test(info.headRefName)) return fail(lines, { code: 'QUEUE_RECEIPT_EXCEPTION_INVALID', message: 'EMERGENCY_SCOPE_FORBIDDEN: release branches never use emergency-ship' });
  }
  if (info.headRefOid !== o.pin) return fail(lines, { code: 'QUEUE_LAND_PIN_MOVED', message: `#${o.pr}'s head is ${info.headRefOid.slice(0, 12)}, not the pin ${o.pin.slice(0, 12)}` });
  if (!havePin(root, o.pr, o.pin, info.headRefName)) return fail(lines, { code: 'QUEUE_NOT_READY', message: `cannot fetch the pin ${o.pin.slice(0, 12)} from ${info.headRefName} or refs/pull/${o.pr}/head`, fix: 'fix the fetch, then rerun verify' });
  rebuildFromNotes(root, ctx.remote ?? 'origin');
  const accepted = pinAcceptance(ctx, info, o.pr, o.pin, o.acceptGateDispositions, o.acceptEmergencyApproval);
  lines.push(...accepted.lines);
  if (accepted.failure) return fail(lines, accepted.failure);
  if (o.acceptEmergencyApproval) {
    const basePolicy = loadBasePolicy(ctx);
    if ('message' in basePolicy) return fail(lines, basePolicy);
    const ci = ciAtHead(ctx, o.pin);
    lines.push(`CI: ${ci.line}`, ...ci.superseded);
    if (!ci.green) return fail(lines, { code: 'QUEUE_LAND_CHECKS', message: `checks are ${ci.line}` });
    const passed = new Set([...ci.checks.filter(c => c.conclusion === 'success').map(c => c.name), ...ci.contexts.filter(c => c.state === 'success').map(c => c.name)]);
    const missing = (basePolicy.policy.changelog_fragments?.required_checks ?? []).filter(n => !passed.has(n));
    if (missing.length) return fail(lines, { code: 'QUEUE_LAND_CHECKS', message: `required check(s) ${missing.join(', ')} did not pass at the pin ${o.pin.slice(0, 12)}` });
    if (info.mergeable !== 'MERGEABLE' || info.mergeStateStatus !== 'CLEAN') return fail(lines, { code: 'QUEUE_LAND_NOT_CLEAN', message: `GitHub reports #${o.pr} mergeable=${info.mergeable ?? 'unknown'} mergeStateStatus=${info.mergeStateStatus ?? 'unknown'}` });
  }
  return { ok: true, run, lines: [...lines, `VERIFY_PIN: ok #${o.pr} at ${o.pin.slice(0, 12)}: the receipt is bound to the pin and every gate disposition the store applies there is accepted`] };
}

const isSha = (s: string | undefined) => /^[0-9a-f]{40,64}$/.test(s ?? '');
/** The hold a direct land sets while land.merged_checks run detached, outside its process group: a land that stops there needs a person. */
const CHECKS_HOLD = 'land.merged_checks were running when it stopped, so a check may still run and the checkout\'s git directory was never compared';

function view(ctx: QueueContext, pr: string): DirectPr | QueueFailure {
  const r = ctx.gh(['pr', 'view', pr, '--json', 'state,baseRefName,headRefName,headRefOid,isCrossRepository,body,title,mergeable,mergeStateStatus,mergeCommit']);
  try { return JSON.parse(r.out) as DirectPr; } catch { return { code: 'QUEUE_NOT_READY', message: `gh pr view ${pr} failed: ${(r.err ?? r.out).trim().slice(0, 160)}` }; }
}

/**
 * Whether `land --pin --repair` may record #pr@pin as the freeze's one repair (docs/ship-policy.md#direct-freeze): null
 * admits. A repair already recorded at another pin gives way once GitHub reports it did not merge at that pin; one that merged there
 * holds the slot until the main backstop clears the freeze or a red backstop on a main containing it frees the slot.
 */
function repairRefusal(ctx: QueueContext, freeze: FreezeRecord | null, pr: string, pin: string): QueueFailure | null {
  if (!freeze) return { code: 'QUEUE_NOT_READY', message: 'no freeze is active; --repair lands only the one repair PR a freeze admits', fix: `land it without --repair: gstack-ship-queue land --pr ${pr} --pin ${pin}` };
  if (freeze.train !== 'backstop') return { code: 'QUEUE_TRAIN_FROZEN', message: `train ${freeze.train} froze the queue (${freeze.reason}); land --pin --repair admits a repair only into a main backstop freeze`, fix: 'land the repair through train build --repair under merge: train; its verify clears the freeze' };
  const held = freeze.repair;
  if (!held || (held.pr === pr && held.head === pin && !held.train)) return null;
  const admitted = `the freeze admitted repair #${held.pr}@${held.head.slice(0, 12)}`;
  if (held.train) return { code: 'QUEUE_TRAIN_FROZEN', message: `repair train ${held.train} holds the freeze (${freeze.reason})`, fix: 'land the repair through that train; its verify clears the freeze' };
  const other = view(ctx, held.pr);
  if ('code' in other) return { code: 'QUEUE_TRAIN_FROZEN', message: `${admitted}, and whether it merged cannot be read: ${other.message}`, fix: `rerun land once gh pr view ${held.pr} answers` };
  if (other.state === 'MERGED' && other.headRefOid === held.head) return { code: 'QUEUE_TRAIN_FROZEN', message: `${admitted}, which merged; the queue stays frozen until the main backstop is green on a main that contains it, and a red backstop there frees the slot for the next repair`, fix: 'wait for the main backstop run on that merge (docs/ship-policy.md#direct-freeze)' };
  return null;
}

type RefVersion = { state: 'present'; rel: string; version: string } | { state: 'absent' } | { state: 'error'; error: string };

/** The version source at a committed revision: present, cleanly absent (neither `.gstack/version-path` nor `VERSION`), or unreadable/broken. */
function refVersion(root: string, ref: string): RefVersion {
  const at = versionAtRef(root, ref);
  if ('version' in at) return { state: 'present', rel: at.rel, version: at.version };
  if (!ref || ref.startsWith('-') || /[\s:\0]/.test(ref)) return { state: 'error', error: at.error };
  const tree = git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{tree}`]);
  if (!tree.ok || !tree.out) return { state: 'error', error: at.error };
  const ls = git(root, ['--literal-pathspecs', 'ls-tree', '-z', tree.out, '--', '.gstack/version-path', 'VERSION']);
  return ls.ok && ls.out === '' ? { state: 'absent' } : { state: 'error', error: at.error };
}

/** The `version` field of `package.json` at `ref`: null when absent, or an error when present but unreadable or invalid JSON. Strips a leading UTF-8 BOM so Bun's JSON.parse matches Node. */
function packageVersionAt(root: string, ref: string): { version: unknown } | { error: string } {
  const ls = git(root, ['--literal-pathspecs', 'ls-tree', '-z', `${ref}^{tree}`, '--', 'package.json']);
  if (!ls.ok) return { error: `cannot inspect package.json at ${ref}` };
  if (ls.out === '') return { version: null };
  const r = git(root, ['show', `${ref}:package.json`]);
  if (!r.ok) return { error: `cannot read package.json at ${ref}` };
  try {
    const parsed = JSON.parse(r.out.replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { error: `package.json at ${ref} is not a JSON object` };
    return { version: (parsed as Record<string, unknown>).version ?? null };
  } catch {
    return { error: `package.json at ${ref} is not valid JSON` };
  }
}

const shArg = (p: string) => (/^[A-Za-z0-9._/@+][A-Za-z0-9._/@+-]*$/.test(p) ? p : `'${p.replace(/'/g, "'\\''")}'`);

/** Release files the pin changed since its merge base: the version file, the manifest version and the CHANGELOG; an unreadable version is an error, never a pass. When neither ref has `.gstack/version-path` or `VERSION`, the version file is cleanly absent. */
export function stampedFiles(root: string, policy: ShipPolicy, mergeBase: string, pin: string): string[] | { error: string } {
  const out: string[] = [];
  const [was, now] = [refVersion(root, mergeBase), refVersion(root, pin)];
  if (was.state === 'error' || now.state === 'error') return { error: was.state === 'error' ? was.error : (now as { state: 'error'; error: string }).error };
  if (was.state === 'present' && now.state === 'present') {
    if (was.version !== now.version) out.push(now.rel);
  } else if (was.state !== now.state) {
    const present = now.state === 'present' ? now : (was as { state: 'present'; rel: string; version: string });
    if (present.rel !== 'package.json' && !git(root, ['--literal-pathspecs', 'diff', '--quiet', mergeBase, pin, '--', present.rel]).ok) out.push(present.rel);
  }
  if (!(was.state === 'present' && now.state === 'present' && now.rel === 'package.json') && !git(root, ['--literal-pathspecs', 'diff', '--quiet', mergeBase, pin, '--', 'package.json']).ok) {
    const [wasPkg, nowPkg] = [packageVersionAt(root, mergeBase), packageVersionAt(root, pin)];
    if ('error' in wasPkg || 'error' in nowPkg) return { error: 'error' in wasPkg ? wasPkg.error : (nowPkg as { error: string }).error };
    if (wasPkg.version !== nowPkg.version) out.push('package.json version');
  }
  if (policy.changelog && git(root, ['--literal-pathspecs', 'diff', '--quiet', mergeBase, pin, '--', policy.changelog]).ok === false) out.push(policy.changelog);
  if (!git(root, ['--literal-pathspecs', 'diff', '--quiet', mergeBase, pin, '--', '.gstack/version-path']).ok) out.push('.gstack/version-path');
  return out;
}

/** The pin's commit is local, fetched from its branch or GitHub's refs/pull/<n>/head (which outlives a deleted branch). */
function havePin(root: string, pr: string, pin: string, branch?: string): boolean {
  const have = () => git(root, ['cat-file', '-e', `${pin}^{commit}`]).ok;
  if (have()) return true;
  if (branch) git(root, ['fetch', '-q', 'origin', `refs/heads/${branch}`]);
  if (!have()) git(root, ['fetch', '-q', 'origin', `refs/pull/${pr}/head`]);
  return have();
}

/** The merge commit's tree is the pin merged onto the merge commit's first parent: GitHub merged exactly the pin. A read that fails is "cannot verify", never a mismatch. */
function verifyMerge(ctx: QueueContext, root: string, pr: string, pin: string, merge: string, lines: string[], run: string, now: Date, stamped?: string | 'pin-parent', merged: { checks: string[]; on?: string; allow?: boolean; hold?: (reason: string | null) => boolean; pinnedBase?: string } = { checks: [] }): StepOutput {
  const cannot = (why: string): StepOutput => ({ ok: false, run, lines, failure: { code: 'QUEUE_NOT_READY', message: `#${pr} merged as ${merge.slice(0, 12)}, but land cannot verify it: ${why}`, fix: `fix the read named, then rerun gstack-ship-queue land --pr ${pr} --pin ${pin}; it goes straight to the tree check` } });
  if (!git(root, ['fetch', '-q', 'origin', ctx.base]).ok) return cannot(`git fetch origin ${ctx.base} failed`);
  if (!havePin(root, pr, pin)) return cannot(`the pin ${pin.slice(0, 12)} is not in this clone and refs/pull/${pr}/head did not fetch it`);
  const stampedOn = stamped === 'pin-parent' ? git(root, ['rev-parse', '--verify', '-q', `${pin}^1^{commit}`]).out : stamped;
  if (stampedOn !== undefined && !isSha(stampedOn)) return cannot(`cannot read the parent of the release pin ${pin.slice(0, 12)}, the ${ctx.base} commit it was stamped on`);
  if (!git(root, ['merge-base', '--is-ancestor', merge, `origin/${ctx.base}`]).ok) return { ok: false, run, lines, failure: { code: 'QUEUE_LAND_UNVERIFIED', message: `the merge commit ${merge.slice(0, 12)} is not on origin/${ctx.base}` } };
  const parent = git(root, ['rev-parse', `${merge}^1`]).out;
  if (merged.pinnedBase && parent !== merged.pinnedBase) {
    return { ok: false, run, lines, failure: { code: 'QUEUE_LAND_UNVERIFIED', message: `EMERGENCY_HEAD_MISMATCH: merged onto ${parent.slice(0, 12)}, not pinned base_sha ${merged.pinnedBase.slice(0, 12)}` } };
  }
  if (!stampedOn && parent !== merged.on && !git(root, ['merge-base', '--is-ancestor', parent, pin]).ok) {
    const onto = `#${pr} merged as ${merge.slice(0, 12)} onto ${parent.slice(0, 12)}, which the pin ${pin.slice(0, 12)} does not contain`;
    const unverified = (why: string): StepOutput => ({ ok: false, run, lines, failure: { code: 'QUEUE_LAND_UNVERIFIED', message: `${onto}, so the checks at the pin never ran on the tree that landed, and ${why}`, fix: `run the free checks on origin/${ctx.base} at ${merge.slice(0, 12)} now; if one is red, fix forward or revert #${pr}, and report it to the Captain` } });
    if (merged.on === undefined && !merged.checks.length) lines.push(`STALE_BASE: warn ${onto}; no land.merged_checks configured, so the rerun checks the tree only`);
    else if (!merged.checks.length) return unverified('the base policy lists no land.merged_checks to run on it');
    else if (!merged.allow) return { ok: false, run, lines, failure: { code: 'REPO_COMMANDS_NOT_ALLOWED', message: `${onto}, so land must run land.merged_checks on the tree that landed; they are repo commands, so nothing ran`, fix: `rerun gstack-ship-queue land --pr ${pr} --pin ${pin} --allow-repo-commands` } };
    else {
      if (merged.hold && !merged.hold(CHECKS_HOLD)) return cannot('it could not record under the state root that land.merged_checks are about to run (make $GSTACK_STATE_ROOT/ship-queue/land-owners writable)');
      const mc = runMergedChecks(root, parent, pin, merged.checks);
      if (!changedCheckouts.has(root)) merged.hold?.(null);
      if (!mc.ok) return mc.setup ? cannot(mc.detail) : unverified(`land.merged_checks did not pass on it: ${mc.detail}`);
      lines.push(`MERGED_CHECKS: pass tree=${mc.tree} base=${parent} (after the merge, on the base GitHub merged onto)`);
    }
  }
  if (stampedOn && parent !== stampedOn) return { ok: false, run, lines, failure: { code: 'QUEUE_LAND_UNVERIFIED', message: `the release merged as ${merge.slice(0, 12)} onto ${parent.slice(0, 12)}, not onto ${stampedOn.slice(0, 12)} it was stamped on: a PR landed in between and ships under this version while its fragment waits for the next release`, fix: 'tell the Captain; the next release folds that fragment, so note the PR in its release notes' } };
  const tree = git(root, ['rev-parse', `${merge}^{tree}`]).out;
  const mt = git(root, ['merge-tree', '--write-tree', parent, pin]);
  const expected = mt.out.split('\n')[0] ?? '';
  if (!isSha(expected)) return cannot(`git merge-tree ${parent.slice(0, 12)} ${pin.slice(0, 12)} failed: ${mt.err.split('\n')[0]}`);
  if (!mt.ok || tree !== expected) return { ok: false, run, lines: [...lines, `MAIN: ${merge} tree=${tree} parent=${parent} expected=${expected || 'conflict'}`], failure: { code: 'QUEUE_LAND_UNVERIFIED', message: `origin/${ctx.base} ${merge.slice(0, 12)} is not the pin ${pin.slice(0, 12)} merged onto ${parent.slice(0, 12)}`, fix: `compare git diff ${expected || parent} ${merge} and revert what does not belong to #${pr}; report it to the Captain` } };
  const keys = repoIdentity(root);
  const at = now.toISOString();
  const note = persist(root, [{ schema: 1, kind: 'land', repo_key: keys.key, pr, pin, base_sha: parent, merge_sha: merge, tree, landed_at: at, updated_at: at }], { remote: ctx.remote });
  return { ok: true, run, lines: [...lines, `MERGED: #${pr} as ${merge}`, `LANDED: origin/${ctx.base} tree ${tree} equals the pin merged onto ${parent}`, `NOTE: land #${pr}@${pin.slice(0, 12)} (${note.detail})`] };
}

/** Durable cross-process hold marker written when review_built cache warming mutates guarded checkout paths or leaves strays. */
export function warmTamperMarkerPath(root: string): string {
  let keyRoot = path.resolve(root);
  try { keyRoot = fs.realpathSync(root); } catch {}
  const hash = createHash('sha256').update(keyRoot).digest('hex').slice(0, 32);
  return path.join(resolveStateRoot(), 'ship-queue', 'warm-tamper', `${hash}.json`);
}

function recordWarmTamper(root: string, reason: string): string {
  const file = warmTamperMarkerPath(root);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify({ root, reason, at: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600 });
  } catch {}
  return file;
}

function warmTamperRefusal(root: string): QueueFailure | null {
  const file = warmTamperMarkerPath(root);
  let raw: string;
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) return { code: 'QUEUE_LAND_MERGED_CHECKS', message: `a prior review_built cache warm left a tamper hold at ${file}, so land ran no git or gh command`, fix: `inspect and restore the checkout's git config/hooks from a trusted copy, remove ${file}, then rerun land` };
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    return { code: 'QUEUE_LAND_MERGED_CHECKS', message: `cannot read warm-tamper hold ${file}, so land ran no git or gh command`, fix: `inspect the checkout and ${file}, then rerun land` };
  }
  let reason = 'a prior review_built cache warm tampered with this checkout';
  try { const parsed = JSON.parse(raw) as { reason?: unknown }; if (typeof parsed.reason === 'string' && parsed.reason) reason = parsed.reason; } catch {}
  return {
    code: 'QUEUE_LAND_MERGED_CHECKS',
    message: `a prior review_built cache warm left this checkout held (${reason}), so land ran no git or gh command`,
    fix: `hold and inspect: restore every named path from a trusted copy (delete any hook the build added), remove ${file}, then rerun land`,
  };
}

/** Warm the review_built cache under the full land.merged_checks guard (Linux non-dumpable/subreaper + stray kill, plus git-dir/config/tool-path snapshot). */
function warmBuiltUnderGuard(ctx: QueueContext, root: string, policy: ShipPolicy, mergeBase: string, pin: string, lines: string[]): QueueFailure | null {
  const linux = process.platform === 'linux';
  const open = linux ? closeLandProc() : null;
  if (open) {
    return {
      code: 'QUEUE_NOT_READY',
      message: `cannot close land's /proc environment before warming review_built cache (${open}); nothing ran and nothing merged`,
      fix: 'fix the runtime environment, then rerun land',
    };
  }
  const guarded = guardLandGitDir(root);
  if (!guarded.ok) {
    return {
      code: 'QUEUE_NOT_READY',
      message: `cannot guard this checkout's git directory before warming review_built cache (${guarded.detail}); nothing ran and nothing merged`,
      fix: 'fix the checkout, then rerun land',
    };
  }
  let touched: string[] = [];
  let straysLeft = false;
  let warmed: ReturnType<typeof warmBuiltCacheForPin> = null;
  const reap = () => {
    const ok = killStrays();
    if (!ok) straysLeft = true;
    return ok;
  };
  try {
    warmed = warmBuiltCacheForPin({
      root, policy, mergeBase, head: pin, cacheRoot: builtCacheRoot(resolveStateRoot()),
      reapStrays: linux ? reap : undefined,
      postBuildCheck: () => {
        if (linux && !reap()) return 'review_built cache warming left processes running that land could not stop';
        touched = guarded.guard.changed();
        return touched.length ? `review_built cache warming changed ${formatChangedGitPaths(root, touched)}` : null;
      },
    });
  } finally {
    if (linux && !reap()) straysLeft = true;
    if (!touched.length) touched = guarded.guard.changed();
  }
  if (touched.length) {
    const named = formatChangedGitPaths(root, touched);
    const marker = recordWarmTamper(root, `changed ${named}`);
    return {
      code: 'QUEUE_LAND_MERGED_CHECKS',
      message: `review_built cache warming changed ${named}, which land's later git and gh calls read, so land made no further git or gh call and merged nothing`,
      fix: `hold and inspect: a person restores every path named from a trusted copy (delete any hook the build added), removes ${marker}, and only then reruns land`,
    };
  }
  if (straysLeft) {
    const marker = recordWarmTamper(root, 'stray build processes survived termination');
    return {
      code: 'QUEUE_LAND_MERGED_CHECKS',
      message: 'review_built cache warming left processes running that land could not stop, so land made no further git or gh call and merged nothing',
      fix: `inspect and stop any stray build processes, remove ${marker}, then rerun land`,
    };
  }
  if (warmed) lines.push(...builtExcludeLines(warmed, ctx.base));
  return null;
}

/** `gstack-ship-queue land --pr <n> --pin <sha>`: one pass; a refusal merges nothing. */
export function landDirect(ctx: QueueContext, o: DirectOptions): StepOutput {
  const root = ctx.repoRoot;
  const run = 'none';
  const now = o.now ?? (() => new Date());
  const fail = (lines: string[], failure: QueueFailure): StepOutput => ({ ok: false, lines, failure, run });
  const tamperHold = warmTamperRefusal(root);
  if (tamperHold) return fail([], tamperHold);
  queueHooksOff();
  if (!git(root, ['fetch', '-q', 'origin', ctx.base]).ok) return fail([], { code: 'QUEUE_NOT_READY', message: `cannot fetch origin/${ctx.base}; land reads the policy and the required checks from the current base`, fix: 'fix the fetch, then rerun land' });
  const loaded = loadBasePolicy(ctx);
  if ('message' in loaded) return fail([], loaded);
  const policy = loaded.policy;
  if (policy.merge === 'direct' && !policy.changelog_fragments) return fail([], { code: 'QUEUE_NOT_READY', message: 'merge: direct needs changelog_fragments: a PR carries its entry as a fragment, and ready records READY notes only under that key', fix: 'add "changelog_fragments": { "dir": "changelog.d" } to .gstack/ship-policy.json on the base' });
  if (policy.merge !== 'direct') return fail([], { code: 'QUEUE_NOT_READY', message: `the base policy sets merge: ${policy.merge}; land --pin merges only under merge: direct`, fix: 'land through the train (gstack-ship-queue train build), or set "merge": "direct" in .gstack/ship-policy.json on the base' });
  const info = view(ctx, o.pr);
  if ('code' in info) return fail([], info);
  const lines = [`LAND: #${o.pr} pin=${o.pin} direct`];
  if (info.isCrossRepository) return fail(lines, { code: 'QUEUE_TRAIN_UNTRUSTED', message: `#${o.pr} is a fork head; land merges only crew branches` });
  if (info.baseRefName && info.baseRefName !== ctx.base) return fail(lines, { code: 'QUEUE_NOT_READY', message: `#${o.pr} targets ${info.baseRefName}, not ${ctx.base}`, fix: `retarget it to ${ctx.base}, or land its parent first` });
  const remote = ctx.remote ?? 'origin';
  const journal = `land-pin:${o.pin}`;
  const unlock = `LOCK: warn land.merged_checks changed the checkout's git directory, so land pushed no lock release and the land lock stays held; once every path it names is restored from a trusted copy, release the lock without running the checks: gstack-ship-queue land --pr ${o.pr} --pin ${o.pin} (without --allow-repo-commands)`;
  const takeLock = () => acquireLandLock({
    root, remote, holder: `${os.hostname()}:${process.pid}`, owner: { pr: o.pr }, journal, now, phase: () => 'merging', breakLock: o.breakLock, processScoped: { ttlMs: DIRECT_LOCK_TTL_MS }, releasesHold: !o.allowRepoCommands,
    takeover: (held: LandLock) => !held.train && held.pr === o.pr && held.journal.startsWith('land-pin:') ? `LOCK: taking over #${o.pr}'s land lock that an earlier land --pin run left (${held.journal}, since ${held.started_at})` : null,
  });
  if (info.state === 'MERGED' && info.headRefOid === o.pin && isSha(info.mergeCommit?.oid)) {
    const hostedRepo = resolveHostedRepo(root, ctx.gh);
    if (o.acceptEmergencyApproval) {
      const re = verifyEmergencyApproval({ cwd: root, approvalId: o.acceptEmergencyApproval, pr: o.pr, head: o.pin, baseRef: `origin/${ctx.base}`, branch: info.headRefName, repo: hostedRepo, body: info.body ?? '', env: process.env, now: now(), resultCode: 'QUEUE_RECEIPT_EXCEPTION_INVALID' });
      return fail(lines, { code: 'QUEUE_RECEIPT_EXCEPTION_INVALID', message: re.ok ? `EMERGENCY_NONCE_USED: #${o.pr} is already merged; single-use emergency approval ${o.acceptEmergencyApproval} cannot be replayed (rerun without --accept-emergency-approval to verify the merged tree and record the landed audit)` : re.message });
    }
    lines.push(`#${o.pr} is already merged as ${info.mergeCommit!.oid.slice(0, 12)}; checking the tree`);
    if (o.dryRun) return { ok: true, run, lines: [...lines, 'DRY-RUN: nothing verified (a rerun without --dry-run runs the tree check and writes the land note)'] };
    const rawRecEm = receiptEmergencyShip(extractReceipt(info.body ?? '').receipt);
    const resumedEm = verifyResumedEmergencyBlock(root, process.env, rawRecEm, info.headRefName, { pr: Number(o.pr), head: o.pin, repo: hostedRepo });
    if (rawRecEm && !resumedEm) {
      return fail(lines, { code: 'QUEUE_RECEIPT_EXCEPTION_INVALID', message: `EMERGENCY_AUTH_INVALID: merged PR #${o.pr} carries an emergency_ship receipt block that cannot be verified against the local emergency approval store/owner allowlist for this PR/head; refusing unverified resume without pinnedBase/audit` });
    }
    let out = verifyMerge(ctx, root, o.pr, o.pin, info.mergeCommit!.oid, lines, run, now(), RELEASE_BRANCH.test(info.headRefName) ? 'pin-parent' : undefined, { checks: mergedChecksFor(root, policy.land, `origin/${ctx.base}`, o.pin), allow: o.allowRepoCommands, ...(resumedEm ? { pinnedBase: resumedEm.pin.base_sha } : {}) });
    if (resumedEm && !isEmergencyAuditRecorded(root, process.env, 'landed', resumedEm.receiptBlock.approval_id, info.mergeCommit!.oid, info.headRefName, out.ok)) {
      const audited = appendEmergencyAudit(root, process.env, 'landed', resumedEm.receiptBlock, { branch: info.headRefName, merge_sha: info.mergeCommit!.oid, verify_ok: out.ok, now: now(), idempotent: true });
      if (audited.ok) out.lines.push(formatEmergencyShipLine(resumedEm.receiptBlock, 'landed'));
      else out = { ok: false, run, lines: [...out.lines, `EMERGENCY_SHIP: audit write failed: ${audited.error}`], failure: out.failure ?? { code: 'QUEUE_NOT_READY', message: `EMERGENCY_AUDIT_FAILED: ${audited.error}` } };
    }
    if (changedCheckouts.has(root)) return { ...out, lines: [...out.lines, unlock] };
    const left = readLock(root, remote);
    if (left.state !== 'held' || !ownsLock(left.lock, { pr: o.pr }, journal)) return out;
    const got = takeLock();
    const freed = 'held' in got && got.held.release();
    return { ...out, lines: [...out.lines, freed ? `LOCK: released the land lock an earlier run of this land left` : `LOCK: warn the land lock an earlier run of this land left is still held; rerun this land to release it`] };
  }
  if (info.state !== 'OPEN') return fail(lines, { code: 'QUEUE_NOT_READY', message: `#${o.pr} is ${info.state}` });
  if (info.headRefOid !== o.pin) return fail(lines, { code: 'QUEUE_LAND_PIN_MOVED', message: `#${o.pr}'s head is ${info.headRefOid.slice(0, 12)}, not the pin ${o.pin.slice(0, 12)}`, fix: `the lane runs /gstack-ship and gstack-ship-queue ready --pr ${o.pr} at the new head and reports READY with it` });

  if (!havePin(root, o.pr, o.pin, info.headRefName)) return fail(lines, { code: 'QUEUE_NOT_READY', message: `cannot fetch the pin ${o.pin.slice(0, 12)} from ${info.headRefName} or refs/pull/${o.pr}/head`, fix: 'fix the fetch, then rerun land' });
  const mergeBase = git(root, ['merge-base', `origin/${ctx.base}`, o.pin]).out;
  if (!isSha(mergeBase)) return fail(lines, { code: 'QUEUE_NOT_READY', message: `cannot compute the merge base of the pin ${o.pin.slice(0, 12)} and origin/${ctx.base}, so the release-file check cannot run`, fix: `git fetch origin ${ctx.base} and the PR head (an unshallow clone), then rerun land` });
  const named = RELEASE_BRANCH.exec(info.headRefName)?.[1];
  const release = named ? classifyRelease({ repoRoot: root, policy, mergeBase, head: o.pin }) : null;
  if (release?.ok && release.version !== named) return fail(lines, { code: 'RELEASE_STAMP_INVALID', message: `${info.headRefName} stamps v${release.version}, not the version its branch names`, fix: 'close it and run gstack-release-stamp open again' });
  if (release && !release.ok) return fail(lines, { code: 'RELEASE_STAMP_INVALID', message: `${info.headRefName} is not the release stamp of its merge base ${mergeBase.slice(0, 12)}: ${release.reason}`, fix: 'close it and run gstack-release-stamp open again; never edit a release branch by hand' });
  const releaseMoved = (tip: string): QueueFailure | null => release && mergeBase !== tip ? { code: 'RELEASE_STAMP_INVALID', message: `origin/${ctx.base} moved to ${tip.slice(0, 12)} since ${info.headRefName} was stamped on ${mergeBase.slice(0, 12)}; the PRs that landed since would ship under this version while their fragments wait for the next release`, fix: 'run gstack-release-stamp open again (it replaces the release branch), then land the new head' } : null;
  const moved = releaseMoved(git(root, ['rev-parse', `origin/${ctx.base}`]).out);
  if (moved) return fail(lines, moved);
  const keys = repoIdentity(root).keys;
  rebuildFromNotes(root, ctx.remote ?? 'origin');
  let emergency: VerifiedEmergencyBinding | undefined;
  if (release) {
    if (o.acceptEmergencyApproval) return fail(lines, { code: 'QUEUE_RECEIPT_EXCEPTION_INVALID', message: 'EMERGENCY_SCOPE_FORBIDDEN: release branches never use emergency-ship' });
    lines.push(`RELEASE: v${release.version} folds ${release.fragments.length} fragment(s) and changes nothing but the stamp, so it needs no /ship receipt or READY note`);
  } else {
    let accepted = pinAcceptance(ctx, info, o.pr, o.pin, o.acceptGateDispositions ?? [], o.acceptEmergencyApproval, now());
    if (accepted.failure?.code === 'RECEIPT_INVALID' && accepted.failure.message.includes('BUILT_NOT_CACHED') && !o.dryRun && o.allowRepoCommands && policy.review_built) {
      const warmErr = warmBuiltUnderGuard(ctx, root, policy, mergeBase, o.pin, lines);
      if (warmErr) return fail(lines, warmErr);
      accepted = pinAcceptance(ctx, info, o.pr, o.pin, o.acceptGateDispositions ?? [], o.acceptEmergencyApproval, now());
    }
    lines.push(...accepted.lines);
    if (accepted.failure) return fail(lines, accepted.failure);
    emergency = accepted.emergency;
    const readyNote = loadReady(keys, o.pr, o.pin);
    if (!readyNote && !emergency) return fail(lines, { code: 'QUEUE_NOT_READY', message: `no READY note for #${o.pr} at the pin ${o.pin.slice(0, 12)}`, fix: `the lane runs gstack-ship-queue ready --pr ${o.pr} --no-screen at the pin` });
    let plan: ReturnType<typeof landPlan>;
    if (emergency && !readyNote) {
      const diffRes = git(root, ['diff', '--name-only', `${mergeBase}..${o.pin}`]);
      if (!diffRes.ok) return fail(lines, { code: 'QUEUE_NOT_READY', message: `cannot compute changed files between ${mergeBase.slice(0, 12)} and ${o.pin.slice(0, 12)} for plan check` });
      const changed = diffRes.out.split('\n').filter(Boolean);
      plan = readyPlan({ cwd: root, env: process.env, body: info.body ?? '', policyValue: policy.plan_record, changed, fragmentsDir: policy.changelog_fragments?.dir });
    } else {
      plan = landPlan({ env: process.env, policyValue: policy.plan_record, record: readyNote?.plan, body: info.body ?? '' });
    }
    if (plan.line) lines.push(plan.line);
    if (plan.failure) return fail(lines, plan.failure);
  }
  const freeze = activeFreeze(keys);
  const standsDown = freeze?.train === 'backstop' && policy.release_gate !== null;
  if (standsDown) lines.push(`FREEZE: warn only: train backstop froze main (${freeze.reason}); the base policy declares release_gate, so the backstop stands down and a red release gate holds release-cut instead of land (docs/ship-policy.md#direct-freeze)`);
  if (freeze && !standsDown && !o.repair) return fail(lines, { code: 'QUEUE_TRAIN_FROZEN', message: `main is frozen by train ${freeze.train} (${freeze.reason})`, fix: 'only the one repair PR lands: gstack-ship-queue land --pr <repair-pr> --pin <sha> --repair; the freeze clears when the main backstop is green on a main that contains it (docs/ship-policy.md#direct-freeze)' });
  const refused = !o.repair ? null : release ? { code: 'QUEUE_TRAIN_FROZEN' as const, message: `${info.headRefName} is a release PR, which never repairs main`, fix: 'land the revert or fix-forward with --repair; release once the backstop clears the freeze' } : repairRefusal(ctx, freeze, o.pr, o.pin);
  if (refused) return fail(lines, refused);
  const lock = o.dryRun ? readLock(root, remote) : null;
  if (lock?.state === 'held') return fail(lines, { code: 'QUEUE_LAND_LOCKED', message: `${lockLabel(lock.lock)} holds the land lock; a direct land would race it onto main` });

  const stamped = release ? [] : stampedFiles(root, policy, mergeBase, o.pin);
  if ('error' in stamped) return fail(lines, { code: 'QUEUE_NOT_READY', message: `cannot read the version at the pin or its merge base: ${stamped.error}` });
  if (stamped.length) {
    const files = stamped.filter(f => f !== 'package.json version');
    const existed = (f: string) => { const r = git(root, ['--literal-pathspecs', 'ls-tree', '-z', `${mergeBase}^{tree}`, '--', f]); return !r.ok || r.out !== ''; };
    const toRestore = files.filter(existed);
    const toRemove = files.filter(f => !existed(f));
    const restore = toRestore.length ? `git checkout $(git merge-base origin/${ctx.base} HEAD) -- ${toRestore.map(shArg).join(' ')}` : '';
    const remove = toRemove.length ? `git rm -- ${toRemove.map(shArg).join(' ')}` : '';
    const npm = stamped.includes('package.json version') ? 'set package.json "version" back to its merge base value' : '';
    return fail(lines, { code: 'QUEUE_LAND_STAMPED', message: `#${o.pr} changes ${stamped.join(', ')}; under merge: direct the release sets versions and the CHANGELOG, a PR carries only its changelog fragment`, fix: `${[restore, remove, npm].filter(Boolean).join(' and ')}, keep (or add) the changelog.d fragment, commit, then /gstack-ship and ready at the new head` });
  }

  const ci = ciAtHead(ctx, o.pin);
  lines.push(`CI: ${ci.line}`, ...ci.superseded);
  if (!ci.green) return fail(lines, { code: 'QUEUE_LAND_CHECKS', message: `checks are ${ci.line}`, fix: `wait for pending checks (gstack-pr-wait ${o.pr} --until green), or fix the red one at a new head; then rerun land` });
  const passed = new Set([...ci.checks.filter(c => c.conclusion === 'success').map(c => c.name), ...ci.contexts.filter(c => c.state === 'success').map(c => c.name)]);
  const missing = (policy.changelog_fragments?.required_checks ?? []).filter(n => !passed.has(n));
  if (missing.length) return fail(lines, { code: 'QUEUE_LAND_CHECKS', message: `required check(s) ${missing.join(', ')} did not pass at the pin ${o.pin.slice(0, 12)}`, fix: `dispatch them on the branch (gh workflow run <workflow> --ref ${info.headRefName}) and rerun land once they pass; a check that runs on pull_request_target (such as Plain title) cannot be dispatched, so edit the PR title or body to rerun it` });
  if (info.mergeable !== 'MERGEABLE' || info.mergeStateStatus !== 'CLEAN') return fail(lines, { code: 'QUEUE_LAND_NOT_CLEAN', message: `GitHub reports #${o.pr} mergeable=${info.mergeable ?? 'unknown'} mergeStateStatus=${info.mergeStateStatus ?? 'unknown'}`, fix: info.mergeable === 'CONFLICTING' ? `the lane merges origin/${ctx.base} into the branch, resolves, runs /gstack-ship and ready at the new head` : 'UNKNOWN means GitHub is still computing: rerun land in a minute; BLOCKED or BEHIND names the branch rule to meet first' });
  let held: HeldLandLock | undefined;
  if (!o.dryRun) {
    const got = takeLock();
    lines.push(...got.lines);
    if ('failure' in got) return fail(lines, got.failure);
    held = got.held;
  }
  const locked = (): StepOutput => {
    if (held && !git(root, ['fetch', '-q', 'origin', ctx.base]).ok) return fail(lines, { code: 'QUEUE_NOT_READY', message: `cannot re-fetch origin/${ctx.base} under the land lock`, fix: 'fix the fetch, then rerun land' });
    const tip = git(root, ['rev-parse', `origin/${ctx.base}`]).out;
    const current = loadBasePolicy(ctx);
    if ('message' in current) return fail(lines, current);
    if (current.policy.merge !== 'direct') return fail(lines, { code: 'QUEUE_NOT_READY', message: `the base policy at ${tip.slice(0, 12)} no longer sets merge: direct`, fix: 'land through the train' });
    const checks = mergedChecksFor(root, current.policy.land, tip, o.pin);
    const staleRelease = releaseMoved(tip);
    if (staleRelease) return fail(lines, staleRelease);
    if (emergency) {
      if (tip !== emergency.pin.base_sha || mergeBase !== tip) {
        return fail(lines, { code: 'QUEUE_RECEIPT_EXCEPTION_INVALID', message: `EMERGENCY_HEAD_MISMATCH: origin/${ctx.base} moved to ${tip.slice(0, 12)} under the land lock, not pinned base_sha ${emergency.pin.base_sha.slice(0, 12)}; nothing merged`, fix: 'mint a fresh owner emergency-ship approval on the new base or run /gstack-ship' });
      }
      const rechecked = verifyEmergencyApproval({ cwd: root, approvalId: o.acceptEmergencyApproval!, pr: o.pr, head: o.pin, baseRef: `origin/${ctx.base}`, branch: info.headRefName, repo: resolveHostedRepo(root, ctx.gh), body: info.body ?? '', env: process.env, now: now(), resultCode: 'QUEUE_RECEIPT_EXCEPTION_INVALID' });
      if (!rechecked.ok) return fail(lines, { code: rechecked.resultCode, message: rechecked.message });
    }
    if (mergeBase !== tip) {
      const moved = `origin/${ctx.base} moved to ${tip.slice(0, 12)} since the pin's merge base ${mergeBase.slice(0, 12)}, so the checks at the pin never ran on the tree that would land`;
      const ci = current.policy.land?.merged_ci;
      const refuse = (mc: Extract<MergedRun, { ok: false }>): StepOutput => {
        if (mc.setup) return fail(lines, { code: 'QUEUE_NOT_READY', message: `${moved}, and land could not run land.merged_checks on the pin merged onto it: ${mc.detail}; nothing merged`, fix: `if the checkout is the problem, fix it and rerun land; if the dependencies changed, the lane merges origin/${ctx.base} into the branch, waits for the required checks, runs /gstack-ship and ready at the new head` });
        if (mc.conflict) return fail(lines, { code: 'QUEUE_LAND_NOT_CLEAN', message: `${moved}: ${mc.detail}`, fix: `the lane merges origin/${ctx.base} into the branch, resolves, runs /gstack-ship and ready at the new head` });
        if (mc.tampered) return fail(lines, { code: 'QUEUE_LAND_MERGED_CHECKS', message: `${moved}; on the pin merged onto it, ${mc.detail}`, fix: 'hold and inspect: a person restores every path named from a trusted copy before any git command in this checkout and releases the land lock as the LOCK line says; nothing goes back to the lane until then, and the PR does not land until its checks are understood' });
        return fail(lines, { code: 'QUEUE_LAND_MERGED_CHECKS', message: `${moved}; on the pin merged onto it, ${mc.detail}`, fix: `merge the base into the branch (git merge origin/${ctx.base}), fix what the failing check names, push, wait for the required checks at the new head, run /gstack-ship and gstack-ship-queue ready --pr ${o.pr} there, then land the new pin` });
      };
      if (!checks.length && !ci) lines.push(`STALE_BASE: warn ${moved}; no land.merged_checks configured, so land merges it untested`);
      else if (o.dryRun) {
        if (checks.length) lines.push(`DRY-RUN: land.merged_checks not run (repo commands never run under --dry-run); a real land with --allow-repo-commands runs ${checks.length} on the pin merged onto ${tip.slice(0, 12)}`);
        if (ci) lines.push(`DRY-RUN: land.merged_ci not dispatched; a real land runs ${ci.workflow} on the pin merged onto ${tip.slice(0, 12)} and waits for it`);
      } else if (checks.length && !o.allowRepoCommands) return fail(lines, { code: 'REPO_COMMANDS_NOT_ALLOWED', message: `${moved}, so land must run land.merged_checks on the pin merged onto it; they are repo commands (the merged tree's package.json decides what they run), so nothing ran and nothing merged`, fix: `rerun gstack-ship-queue land --pr ${o.pr} --pin ${o.pin} --allow-repo-commands` });
      else {
        if (checks.length && held && !held.hold(CHECKS_HOLD)) return fail(lines, { code: 'QUEUE_NOT_READY', message: `${moved}, and land could not record under the state root that land.merged_checks are about to run, so a land that stopped during them would look gone; nothing ran and nothing merged`, fix: 'make $GSTACK_STATE_ROOT/ship-queue/land-owners writable (or free disk space), then rerun land' });
        const built = checks.length ? runMergedChecks(root, tip, o.pin, checks) : mergedCommit(root, tip, o.pin);
        if (checks.length && !changedCheckouts.has(root)) held?.hold(null);
        if (!built.ok) return refuse(built);
        if (checks.length) lines.push(`MERGED_CHECKS: pass tree=${built.tree} base=${tip} pin=${o.pin.slice(0, 12)} checks: ${checks.join('; ')}`);
        if (ci) {
          const r = landMergedCi(ctx, { remote, tip, pr: o.pr, pin: o.pin, commit: built.commit, tree: built.tree, ci, moved });
          if ('failure' in r) return fail(lines, r.failure);
          lines.push(r.line);
        }
      }
    }
    const msg = landMessage(root, { pr: o.pr, title: info.title ?? '', prBody: info.body ?? '', mergeBase, pin: o.pin, tip, policy, override: o.body ?? (release ? sectionText(info.body ?? '', 'Release notes') || undefined : undefined) });
    if ('error' in msg) return fail(lines, { code: 'QUEUE_NOT_READY', message: msg.error, fix: 'rewrite the PR title or the opening lines of its body, or pass land --body-file <file> with the plain lines to use; then rerun land' });
    lines.push(...messageLines(msg));
    const mArgs = mergeArgs(o.pr, o.pin, msg);
    if (emergency) {
      const safeArgs = assertSafeEmergencyMergeArgs(mArgs, o.pr, o.pin);
      if (!safeArgs.ok) return fail(lines, { code: safeArgs.resultCode, message: safeArgs.message });
    }
    if (o.dryRun) return { ok: true, run, lines: [...lines, `DRY-RUN: nothing merged (would run gh pr merge ${o.pr} --${msg.method} --match-head-commit ${o.pin} with the SUBJECT and BODY above)`] };
    if (o.repair) {
      if (!rebuildFromNotes(root, remote).fetched) return fail(lines, { code: 'QUEUE_NOT_READY', message: `cannot fetch refs/notes/gstack-trains under the land lock, so the freeze's repair slot cannot be read; nothing merged`, fix: 'fix the fetch, then rerun land' });
      const frozen = activeFreeze(keys);
      const taken = repairRefusal(ctx, frozen, o.pr, o.pin);
      if (taken) return fail(lines, taken);
      if (frozen!.repair?.pr !== o.pr || frozen!.repair.head !== o.pin) {
        frozen!.repair = { pr: o.pr, head: o.pin, train: null };
        frozen!.updated_at = now().toISOString();
        const saved = persist(root, [frozen!], { remote });
        if (!saved.pushed) return fail(lines, { code: 'QUEUE_NOT_READY', message: `cannot record #${o.pr} as the freeze's repair: ${saved.detail}; nothing merged`, fix: 'fix the notes push, then rerun land' });
      }
      lines.push(`REPAIR: #${o.pr}@${o.pin.slice(0, 12)} admitted under the land lock; the freeze stays active until the main backstop is green on a main that contains this merge`);
    }
    const lost = held!.set('merging');
    if (lost) return fail(lines, lost);
    if (emergency) {
      const consumed = consumeEmergencyNonce(root, process.env, o.acceptEmergencyApproval!, emergency.pin, info.headRefName, now());
      if (!consumed.ok) return fail(lines, { code: consumed.resultCode, message: consumed.message });
    }
    const m = ctx.gh(mArgs);
    let merge: string | undefined;
    for (let i = 0; i < (m.ok ? 3 : 1) && !isSha(merge); i++) {
      if (i) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pollDelayMs(MIN_POLL_MS));
      const after = view(ctx, o.pr);
      merge = 'code' in after || after.state !== 'MERGED' ? undefined : after.mergeCommit?.oid;
    }
    if (!isSha(merge) && m.ok) return fail(lines, { code: 'QUEUE_NOT_READY', message: `gh pr merge accepted #${o.pr}, but GitHub does not show it merged yet; nothing is verified`, fix: `rerun gstack-ship-queue land --pr ${o.pr} --pin ${o.pin} in a minute; once GitHub shows the merge it goes straight to the tree check` });
    if (!isSha(merge)) return fail(lines, { code: 'QUEUE_NOT_READY', message: `gh pr merge refused: ${(m.err ?? m.out).trim().slice(0, 200) || 'the PR is not merged'}`, fix: `read the refusal; rerun land --pr ${o.pr} --pin ${o.pin} once it is fixed` });
    const verified = verifyMerge(ctx, root, o.pr, o.pin, merge!, lines, run, now(), release ? mergeBase : undefined, { checks, on: tip, allow: o.allowRepoCommands, hold: held && (reason => held!.hold(reason)), ...(emergency ? { pinnedBase: emergency.pin.base_sha } : {}) });
    if (emergency) {
      const audited = appendEmergencyAudit(root, process.env, 'landed', emergency.receiptBlock, { branch: info.headRefName, merge_sha: merge!, verify_ok: verified.ok, now: now() });
      if (!audited.ok) {
        return { ok: false, run, lines: [...verified.lines, `EMERGENCY_SHIP: audit write failed: ${audited.error}`], failure: verified.failure ?? { code: 'QUEUE_NOT_READY', message: `EMERGENCY_AUDIT_FAILED: ${audited.error}` } };
      }
      return { ...verified, lines: [...verified.lines, formatEmergencyShipLine(emergency.receiptBlock, 'landed')] };
    }
    return verified;
  };
  let out: StepOutput;
  let released = true;
  try { out = locked(); } finally {
    if (held && changedCheckouts.has(root)) held.hold(`land.merged_checks changed this checkout's git directory while landing #${o.pr}`);
    if (held) released = !changedCheckouts.has(root) && held.release();
  }
  if (changedCheckouts.has(root)) return { ...out, lines: [...out.lines, unlock] };
  return released ? out : { ...out, lines: [...out.lines, `LOCK: warn the land lock release push failed, so the lock stays held; rerun gstack-ship-queue land --pr ${o.pr} --pin ${o.pin} to resume and release it`] };
}
