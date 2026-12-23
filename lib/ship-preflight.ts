/**
 * ship-preflight — /ship Steps 0.9-3 and the mechanical part of Step 5 as one command
 * (gstack-ship-preflight). It chains git, gh, gstack-ship-receipt carry, gstack-diff-scope,
 * gstack-ship-policy, gstack-review-plan, gstack-pregate and gstack-evidence, prints a
 * compact result, and stops with STOP: wherever the prose assigns the decision to the
 * agent (a merge conflict, a failing or zero-run lane, the carry route, the Apple target).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { findCarry, laneMapping, mappingCoverage } from './ci-carry';
import { defaultBaseBranch } from './default-base';
import { isConfigUnavailable, loadConfigFromBase, loadConfigFromHead } from './pregate/config';
import { canDispatch } from './pregate/workflows';
import { buildRunCheck } from './pregate/run-check';
import { reviewPlanTimeoutMs } from './review-collect';
import { unplainBranch } from './plain-title';
import { classifyDiff } from './review-depth';
import { wtreeFingerprint } from './script-invocation';
import { audit } from './ship-audit';
import { branchPreflightLines, readBranchRoundSummary, recordExternalPrHistory } from './branch-review-rounds';
import { parsePlanHistoryArgs } from './branch-review-starts';
import { changeRunRecord, openRun, readRunRecord, thisRunOwner } from './ship-run-record';
import { isLabSession } from './lab-provenance';
import { bindPreflightLedger, endClosedRun } from './ship-run-live';
import { resolveStateRoot } from './state-root';
import { bin, binAsync, carryNoneLines, firstLine, flagReader, gh, git, hostedOrigin, laneConcurrency, laneLine, lanes, mappedLanes, pregateStepTimeoutArgs, pregateTimeLimit, recordCiTimeout, releasePaths, Report, runLanes, shipPolicy, short, STEP_TIMEOUT_USAGE, stepBudget, stepTimeoutValid, type StepBudget } from './ship-bin-common';
import { isWtreeCachePath } from './wtree-cache';

export const PREFLIGHT_HELP = `gstack-ship-preflight — /ship Steps 1-3 and Step 5's pregate and lanes in one call (ship/SKILL.md)

  gstack-ship-preflight --base <base> [--lane <label>=<command>]...   Steps 1-3; with lanes also Step 5
      --run <id>           the /ship run (SESSION_ID, or the driver's run dir name): once Steps 1-3 pass it is opened in this
                           checkout's run record (git dir gstack-ship-run), and a later full preflight stops until finish, stop,
                           gstack-skill-end or gstack-ship-run abandon ends it, because its merge would move the tree the run's
                           readers diff (GST-1204, GST-3260); a --run the record already names stops too (one id, one run)
      --run-uncarried-here   run a lane origin/<base> maps in ship_lanes_from here when its CI carry refuses; without it any
                           refused carry stops with SHIP_LANE_NOT_CARRIED before any lane runs, naming the CI route (GST-3019, GST-3277)
  gstack-ship-preflight --tests-only --base <base> --lane <label>=<command>...   Step 5 only (after a repair)
      --lanes serial|parallel   how Step 5 runs its lanes; unset, one at a time on 4 or fewer cores, all at once above
      --policy-from head   Step 5's pregate reads the branch's .gstack/pregate.json, which may only add test lanes
                           (a branch that adds the lane for a file it touches); anything else is PREGATE_HEAD_POLICY_LOOSENS
      --timeout <s>        Step 5's pregate --timeout for each runner process, 1 to 3600; unset, the base .gstack/pregate.json
                           timeout_s applies, else 600 s, and a longer lane is PREGATE_INCOMPLETE
      --step-timeout <s>   the whole Step 5 pregate's budget (every check and lane together), 1 to 86400; unset, the base
                           .gstack/pregate.json step_timeout_s applies, else 3600 s; at the limit it is stopped and prints PREGATE: time limit hit with the way out (push and let CI's full run carry it)
  gstack-ship-preflight --tests-only --base <base> --policy-from head --simulate [--allow-repo-commands] --lane <label>=<command>...
      a dry run that proves a new ship_lanes_from mapping: which lanes the branch's own map would carry from a verified
      CI run at this tree. Every line starts SIMULATION:; no lane runs, no evidence or ledger row is written and no
      obligation clears (a real carry reads origin/<base>'s map only). An inventory-mapped lane runs the branch's
      inventory command, so it needs --allow-repo-commands. Exit 0 when every mapped lane would carry, else 1
  gstack-ship-preflight --audit --base <base|commit sha> --out <dir>   the single reads and Steps 7-8's deterministic audits;
      a base that names no commit stops with SHIP_BASE_UNKNOWN instead of an empty diff
      (CONTEXT, TODOS, COVERAGE_MAP, Coverage, PLAN_*, READER: coverage=needed|none plan=needed|none)

Prints at most 30 lines: BRANCH, STATUS, UNTRACKED_CACHE/UNTRACKED (when present), DIFF, PR/CARRY, APPLE, SCOPE, MERGE, DISTRIBUTION, POLICY,
RUNTIME_LINES, PREGATE (with up to three PREGATE_DETAIL lines when it does not pass), LANES, CI_RECORD_TIMEOUT (when a lane is mapped), one LANE line per lane
(a lane the base maps in .gstack/pregate.json ship_lanes_from is carried from a verified CI run at this exact clean tree:
LANE: <label> carried run=<id>/<attempt> tests_ran=<n>, else CI_CARRY: none (<reason>) and STOP: SHIP_LANE_NOT_CARRIED, or with
--run-uncarried-here it runs here; any other lane that
passed at this tree, command and runtime is reused: reused=<original time>), then NEXT: lines. STOP: names what the agent must
decide or repair; nothing after it ran. Exit codes: 0 ok · 2 usage · 3 STOP`;

const DIST = /(^|\/)(cmd\/[^/]+\/main\.go|bin\/[^/]+|Cargo\.toml|setup\.py|package\.json)$/;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * GST-1204, GST-3260: a full preflight merges the base, so it stops while another /ship run's record on this checkout is open, legacy
 * (a bare marker) or unreadable: that run's readers diff this tree, and no timer ends it (lib/ship-run-record.ts). A stopped, finished
 * or abandoned record of another run is replaced once Steps 1-3 pass; a preflight with no --run stops on a stopped one, which it
 * could not replace. A record that already names this --run stops too: a run id is
 * one /ship run (gstack-evals#406). A --run is still opened on the checkout's lease, before the fetch, for the upgrade guard alone, and
 * one that cannot be is a STOP, never an unprotected run. An open record whose own budget ledger already closed is a finished run, so it
 * is ended first (endClosedRun, GST-4109); one whose ledger is still open keeps blocking.
 */
