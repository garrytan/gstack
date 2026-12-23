# Release-cut runbook

> **Looking for update channels (`stable` vs `main`) or how to upgrade?** See [docs/releases.md](../../docs/releases.md).

gstack used to stamp a version at every merge to main. Under `merge: direct`
PRs land unstamped, with a `changelog.d` fragment each, and the version moves
only when the Captain lands a release PR (`gstack-release-stamp open`, see
[ship-policy.md](../../docs/ship-policy.md#release-stamp)). Since late October 2026 there
is also a tagged release, and new installs and team-mode installs follow it
instead of every merge. It is cut twice a week, and since November 2026 a daily
check also cuts it within about a day of an important change and never lets it
go more than a week stale while main has gated changes ([the daily
check](#the-daily-check)), unless the [weekly benchmark](#weekly-benchmark)
holds the candidate: then the week-old cut goes red instead of cutting.

Land a release PR before each cut. The cut tags the VERSION it finds, and a
version is tagged once: if no release PR landed since the last cut, the next
cut finds that version's tag on an older commit and refuses with
`NO_RELEASE_PR` (a dry run reports it and exits 0). A release PR
lands only on the main it was stamped on, so open it again if main moved. The
cut rejects candidates newer than `stable` that carry unstamped
`changelog.d/*.md` fragments fail-closed (skipping them during automatic
scans to select an older clean, green stamped commit if one exists, or
refusing when none exists or when `--ref` names an unstamped commit), so
unlisted merges landing after a release PR never ride into that release.

## What holds a release

One release owner decides whether a version goes to `stable`, and nobody signs off
a second time.

- **Only a serious problem that is new compared with `stable` holds a release.**
  The release gate checks each failing case against `stable` before it calls a
  commit red ([release_gate](../../docs/ship-policy.md#release-gate)). If `stable`
  moved after that check, the commit waits: the gate of the next commit checks again.
- **A gap `stable` already has goes in the release notes, with an owner and a
  date.** It holds a release only if the release makes it worse, or if the
  repository's owner has to accept it. The cut lists each paid test the gate found
  failing on both under **Known problems** in the notes, and each one that did not
  pass and was then removed; add the owner and the date
  there.
- **The owner is asked at most once per release**, and only about something new
  and serious. Settle the list of gaps before asking.
- **Reviews are not repeated.** What the merged pull requests' reviews and
  receipts already settled is not matched or approved again for the release.
- **A fix reruns what it can affect.** A fix to a test reruns that test, and needs
  no changelog note and no second version. A fix to the product reruns the cases that
  use it.

Required CI, the tests, secret scanning, the install and upgrade checks, the
floors below and [the rollback](#rolling-stable-back) stay as they are.

## What a release is

Every day at 14:00 UTC (07:00 Pacific, 06:00 in winter) the **Stable
release** workflow (`.github/workflows/weekly-release.yml`, which runs
`crew/scripts/release-cut.ts --daily`; the file kept its old name so its run
history and the `gh workflow run` commands below stay valid) runs the daily
check. On Monday and Thursday that is the regular cut; on any day an important
change or a week-old stable can trigger one. A cut takes the newest green
commit on main and:

1. tags it `v<VERSION>` (the VERSION file at that commit, an annotated tag);
2. publishes a GitHub Release whose notes list every change in the CHANGELOG
   versions since the previous release, one plain line each with the pull
   request that made it, then a compare link and a link to the full CHANGELOG
   at that tag ([Release notes](#release-notes));
3. fast-forwards the `stable` branch to it.

A tag and its release never change. `stable` is a moving pointer: always a
commit on main's first-parent history, moved only by this workflow, only
forward, at most once every 72 hours, or once a day for an important change
([the daily check](#the-daily-check)). There is never more than one stable
release a day ([the gap](#the-one-a-day-gap)); only a security release Garry
approved ([security releases](#security-releases)) or a verified regression fix
([regression releases](#regression-releases)) goes out sooner.

**Green** means, on that exact commit: the `free-tests` check run succeeded
(the status main requires), the commit was gated (below), every check run on
it has completed and none failed, and `refs/notes/gstack-trains` holds no
active freeze. A missing or empty notes ref holds nothing, but when the ref
cannot be fetched, listed or one of its notes read, the cut stops with an
error instead of treating the notes as empty. A cancelled check run counts as red. Check runs are read the
way the merge queue reads them, so a failed check whose rerun attempt created
no jobs, and a workflow run that failed before creating any job, count as red
even though GitHub's default list hides them. A failed commit status counts
as red too, and a pending one counts as still going. A commit with a check run
still going is skipped and the next older one is considered, back through 7
days or 200 first-parent commits. The cut's own job lands a check run on
main's head, the very commit it may cut, so check runs from this workflow's
own runs (its file path, `.github/workflows/weekly-release.yml`, matched
by the job ids of those workflow runs) are set aside whether running or
failed. Check runs from workflows whose own header says they never block are
set aside the same way: the nightly Windows free suite
(`.github/workflows/windows-free-tests.yml`, which
[never blocks](../../docs/support-tiers.md#windows-ci)), the weekly mutation report
(`mutation-report.yml`), the marathon evals (`evals-marathon.yml`) and the
eval sweep (`eval-sweep.yml`), listed in `NEVER_GATING_WORKFLOWS`, along with
retired non-blocking workflows (`RETIRED_NEVER_GATING_WORKFLOWS`, currently
`trunk-flaky-tests.yml`) so historical check runs on recent commits never hold
back a release cut or hotfix. A red
`free-tests` or `main-backstop` check still keeps a commit out, and every
other check run counts as above. The lookup needs the
workflow's `actions: read` permission; when it cannot read those runs, nothing
is set aside. The workflow runs no tests and no paid evals
of its own; it only reads what the trains, the backstop and the release gate
already recorded.
With nothing green in the window it fails and lists why each commit was
skipped.

**Gated** means one of three pieces of evidence. The first is the
`main-backstop` check run: the Main backstop gate workflow publishes it on
each push to main from a job of its own, success when a green train record
covers the tree or the backstop gated it green, neutral when main moved past
the push before it was gated (superseded) or a freeze's own backstop run owns
it (deferred), failure when it froze the queue or could not finish. The second
is a train record in `refs/notes/gstack-trains` (kind `train`, state
`green`, `merging` or `merged`) whose `merged[]` lists the commit's sha or
its tree: those entries are the main commits `gstack-ship-queue verify
--train` confirmed, so a commit a green train merged is gated even when trains
merged faster than the backstop could settle and its own backstop run ended
neutral or never ran. The `CANDIDATE` line says which: `gated by
main-backstop` or `gated by train <nonce>`. The third is a GREEN release
record (kind `release`) on the commit, written by the release gate
([docs/ship-policy.md#release-gate](../../docs/ship-policy.md#release-gate)) when the
policy declares `release_gate`; the line then says `gated by release gate run
<id>`. A RED one keeps out its own commit, whatever its
check runs say, and holds no other. The paid runs a gate dispatches are not checks on the
commit GitHub lists them under, so they are set aside. A paid run started by
hand, or a rerun of the gate's own run after its verdict, does count. Train evidence relaxes nothing
else: a red backstop run, a failed or missing `free-tests` run, any other red
check run or a run still going keeps the commit out, and a record in any other
state (`red`, `superseded`, `free-green`, …) is not evidence. A commit with
none of the three (no successful backstop run, train record or GREEN release
record) is not released: a
dependabot push, a policy without a train block, or a tree that was never
gated.

Another repository runs the same script with its own names:
`--required-check <name>` (default `free-tests`), `--backstop-check <name>`
(default `main-backstop`) and `--notes-ref <ref>` (default
`refs/notes/gstack-trains`). `weekly-release.yml` passes none of them. The tag
message, GitHub release title and release-notes heading use the repository's
own name, read from `--repo` (or the `origin` remote), falling back to `gstack`.

A cut that stopped half-way (tag and `stable` pushed, release not created) is
finished by the next run, by cron or by hand: `stable` itself stays a
candidate until its release exists (even after the 7-day commit window has
passed with no new commits on `main`), and its notes compare against the
release tag before it while keeping all normal release gates intact.

## Release notes

Looking for a short weekly digest instead of every release line? See [docs/weekly/](../../docs/weekly/) for plain-English user-visible highlights each week.

A release's notes list every change in the CHANGELOG versions it ships. A
change is a top-level bullet of a version's entry, or a paragraph that is not a
bullet. Its line is the bullet's bold lead when that lead is a whole sentence,
else its first sentence, so a fragment's first sentence is what people read on
the release page: say what changed for them, in plain words. A parenthesis
that holds only issue codes, such as `(GST-101)` or `(GST-1455, GST-2349)`,
is dropped; one that says more, such as `(SHA-256 of the file)`, and CVE and
GHSA ids stay. "Outside voice" reads "second-model review". A `## ` heading
inside a fragment is read like a `### ` one and never ends its version.

Each line links the pull request that made the change, read from git and never
from the change's words. The commit that added a version's `## [version]`
heading folded the `changelog.d/` fragments it deleted, in path order, so the
version lists each of those fragments' changes, as the fragment read just
before the fold, linked to the trailing `(#N)` of the squash commit that added
that file (wherever that commit sits, since a release can fold fragments that
landed before the previous one; a later pull request that reuses the file name
never takes the link). Changes the version holds past its fragments', and every
change of an older version written straight into the CHANGELOG, link the
commit that added the version's heading; a release commit links nothing.
Lines sit under three headings, read in this order:

1. the heading the change sits under, inside its fragment when it has one:
   `### Added` is What's new, `### Fixed` is Fixes, and `### Tests` or
   `### For contributors` is Changes for maintainers;
2. Changes for maintainers when its pull request touched only tests, CI and
   gstack's own release tooling (`test/`, `crew/`, `.github/`), or its line
   names that machinery (receipts, the release gate, the merge queue);
3. Fixes when the line says "no longer", "again" or "fix"; What's new otherwise.

A cut whose CHANGELOG has no entry for its version, or holds a version entry
that lists no change, stops with `NOTES_MISSING` instead of publishing empty
notes. Notes over 60,000 characters keep the changes that fit, dropping
maintainer changes first, and say how many more are in the full changelog. An upgrade step or a summary
sentence can be added by hand after the cut with
`gh release edit v<X> --notes-file <file>`; that edits the release page only.

<a id="the-daily-check"></a>
## The daily check

Garry, 2026-11-06 (R74): "make sure anything important makes it to stable as
frequently as once a day and as infrequently as once a week". Every scheduled
run is the daily check (`crew/scripts/release-cut.ts --daily`, decision logic in
`crew/scripts/release-cadence.ts`). It picks the candidate exactly as any cut does
(the newest green, gated commit; nothing ungated ever ships) and then cuts when
one of three triggers holds, each over its own floor since `stable` last moved:

| Trigger | When | Floor |
|---|---|---|
| important | a commit in `stable`..candidate added a `changelog.d` fragment marked `important:` | [the gap](#the-one-a-day-gap): 23 hours and a new UTC day on the schedule, 24 hours by hand |
| forced | `stable` is 7 days old and the candidate is newer than `stable` | 168 hours |
| regular | it is Monday or Thursday (UTC) | 72 hours ([the floor](#the-72-hour-floor)) |

A scheduled run gets 3 hours of grace for late cron starts on the 72-hour and
7-day floors (69 and 165 hours). The gap has no grace, and a hand-run daily
check gets none anywhere. With no trigger the
run changes nothing, exits 0 with a notice and says why:
`DAILY: no-op: nothing important since stable; stable moved 50.0 h ago; …`. An
important change still under its floor is `DAILY: wait: …` with
`NEXT_ALLOWED:`. An important change that landed after the candidate (the
release gate has not gated it yet) is listed as `IMPORTANT_UNGATED:` and
counts toward nothing until a green, gated commit holds it.

**Marking a change important.** The PR's fragment carries the field in its
front matter, beside any `bump:`, so every reviewer and the Captain read it in
the PR diff before it lands:

```markdown
---
important: security
---
**Fixed the tar path traversal in gstack-upgrade.**
```

| Value | Use it for |
|---|---|
| `security` | a fix for a vulnerability or a leaked secret path |
| `regression` | behavior that worked in an earlier stable release and is broken on the current one |
| `data-loss` | a fix that stops gstack destroying or corrupting a user's files, state or work |
| `blocker` | a fix for something that stops crews or users from working (an install, upgrade or core skill that fails) |

Any other value is `CHANGELOG_FRAGMENT_INVALID`. The marker is attested, not
verified: it is the PR author's claim, reviewed with the diff like `bump:`.
A fix that cannot wait for the gap has two ways through: a
[security](#security-releases) cut Garry approved, or a hand-run
[regression](#regression-releases) cut. A data-loss or blocker fix waits. The daily check reads each fragment at the commit that added it, so the
release stamp folding and deleting the file does not hide it. A fragment that
lands after the release PR was stamped is rejected as unstamped until the next
release PR folds it, so unlisted changes never ride into an earlier stamped
release.

**The release PR.** A cut tags the VERSION it finds, so an important change
needs a release PR after it. The daily run never stamps or opens one: the
Captain runs `gstack-release-stamp open` in the same turn it lands a PR whose
fragment carries `important:`, and lands the release PR once its checks pass
([captain.md](captain.md#direct-land-merge-direct)). When any trigger is due
but the candidate's VERSION is already released on an older commit, the run is
`NO_RELEASE_PR: important change waiting, no release PR: …` (or `stable is 7
days old, no release PR`, or `regular cut due, no release PR`) and goes red
so someone stamps. A week-old `stable` whose main moved but holds nothing
newer that is green and gated is `STABLE_STALE`, also red: the gate or the
checks are holding main.

**How long it takes.** An important PR lands; the Captain stamps and lands the
release PR; the [release gate](../../docs/ship-policy.md#release-gate) gates that
stamped release commit at its next 8-hour slot (up to about 4.5 hours of run);
the next 14:00 UTC run
cuts once `stable` is 23 hours old. That is usually within a day and at worst
about 40 hours (estimated, not measured). When `stable` is 24 hours old, running
the daily check by hand once the gate is green skips the wait for 14:00:

```bash
gh workflow run weekly-release.yml -f daily=true -f dry_run=false
```

| Daily outcome | Real run | Dry run |
|---|---|---|
| `DAILY: cut (…)`, then the plan and `TAG:` / `STABLE:` / `RELEASE:` | exit 0 (1 if a cut step fails) | plan, exit 0 |
| `DAILY: no-op: …` or `DAILY: wait: …` | exit 0, notice | exit 0, notice |
| `NO_RELEASE_PR: …` or `STABLE_STALE: …` | exit 1, error | exit 0, warning |
| any other refusal (a freeze, `NO_GREEN_COMMIT`, `FLOOR_UNKNOWN`, a non-fast-forward, a version tagged on an unrelated commit) | exit 1, as for any cut | exit 0, warning |

<a id="the-one-a-day-gap"></a>
<a id="the-72-hour-floor"></a>
## The one-a-day gap and the 72-hour floor

Two limits hold every cut, scheduled or by hand, with or without `ref`:

| Limit | Counts from | Holds | Slack for a scheduled run | What passes it |
|---|---|---|---|---|
| The gap, one release a day | the newest stable release, including one `stable` was rolled back from | every cut | none | a security cut with Garry's approval of that release; a verified regression cut |
| The floor, 72 hours | when `stable` last moved | every cut but an important change's | 3 hours | an important change, once the gap has passed; a verified security or regression cut |

The gap keeps stable releases to one a day (Garry's once-a-day limit,
2026-12-22). When it ends depends on what starts the next run:

- **A scheduled run** waits 23 hours after the last release and for 00:00 UTC of
  the next day, whichever is later. The 23 hours let a 14:00 run follow a release
  that finished a few minutes after the day before's 14:00; the new day stops
  00:10 and 23:10 from being two releases on one day.
- **Anything started by hand** waits 24 hours: the daily check run by hand, a
  scheduled run started again with "Re-run jobs", a plain or `ref` cut, and a
  security cut without Garry's approval. A verified regression cut does not wait.

It is a limit, not a target. It replaced a 24-hour important floor that a
scheduled run could pass at 21 hours. The floor keeps ordinary cuts at
twice a week (Garry, 2026-10-27).

A release is dated by the creation time of its annotated `v<VERSION>` tag
(VERSION read at that commit), or the publish time of that tag's GitHub Release
when it is later (a cut that failed to create its release and was finished later
is dated by that release). Any other tag on that commit is ignored, so a
hand-made extra tag there can neither date a release nor stall later cuts.
A cut inside a limit changes nothing and prints, as its first two lines:

```
REFUSED_FLOOR: stable moved to v1.91.300.0 at 2026-11-02T14:04:51Z, 47.2 h ago; a hand-run cut needs 72 h; a security fix passes with --security "<GHSA-…|CVE-…|#n>: why" --ref <fix sha>, a regression fix with --regression "#n: worked in v<X>: why" --ref <fix sha>
NEXT_ALLOWED: 2026-11-05T14:04:51Z for a hand-run cut; 2026-11-05T11:04:51Z for a scheduled run
```

followed by the plan it would have run. Monday 14:00 to Thursday 14:00 is
exactly 72 hours, and a cut finishes a few minutes after its run starts, so
without slack every Monday release would hold Thursday's regular cut. Scheduled
runs, and only scheduled runs (the first attempt of a `schedule` event, which no
dispatch input can set), get 3 hours on the 72-hour and 7-day limits: a Thursday run 69
hours after a late Monday cut still cuts. Thursday to Monday is 96 hours.

A refused hand cut exits 1 with an error annotation. A refused scheduled run
exits 0 with a notice annotation and the same lines in the step summary: that
is the policy working (an important, security or regression release on Wednesday restarts the
floor and holds Thursday, and Monday's cut carries everything), not a fault. A
dry run prints the plan and the limits' verdict (`FLOOR:` line) and exits 0.

**Runs that overlap, and runs that stopped half-way.** One workflow run cuts at
a time, and the push that moves `stable` fails if `stable` moved after the run
read it, so of two cuts racing each other one releases and the other fails.
Right before that push the run reads origin again and repeats every check, so a
release, tag or rollback made since it planned stops it.

A cut pushes its tag and moves `stable` in one push that either does both or
neither, then publishes the release. So it can stop in two places:

- If that push failed, nothing was released and no tag is left. The next run
  that is due starts over.
- If it stopped after `stable` moved, finishing it is not a new release. A run
  without `ref` finishes it before it considers anything newer.

A version tag on main that `stable` does not contain therefore means `stable` was
rolled back from it. That version is never released again, and this is read from
git alone, whatever GitHub says about its release. A tag someone pushed by hand is
treated the same way. If it was never a release, delete it and run again.

The first cut, before `stable` exists, has no floor to measure.

A date that cannot be read fails closed. These cases are `FLOOR_UNKNOWN`, red on
every trigger, and only a security cut with Garry's approval gets past them,
since nothing shows that the gap has passed: a `stable` that no annotated
`v<VERSION>` tag dates (only this tool moves `stable`, and it pushes the tag with
it, so that state means someone moved it by hand), a release that cannot be read,
and a release GitHub says does not exist, whether `stable` is on its tag or was
rolled back from it. The tool does not ask twice, because a wrong "not found"
could let a second release out. Run it again later. If the release really was
never created, a run without `ref` creates it when `stable` is on its tag, and
[rollback](#rolling-stable-back) step 2 creates it when `stable` was rolled back. A tag dated in the
future holds from now, not from that date.

**What the limits do not cover.** They bind the release tool, not a person or
job that pushes `stable` directly; that would take a branch ruleset limiting
`stable` to the Actions bot. "Re-run jobs" on an old workflow run also uses the
release tool as it was at that run's commit, with that commit's limits, for the
30 days GitHub allows re-runs. Start a new run instead.

A cut can also stall between its last check and its push. If another cut releases
during that stall and is rolled back, `stable` is back where the stalled cut last
saw it, so its push still goes through. The workflow runs one cut at a time, so
this takes a cut on someone's own machine at the same time as another. Cut
through the workflow, and stop every other cut before a
[rollback](#rolling-stable-back).

Breakage that is not a regression of an earlier stable release (a new
feature that misbehaves, say) waits for the limits; an affected install can
follow main meanwhile (`gstack-config set update_channel main`) and the next
scheduled cut brings it back.

### incident-partial

The one-time workflow recovery cut was used for v1.111.2.0 and has been
retired. The ordinary schedule, waiting periods and exceptions still apply.

`INCIDENT_PARTIAL` means the historical tag, stable or release notes do not
match, or the release state cannot be confirmed. Stop and reconcile them.
Never recreate the tag or move stable to retry a cut, including after a
[rollback](#rolling-stable-back). Only if stable and the annotated tag still
point to the same commit and the GitHub Release is missing can the ordinary
cut finish it. It checks the original notes digest and preserves the tag's
audit line without touching either ref.

## Security releases

A security fix is one of the two exceptions to the 72-hour floor (the other is a
regression fix, below); a cut carries one exception, never both. Run the workflow by hand
with `ref` set to the stamped fix commit on main (under `changelog_fragments`,
stamp and land the release PR first so `ref` carries no unstamped fragments) and
`security` set to a reason that names what it fixes:

```bash
gh workflow run weekly-release.yml -f ref=<full sha of the fix> -f security="GHSA-xxxx-xxxx-xxxx: tar path traversal" -f dry_run=false
```

**Within 24 hours of the last stable release it also needs Garry's approval of
that release**, each time, in `security_approval`:

```bash
gh workflow run weekly-release.yml -f ref=<full sha of the fix> -f security="GHSA-xxxx-xxxx-xxxx: tar path traversal" -f security_approval="v<X> approved by Garry on <date>: <his words>" -f dry_run=false
```

The approval must start with the exact `v<VERSION>` being released, followed by
a space, and name no other version, so one approval never covers a second
release. `Garry approved v1.2.3`, `> v1.2.3` and `v1.2.3-rc.1` are refused. Any
other number with a dot in it, a CVSS score included, counts as another version.
Without it the cut is `REFUSED_FLOOR` with the time it
could go without one. The text goes into the public tag message as `Approved:`
and into the run's log. **The tool records the approval and cannot check it:**
anyone who can start the workflow can type it, so it is a statement by the
person running the cut, and only they and Garry know it is true. Never write one
Garry did not give. A security cut 24 hours or more after the last release
needs no approval.

The reason must name a `GHSA-…`, a `CVE-…` or an issue or pull request
`#<n>`, and the tool checks that it is tied to the commits being released
(`stable`..`ref`). One of these must hold:

1. a commit message in that span names the same GHSA or CVE;
2. issue or pull request `#<n>` carries the `security` label and a commit in
   the span references `#<n>` (the squash subject `(#<n>)` does);
3. the GitHub Advisory Database entry for the GHSA or CVE (the data OSV
   imports) lists an npm package whose own entry changes in the span's
   `package.json` or `bun.lock` (a dependency line or a lockfile package key,
   never a name listed inside another package's entry): a dependency bump that
   fixes a known advisory. The direction of the bump and the patched range are
   not checked.

**Verified:** the identifier exists in the reason, the label exists on the
issue, and the link between the identifier and a released commit or bumped
package. **Attested, not verified:** that the change actually fixes the
vulnerability, how severe it is, and that it cannot wait; the `security`
label itself is applied by a person with triage access. A reason the tool
cannot tie to the span is `REFUSED_SECURITY` with what it checked, red on
every trigger, as is `security` without `ref`: a security cut releases up to
the fix, never whatever happens to be newest. Every version between `stable`
and the fix still ships with it (there are no cherry-picks); the plan's
`RIDING_ALONG:` line counts them.

The reason is public. It goes, as one line of at most 300 characters (control
characters become spaces and backticks become apostrophes), into the tag
message and the release notes: ``**Security release:** `<reason>` (verified: <evidence>)``. For an
embargoed fix, use path 2 with a neutral commit subject and a labelled issue
whose title says no more than the fix does, and keep advisory details out of
the reason until disclosure.
A security cut that stopped half-way after moving `stable` is finished by
the next run with the reason and evidence its tag recorded, without checking
them again. Both limits then count from the security
release, and the next regular cut's notes list only the versions after it.

## Regression releases

A regression fix is the other exception (Garry, 2026-10-28: "Regression"). It
passes the 72-hour floor and the one-a-day gap, with no approval. A
regression is a fix for behavior that worked in an earlier stable release and
is broken on the current one. A maintainer declares it by putting the
`regression` label on the issue or pull request (labelling needs triage
access; create the label once if the repository lacks it), and the person
running the cut names it in the `regression` input, with `ref` set to the
stamped fix commit on main (under `changelog_fragments`, stamp and land the
release PR first so `ref` carries no unstamped fragments):

```bash
gh workflow run weekly-release.yml -f ref=<full sha of the fix> -f regression="#3601: worked in v1.91.300.0: the update check stopped running" -f dry_run=false
```

The reason must say `worked in v<X>`, with the exact version and no other
version in it, and name at least one `#<n>`. A suffix such as `-rc.1` counts as
part of the version, any other number with a dot in it counts as another
version, and a reason over 300 characters is refused.
All of these must hold, or the cut is `REFUSED_REGRESSION` with what it
checked:

1. `v<X>` is an annotated release tag strictly behind the current `stable`
   whose GitHub Release is published (not a draft): an earlier stable release
   team installs actually ran, which a tag left behind by a half-done cut is
   not. The current stable
   itself does not count, since a fix for something it still does right needs
   no exception.
2. `#<n>` carries the `regression` label (a `security` label does not count,
   nor the reverse) and a commit in `stable`..`ref` references it (the squash
   subject `(#<n>)` does).

**Verified:** the release tag, its place behind `stable` and its published
release, the label, and
that the labelled issue or PR is in the released span. **Attested, not
verified:** that the behavior really worked in `v<X>` and that this change
restores it; the label and the public reason carry that claim.

Everything else matches a security cut. `ref` is required, `regression` and
`security` together are refused, every version between `stable` and the fix
rides along (`RIDING_ALONG:`), and the sanitized reason and evidence go into
the tag message (`Regression:` / `Verified:`) and the notes
(``**Regression release:** `<reason>` (verified: <evidence>)``). A half-done
regression cut finishes from its tag's record.
Unlike a security cut, a regression cut does not pass `FLOOR_UNKNOWN`. Both
limits then count from the regression release, so the next scheduled cut may be
held.

<a id="weekly-benchmark"></a>
## Weekly benchmark

Garry, 2026-11-21: "Is Gstack this week significantly better than last week?" Every Friday at 22:00 UTC,
gstack-evals starts measuring the release candidate against `stable` and against no gstack. The run finishes around
05:30 UTC Saturday, so its record is out before that day's 14:00 UTC daily check and Monday's regular cut. The candidate is the newest
commit this tool reads as green and gated. The run uses 130 real Python bug fixes with Claude Opus 5.5 in Claude Code.
gstack-evals then publishes the result as `weekly.json` on a release of garrytan/gstack-evals tagged
`weekly-<yyyy>-w<nn>`, or `-r<k>` for a re-measure or correction. A published record is never edited. The runbook is
`lanes/weekly-stable` in that repository.

Every cut plan, dry runs included, prints one `BENCHMARK:` line read from those records
(`crew/lib/release-benchmark.ts`):

- The newest record by run start that isn't INCOMPLETE decides. That's the rule gstack-evals' own resolver uses, so
  both sides agree on whether a HOLD stands.
- A HOLD (the candidate measurably fixed fewer bugs than stable) never goes stale. It stands until a later week's
  record replaces it. A GAIN or NO_CHANGE reading prints as `stale` 9 days after its run started.
- A HOLD applies only while its commit is in the candidate and not yet on `stable`. A HOLD whose commit already
  reached `stable` is printed, and the choice between fixing forward and [rolling back](#rolling-stable-back) is
  made by hand.
- A record that can't be read prints `unreadable`, and so does a record whose verdict disagrees with its own model
  rows, or two of whose model ids read the same once control characters and the Unicode line and paragraph
  separators (U+2028, U+2029) are stripped (so no row is silently lost).
  Every list and download is retried once. A no-gstack comparison (`vs_none`) with a missing or non-numeric
  number is left out of the line instead.

**Holding is on** (`BENCHMARK.hold` is `true`). It was switched on after the first record, `weekly-2026-w48`
(NO_CHANGE), read cleanly, and before `weekly-2026-w49` runs. Each line ends `(holding)`, or `(report only)` if it
is switched off again. A standing HOLD does this:

| Cut | What happens |
|---|---|
| Its span holds an `important: security`, `data-loss` or `regression` change, or it is a security or regression cut | Cuts, with a warning that the held commit ships with the fix |
| Regular (Monday or Thursday), or important with only `blocker` changes | `REFUSED_BENCHMARK`: waits, with a notice and exit 0 |
| Forced (`stable` 7 days old) | `STABLE_STALE` naming the hold: red, so someone fixes, reverts or waives (Garry, 2026-11-23: a HOLD outlasts the 7-day rule) |
| Hand-run | `REFUSED_BENCHMARK`: exit 1 |

When the records can't be read, a regular cut waits for the next daily run (`BENCHMARK_UNKNOWN`), and every other cut
goes ahead with a warning. To cut past a HOLD on purpose, run the workflow by hand with the reason:

```bash
gh workflow run weekly-release.yml -f ref=<full sha> -f benchmark_waiver="<why the drop is accepted or explained>" -f dry_run=false
```

The sanitized reason goes into the tag message as `Benchmark-waiver:`, and a retry of a half-finished cut reads it
back from there. `benchmark_waiver` is refused beside `daily`.

## Cutting a release by hand (hotfixes)

A hotfix is an ordinary PR: it merges to main through a train and gets its
version like any other change (under `merge: direct`, from the next [release
PR](../../docs/ship-policy.md#release-stamp), which has to land before the cut). To put it on stable before the next scheduled
cut, run the workflow by hand with the stamped release commit's SHA (under
`changelog_fragments`, unstamped `--ref` commits are refused fail-closed), once
the 72-hour floor allows it (an important fix goes after 24 hours through the daily check run by hand, `-f daily=true`; a security or regression fix uses its input):

```bash
gh workflow run weekly-release.yml -f ref=<full sha on main> -f dry_run=false
```

or open Actions, pick **Stable release** and press Run workflow, on main (the cut job runs
only from `refs/heads/main`, with main's tooling; `ref` must be the full
40-hex SHA). The same green checks apply. The commit is tagged with its VERSION, the release notes say "hotfix release"
and list every version since the previous release (everything merged in
between ships with it), and stable fast-forwards. Team installs pick it up at
their next hourly check.

There is no release branch and no cherry-picking: stable only ever names main
commits. If main carries a change that must not ship yet, revert it on main
first, then promote.

## Dry runs

Run the workflow with `dry_run=true` (the default for a manual run) to see the
plan without changing anything: the candidate, its VERSION and tag, the stable
move, how many change lines the notes would carry, every skipped commit with
its reason, the floor verdict, and the exact commands a real cut would run. The scheduled
runs are never dry runs.

```bash
gh workflow run weekly-release.yml -f dry_run=true
gh workflow run weekly-release.yml -f dry_run=true -f daily=true   # the daily check's decision
gh run watch
```

The step summary carries the same plan plus the full release notes.

A pull request that touches `.github/workflows/weekly-release.yml`,
`crew/scripts/release-cut.ts`, `crew/scripts/release-notes.ts`,
`crew/scripts/release-cadence.ts`, `lib/changelog-fragments.ts` or `crew/lib/release-benchmark.ts` runs the same dry run against main as its own job
(`Dry run against main`, read-only token), once plain and once as the daily
check, so a change to the release tooling is exercised against real check runs
before it merges. A dry run prints a refusal as a warning and exits 0, because
`main`'s own release state is no reason to stop a pull request. A crash or bad
arguments still fail it, and the same refusal stops a real cut.

<a id="rolling-stable-back"></a>
## Rolling stable back

`stable` only moves forward through the tool, and the updater never moves an
install backwards, so a rollback stops the bad release from reaching more
installs and the fix ships forward. Installs that already updated stay on the
bad release until the fix-forward cut. Do the steps in order; step 1 matters,
because a run that starts in between can release on top of the bad version. The
tool never releases a withdrawn version again; the fix is always a new one.
Neither limit holds the rollback itself: it moves `stable` back by hand, any
time, right after a release included.

1. Hold every cut, scheduled and hand-run. Cancel each run this lists, and run it
   again until it lists none:

   ```bash
   gh workflow disable weekly-release.yml
   for s in requested waiting pending queued in_progress; do
     gh run list --workflow weekly-release.yml --all --status "$s" --limit 100 --json databaseId,event,status --jq '.[]'
   done
   ```

   That list does not show a cut someone is running on their own machine. Stop
   any such cut too, because it could still move `stable` after step 3.

2. Mark the bad release withdrawn, and create it if the cut failed before it
   could. Never delete it: the gap counts from it, and without it the tool cannot
   date the bad version, so it releases nothing, the fix included. If GitHub
   refuses, go on and run this again before step 5.

   ```bash
   TITLE="gstack v<bad version> (withdrawn)"
   gh release view v<bad version> || gh release create v<bad version> --verify-tag --prerelease --title "$TITLE" --notes "Withdrawn."
   gh release edit v<bad version> --prerelease --title "$TITLE"
   ```

3. Move `stable` back to the last good release, leased on the bad commit so a
   concurrent move fails instead of being overwritten:

   ```bash
   git fetch origin '+refs/heads/stable:refs/remotes/origin/stable' --tags
   BAD=$(git rev-parse origin/stable)
   GOOD=$(git rev-parse 'v<good version>^{commit}')
   git merge-base --is-ancestor "$GOOD" "$BAD" && \
     git push --force-with-lease=refs/heads/stable:"$BAD" origin "$GOOD:refs/heads/stable"
   ```

   Team installs that have not updated yet now stay on `v<good version>` at
   their next hourly check. The bad tag and its release stay (a tag never
   changes).

4. Fix forward on main: a revert or fix PR whose fragment carries
   `important: regression` (or `security`, `data-loss`). The Captain lands
   it, stamps and lands the release PR, and the release gate gates it.

5. Release the fix and lift the hold. The fix is a new stable release, so it goes
   out only once [the gap](#the-one-a-day-gap) after the bad one has passed, unless
   it is a security fix Garry approved or a verified regression cut. The 72-hour floor counts from the good release. The dry run
   shows the candidate, or the time it can go:

   ```bash
   gh workflow enable weekly-release.yml
   gh workflow run weekly-release.yml -f daily=true -f dry_run=true
   gh workflow run weekly-release.yml -f daily=true -f dry_run=false
   ```

   Or cut the stamped release PR commit itself: `gh workflow run weekly-release.yml -f
   ref=<full sha> -f dry_run=false` (under `changelog_fragments`, `ref` must be a
   clean stamped commit with no unstamped fragments). The notes list every version since
   `v<good version>`, the withdrawn one included.

One install that must leave the bad release before the fix-forward cut can be
parked on the good one by hand (it discards local changes in that checkout):
`git -C <install checkout> fetch --tags origin && git -C <install checkout>
reset --hard 'v<good version>'`. Its next update check fast-forwards it to
`stable` again.

## Outcomes

| Line | Meaning |
|---|---|
| `CANDIDATE: <sha> (<date>) gated by main-backstop|train <nonce>|release gate run <id>` | the commit that will be (or was) released, and which evidence gated it (`[hotfix: --ref]` before `gated by` on a `--ref` cut) |
| `NOTHING_NEW: origin/main <sha> is already released as v<X>` | nothing merged since the last release; exit 0 |
| `NO_GREEN_COMMIT: ...` with `SKIPPED:` lines | nothing in the window passed the gate; exit 1 (a dry run exits 0: the skips are its answer) |
| `REFUSED: non-fast-forward: ...` | the candidate is behind stable; stable only moves forward |
| `REFUSED: queue frozen since train ...` | the main backstop froze the queue; clear it first (docs/ship-policy.md) |
| `REFUSED: --ref/candidate <sha> carries unstamped <dir> fragment(s): ...` | the candidate still holds unstamped changelog fragments; stamp a release PR before cutting |
| `REFUSED: stale version <v> at <sha> does not advance past stable <prevVersion>` | the candidate's VERSION is not strictly newer than `stable` (fail-closed stale-candidate guard) |
| `REFUSED: v<X> is already tagged and stable is not on it, ...` | the candidate is a [withdrawn](#rolling-stable-back) version, so land the fix and its release PR; or its tag was made by hand ([overlapping and stopped runs](#the-one-a-day-gap)) |
| `REFUSED: tag v<X> already names <other sha>` | a version was stamped twice (the tag is on a commit that is not an ancestor of the candidate); needs a look before anything is cut |
| `REFUSED_FLOOR: stable moved to v<X> at <time>, <h> h ago; ...` (or `stable was rolled back from v<X>, ...`) | inside the 72-hour floor or the one-a-day gap; nothing changed. Exit 1 by hand, 0 on the schedule or a dry run |
| `NEXT_ALLOWED: <time> for a hand-run cut; <time> for a scheduled run` | follows every `REFUSED_FLOOR` (and `FLOOR_UNKNOWN`, where it says why there is no time) |
| `FLOOR_UNKNOWN: ...` | stable's last move cannot be dated (no annotated `v<VERSION>` tag, an unreadable release, or an unpublished release under a `ref` cut) or a release stable was rolled back from cannot be read, or GitHub says it does not exist; exit 1 on every trigger |
| `REFUSED_SECURITY: ...` | `security` without `ref`, `security_approval` without `security` or not starting with the release's exact `v<VERSION>`, or naming another, an approval for a version that is already on `stable` without one, or a reason the tool cannot tie to the released commits; exit 1 on every trigger (the workflow stops `security` without `ref` before the script runs) |
| `REFUSED_REGRESSION: ...` | `regression` without `ref` or beside `security`, or a reason without one earlier stable `v<X>` and a regression-labelled `#<n>` in the span; exit 1 on every trigger (the workflow stops `regression` without `ref` before the script runs) |
| `FLOOR: clear|refused|unknown|none|not applied|bypassed by the (approved) security|regression exception (...)` | the floor verdict, in every plan |
| ``SECURITY: `<reason>` (verified: <evidence>)``, ``APPROVED: `<approval>` (recorded as given; ...)`` or ``REGRESSION: `<reason>` (verified: <evidence>)``, `RIDING_ALONG: <n> other versions ship with the fix` | an exception cut's plan |
| `TAG:`, `STABLE:`, `RELEASE:` | what the cut did; a re-run reports each step as already done and finishes a step an earlier run did not reach |
| `DAILY: cut (important|forced|regular: ...)` | the daily check's trigger and floor; the plan and the cut follow |
| `DAILY: no-op: ...`, `DAILY: wait: ...` | the daily check found no trigger, or a cut that is due but still inside the one-a-day gap (`NEXT_ALLOWED:` follows); exit 0 with a notice |
| `IMPORTANT_UNGATED: ...` | an important change landed but no green, gated commit holds it yet; informational |
| `NO_RELEASE_PR: ...` | the candidate's VERSION has not moved (already released on an earlier commit, or unchanged from its parent while carrying unstamped changelog fragments): no release PR folded the changes yet, so the Captain stamps a release PR. A plain cut always reports it; the daily check reports it only when a trigger is due. Exit 1 (0, with a warning, on a dry run) |
| `NOTES_MISSING: ...` | the CHANGELOG at the candidate has no entry for its version, or a version in the span lists no change ([Release notes](#release-notes)); nothing is tagged or published. Exit 1 |
| `STABLE_STALE: ...` | stable is 7 days old and main moved, but nothing newer is green and gated, or the weekly benchmark holds the candidate ([Weekly benchmark](#weekly-benchmark)); exit 1 (0 on a dry run) |
| `BENCHMARK: <verdict> <tag> ...`, `BENCHMARK: none (...)`, `stale` or `unreadable` | the weekly benchmark's reading for this cut, ending `(report only)` or `(holding)` ([Weekly benchmark](#weekly-benchmark)) |
| `REFUSED_BENCHMARK: ...` | with holding on, a standing HOLD keeps the commit off stable: a regular or blocker-only daily cut waits (exit 0), a hand cut exits 1 (0 on a dry run) |
| `BENCHMARK_UNKNOWN: ...` | with holding on, the weekly records could not be read and a HOLD cannot be ruled out: the regular cut waits for the next daily run; exit 0 |
