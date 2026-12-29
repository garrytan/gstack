#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
/**
 * gstack-redact-prepush — git pre-push hook that scans the diff being pushed for
 * HIGH-severity credentials and blocks the push on a hit. It reads the net diff
 * and the lines every commit being pushed adds, so a key one commit adds and a
 * later one deletes is found too.
 *
 * THIS IS A GUARDRAIL, NOT ENFORCEMENT. `git push --no-verify` bypasses it, as
 * does `GSTACK_REDACT_PREPUSH=skip`. It catches accidental credential pushes,
 * the most common real-world leak. It does NOT scan commits the remote
 * already has, LFS-stored or submodule content, or non-added lines. Files
 * git calls binary (a NUL byte, UTF-16, a `-diff` attribute) are diffed with
 * --text, scanned once per reading scannableReadings gives and held to
 * credential findings (GST-2195, GST-2261). Deleted files are left out of the
 * diff (--irreversible-delete): a delete cannot add a secret, and a deleted
 * binary's old bytes would fill the diff buffer.
 *
 * Git pre-push interface: refs are read from STDIN, one per line:
 *   <local ref> <local sha> <remote ref> <remote sha>
 * We scan the ADDED lines of <remote sha>..<local sha> per ref (what's being
 * pushed). Special cases:
 *   - remote sha all-zeroes  → new branch: diff against merge-base with the
 *     remote's default branch (fallback: scan all commits unique to local ref).
 *   - remote sha not in this repo → the remote moved since the last fetch:
 *     diff against merge-base with that branch's tracking ref, else as a new
 *     branch (#4790). Never the whole tree while a fetched ref anchors it.
 *   - local sha all-zeroes   → branch delete: nothing to scan, skip.
 *   - force-push             → remote..local still gives the net new content.
 *
 * Behavior:
 *   - HIGH finding in added lines → print + exit 1 (block), for public AND private.
 *   - HIGH finding in the lines any commit being pushed adds → the same, naming
 *     the commit, the file line and how to take it out; its MEDIUM credentials
 *     warn, its other findings are left to the net diff (see historyParts).
 *   - MEDIUM → warn (non-blocking), one line per finding naming its rule,
 *     file line and fix, never the matched value. LOW/WARN → silent.
 *   - `pii.email` skips the pusher's own address, `gstack.redact.allowEmail`
 *     entries, and addresses already in the destination's commit metadata
 *     (see emailScanOptions).
 *   - `.gstack-redact-allowlist`, read from each pushed commit (never the
 *     working tree), lists exact matched spans reviewed as benign, one per
 *     line, `#` comments. Only a finding whose matched text equals an entry is
 *     suppressed; every push that carries entries lists what they suppressed.
 *   - The messages of the commits being pushed are scanned too
 *     (lib/commit-message-scan.ts): a credential, HIGH or MEDIUM, blocks;
 *     other private data warns, and so does a named value without a digit
 *     unless it is assigned (`DB_PASSWORD=<letters>`) or stands alone after a
 *     password's or secret's name. The allowlist does not apply: reword instead.
 *   - GSTACK_REDACT_PREPUSH=skip → log + exit 0 (escape valve).
 *   - A repo with a `sealed` key in .gstack/pregate.json (base branch ∪ pushed
 *     commit): lib/sealed-guard.ts checks every commit the push publishes for
 *     sealed or eval output; a public (or unknown) destination refuses
 *     (SEALED_OUTPUT_REFUSED), a private one warns. The destination itself says
 *     which commits it has, and GitHub whether it is private.
 *
 * Installed/uninstalled via `gstack-redact install-prepush-hook` (see the
 * gstack-redact CLI), which chains any pre-existing hook.
 */
import { spawnSync } from "../lib/spawn-sync";
import * as fs from "fs";
import * as path from "path";
import { normalizeWithMap, scan, type Finding, type ScanOptions } from "../lib/redact-engine";
import { mkdirpSync } from "../lib/fs-utils";
import { commitAdditions, commitsBeyond, takeOutOfCommits, type CommitAddition } from "../lib/commit-additions";
import { splitKeys } from "../lib/split-keys";
import { diffHeaderPath, displayPath, gitMangledPath, scannableReadings } from "../lib/pregate/checks/secrets";
import { unpublishedCommits } from "../lib/published-commits";
import { resolveStateRoot } from "../lib/state-root";
import { describeMessages, destinationRefs, pushUrls, scanPushedMessages, type DestinationRefs } from "../lib/commit-message-scan";
import { evaluateSealed, publishedCommits, renderSealed, sealedErrorReport, type SealedReport } from "../lib/sealed-guard";

const ZERO = /^0+$/;
let emptyTree: string | undefined;
function emptyTreeOid(): string {
  if (emptyTree) return emptyTree;
  const oid = gitStrict(["hash-object", "-w", "-t", "tree", "--stdin"]).trim();
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) throw new Error("git could not resolve the empty tree");
  emptyTree = oid;
  return oid;
}

/**
 * Permissive git for legitimately-fallible PROBES (symbolic-ref, rev-parse,
 * merge-base) where a non-zero exit is normal control flow. The DIFF call
 * must NOT use this — see gitStrict (#1946 fail-closed).
 */
function git(args: string[]): string {
  const r = spawnSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? (r.stdout ?? "") : "";
}

/**
 * Fail-closed git for the diff that decides whether the push is scanned
 * (#1946). status !== 0 covers repo errors; status === null covers a killed
 * process AND maxBuffer overflow — the oversized-diff case is exactly where
 * a large secret-bearing blob is most likely, so "couldn't read the diff"
 * must block, not silently allow. Bun can report an overflow as status 0 with
 * a cut-off diff; lib/spawn-sync.ts turns that into null (GST-3086).
 */
function gitStrict(args: string[]): string {
  const r = spawnSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  // status !== 0 covers BOTH a non-zero exit AND null (process killed by a
  // signal or maxBuffer overflow — null !== 0 is true).
  if (r.status !== 0) {
    if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ENOBUFS") {
      throw new Error(`git ${args[0]} failed (status=killed/overflow): it printed more than 64 MiB, more than the guard reads in one pass (ENOBUFS, SPAWN_OUTPUT_INCOMPLETE)`);
    }
    throw new Error(
      `git ${args[0]} failed (status=${r.status ?? "killed/overflow"}${r.error ? `, ${r.error.message}` : ""}): ${(r.stderr ?? "").slice(0, 300)}`,
    );
  }
  return r.stdout ?? "";
}

/** True when the object exists in the local odb (cat-file -e signals via exit code). */
function objectExists(sha: string): boolean {
  const r = spawnSync("git", ["cat-file", "-e", sha], { encoding: "utf8" });
  return r.status === 0;
}