function shipRunClear(cwd: string, base: string, run: string | undefined, r: Report): boolean {
  const ended = endClosedRun(git(cwd, ['rev-parse', '--show-toplevel']).stdout.trim(), resolveStateRoot(process.env), process.env);
  if (ended) r.add(ended);
  const read = readRunRecord(cwd, undefined, process.env);
  const open = openRun(read);
  if (open && (open.state !== 'stopped' || !run)) {
    r.stop(`/ship run ${open.run} is open on this checkout and past its preflight (${read.file}; ${open.detail}): a full preflight would merge origin/${base} into the tree its review readers diff; rerun Step 5 with --tests-only, or let that /ship finish`);
    return false;
  }
  // Keep run-record writes channel-isolated, but never merge origin/<base> under an active run from the opposite channel.
  const otherChannel = isLabSession(process.env) ? 'stable' : 'lab';
  const otherEnv: NodeJS.ProcessEnv = otherChannel === 'lab'
    ? { ...process.env, GSTACK_LAB_ACTIVE: 'lab' }
    : { ...process.env, GSTACK_LAB_ACTIVE: '' };
  // Stable may auto-close an already-closed lab run; lab sessions keep stable run records strictly read-only.
  if (otherChannel === 'lab') {
    const otherEnded = endClosedRun(git(cwd, ['rev-parse', '--show-toplevel']).stdout.trim(), resolveStateRoot(otherEnv), otherEnv);
    if (otherEnded) r.add(otherEnded);
  }
  const otherRead = readRunRecord(cwd, undefined, otherEnv);
  const otherOpen = openRun(otherRead);
  if (otherOpen && otherOpen.state !== 'stopped') {
    const channelHint = otherChannel === 'lab'
      ? otherOpen.detail.replace(/gstack-ship-run abandon /, 'gstack-ship-run abandon --channel lab ')
      : 'switch back to stable (unset GSTACK_LAB_ACTIVE) to finish or abandon the stable /ship run';
    r.stop(`/ship run ${otherOpen.run} is open on this checkout in the ${otherChannel} channel (${otherRead.file}; ${channelHint}): a full preflight would merge origin/${base} into the tree its review readers diff; rerun Step 5 with --tests-only, or let that /ship finish`);
    return false;
  }
  if (run && read.kind === 'record' && read.record.run === run) {
    const { state, ended_by } = read.record;
    r.stop(`/ship run ${run} already ${state === 'stopped' ? 'stopped' : 'ended'} on this checkout (state ${state}${ended_by ? `, ended_by ${ended_by}` : ''}): a run id names one /ship run, and a full preflight under it would merge origin/${base} into the tree that run reviewed; rerun Step 5 with --tests-only, or start the new /ship with a new --run id (gstack-ship-run status)`);
    return false;
  }
  const touch = run ? bin(cwd, 'gstack-lease', ['touch', '--root', cwd, '--run', run, '--from', String(process.ppid)], 60_000) : undefined;
  if (!touch || touch.status === 0) return true;
  r.stop(`cannot record /ship run ${run} on this checkout's lease (${firstLine(touch.stderr) || `gstack-lease touch exit ${touch.status}`}): unrecorded, a later full preflight could merge origin/${base} under this run's reviews; fix that, then rerun`);
  return false;
}