/**
 * The remote-tracking exclusion used when narrowing to "commits new to the
 * remote" (#2592 catch-up merges, #2573 rebased force-pushes).
 *
 * Narrowed to the PUSH TARGET's namespace (S1): a bare `--remotes` excludes
 * commits reachable from ANY remote-tracking ref, so a secret that had only
 * ever been fetched from (or pushed to) a private/local-path remote was never
 * scanned when later pushed to a PUBLIC remote — "already left this machine"
 * is not "already reached THIS remote". Git hands pre-push the push remote's
 * name as $1 (and its URL as $2); the installed hook wrapper forwards "$@".
 * A URL push has no tracking namespace, even if origin happens to contain
 * the same commits. Direct invocations without Git's argv keep the historical
 * all-remotes behavior for compatibility.
 */
type PushTarget = { kind: "remote"; name: string } | { kind: "url" } | { kind: "unknown" };
let cachedPushTarget: PushTarget | undefined;
function pushTarget(): PushTarget {
  if (cachedPushTarget) return cachedPushTarget;
  const name = process.argv[2];
  const url = process.argv[3];
  if (!name && !url) return cachedPushTarget = { kind: "unknown" };
  if (!name || !url) return cachedPushTarget = { kind: "url" };
  const remotes = git(["remote"]).split("\n");
  if (!remotes.includes(name)) return cachedPushTarget = { kind: "url" };
  const pushUrls = git(["remote", "get-url", "--push", "--all", name]).trim().split("\n");
  const fetchUrls = git(["remote", "get-url", "--all", name]).trim().split("\n");
  return cachedPushTarget = pushUrls.includes(url) && fetchUrls[0] === url
    ? { kind: "remote", name }
    : { kind: "url" };
}

function remotesExclusionArgs(): string[] {
  const target = pushTarget();
  if (target.kind === "remote") return [`--remotes=${target.name}/*`];
  return target.kind === "unknown" ? ["--remotes"] : [];
}

function defaultRemoteBranch(): string | null {
  const target = pushTarget();
  if (target.kind === "url") return null;
  const remote = target.kind === "remote" ? target.name : "origin";
  const sym = git(["symbolic-ref", `refs/remotes/${remote}/HEAD`]).trim();
  if (sym.startsWith(`refs/remotes/${remote}/`) && git(["rev-parse", "--verify", `${sym}^{commit}`]).trim()) return sym;
  for (const b of [`${remote}/main`, `${remote}/master`]) {
    const qualified = `refs/remotes/${b}`;
    if (git(["rev-parse", "--verify", `${qualified}^{commit}`]).trim()) return qualified;
  }
  return null;
}

/**
 * Base commit for a new remote ref, ordered from most precise to most
 * conservative. Returns null when nothing can anchor the range.
 */
function unknownRemoteTipBase(localSha: string): string | null {
  // 1. The common case: a merge-base with the remote's default branch.
  const defaultBranch = defaultRemoteBranch();
  const base = defaultBranch ? git(["merge-base", localSha, defaultBranch]).trim() : "";
  if (base) return base;

  // 2. No merge-base. The target's default branch may be unavailable
  //    (named trunk/develop, remote/HEAD unset), or history may be disjoint.
  //    Anything reachable from localSha but from NO remote-tracking
  //    branch is what this push actually adds; the parent of its oldest commit
  //    is the real base.
  //
  //    Without this we drop straight to EMPTY_TREE and re-scan content that is
  //    already on the remote. That is not merely wasteful, it is wrong in two
  //    ways: a secret pushed long ago gets re-reported as if THIS push
  //    introduced it (telling the operator to rotate a key over someone else's
  //    old commit), and on any real repository the input overshoots the
  //    engine's byte cap, so `engine.input_too_large` blocks having scanned
  //    NOTHING — "scans more, never less" inverted into "scans nothing".
  //
  //    The exclusion is scoped to the PUSH TARGET's tracking refs (see
  //    remotesExclusionArgs): content on some OTHER remote has left this machine,
  //    but it has not reached the remote being pushed to — a secret that only
  //    ever hit a private remote must still be scanned on its way to a public
  //    one (S1).
  const exclusions = remotesExclusionArgs();
  const newCommits = git(["rev-list", "--reverse", localSha, ...(exclusions.length ? ["--not", ...exclusions] : [])]).trim();
  if (newCommits) {
    const oldest = newCommits.split("\n")[0];
    const parent = git(["rev-parse", "--verify", `${oldest}^`]).trim();
    if (parent) return parent;
    // Oldest new commit is a root commit: there is no parent to anchor on.
  }

  // 3. Nothing to anchor on — a genuinely fresh repository with no remote refs.
  //    Every commit IS new content, so scanning it all is the correct answer.
  return null;
}

/**
 * Base for a ref whose remote tip is not in this repository (#4790). The tip
 * cannot be an ancestor of localSha, so the remote moved since the last fetch
 * (or the branch was never fetched here). What this machine last fetched of
 * that branch from the push remote anchors the range; without it, the
 * new-branch chain does. Scanning from the empty tree instead re-reported
 * content already on the remote as this push's, and on a large repository
 * overflowed the diff buffer and blocked every such push.
 *
 * Scoped like remotesExclusionArgs: a URL push has no tracking namespace and
 * falls through, so a secret only another remote has seen is still scanned.
 */
function missingRemoteTipBase(localSha: string, remoteRef: string): string | null {
  const target = pushTarget();
  const remote = target.kind === "remote" ? target.name : target.kind === "unknown" ? "origin" : null;
  const branch = remoteRef.startsWith("refs/heads/") ? remoteRef.slice("refs/heads/".length) : "";
  const tracking = remote && branch ? git(["rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${branch}^{commit}`]).trim() : "";
  const base = tracking ? git(["merge-base", localSha, tracking]).trim() : "";
  return base || unknownRemoteTipBase(localSha);
}

/**
 * The commits this push actually adds — reachable from localSha and from NO
 * remote-tracking ref.
 *
 * ⚠ WHY THIS EXISTS RATHER THAN A TWO-DOT RANGE.
 *
 * `remoteSha..localSha` is "everything new on this branch", which is NOT the
 * same as "everything new to the remote". Merge origin/main into a feature
 * branch and every commit main gained since the branch's last push becomes an
 * added line — content that is already published, already scanned, and not
 * this push's doing.
 *
 * Two things follow, and both were observed:
 *
 *   · FALSE HIGH FINDINGS. A placeholder connection string in a test fixture,
 *     already merged to main by someone else, blocked an unrelated push as
 *     `db.url_with_password` — telling the operator to rotate a credential
 *     over a fixture they had never touched. A
 *     guard that cries wolf on catch-up merges is a guard people learn to
 *     bypass reflexively — which is exactly how a real secret gets through.
 *   · OVERSIZED SCANS. The comment on SCAN_CHUNK_BYTES below records a
 *     1,146,782-byte diff from "a feature branch catching up to a busy main"
 *     blowing the engine's 1 MiB cap. Same root cause, treated there as a size
 *     problem and solved by slicing. Narrowing the range fixes the size too.
 *
 * A two-dot range cannot express this: after merging main, neither the remote
 * tip nor the merge-base with main is an ancestor of the other, so no single
 * base excludes both. `rev-list --not --remotes=<push-remote>/*` is the
 * operation that does, and this file already reasons that way in
 * `unknownRemoteTipBase` step 2. The exclusion is scoped to the push target's
 * tracking namespace (see remotesExclusionArgs): the upstream commits a catch-up
 * merge brings in came from the SAME remote being pushed to, so scoping keeps
 * the #2592 fix intact while a secret known only to some OTHER (private)
 * remote is still scanned on its way to this one (S1).
 *
 * Each commit is diffed alone. `--cc` on a merge shows only the conflict
 * RESOLUTION — content that exists in no parent — so a secret introduced while
 * resolving a merge is still caught, while an ordinary merge contributes
 * nothing. Returns null when the notion does not apply, so callers fall back.
 */
function addedLinesFromNewCommits(localSha: string, remoteSha: string): AddedFile[] | null {
  // remoteSha is what git TELLS us the remote has, and it is authoritative in a
  // way `--remotes` is not: remote-tracking refs can be absent (a fresh clone
  // that never fetched, a push to a remote with no tracking ref) or stale. Drop
  // it and a repo with no tracking refs excludes NOTHING — every commit ever
  // made reads as "new", which re-introduces the false positives from the other
  // direction. So it stays the base; `--remotes` only ADDS exclusions on top.
  if (ZERO.test(remoteSha) || !objectExists(remoteSha)) return null;

  const narrowed = git(["rev-list", localSha, "--not", remoteSha, ...remotesExclusionArgs()]).trim();
  if (!narrowed) return null;

  // If excluding remote-tracking refs changes nothing, this push has no
  // catch-up commits and the plain range already describes it exactly. Defer to
  // it. That is not just an optimization: it keeps every push that ISN'T a
  // catch-up merge on the original gitStrict diff path, so the fail-closed
  // guarantee (#1946) and its regression test keep exercising the code they
  // were written for. A narrowing that silently retired that test would be a
  // worse trade than the false positives it set out to fix.
  const plain = git(["rev-list", `${remoteSha}..${localSha}`]).trim();
  const asSet = (s: string) => s.split("\n").filter(Boolean).sort().join("\n");
  if (asSet(narrowed) === asSet(plain)) return null;

  // Collected per commit so a finding names the commit whose file line it is.
  return commitParts(narrowed.split("\n").filter(Boolean));
}

const GIT_RUN = { cwd: ".", timeout: 600_000 };

/** The lines each commit adds (lib/commit-additions.ts), as the parts the scan reads. A read git did not finish throws (#1946). */
function commitParts(commits: string[]): AddedFile[] {
  return partsOf(commitAdditions(commits, GIT_RUN));
}

const partsOf = (added: CommitAddition[]): AddedFile[] =>
  added.flatMap(({ commit, file, text, lines, only }) => only ? [{ commit, file, text, lines, only }] : addedParts(file, text.split("\n"), lines, commit));

const destinations = new Map<string, ReturnType<DestinationRefs>>();
/** destinationRefs, asked once however many refs the push has. */
const askDestination: DestinationRefs = (cwd, url) => {
  if (!destinations.has(url)) destinations.set(url, destinationRefs(cwd, url));
  return destinations.get(url)!;
};

/**
 * The commits a push of `localSha` publishes, by what the push target itself
 * reports (lib/published-commits.ts), so a stale tracking ref never hides one.
 * A target that can't be asked is known to hold only the ref's own remote sha.
 * Without Git's argv there is no target, and every tracking ref counts.
 */
function commitsToPublish(localSha: string, remoteSha: string): string[] {
  const own = !ZERO.test(remoteSha) && objectExists(remoteSha) ? [remoteSha] : [];
  const target = pushTarget();
  if (target.kind === "unknown") return commitsBeyond(localSha, [...own, ...remotesExclusionArgs()], GIT_RUN);
  const url = process.argv[3];
  const found = url ? unpublishedCommits(localSha, { url, known: own, ...(target.kind === "remote" ? { remote: target.name } : {}) }, GIT_RUN, askDestination) : null;
  targetNotAsked ||= !found;
  if (!found) return commitsBeyond(localSha, own, GIT_RUN);
  unfetchedBranches ||= found.unfetched;
  return found.commits;
}

/** True once the push target reported a branch at a commit this clone has not fetched: that branch may already hold a commit the history scan names. */
let unfetchedBranches = false;
/** True once the push target couldn't be asked, so a commit it already has may have been read as new. */
let targetNotAsked = false;
const historyRead = new Set<string>();
const addedInPush: CommitAddition[] = [];
const commitsInPush: string[] = [];
/**
 * The lines each commit this ref publishes adds. The net diff can't show a key
 * that a later commit deleted, and the push publishes both commits. A commit an
 * earlier ref line already gave, under the same allowlist, is not read again.
 */
function historyParts(localSha: string, remoteSha: string, allowlist: string[]): { commits: string[]; parts: AddedFile[] } {
  const commits = commitsToPublish(localSha, remoteSha);
  const key = (commit: string) => `${commit}\0${allowlist.join("\n")}`;
  const unread = commits.filter((c) => !historyRead.has(key(c)));
  for (const c of unread) historyRead.add(key(c));
  const added = commitAdditions(unread, GIT_RUN);
  addedInPush.push(...added);
  commitsInPush.push(...unread);
  return { commits, parts: partsOf([...added, ...splitKeys(unread, commitsInPush, addedInPush, scannableReadings, GIT_RUN)]) };
}

/**
 * Added lines grouped by the file they were added to (`+++ b/` path; empty
 * when unknown). `lines[i]` is the file line number of the i-th line of
 * `text`, read from the hunk headers; `commit` is set when the lines came from
 * one commit's diff rather than the net diff of the pushed range.
 */
interface AddedFile { file: string; text: string; lines: number[]; commit?: string; binary?: boolean; only?: string }

/**
 * Return the added lines for a ref update being pushed. `unfetchedBase` is
 * missingRemoteTipBase's anchor when the remote tip is not in this repository.
 */
function addedLinesFor(localSha: string, remoteSha: string, unfetchedBase: string | null): AddedFile[] {
  // Preferred ONLY when this push carries catch-up commits: scanning them again
  // is the bug. Every other shape falls through to the range logic below.
  const fromNew = addedLinesFromNewCommits(localSha, remoteSha);
  if (fromNew !== null) return fromNew;

  let range: string;
  if (ZERO.test(remoteSha)) {
    const base = unknownRemoteTipBase(localSha);
    range = base ? `${base}..${localSha}` : `${emptyTreeOid()}..${localSha}`;
  } else if (!objectExists(remoteSha)) {
    // The base stands in for the remote tip, so catch-up commits narrow as they
    // do for a known tip. What it leaves out is checked separately (main).
    const fromBase = unfetchedBase ? addedLinesFromNewCommits(localSha, unfetchedBase) : null;
    if (fromBase !== null) return fromBase;
    range = unfetchedBase ? `${unfetchedBase}..${localSha}` : `${emptyTreeOid()}..${localSha}`;
  } else {
    // Existing branch (incl. force-push): net new content remote..local.
    range = `${remoteSha}..${localSha}`;
  }
  // -U0: only changed lines; we keep lines starting with '+' (added), drop the
  // +++ file header. Unified diff added lines start with a single '+'.
  // Strict (#1946): a failed diff used to return "" and the push sailed
  // through unscanned — fail open on the exact path the guard exists for.
  //
  // --no-ext-diff: a user's `diff.external` driver replaces the entire diff
  // with its own output — with one set, `git diff` emits zero '+' lines, so an
  // unhardened scanner reads an empty diff and exits 0 on a push full of
  // secrets. Reachable from ordinary user config, not hypothetical. (#2498)
  // --no-textconv: a .gitattributes textconv driver can likewise rewrite
  // content before we ever see it. (#2498)
  // --text: without it a file git calls binary (a NUL byte, UTF-16, a
  // `-diff` attribute the push itself can add) prints "Binary files differ"
  // and no added lines, so its credentials pushed unscanned. (GST-2195)
  // --irreversible-delete: a deleted file's old lines are not printed. They
  // add nothing to scan, and with --text a deleted 70 MiB binary filled the
  // 64 MiB buffer and blocked the push. (GST-2261)
  return addedLinesInRange(range);
}

function addedLinesInRange(range: string): AddedFile[] {
  return collectAddedLines(gitStrict([
    "diff", "--text", "--irreversible-delete", "--unified=0", "--no-color", "--no-ext-diff", "--no-textconv",
    "--src-prefix=a/", "--dst-prefix=b/", range,
  ]));
}

/** One file's added lines as the parts to scan: one for each reading of a file git calls binary, else one. */
function addedParts(file: string, added: string[], numbers: number[], commit?: string): AddedFile[] {
  const lines = releaseVersionExempt(file, added);
  if (!lines.length) return [];
  const text = lines.join("\n");
  const binary = text.includes("\0");
  return scannableReadings(text).map((reading) => ({ file, text: reading, lines: numbers, ...(commit ? { commit } : {}), ...(binary ? { binary } : {}) }));
}

/** Added-line text from the unified diff of a range. */
function collectAddedLines(diff: string): AddedFile[] {
  const added: AddedFile[] = [];
  // Hunk-aware header skip (#2498): `+++ ` is only a FILE HEADER outside a
  // hunk. Inside a hunk, an added content line whose text begins with "++"
  // renders as "+++<content>" — the old blanket startsWith("+++") skip
  // silently dropped exactly those lines from the scan.
  let inHunk = false;
  let file = "";
  let fileLines: string[] = [];
  let lineNumbers: number[] = [];
  // File line tracking from hunk headers.
  let nextLine = 0;
  const flush = () => {
    added.push(...addedParts(file, fileLines, lineNumbers));
    fileLines = [];
    lineNumbers = [];
  };
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --")) { flush(); file = ""; inHunk = false; continue; }
    if (line.startsWith("@@")) {
      inHunk = true;
      nextLine = Number(/ \+(\d+)(?:,\d+)? @@/.exec(line)?.[1] ?? 0);
      continue;
    }
    if (!inHunk && line.startsWith("+++ ")) { file = diffHeaderPath(line); continue; }
    if (!inHunk && (line.startsWith("+++") || line.startsWith("---"))) continue;
    const inResult = inHunk && !line.startsWith("\\") && !line.startsWith("-");
    const lineNumber = inResult ? nextLine++ : 0;
    if (line.startsWith("+")) {
      fileLines.push(line.slice(1));
      lineNumbers.push(lineNumber);
    }
  }
  flush();
  return added;
}

const VERSION_FILE_CONTENT = /^\d+(?:\.\d+)+$/;
const CHANGELOG_RELEASE_VERSION = /^(#{1,6}[\t ]*\[?v?)\d+(?:\.\d+){3}(?=[\]\t ]|$)/;

/**
 * #2856: a 4-part release version (MAJOR.MINOR.PATCH.MICRO) is shaped exactly like a
 * public IPv4 address, so /ship's own VERSION bump and CHANGELOG heading
 * raised pii.ip_public on every release. Exempt only those two release
 * artifacts, decided from the pushed diff alone (works in shallow clones):
 * a root VERSION whose entire added content is one version string, and the
 * version token of a root CHANGELOG.md release heading (the rest of the
 * heading is still scanned). Every other file — and any other position in
 * these two — is scanned unchanged; the engine's global allowlist is untouched.
 */
function releaseVersionExempt(file: string, lines: string[]): string[] {
  if (file === "VERSION" && lines.length === 1 && VERSION_FILE_CONTENT.test(lines[0].trim())) return [];
  if (file === "CHANGELOG.md") return lines.map((l) => l.replace(CHANGELOG_RELEASE_VERSION, "$1VERSION"));
  return lines;
}

/**
 * Byte budget per scan() call. Kept comfortably under redact-engine's
 * DEFAULT_MAX_BYTES (1 MiB) so a slice never trips its oversize guard.
 */
const SCAN_CHUNK_BYTES = 768 * 1024;
const SCAN_OVERLAP_CHARS = 16 * 1024;
const MAX_SCAN_BYTES = 1024 * 1024;

/**
 * Scan complete-line core slices with bounded left and right context. Admit
 * only findings whose original captured start lies inside that core.
 *
 * Why: the engine refuses input over its byte cap and fails closed, which is
 * right for one scan() call but wrong as a push policy — a feature branch
 * catching up to a busy main legitimately produces more added lines than the
 * cap (1,146,782 bytes against the 1 MiB default in the push that prompted
 * this, and only ~7% of that was the lockfile). The push then blocked on
 * `engine.input_too_large` — a size error naming no credential — which trains
 * people to reach for --no-verify, defeating the guardrail far more thoroughly
 * than a large diff does.
 *
 * A match may need context on either adjacent line (`nearWindow` reaches 300
 * normalized characters). The full core lines keep opaque spans intact; the
 * engine's normalization map selects context in normalized units without
 * changing the raw input. A partial context may create an artificial boundary,
 * but its findings are never admitted as core findings.
 *
 * Fail-closed is preserved: a SINGLE line over the budget is still passed to
 * the engine intact, so a genuinely unscannable blob (minified bundle,
 * embedded base64) trips input_too_large and blocks exactly as before.
 *
 * The engine reports line/col relative to each slice; an admitted finding's
 * `line` is rewritten to its 1-based line within `added`, which the caller
 * maps to the file line. Do not lift this into the engine, where callers rely
 * on absolute line numbers.
 */
function scanAddedLines(added: string, opts: Parameters<typeof scan>[1]): Finding[] {
  const findings: Finding[] = [];
  const cores: Array<{ start: number; end: number }> = [];
  const lines = added.split("\n");
  let start = 0;
  let end = 0;
  let bytes = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const newline = i < lines.length - 1 ? 1 : 0;
    const lineBytes = Buffer.byteLength(line, "utf8") + newline;
    if (bytes && bytes + lineBytes > SCAN_CHUNK_BYTES) {
      cores.push({ start, end });
      start = end;
      bytes = 0;
    }
    end += line.length + newline;
    bytes += lineBytes;
    if (lineBytes > SCAN_CHUNK_BYTES) {
      cores.push({ start, end });
      start = end;
      bytes = 0;
    }
  }
  if (bytes) cores.push({ start, end });

  const contextStart = (boundary: number): number => {
    if (!boundary) return 0;
    let length = Math.min(boundary, SCAN_OVERLAP_CHARS * 2);
    while (true) {
      const from = boundary - length;
      const raw = added.slice(from, boundary);
      if (Buffer.byteLength(raw, "utf8") > MAX_SCAN_BYTES) return from;
      const { normalized, map } = normalizeWithMap(raw);
      if (!from || normalized.length > SCAN_OVERLAP_CHARS) {
        return from + (map[Math.max(0, normalized.length - SCAN_OVERLAP_CHARS - 1)] ?? 0);
      }
      length = Math.min(boundary, length * 2);
    }
  };

  const contextEnd = (boundary: number): number => {
    if (boundary === added.length) return boundary;
    let length = Math.min(added.length - boundary, SCAN_OVERLAP_CHARS * 2);
    while (true) {
      const to = boundary + length;
      const raw = added.slice(boundary, to);
      if (Buffer.byteLength(raw, "utf8") > MAX_SCAN_BYTES) return to;
      const { normalized, map } = normalizeWithMap(raw);
      if (to === added.length || normalized.length > SCAN_OVERLAP_CHARS) {
        return boundary + (map[Math.min(normalized.length, SCAN_OVERLAP_CHARS + 1)] ?? length);
      }
      length = Math.min(added.length - boundary, length * 2);
    }
  };

  const addedLineStarts = [0];
  for (let i = 0; i < added.length; i++) if (added[i] === "\n") addedLineStarts.push(i + 1);
  const lineAt = (offset: number): number => {
    let lo = 0;
    let hi = addedLineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (addedLineStarts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };

  for (const core of cores) {
    const left = contextStart(core.start);
    const text = added.slice(left, contextEnd(core.end));
    const result = scan(text, opts);
    if (result.oversize) {
      findings.push(...result.findings);
      return findings;
    }
    const starts = [0];
    for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
    for (const finding of result.findings) {
      const offset = starts[finding.line - 1] + finding.col - 1 + left;
      if (offset >= core.start && offset < core.end) findings.push({ ...finding, line: lineAt(offset) });
    }
  }

  return findings;
}

function logSkip(reason: string): void {
  try {
    const home = resolveStateRoot();
    const dir = path.join(home, "security");
    // mkdirpSync, not bare mkdirSync: bun-on-Windows EEXIST (#2635). This site
    // is try-wrapped by the caller, so the old failure was a silent skip-log
    // loss rather than a crash — the fix makes the log survive, not un-crash.
    mkdirpSync(dir);
    fs.appendFileSync(
      path.join(dir, "prepush-skip.jsonl"),
      JSON.stringify({ ts: new Date().toISOString(), reason }) + "\n",
    );
  } catch {
    // best-effort; never block a push because logging failed
  }
}

const HISTORY_MAX_COMMITS = 50_000;
const HISTORY_TIMEOUT_MS = 5_000;

function configValues(args: string[]): string[] {
  return git(["config", ...args]).split("\n").map((v) => v.trim()).filter(Boolean);
}

/**
 * Addresses `pii.email` treats as not a new leak (#3060): the pusher's own
 * (`git config user.email`), the ones listed in `gstack.redact.allowEmail`,
 * and the author and committer addresses (raw and mailmapped) the destination
 * will hold after this push. That last set is the history of every pushed tip
 * (pushed commits become public with the push, third-party authors included),
 * of each remote tip being replaced, and, for a ref whose remote tip is new or
 * unknown, the push remote's own tracking refs. A URL or unknown destination
 * never borrows a remote's tracking refs; another remote's history never counts.
 *
 * Each input fails on its own and a failure omits only that input, which is
 * the behavior before these exemptions existed. The history read is bounded:
 * past the commit cap it uses the newest authors it read; an error or the
 * timeout passes no history, and the reason is returned so the report can say
 * suppression was limited.
 */
function emailScanOptions(historyRevs: string[], trackingRemote: string | null): {
  options: Pick<ScanOptions, "selfEmail" | "repoPublicEmails">;
  limited?: string;
} {
  const selfEmail = configValues(["--get", "user.email"])[0];
  const allowed = configValues(["--get-all", "gstack.redact.allowEmail"]);
  const r = spawnSync("git", [
    "log", "--no-show-signature", "--no-color", `--max-count=${HISTORY_MAX_COMMITS}`, "--format=%ae%n%aE%n%ce%n%cE",
    ...historyRevs, ...(trackingRemote ? [`--remotes=${trackingRemote}/*`] : []), "--",
  ], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: HISTORY_TIMEOUT_MS, killSignal: "SIGKILL" });
  const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  const history = r.status === 0 && !r.error
    ? (r.stdout ?? "").split("\n").map((e) => e.trim()).filter((e) => e.includes("@"))
    : null;
  return {
    options: {
      ...(selfEmail ? { selfEmail } : {}),
      repoPublicEmails: [...new Set([...(history ?? []), ...allowed])],
    },
    ...(history ? {} : { limited: timedOut ? `reading commit history took over ${HISTORY_TIMEOUT_MS / 1000} s` : "reading commit history failed" }),
  };
}

const ALLOWLIST_PATH = ".gstack-redact-allowlist";
const ALLOWLIST_MAX_BYTES = 64 * 1024;

/**
 * Entries of the allowlist committed in `sha`. Read from the pushed commit so
 * a suppression exists only as a reviewable commit. Absent, unreadable or
 * oversized means no entries: the file can record a reviewed exception, never
 * loosen the scan by accident.
 */
function committedAllowlist(sha: string): string[] {
  const spec = `${sha}:${ALLOWLIST_PATH}`;
  const size = Number(git(["cat-file", "-s", spec]).trim());
  if (!size) return [];
  if (size > ALLOWLIST_MAX_BYTES) {
    process.stderr.write(
      `gstack-redact-prepush: ${ALLOWLIST_PATH} in ${sha.slice(0, 12)} is over ${ALLOWLIST_MAX_BYTES} bytes; ignoring it.\n`,
    );
    return [];
  }
  return git(["cat-file", "blob", spec]).split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
}

/** File line (and commit) of a finding. Never the matched value. */
function findingWhere(f: Finding, part: AddedFile): string {
  const line = part.lines[f.line - 1];
  return `${part.file ? displayPath(part.file) : "(unknown file)"}${line ? `:${line}` : ""}` +
    (part.commit ? ` in commit ${part.commit.slice(0, 12)}` : "");
}

/** One MEDIUM report line: rule id, file line (and commit), and the fix. Never the matched value. */
function mediumLine(f: Finding, part: AddedFile): string {
  const where = findingWhere(f, part);
  const fix = f.id === "pii.email"
    ? "remove the address, or allow it: git config --add gstack.redact.allowEmail <address>"
    : "remove the value before it becomes public";
  return `  MEDIUM  ${f.id}  ${where}  fix: ${fix}\n`;
}

/** Prints what the pushed commit messages hold; true when the push must stop. */
function messagesBlock(refs: Array<{ localSha: string; remoteSha: string }>): boolean {
  let blocked = false;
  const urls = process.argv[3] ? [process.argv[3]] : pushUrls(".", "origin");
  for (const { localSha, remoteSha } of refs) {
    const found = scanPushedMessages(".", { localSha, remoteSha, urls, ask: askDestination });
    if ("error" in found) {
      process.stderr.write(`\n⛔ gstack-redact-prepush BLOCKED the push — the commit messages could not be scanned (${found.error}).\n`);
      blocked = true;
      continue;
    }
    if (found.other.length) process.stderr.write(`gstack-redact-prepush: a commit message may hold private data: ${describeMessages(found.other)}. Not blocking. Review before this becomes public.\n`);
    if (!found.secrets.length) continue;
    process.stderr.write(`\n⛔ gstack-redact-prepush BLOCKED the push — a commit message holds a secret: ${describeMessages(found.secrets)}.\nA pushed message is public: ${found.fix}, then push again.\n`);
    blocked = true;
  }
  if (blocked) process.stderr.write("This is a guardrail: `git push --no-verify` or `GSTACK_REDACT_PREPUSH=skip git push` bypass it.\n");
  return blocked;
}

/** The sealed-output guard over the commits each ref of this push publishes, as the credential scan listed them (lib/sealed-guard.ts); null when nothing is pushed. */
function sealedForPush(refs: Array<{ localSha: string; remoteSha: string }>, pushed: Array<{ commits: string[] }>): SealedReport | null {
  if (!refs.length) return null;
  const target = pushTarget();
  const remoteName = target.kind === "remote" ? target.name : target.kind === "unknown" && git(["remote"]).split("\n").includes("origin") ? "origin" : null;
  const remoteUrl = process.argv[3] || (remoteName ? git(["remote", "get-url", remoteName]).trim() : "") || null;
  const url = target.kind === "unknown" ? null : process.argv[3];
  const targets: Array<{ commits: string[]; pushedSha: string }> = [];
  for (const [i, ref] of refs.entries()) {
    const published = url ? { commits: pushed[i]!.commits } : publishedCommits(".", { localSha: ref.localSha, remoteSha: ref.remoteSha, remoteName });
    if ("error" in published) return sealedErrorReport(published.error, remoteUrl ?? "the push target");
    targets.push({ commits: published.commits, pushedSha: ref.localSha });
  }
  const lacks = url ? (tip: string) => unpublishedCommits(tip, { url, ...(remoteName ? { remote: remoteName } : {}) }, GIT_RUN, askDestination)?.commits ?? null : undefined;
  return evaluateSealed({ repoRoot: ".", targets, baseRef: defaultRemoteBranch(), urls: remoteUrl ? [remoteUrl] : [], target: remoteUrl ?? remoteName ?? "the push target", remoteName, lacks });
}

function main() {
  (require("./gstack-redact") as { refreshEarlierPrepushHook(): void }).refreshEarlierPrepushHook();
  if ((process.env.GSTACK_REDACT_PREPUSH || "").toLowerCase() === "skip") {
    logSkip(process.env.GSTACK_REDACT_PREPUSH_REASON || "env-skip");
    process.stderr.write("gstack-redact-prepush: skipped via GSTACK_REDACT_PREPUSH=skip\n");
    process.exit(0);
  }

  const stdin = fs.readFileSync(0, "utf8");
  const refs = stdin
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => l.split(/\s+/));

  const parts: Array<{ part: AddedFile; allowlist: string[] }> = [];
  const allowEntries = new Set<string>();
  const historyRevs = new Set<string>();
  let trackingRemote: string | null = null;
  const pushedRefs: Array<{ localSha: string; remoteSha: string }> = [];
  // Pushes whose remote tip this repository has not fetched (#4790), and the
  // whole pushed tree of each, read for credentials the narrowed range left out.
  const unfetchedRefs: string[] = [];
  const olderParts: Array<{ part: AddedFile; allowlist: string[] }> = [];
  const olderUnread: string[] = [];
  const history: Array<{ part: AddedFile; allowlist: string[] }> = [];
  const pushedCommits: Array<{ localSha: string; commits: string[] }> = [];

  for (const fields of refs) {
    // Fail CLOSED on a ref line we cannot parse (#2498): git hands pre-push
    // exactly "<local ref> <local sha> <remote ref> <remote sha>" — anything
    // else means we cannot tell WHAT is being pushed, and silently skipping
    // it would leave that ref unscanned.
    const [, localSha, remoteRef, remoteSha] = fields;
    const shaShaped = (s: string | undefined) => !!s && /^[0-9a-f]{40,64}$/i.test(s);
    if (fields.length !== 4 || !shaShaped(localSha) || !shaShaped(remoteSha)) {
      process.stderr.write(
        "\n⛔ gstack-redact-prepush BLOCKED the push — could not parse a pre-push ref line, " +
          "so its content cannot be scanned.\n" +
          `  line: ${JSON.stringify(fields.join(" "))}\n` +
          "Bypass if you're sure: GSTACK_REDACT_PREPUSH=skip git push   (or git push --no-verify)\n",
      );
      process.exit(1);
    }
    if (ZERO.test(localSha!)) continue; // branch delete → nothing pushed
    pushedRefs.push({ localSha: localSha!, remoteSha: remoteSha! });
    const tipMissing = !ZERO.test(remoteSha!) && !objectExists(remoteSha!);
    const unfetchedBase = tipMissing ? missingRemoteTipBase(localSha!, remoteRef!) : null;
    if (tipMissing) {
      process.stderr.write(
        `gstack-redact-prepush: ${remoteRef} on the remote is at ${remoteSha!.slice(0, 12)}, which this repository has not fetched; ` +
          `scanning ${unfetchedBase ? `the commits after ${unfetchedBase.slice(0, 12)} as this push's, and the rest of the pushed tree for credentials` : "all of its history"}. ` +
          "If git rejects the push, run `git fetch`, then rebase or merge and push again.\n",
      );
    }
    const allowlist = committedAllowlist(localSha);
    let added: AddedFile[];
    try {
      added = addedLinesFor(localSha, remoteSha || "0", unfetchedBase);
      const { commits, parts: fromCommits } = historyParts(localSha, remoteSha, allowlist);
      pushedCommits.push({ localSha, commits });
      for (const part of fromCommits) if (part.text.trim()) history.push({ part, allowlist });
    } catch (err) {
      // Fail CLOSED (#1946): if we can't compute the pushed diff we can't
      // scan it, and unscanned-but-allowed is the failure mode this hook
      // exists to prevent.
      const reason = err instanceof Error ? err.message.split("\n")[0] : String(err);
      process.stderr.write(
        "\n⛔ gstack-redact-prepush BLOCKED the push — could not compute the pushed diff, " +
          "so it cannot be scanned for credentials.\n" +
          `  (${reason})\n` +
          (tipMissing
            ? `The remote's ${remoteRef} is at a commit this repository has not fetched, so the guard could not tell what this push adds. ` +
              "Run `git fetch`, rebase or merge, then push again.\n"
            : /ENOBUFS/.test(reason) ? "The pushed range is too large to scan in one pass; push fewer commits at a time.\n" : "") +
          "Bypass if you're sure: GSTACK_REDACT_PREPUSH=skip git push   (or git push --no-verify)\n",
      );
      process.exit(1);
    }
    for (const entry of allowlist) allowEntries.add(entry);
    for (const part of added) if (part.text.trim()) parts.push({ part, allowlist });
    if (unfetchedBase) {
      // The narrowed range trusts this clone's fetched copy of the remote, which
      // can be stale: a remote rewritten to drop a commit that copy still holds
      // would get it back from a forced push. So the whole pushed tree is still
      // read, as before #4790, within the diff bound; a credential it holds, or
      // a tree too large to read, blocks with a fetch-first message rather than
      // as this push's own credential.
      unfetchedRefs.push(remoteRef!);
      try {
        for (const part of addedLinesInRange(`${emptyTreeOid()}..${localSha}`)) if (part.text.trim()) olderParts.push({ part, allowlist });
      } catch (err) {
        olderUnread.push(`  ${remoteRef}: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}\n`);
      }
    }
    historyRevs.add(localSha);
    if (!ZERO.test(remoteSha) && objectExists(remoteSha)) historyRevs.add(remoteSha);
    else {
      const target = pushTarget();
      if (target.kind === "remote") trackingRemote = target.name;
    }
  }

  const allHigh: Array<Finding & { where?: string }> = [];
  const mediums: string[] = [];
  let emailMedium = false;
  const emails = parts.length ? emailScanOptions([...historyRevs], trackingRemote) : { options: {} };
  // Visibility doesn't change HIGH behavior; pass private so nothing is treated
  // as public-strict (HIGH blocks regardless either way).
  // Sliced (see scanAddedLines) so a large-but-legitimate diff is actually
  // scanned rather than blocked unscanned on the engine's size cap.
  // Scanned per file so a pattern can use the file's type (#3048). A Dart or
  // Python file's added lines go without their path: their source-syntax
  // exemption needs the whole file to see a triple-quoted string (#3630).
  // An allowlisted span is found by scanning with and without the entries,
  // so the report names exactly what they suppressed.
  const allowed: string[] = [];
  const findingKey = (f: Finding) => `${f.id}:${f.line}:${f.col}`;
  // The readings of one binary file share its line list: a token every reading keeps is reported once.
  const reported = new Map<number[], Set<string>>();
  // A name git quotes or tab-ends was read as no file before GST-3528, so it is
  // also scanned without its path: the decoded name never reports less than that.
  const pathlessModes = (part: AddedFile) => part.file && gitMangledPath(part.file) && !/\.(?:dart|pyi?)$/i.test(part.file) ? [false, true] : [false];
  const scanOpts = (part: AddedFile, pathless: boolean) => ({ repoVisibility: "private" as const, ...emails.options, ...(part.file && !pathless && !/\.(?:dart|pyi?)$/i.test(part.file) ? { sourcePath: part.file } : {}) });
  // One commit's lines are often exactly the net diff's: scan each text once.
  const scans = new Map<string, { findings: Finding[]; kept: Set<string> | null }>();
  const scanPart = (part: AddedFile, allowlist: string[], pathless: boolean) => {
    const key = [part.file, pathless, allowlist.join("\n"), part.text].join("\0");
    let result = scans.get(key);
    if (!result) {
      const opts = scanOpts(part, pathless);
      result = {
        findings: scanAddedLines(part.text, opts),
        kept: allowlist.length ? new Set(scanAddedLines(part.text, { ...opts, allowlist }).map(findingKey)) : null,
      };
      scans.set(key, result);
    }
    return result;
  };
  const highKey = (f: Finding, part: AddedFile, lineTexts: string[]) => `${f.id}\0${part.file}\0${lineTexts[f.line - 1]}`;
  const newHighKeys = new Set<string>();
  const listedKeys = new Set<string>();
  for (const { part, allowlist } of parts) for (const pathless of pathlessModes(part)) {
    const { findings, kept } = scanPart(part, allowlist, pathless);
    const seen = reported.get(part.lines) ?? new Set<string>();
    reported.set(part.lines, seen);
    const lineTexts = part.text.split("\n");
    for (const f of findings) {
      if (part.binary && f.category !== "secret") continue;
      if (kept && !kept.has(findingKey(f))) {
        if (f.severity === "HIGH" || f.severity === "MEDIUM") allowed.push(`  ${f.severity}  ${f.id}  ${findingWhere(f, part)}\n`);
        listedKeys.add(highKey(f, part, lineTexts));
        continue;
      }
      const key = `${findingKey(f)}:${lineTexts[f.line - 1]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (f.severity === "HIGH") {
        allHigh.push({ ...f, where: findingWhere(f, part) });
        newHighKeys.add(highKey(f, part, lineTexts));
      } else if (f.severity === "MEDIUM") {
        mediums.push(mediumLine(f, part));
        listedKeys.add(highKey(f, part, lineTexts));
        if (f.id === "pii.email") emailMedium = true;
      }
    }
  }

  // The lines each pushed commit adds. A HIGH one the net diff doesn't show
  // is named by commit, never with its value; one it does show only adds the
  // commits that hold it, for the advice.
  const commitHigh: string[] = [];
  const holding = new Set<string>();
  for (const { part, allowlist } of history) for (const pathless of pathlessModes(part)) {
    const { findings, kept } = scanPart(part, allowlist, pathless);
    const lineTexts = part.text.split("\n");
    for (const f of findings) {
      if (f.severity !== "HIGH" && !(f.severity === "MEDIUM" && f.category === "secret")) continue;
      if (part.only && f.id !== part.only && !f.id.startsWith("engine.")) continue;
      if (part.binary && f.category !== "secret") continue;
      const key = highKey(f, part, lineTexts);
      const line = `  ${f.severity}  ${f.id}  ${findingWhere(f, part)}\n`;
      if (kept && !kept.has(findingKey(f))) {
        if (!listedKeys.has(key)) allowed.push(line);
        listedKeys.add(key);
      } else if (f.severity === "MEDIUM") {
        if (!listedKeys.has(key)) mediums.push(mediumLine(f, part));
        listedKeys.add(key);
      } else if (f.id.startsWith("engine.")) {
        if (!newHighKeys.has(key)) allHigh.push({ ...f, description: `${f.description} (${findingWhere(f, part)})` });
        newHighKeys.add(key);
      } else {
        holding.add(part.commit!);
        if (!newHighKeys.has(key) && !commitHigh.includes(line)) commitHigh.push(line);
      }
    }
  }

  // HIGH findings in the pushed tree of a ref whose remote tip is unfetched,
  // other than the ones already reported as this push's. Never the value.
  const olderHigh: string[] = [];
  const olderSeen = new Set<string>();
  for (const { part, allowlist } of olderParts) for (const pathless of pathlessModes(part)) {
    const opts = scanOpts(part, pathless);
    const kept = allowlist.length ? new Set(scanAddedLines(part.text, { ...opts, allowlist }).map(findingKey)) : null;
    const lineTexts = part.text.split("\n");
    for (const f of scanAddedLines(part.text, opts)) {
      if (f.severity !== "HIGH" || (part.binary && f.category !== "secret") || (kept && !kept.has(findingKey(f)))) continue;
      const key = highKey(f, part, lineTexts);
      if (newHighKeys.has(key) || olderSeen.has(key)) continue;
      olderSeen.add(key);
      olderHigh.push(`  HIGH  ${f.id}  ${findingWhere(f, part)}\n`);
    }
  }
  const unfetchedBlocks = olderHigh.length > 0 || olderUnread.length > 0;

  if (allowEntries.size > 0) {
    process.stderr.write(
      `gstack-redact-prepush: ${ALLOWLIST_PATH} (${allowEntries.size} entr${allowEntries.size === 1 ? "y" : "ies"}) ` +
        `suppressed ${allowed.length} finding(s) in this push${allowed.length ? ":" : "."}\n`,
    );
    for (const line of allowed) process.stderr.write(line);
  }

  if (mediums.length > 0) {
    process.stderr.write(
      `gstack-redact-prepush: ${mediums.length} MEDIUM finding(s) in pushed diff (PII/internal). ` +
        "Not blocking. Review before this becomes public.\n",
    );
    for (const line of mediums) process.stderr.write(line);
    if (emailMedium && "limited" in emails && emails.limited) {
      process.stderr.write(
        `gstack-redact-prepush: existing-email suppression was limited for this push (${emails.limited}), ` +
          "so an address already in the history may be listed above.\n",
      );
    }
  }

  const messageBlocks = messagesBlock(pushedRefs);
  const sealed = sealedForPush(pushedRefs, pushedCommits);
  const sealedText = sealed ? renderSealed(sealed, "gstack sealed-output guard") : "";
  if (sealedText) process.stderr.write(sealedText);
  if (sealed?.status === "refused" && targetNotAsked) process.stderr.write("The remote couldn't be asked which commits it already has, so files it has may be named here. Make `git ls-remote` read it without a question (save its password or token, or `ssh-add` the SSH key), then push again.\n");
  else if (sealed?.status === "refused" && unfetchedBranches) process.stderr.write("The remote has a branch this repository has not fetched. If it already holds these commits, run `git fetch` and push again.\n");
  const sealedBlocks = !!sealed && (sealed.status === "refused" || sealed.status === "error");

  if (unfetchedBlocks) {
    process.stderr.write(
      `\n⛔ gstack-redact-prepush BLOCKED the push — the remote tip of ${unfetchedRefs.join(", ")} is not in this repository, ` +
        "so the guard can't tell whether the older history this push carries is already on the remote.\n\n",
    );
    for (const line of olderHigh) process.stderr.write(line);
    if (olderUnread.length) process.stderr.write("  The pushed tree could not be read within the guard's bound:\n");
    for (const line of olderUnread) process.stderr.write(line);
    process.stderr.write(
      "\nRun `git fetch`, then rebase or merge and push again. With the remote tip fetched, the guard scans only your new commits.\n",
    );
    if (allHigh.length === 0 && holding.size === 0) {
      process.stderr.write("This is a guardrail: `git push --no-verify` or `GSTACK_REDACT_PREPUSH=skip git push` bypass it.\n");
    }
  }

  if (commitHigh.length > 0) {
    process.stderr.write(
      "\n⛔ gstack-redact-prepush BLOCKED the push — credential(s) in single commits of this push:\n\n",
    );
    for (const line of commitHigh) process.stderr.write(line);
    process.stderr.write(
      `\nPushing publishes every commit, so the value stays readable there. If it is a known-benign sample, commit its exact matched text as a line of ${ALLOWLIST_PATH}.\n`,
    );
  }

  if (allHigh.length > 0) {
    // A scan that could not RUN is not a scan that FOUND something. Reporting
    // "credential(s) in the pushed diff — rotate the credential" for an
    // `engine.*` finding tells the operator to rotate a secret that was never
    // detected, on a diff that was never read. Blocking is still right (fail
    // closed), but the reason must be the true one: a guardrail that cries wolf
    // is a guardrail that gets bypassed by reflex, which is worse than none.
    // The computed range can be much larger than the visible tip diff, and a
    // single over-cap line is deliberately withheld rather than partly scanned.
    const unscanned = allHigh.filter((f) => f.id.startsWith("engine."));
    const secrets = allHigh.filter((f) => !f.id.startsWith("engine."));

    if (secrets.length > 0) {
      process.stderr.write(
        "\n⛔ gstack-redact-prepush BLOCKED the push — credential(s) in the pushed diff:\n\n",
      );
      for (const f of secrets) {
        process.stderr.write(`  HIGH  ${f.id}  ${f.preview}  ${f.where}\n`);
      }
      process.stderr.write(
        "\nRotate the credential (a pushed secret is compromised) and remove it from the diff.\n" +
          `If the value is a known-benign sample, commit its exact matched text as a line of ${ALLOWLIST_PATH}\n` +
          "at the repo root instead of reshaping code to dodge the pattern; every push lists what that file suppresses.\n",
      );
    }

    if (unscanned.length > 0) {
      process.stderr.write(
        "\n⛔ gstack-redact-prepush BLOCKED the push — the diff could NOT be scanned.\n" +
          "   No credential was found; none was looked for. Blocking fail-closed.\n\n",
      );
      for (const f of unscanned) {
        process.stderr.write(`  ${f.id}: ${f.description}\n`);
      }
      process.stderr.write(
        "\nA long line, large first push, or unavailable remote tip may exceed the\n" +
          "per-slice safety cap. Check the destination and range; scan the diff yourself\n" +
          "before bypassing: `git diff <base>..HEAD | grep -inE \'password|secret|token|api.?key\'`.\n",
      );
    }
  }

  if (holding.size > 0) {
    const covered = new Set<string>();
    const target = pushTarget();
    for (const { localSha, commits } of [...pushedCommits].sort((a, b) => b.commits.length - a.commits.length)) {
      const held = commits.filter((c) => holding.has(c));
      if (held.every((c) => covered.has(c))) continue;
      for (const c of held) covered.add(c);
      process.stderr.write(`\n${takeOutOfCommits(localSha, held, GIT_RUN, target.kind === "remote" ? target.name : undefined)}\n`);
    }
    if (targetNotAsked) process.stderr.write("The remote couldn't be asked which commits it already has, so commits it has may be named here. Don't rewrite those: make `git ls-remote` read this remote without a question (save its password or token, or `ssh-add` the SSH key), then push again.\n");
    if (unfetchedBranches) process.stderr.write("The remote has a branch this repository has not fetched. If it may already hold one of these commits, run `git fetch` and push again first.\n");
  }

  const credentialBlocks = allHigh.length > 0 || holding.size > 0;
  if (credentialBlocks) {
    process.stderr.write(
      "This is a guardrail: `git push --no-verify` or `GSTACK_REDACT_PREPUSH=skip git push` bypass it.\n",
    );
  }
  process.exit(credentialBlocks || sealedBlocks || unfetchedBlocks || messageBlocks ? 1 : 0);
}

main();