function integrate(cwd: string, base: string, run: string | undefined, r: Report): boolean {
  const began = new Date().toISOString();
  const branch = git(cwd, ['branch', '--show-current']).stdout.trim();
  r.add(`BRANCH: ${branch || '(detached)'} base=${base}`);
  if (!branch || branch === base) { r.stop(`on the base branch (${branch || 'detached HEAD'}): ship from a feature branch`); return false; }
  if (!shipRunClear(cwd, base, run, r)) return false;
  const status = git(cwd, ['status', '--porcelain']).stdout.split('\n').filter(Boolean);
  r.add(`STATUS: modified=${status.filter(l => !l.startsWith('??')).length} untracked=${status.filter(l => l.startsWith('??')).length} (uncommitted changes ship with this run)`);
  const topRes = git(cwd, ['rev-parse', '--show-toplevel']);
  if (topRes.status !== 0) {
    r.stop(`git rev-parse --show-toplevel failed: ${firstLine(topRes.stderr) || `exit ${topRes.status}`}; fix that, then rerun`);
    return false;
  }
  const top = topRes.stdout.replace(/\r?\n$/, '') || cwd;
  const cacheLs = git(top, ['ls-files', '-z', '--others', '--exclude-standard', '--full-name']);
  if (cacheLs.status !== 0) {
    r.stop(`git ls-files failed while scanning untracked files: ${firstLine(cacheLs.stderr) || `exit ${cacheLs.status}`}; fix that, then rerun`);
    return false;
  }
  const untrackedCache = cacheLs.stdout.split('\0').filter(p => p && isWtreeCachePath(p));
  if (untrackedCache.length) {
    r.add(`UNTRACKED_CACHE: ${short(untrackedCache, 8)}`);
    r.stop(`untracked cache artifacts in the working tree (${short(untrackedCache, 8)}): Step 16 refuses uncommitted files outside release metadata; delete them, or add them to .gitignore or .git/info/exclude, then rerun`);
    return false;
  }
  const fetch = git(cwd, ['fetch', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`], 300_000);
  if (fetch.status !== 0) { r.stop(`git fetch origin ${base} failed: ${firstLine(fetch.stderr)}; restore access first`); return false; }
  const remoteHead = git(cwd, ['ls-remote', '--symref', 'origin', 'HEAD', `refs/heads/${branch}`], 60_000);
  if (remoteHead.status !== 0) { r.stop(`git ls-remote origin HEAD failed: ${firstLine(remoteHead.stderr)}; restore access first`); return false; }
  const head = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(remoteHead.stdout)?.[1] ?? defaultBaseBranch(cwd).branch;
  if (branch === head) { r.stop(`on the base branch (${branch}): ship from a feature branch`); return false; }
  const name = remoteHead.stdout.split('\n').some(l => l.endsWith(`\trefs/heads/${branch}`)) ? null : unplainBranch(top, branch);
  if (name && 'invalid' in name) { r.stop(`${name.invalid}, then rerun`); return false; }
  if (name) r.add(`BRANCH: warning ${name.matches}; rename it before the review if you want to, because the review is recorded under the branch name`);
  const stat = git(cwd, ['diff', forkPoint(cwd, base), '--shortstat']).stdout.trim();
  const lines = [...stat.matchAll(/(\d+) (insertion|deletion)/g)].reduce((n, m) => n + Number(m[1]), 0);
  const commits = git(cwd, ['rev-list', '--count', `origin/${base}..HEAD`]).stdout.trim();
  r.add(`DIFF: ${stat || 'no changes'}; commits=${commits || 0}${lines > 200 ? '; over 200 lines: recommend /plan-eng-review or /autoplan' : ''}`);
  const pr = hostedOrigin(cwd) ? gh(cwd, ['pr', 'list', '--head', branch, '--state', 'open', '--json', 'number', '--jq', '.[0].number // empty']) : null;
  const n = pr?.stdout.trim() ?? '';
  const addBranchHistory = () => {
    try {
      const summary = readBranchRoundSummary(cwd, process.env);
      if (summary && (summary.rounds > 0 || summary.unconsumed_starts.length > 0)) for (const l of branchPreflightLines(summary)) r.add(l);
    } catch (e: unknown) {
      r.add(`PR_REVIEW_ROUTE: first (branch round ledger unreadable: ${(e as Error)?.message ?? String(e)})`);
    }
  };
  if (!pr) { r.add('PR: not checked (origin is a local path, not a hosted remote gh can map; Step 0 uses git-native commands)'); addBranchHistory(); }
  else if (pr.status !== 0) { r.add(`CARRY: not checked (gh pr list failed: ${firstLine(pr.stderr)})`); addBranchHistory(); }
  else if (/^\d+$/.test(n)) {
    if (!prSized(cwd, base, n, r)) return false;
    const carry = bin(cwd, 'gstack-ship-receipt', ['carry', '--pr', n, '--base', base, '--dry-run'], 120_000);
    const line = (carry.stdout.match(/^CARRY: .*$/m) ?? [`CARRY: check failed (${firstLine(carry.stderr)})`])[0];
    r.add(`PR: #${n}`).add(line);
    // R51 per pull request (GST-2673): the rounds earlier heads spent, which Step 9 passes to every plan, and the review this
    // head gets: a product change runs Steps 2-16, whose plan is the merge head's full review; a re-check never carries.
    const hist = bin(cwd, 'gstack-ship-receipt', ['history', '--pr', n, '--base', base, ...(run ? ['--run', run] : [])], 120_000);
    const histLines = hist.stdout.split('\n').filter(l => /^PR_REVIEW_(HISTORY|FLAGS|ROUTE|RUN_USED): /.test(l));
    histLines.forEach(l => r.add(l));
    const flagsLine = histLines.find(l => l.startsWith('PR_REVIEW_FLAGS: '));
    if (flagsLine) {
      const parsedFlags = parsePlanHistoryArgs(flagsLine.slice('PR_REVIEW_FLAGS: '.length).trim().split(/\s+/));
      if (parsedFlags.priorRounds > 0 || parsedFlags.priorFull > 0) {
        const persisted = recordExternalPrHistory(cwd, process.env, { priorRounds: parsedFlags.priorRounds, priorFull: parsedFlags.priorFull });
        if (!persisted.ok) { r.stop(`could not persist PR #${n} review history (${flagsLine.slice('PR_REVIEW_FLAGS: '.length).trim()}) into branch round ledger: ${persisted.error}`); return false; }
      }
    }
    const reused = histLines.find(l => l.startsWith('PR_REVIEW_RUN_USED: '));
    if (reused) { r.stop(`${reused.slice('PR_REVIEW_RUN_USED: '.length)} in PR #${n}'s body: a run id names one /ship run, so each head's rounds count once; start this /ship with a new --run id (gstack-evals#406)`); return false; }
    if (hist.status !== 0 || !histLines.some(l => l.startsWith('PR_REVIEW_FLAGS: '))) {
      const localSummary = (() => { try { return readBranchRoundSummary(cwd, process.env); } catch { return null; } })();
      if (localSummary && (localSummary.rounds > 0 || localSummary.unconsumed_starts.length > 0)) {
        for (const l of branchPreflightLines(localSummary)) r.add(l);
      } else {
        r.add('PR_REVIEW_FLAGS: --prior-rounds 0').add(`PR_REVIEW_ROUTE: first (history unavailable: ${firstLine(hist.stderr) || `gstack-ship-receipt history exit ${hist.status}`}; the plan counts this run's rounds only)`);
      }
    }
    if (line.startsWith('CARRY: would carry')) {
      r.next(`carry route (Step 1.4): fix what the base merge broke (CHANGELOG, size caps), commit, gstack-ship-release push --branch ${branch} --early, gstack-ci-carry wait --base ${base} (CI_CARRY: none is not a stop), gstack-pregate --allow-repo-commands, then gstack-ship-receipt carry --pr ${n} --base ${base} --pregate .gstack/tmp/pregate.json`);
      return false;
    }
    if (line === 'CARRY: refused (RECEIPT_CARRY_SCOPED_REVIEW)') {
      r.next(`carry route (Step 1.4): the base edited context next to reviewed hunks: fix what the base merge broke (CHANGELOG, size caps), commit and push; then gstack-ship-receipt carry --pr ${n} --base ${base} writes the packet for that head; one scoped reader (not a review round) reads it; gstack-pregate --allow-repo-commands, then carry again with --scoped-review <record.json> --pregate .gstack/tmp/pregate.json; a blocking finding runs Steps 2-16`);
      return false;
    }
  } else { r.add('PR: none open'); addBranchHistory(); }
  const apple = git(cwd, ['ls-files', '--', '*.xcodeproj/*', '*.xcworkspace/*', 'Package.swift']).stdout.split('\n').filter(Boolean).map(p => p.replace(/(\.xcodeproj|\.xcworkspace)\/.*$/, '$1'));
  if (apple.length) r.add(`APPLE: ${short([...new Set(apple)], 3)}`).next('Step 0.9: for an App Store/TestFlight ask, confirm the app target and follow apple-release.md; otherwise ignore');
  const scope = bin(cwd, 'gstack-diff-scope', [`origin/${base}`], 60_000).stdout;
  const scopeError = /^SCOPE_ERROR=(?!unmatched)(\S+)/m.exec(scope)?.[1];
  if (scopeError) r.add(`SCOPE: unknown (gstack-diff-scope origin/${base}: SCOPE_ERROR=${scopeError})`);
  else r.add(`SCOPE: frontend=${/SCOPE_FRONTEND=true/.test(scope)}${/SCOPE_FRONTEND=true/.test(scope) ? ' (Step 9 runs the static design lite check only, no preview declared; mention /design-review when no design review exists)' : ''}`);
  if (!merge(cwd, base, r)) return false;
  if (!run) return true;
  const owner = thisRunOwner();
  const opened = changeRunRecord(cwd, 'preflight', run, { ...(/^[1-9]\d*$/.test(n) ? { pr: Number(n) } : {}), ...(owner ? { owner } : {}) });
  if (opened.ok) { bindPreflightLedger(git(cwd, ['rev-parse', '--show-toplevel']).stdout.trim(), process.env, run, began, owner); return true; }
  r.stop(`cannot record /ship run ${run} on this checkout (${opened.why}): the base is merged, but a later full preflight could merge again under this run's reviews; check gstack-ship-run status, then rerun`);
  return false;
}

/** The diff against origin/<base> must be about the PR's size: far more files (a stale or wrong base, HARN-15's 17,000-file review of main's history) or fewer (a fork's origin ahead of the PR's base, which would leave commits out of the gate scan) stops before any reader runs. Checked only when HEAD is the PR's pushed head. */
function prSized(cwd: string, base: string, n: string, r: Report): boolean {
  const view = gh(cwd, ['pr', 'view', n, '--json', 'changedFiles,headRefOid,baseRefName', '--jq', '"\\(.changedFiles) \\(.headRefOid) \\(.baseRefName)"']);
  const [pr, prHead, prBase] = view.status === 0 ? view.stdout.trim().split(' ') : [];
  if (!pr || !/^[1-9]\d*$/.test(pr) || prHead !== git(cwd, ['rev-parse', 'HEAD']).stdout.trim()) return true;
  const local = git(cwd, ['diff', '--name-only', forkPoint(cwd, base), 'HEAD']).stdout.split('\n').filter(Boolean).length;
  if (local >= Number(pr) && local <= 2 * Number(pr) + 50) return true;
  const word = /^[A-Za-z0-9._\/-]+$/.test(prBase ?? '') ? prBase! : `'${(prBase ?? '').replace(/'/g, "'\\''")}'`;
  r.stop(`the diff against origin/${base} lists ${local} files but PR #${n} changes ${pr} (its base is ${word}): ${prBase === base
    ? `origin is not the PR's base repository (a fork) or its ${base} has moved; fetch the PR's base repository's ${base} into origin/${base}, then rerun`
    : `origin/${base} is not the PR's base; rerun with --base ${word} after git fetch origin +refs/heads/${word}:refs/remotes/origin/${word}`}`);
  return false;
}

const forkPoint = (cwd: string, base: string) => git(cwd, ['merge-base', `origin/${base}`, 'HEAD']).stdout.trim() || `origin/${base}`;

function merge(cwd: string, base: string, r: Report): boolean {
  const policy = shipPolicy(cwd, base);
  const stampAtMerge = policy?.queue_mode === 'stamp-at-merge';
  const pending = stampAtMerge ? undefined : ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'].find(ref => {
    const p = git(cwd, ['rev-parse', '--git-path', ref]);
    return p.status === 0 && !!p.stdout.trim() && fs.existsSync(path.resolve(cwd, p.stdout.trim()));
  });
  const unmerged = stampAtMerge ? [] : git(cwd, ['diff', '--name-only', '--diff-filter=U']).stdout.split('\n').filter(Boolean);
  if (pending) {
    r.stop(`an unfinished ${pending.replace(/_HEAD$/, '').toLowerCase().replace('_', '-')} is in progress (${pending}${unmerged.length ? `, conflicts in ${short(unmerged, 8)}` : ''}): resolve and commit it, or abort it, then rerun (Step 3)`);
    return false;
  }
  if (unmerged.length) {
    r.stop(`unresolved conflicts in ${short(unmerged, 8)} with no merge, cherry-pick or revert in progress: resolve them (git add) or restore the files, then rerun (Step 3)`);
    return false;
  }
  if (stampAtMerge) r.add('MERGE: skipped (queue_mode stamp-at-merge: the slot stamp merges the base; docs/ship-policy.md#ship-before-ready)');
  else if (git(cwd, ['merge-base', '--is-ancestor', `origin/${base}`, 'HEAD']).status === 0) r.add('MERGE: up to date');
  else {
    const before = git(cwd, ['rev-parse', 'HEAD']).stdout.trim();
    const m = git(cwd, ['merge', `origin/${base}`, '--no-edit'], 300_000);
    if (m.status !== 0) {
      const conflicts = git(cwd, ['diff', '--name-only', '--diff-filter=U']).stdout.split('\n').filter(Boolean);
      r.stop(conflicts.length
        ? `merge conflicts in ${short(conflicts, 8)}: resolve simple ones (VERSION, schema.rb, CHANGELOG ordering) yourself; for complex or ambiguous ones ask (Step 3), then commit the merge and rerun`
        : `git merge origin/${base} failed: ${firstLine(m.stderr || m.stdout)}`);
      return false;
    }
    const after = git(cwd, ['rev-parse', 'HEAD']).stdout.trim();
    r.add(after === before ? 'MERGE: up to date' : `MERGE: merged origin/${base} at ${after.slice(0, 12)}`);
  }
  const added = git(cwd, ['diff', forkPoint(cwd, base), '--diff-filter=A', '--name-only']).stdout.split('\n');
  const untracked = git(cwd, ['ls-files', '--others', '--exclude-standard']).stdout.split('\n');
  const candidates = [...new Set([...added, ...untracked].filter(p => p && DIST.test(p)))];
  if (!candidates.length) r.add('DISTRIBUTION: no new artifact paths');
  else {
    const wf = fs.existsSync(path.join(cwd, '.github/workflows')) ? fs.readdirSync(path.join(cwd, '.github/workflows')).filter(f => /release|publish|dist/i.test(f)) : [];
    const gitlab = fs.existsSync(path.join(cwd, '.gitlab-ci.yml')) && /release|publish|deploy/.test(fs.readFileSync(path.join(cwd, '.gitlab-ci.yml'), 'utf8'));
    r.add(`DISTRIBUTION: candidates=${short(candidates, 5)} release_workflow=${[...wf, ...(gitlab ? ['GITLAB_CI_RELEASE'] : [])].join(',') || 'none'}`)
      .next('Step 2: read each candidate (and manifests for new binaries or exports); a new distributable without a pipeline needs Step 2\'s question');
  }
  r.add(`POLICY: ${['bump', 'queue_mode', 'review_scope', 'history'].map(k => `${k}=${policy?.[k] ?? '?'}`).join(' ')} (binds Steps 12-16 and history)`);
  const topRes = git(cwd, ['rev-parse', '--show-toplevel']);
  if (topRes.status !== 0) {
    r.stop(`git rev-parse --show-toplevel failed: ${firstLine(topRes.stderr) || `exit ${topRes.status}`}; fix that, then rerun`);
    return false;
  }
  const top = topRes.stdout.replace(/\r?\n$/, '') || cwd;
  const release = releasePaths(policy, top, 'HEAD', base);
  const untrackedLs = git(top, ['ls-files', '-z', '--others', '--exclude-standard', '--full-name']);
  if (untrackedLs.status !== 0) {
    r.stop(`git ls-files failed while listing untracked files: ${firstLine(untrackedLs.stderr) || `exit ${untrackedLs.status}`}; fix that, then rerun`);
    return false;
  }
  const nonReleaseUntracked = untrackedLs.stdout.split('\0').filter(p => p && !isWtreeCachePath(p) && !release.includes(p));
  if (nonReleaseUntracked.length) {
    r.add(`UNTRACKED: ${short(nonReleaseUntracked, 8)} (non-ignored untracked file(s) outside release metadata: Step 9 binds them into the reviewed tree and Step 16 refuses uncommitted files; commit intended files in Step 15, or remove / add unintended ones to .gitignore or .git/info/exclude before Step 9)`);
  }
  const planDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-preflight-plan-'));
  let runtime = 'unknown';
  try {
    const jsonFile = path.join(planDir, 'plan.json');
    const plan = bin(cwd, 'gstack-review-plan', ['--base', base, '--json', '--json-out', jsonFile], reviewPlanTimeoutMs());
    if (plan.status === 0) {
      const raw = fs.existsSync(jsonFile) ? fs.readFileSync(jsonFile, 'utf8') : plan.stdout;
      const j = JSON.parse(raw);
      if (typeof j.runtime_lines === 'number' && Number.isFinite(j.runtime_lines)) {
        runtime = String(j.runtime_lines);
      } else {
        const c = classifyDiff({ paths: j.paths, perPath: j.per_path, stampOnly: j.stamp_only, registry: j.registry, consumed: j.consumed, drawings: j.drawings, executables: j.executables, root: cwd, gateTagged: 0 });
        runtime = String(c.runtimeLines ?? 'unknown');
      }
    }
  } catch { /* unknown */ } finally {
    fs.rmSync(planDir, { recursive: true, force: true });
  }
  r.add(`RUNTIME_LINES: ${runtime} (gstack-ship-budget check --runtime-lines at the Step 9 and 12 boundaries)`);
  return true;
}

/**
 * GST-3360: Step 5's pregate and lanes run the repository's own tools, which a fresh worktree lacks until its packages are
 * installed (tsc exits 127, bun test cannot resolve imports). The install command for the checkout's lockfile, or null when
 * package.json declares no packages, node_modules exists, or Yarn Plug'n'Play's .pnp.cjs / .pnp.loader.mjs (Yarn Classic: .pnp.js)
 * marks an install that never creates node_modules. Preflight names the command and never runs it.
 */
function depsInstall(root: string): string | null {
  let pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  try { pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')); } catch { return null; }
  const has = (f: string) => fs.existsSync(path.join(root, f));
  if (!Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).length || has('node_modules') || has('.pnp.cjs') || has('.pnp.loader.mjs') || has('.pnp.js')) return null;
  return has('bun.lock') || has('bun.lockb') ? 'bun install --frozen-lockfile' : has('pnpm-lock.yaml') ? 'pnpm install --frozen-lockfile' : has('yarn.lock') ? 'yarn install --frozen-lockfile' : has('npm-shrinkwrap.json') ? npmCi(root, 'npm-shrinkwrap.json') : has('package-lock.json') ? npmCi(root, 'package-lock.json') : 'bun install';
}

/** npm ci, with a note naming npm's allow-git setting when the lockfile resolves a package from git, which npm 12 refuses by default (#4815). */
function npmCi(root: string, lock: string): string {
  let text = '';
  try { text = fs.readFileSync(path.join(root, lock), 'utf8'); } catch { /* plain npm ci */ }
  if (!/"(?:resolved|version)"\s*:\s*"(?:git\+|git:\/\/|github:)/.test(text)) return 'npm ci';
  return `npm ci (${lock} resolves a package from git, which npm 12 and later install only when npm's allow-git setting permits it: add --allow-git=all if you trust that source)`;
}

/**
 * Format a `gstack-pregate:` stderr line for `PREGATE_DETAIL:` without cutting mid-word
 * or truncating the actionable `fix:` hint.
 */
export function formatPregateDetail(line: string, maxLen = 300): string {
  if (line.length <= maxLen) return line;
  const cutWordEnd = (s: string, limit: number): string => {
    if (s.length <= limit) return s;
    const minKeep = Math.floor(limit * 0.5);
    const slice = s.slice(0, limit + 1);
    const space = slice.lastIndexOf(' ');
    if (space >= minKeep) return s.slice(0, space).replace(/[\s,;-]+$/, '');
    const sep = Math.max(slice.lastIndexOf('/'), slice.lastIndexOf(';'), slice.lastIndexOf(','));
    if (sep >= minKeep) return s.slice(0, sep + 1);
    return s.slice(0, limit);
  };
  const cutWordStart = (s: string, limit: number): string => {
    if (s.length <= limit) return s;
    const tail = s.slice(-limit);
    const space = tail.indexOf(' ');
    if (space > 0 && space <= Math.floor(limit * 0.5)) return tail.slice(space + 1);
    return tail;
  };
  let fixIdx = line.lastIndexOf('; fix: ');
  if (fixIdx < 0) {
    for (const m of line.matchAll(/(?:^|\s)fix:\s/g)) fixIdx = m.index!;
  }
  if (fixIdx > 0) {
    const detail = line.slice(0, fixIdx);
    const fixTail = line.slice(fixIdx);
    const budget = Math.max(220, maxLen - fixTail.length - 2);
    if (detail.length <= budget) return line;
    return `${cutWordEnd(detail, budget)} …${fixTail}`;
  }
  const headBudget = Math.max(40, Math.floor((maxLen - 3) * 0.72));
  const tailBudget = Math.max(20, maxLen - 3 - headBudget);
  return `${cutWordEnd(line, headBudget)} … ${cutWordStart(line, tailBudget)}`;
}

async function tests(cwd: string, base: string, list: { label: string; command: string }[], policyFrom: string, timeout: string | undefined, stepTimeout: string | undefined, step: StepBudget, run: { concurrency: number; line: string; hold: boolean; testsOnly: boolean }, r: Report): Promise<void> {
  const root = git(cwd, ['rev-parse', '--show-toplevel']).stdout.trim() || cwd;
  const install = depsInstall(root);
  if (install) {
    r.stop(`DEPS_MISSING: ${root}/package.json declares packages but there is no node_modules (a fresh worktree), so Step 5's pregate and lanes cannot run: cd '${root.replace(/'/g, `'\\''`)}' && ${install}, then ${run.testsOnly ? 'rerun this command' : `rerun with --tests-only --base ${base} and the same --lane flags`}`);
    return;
  }
  const pgArgs = ['--allow-repo-commands', '--base', base, '--policy-from', policyFrom, ...pregateStepTimeoutArgs(cwd, base, step, stepTimeout, timeout)];
  const pg = await binAsync(cwd, 'gstack-pregate', pgArgs, step.seconds * 1000, { parentGuard: true, maxBytes: 64 * 1024 * 1024 });
  if (pg.timedOut) {
    r.add(pregateTimeLimit("Step 5's whole pregate", step, pg, base, 'rerun --tests-only').line);
    r.stop(`the tests are longer than this step's ${step.seconds} s budget on this machine: push, let CI's full run at this tree carry them (gstack-ci-carry wait --base ${base}, then rerun --tests-only; gbrain docs/ci-event-parity.md#ship-lanes), or rerun --tests-only with --step-timeout <s> above ${step.seconds}`);
    return;
  }
  const refusal = pg.status === 3 ? /\((PREGATE_[A-Z_]+|POLICY_[A-Z_]+)[;)]/.exec(pg.stderr)?.[1] : undefined;
  const verdict = refusal ? `refused (${refusal})` : /^PREGATE: (.+?) tree=/m.exec(pg.stdout + pg.stderr)?.[1] ?? `unreadable (exit ${pg.status})`;
  r.add(`PREGATE: ${verdict}`);
  if (/^(fail|incomplete|unreadable|refused)/.test(verdict)) {
    for (const line of pg.stderr.split('\n').filter(l => l.startsWith('gstack-pregate: ')).slice(0, 3)) r.add(`PREGATE_DETAIL: ${formatPregateDetail(line)}`);
    r.stop(`pregate ${verdict}: fix what PREGATE_DETAIL names (gstack-pregate --allow-repo-commands${policyFrom === 'head' ? ' --policy-from head' : ''}), then rerun --tests-only`);
    return;
  }
  if (/uncleared/.test(verdict)) r.next('pregate requires-remote: gstack-pregate clear, or --remote --spend-cap <usd> under a user cap, before Step 18');
  r.add(run.line);
  const recordCi = mappedLanes(cwd, base, list).size ? recordCiTimeout(shipPolicy(cwd, base), base) : undefined;
  if (recordCi) r.add(recordCi.line);
  const ran = await runLanes(cwd, list, run.concurrency, { base, hold: run.hold, recordCiTimeoutS: recordCi?.seconds, timeoutMs: Math.max(3_600_000, step.seconds * 1000) });
  const results = ran.map(laneLine);
  for (const [i, l] of results.entries()) { for (const none of carryNoneLines(ran[i]!)) r.add(none); r.add(l.line); }
  const refused = ran.filter(l => l.held && l.carryNone);
  if (refused.length) {
    const names = refused.map(l => l.label).join(', ');
    const lane = `lane${refused.length > 1 ? 's' : ''} ${names}`;
    const loaded = loadConfigFromBase(cwd, base);
    const mapped = mappedLanes(cwd, base, list);
    const profiles = isConfigUnavailable(loaded) ? [] : [...new Set(refused.flatMap(l => mapped.get(l.label)?.profiles ?? []))].map(p => loaded.config.run_profiles?.[p]).filter((p): p is NonNullable<typeof p> => !!p);
    const dispatch = profiles.map(p => canDispatch(cwd, `origin/${base}`, p));
    const workflows = [...new Set(profiles.filter((_, i) => dispatch[i]).map(p => p.workflow))];
    const pushOnly = [...new Set(profiles.filter((_, i) => !dispatch[i]).map(p => p.workflow))].filter(w => !workflows.includes(w));
    const branch = git(cwd, ['branch', '--show-current']).stdout.trim() || '<branch>';
    const rerun = run.testsOnly ? 'rerun this command' : `rerun with --tests-only --base ${base} and the same --lane flags`;
    r.stop(`SHIP_LANE_NOT_CARRIED: ${lane} did not carry from a verified CI run at this tree, and preflight never starts a mapped lane on its own: nothing ran here (docs/troubleshooting.md#ship-lane-not-carried)`);
    if (workflows.length || !pushOnly.length) r.next(`commit and push this tree, then ${workflows.length ? workflows.map(w => `gh workflow run ${w} --ref ${branch}`).join(' and ') : 'run its CI workflow on the branch'} and gstack-ci-carry wait --base ${base}; once it prints CI_WAIT: green, ${rerun}`);
    if (pushOnly.length) r.next(`${pushOnly.join(' and ')} cannot be dispatched for this run profile: merge origin/${base} into ${branch} and push it, or ask the pull request's author to; then gstack-ci-carry wait --base ${base}; once it prints CI_WAIT: green, ${rerun}`);
    r.next(`or ${rerun}${run.testsOnly ? ' with' : ', adding'} --run-uncarried-here to run ${lane} on this machine`);
    return;
  }
  const bad = results.filter(l => !l.ok);
  if (bad.length) { r.stop(`${bad.length} lane(s) failed or ran zero tests: Step 5 triage (read each log; a free-suite shard failure reruns its file list per measure.md); in-branch failures stop the ship`); return; }
  r.next('Step 6: select eval suites for prompt-related changes with the project\'s selector, then Step 7');
}

/**
 * --simulate (GST-1190): HEAD's ship_lanes_from and run_profiles, findCarry against this tree, nothing else. It never calls
 * gstack-evidence or gstack-pregate, so it writes no row and clears no obligation: a PR controls both its own map and the
 * CI that would satisfy it, so head policy never carries. The branch's inventory commands run only with `allow`
 * (--allow-repo-commands), as gstack-ci-carry find --simulate requires.
 */
function simulate(cwd: string, base: string, list: { label: string; command: string }[], allow: boolean): { text: string; exit: number } {
  const lines: string[] = [];
  const say = (s: string) => lines.push(`SIMULATION: ${s}`);
  const done = (exit: number) => ({ text: lines.join('\n') + '\n', exit });
  const loaded = loadConfigFromHead(cwd);
  say(`policy ${isConfigUnavailable(loaded) ? 'unavailable' : loaded.label}; a dry run: only the branch's inventory commands run, and only with --allow-repo-commands; no evidence or ledger row is written, nothing clears (a carry reads origin/${base}'s map only)`);
  if (isConfigUnavailable(loaded) || loaded.errors.length) { say(`refused: ${isConfigUnavailable(loaded) ? loaded.detail : loaded.errors.map(e => `${e.path}: ${e.message}`).join('; ')}`); return done(1); }
  const check = buildRunCheck(cwd, null, allow, base, 'head');
  if ('error' in check) { say(`refused: ${check.error}`); return done(1); }
  const head = git(cwd, ['rev-parse', 'HEAD']).stdout.trim();
  const tree = git(cwd, ['rev-parse', 'HEAD^{tree}']).stdout.trim();
  const wtree = () => { const fp = wtreeFingerprint({ cwd }); return 'tree' in fp ? fp.tree : null; };
  let mapped = 0;
  let carried = 0;
  for (const l of list) {
    const m = laneMapping(loaded.config.ship_lanes_from, l.command);
    if (!m) { say(`LANE: ${l.label} not mapped by the branch's ship_lanes_from; /ship would run it`); continue; }
    mapped++;
    if (m.inventory && !allow) { say(`CI_CARRY: none label=${l.label} (inventory_not_allowed: the branch's inventory command is a pin-file command; pass --allow-repo-commands)`); continue; }
    const v = findCarry(check, { profiles: m.profiles, head, tree, wtree, ...mappingCoverage(m, cwd) });
    if (!v.ok) { say(`CI_CARRY: none label=${l.label} (${v.reason}: ${v.detail})`); continue; }
    carried++;
    say(`LANE: ${l.label} would carry run=${v.runs.map(e => `${e.run_id}/${e.run_attempt}`).join(',')} tests_ran=${v.tests}${v.unit ? ` unit=${v.unit}` : ''}${v.runs.some(e => e.tree_source === 'job-log') ? ' tree_source=job-log' : ''}${v.remainder ? ` and would run ${v.remainder.length} skipped file(s) here with per_file` : ''}`);
  }
  say(`${carried} of ${mapped} mapped lane(s) would carry once origin/${base} holds this map`);
  return done(mapped > 0 && carried === mapped ? 0 : 1);
}

export async function preflight(argv: readonly string[], cwd: string): Promise<{ text: string; exit: number }> {
  const { flag, has } = flagReader(argv);
  const base = flag('--base');
  const list = lanes(argv);
  if (has('--help') || has('-h')) return { text: PREFLIGHT_HELP + '\n', exit: 0 };
  if (has('--audit')) {
    const out = flag('--out');
    if (!base || !out) return { text: 'gstack-ship-preflight: --audit needs --base <base> --out <dir>\n', exit: 2 };
    const r = audit(cwd, base, out);
    return { text: r.render(), exit: r.exit };
  }
  const policyFrom = flag('--policy-from') ?? 'base';
  if (!['base', 'head'].includes(policyFrom)) return { text: 'gstack-ship-preflight: --policy-from needs base|head\n', exit: 2 };
  const timeout = flag('--timeout');
  if (has('--timeout') && !(timeout && /^[1-9]\d*$/.test(timeout) && Number(timeout) <= 3600)) return { text: 'gstack-ship-preflight: --timeout needs whole seconds from 1 to 3600\n', exit: 2 };
  const stepTimeout = flag('--step-timeout');
  if (has('--step-timeout') && !stepTimeoutValid(stepTimeout)) return { text: `gstack-ship-preflight: ${STEP_TIMEOUT_USAGE}\n`, exit: 2 };
  if (!base || typeof list === 'string') return { text: `gstack-ship-preflight: ${typeof list === 'string' ? list : '--base <base> is required'}\n`, exit: 2 };
  const run = flag('--run');
  if (has('--run') && !(run && RUN_ID.test(run))) return { text: 'gstack-ship-preflight: --run needs a run id: letters, digits, dot, underscore or dash, at most 128\n', exit: 2 };
  if (has('--tests-only') && !list.length) return { text: 'gstack-ship-preflight: --tests-only needs at least one --lane <label>=<command>\n', exit: 2 };
  if (has('--simulate')) return has('--tests-only') && policyFrom === 'head' && list.length ? simulate(cwd, base, list, has('--allow-repo-commands')) : { text: 'gstack-ship-preflight: --simulate needs --tests-only --policy-from head and at least one --lane <label>=<command>\n', exit: 2 };
  const mode = flag('--lanes');
  const concurrency = has('--lanes') && mode === undefined ? '--lanes needs serial or parallel' : laneConcurrency(mode);
  if (typeof concurrency === 'string') return { text: `gstack-ship-preflight: ${concurrency}\n`, exit: 2 };
  const r = new Report();
  if (has('--tests-only') || integrate(cwd, base, run, r)) {
    if (list.length) await tests(cwd, base, list, policyFrom, timeout, stepTimeout, stepBudget(cwd, base, stepTimeout), { concurrency, line: `LANES: ${concurrency === 1 ? 'serial' : 'parallel'} (${mode ? '--lanes' : `${os.availableParallelism()} cores`})`, hold: !has('--run-uncarried-here'), testsOnly: has('--tests-only') }, r);
    else if (r.exit === 0) r.next('Step 4: confirm the test framework, then rerun with --tests-only --lane <label>=<command> per suite (Step 5)');
  }
  return { text: r.render(), exit: r.exit };
}
