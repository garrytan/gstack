# What can land now?

`/merge-queue` is a read-only release-pack skill that checks every open pull
request targeting one branch. It separates permission to merge from a clean
diff, previews a dry-run drain order, and measures where finished work waited.
It makes no writes to GitHub or git refs.

Install with `./setup --add-include merge-queue` (or `./setup --pack release`,
which replaces your saved pack list). Use GitHub.com, GitHub CLI 2.50.0 or newer,
and a signed-in account that can read the repository, checks, and branch rules.
The helper is `bin/gstack-merge-queue` in your gstack installation. You don't
need a team, service, or ship policy file.

```text
/merge-queue
/merge-queue --repo example/app --base main --handoff notes
/merge-queue --first-party --author octocat
/merge-queue drain --dry-run
/merge-queue drain --dry-run --depth-two
/merge-queue retro --since 2026-05-01 --until 2026-06-01 --handoff notes
```

For example, seven clean changes can still mean **Land now: 0**. Six are
waiting for tests. The seventh needs approval after a push. Ask the requested
reviewer to check the new revision.

## Reading the result

The default is `origin` and its default branch. The report includes the actor,
permission authority (`verified`, `insufficient`, or `unknown`; unknown never
grants eligibility), destination, base commit, time, separate inventory
completeness (`coverage`) and recommendation confidence (`confidence`),
elapsed time, and GitHub API call metrics. Optional `--first-party` and
`--author <login>` narrow inventory views while preserving the full target
denominator in `coverage.targetTotal`. `--json` returns schema version 1.
The CLI lists every target PR once, plus same-repository stack children as
context only. It orders actionable roots by descendants unblocked, then oldest
known handoff, then PR number. The first assignee is the contact, then a supplied
handoff owner, then the author. A draft is not proof of active work.

- **Land now** means eligible for the named route at observation time, not
  consent to merge. A required check, approval, or exact ship receipt cannot be
  inferred from `CLEAN`. An older approval is advisory unless freshness is
  required. An explicit no-check policy still leaves the landing skill's
  approval in place.
- **Finish next** names a blocker, action, and evidence. Review the other
  reasons too. `/landing-report` checks version slots. `/gstack-ship` produces
  missing ship evidence. A configured lander verifies its own records again.
- **Follow up** includes outstanding review requests, dependencies, pending CI,
  active queue entries, and explicit `hold`, `blocked`, `do not merge`, or
  `do-not-merge` labels. Fix dependency cycles before acting. No age or
  inactivity heuristic removes a hold.

Unknown rules fail closed and block admission. A failed sweep is not an empty
queue. The helper prints observed rows and a
[recovery code](troubleshooting.md#merge-queue). For other providers, use their
own policy, reviews, and checks to make a work list by hand.

## Dry-run drain preview

`drain` (with or without `--dry-run`) is strictly read-only (`dryRun: true`,
`effects: "none"`). It computes independent dependency layers, isolates cycles
and unlanded external dependencies under `unresolved`, and prints the ordered
serial landing plan with each eligible PR's pinned head and named landing route:

1. **Configured lander (`.gstack/ship-policy.json`).** Reads the exact handoff
   from the base policy: direct uses
   `gstack-ship-queue land --pr N --pin HEAD`, a remote-verified train slot uses
   `gstack-ship-queue train land --train NONCE --pr N`, and a single stamp uses
   `gstack-ship-queue land --pr N`. Verifies pushed `refs/notes/gstack-trains`
   READY notes (from synced local notes or directly over GitHub GraphQL) against
   the exact repository, base, and PR head without requiring local READY files
   or locally fetched PR head commits, while still checking active queue freezes
   across all repository key forms, validating receipt owner exceptions, rejecting
   stale, mismatched, or missing notes, and checking the newest run per check name
   and workflow/provider alongside batched `Commit.checkSuites` (blocking 0-job
   failed workflow runs and failing closed to full head CI checks on truncated,
   rerun, or anomalous suites, while isolating unreadable head commits as
   `unknown` / `head_commit_missing`). If the destination branch moves mid-scan,
   eligible rows are downgraded to `unknown` (`base_changed`) instead of returning
   stale commands.
   Never falls back when the route is blocked.
2. **GitHub merge queue.** When the target branch enforces a GitHub merge queue
   with verifiable required checks and no configured lander overrides it, the
   named route is `gh pr merge N --repo owner/name --match-head-commit HEAD`.
   Add `--depth-two` to `drain --dry-run` to inspect up to two active
   `ALLGREEN` provider queue group commits with their exact parent ancestry,
   trees, and required check states (`QUEUED` and `AWAITING_CHECKS` stay
   `pending`; `UNMERGEABLE` stops suffix verification).
3. **Standard landing.** With no configured lander or provider merge queue, the
   named route is `/land-and-deploy`.

`bin/gstack-merge-queue` never executes merges, queue mutations, assignments,
remote lease writes, or deployments. Execute any previewed step separately with
explicit approval through its named landing route.

## Where finished work waited

`retro` prints UTC bounds for a half-open window. A date alone means UTC
midnight. The first designated label addition, pushed `refs/notes/gstack-trains` READY
note (`--handoff notes`), or supplied handoff starts the clock, even on a draft.
Without `--handoff`, starts stay `unknown` (`0/M` measured). `retro`
always reports explicit start-time coverage (`N/M`), usable timing coverage
percentage, and `handoffExtraction` provenance (separating genuinely
unavailable historical starts from extraction scope), and never invents wait
times from PR creation time when starts are missing. A verified
landing needs the merge commit in the target's history. A deployment or queue
entry isn't a landing. Review opening backlog, arrivals, reopens, verified
landings, withdrawals, and survivors together. Median averages the middle pair;
p90 uses nearest rank. Open ages are measured at the cutoff, not today.

Use `--events FILE` for additional explicit evidence, or `--handoff events:FILE`
to read handoffs and other events together. Use one trusted JSON array, up to
50,000 rows and 8 MiB. Each row needs an event ID unique within the PR, exact
repository, base, PR, applicable SHA, and timestamp with timezone. For example:

```json
[
  {"repo":"example/app","base":"main","pr":9,"id":"done","sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","at":"2026-05-03T11:00:00Z","kind":"handoff","owner":"alex"},
  {"repo":"example/app","base":"main","pr":9,"id":"build","sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","at":"2026-05-03T11:10:00Z","kind":"test","end":"2026-05-03T11:35:00Z"}
]
```

- `depends` adds a `predecessor` PR number, keyed to the dependent's head.
  An external predecessor must be verified landed on this target.
- `review` (request to submission), `test` (check start to end), `reservation`,
  and `idle` use explicit `at` and `end`. For idle also supply `eligible: true`,
  `available: true`, `active: false`. Spans are clipped to open time in the
  window and unioned per PR and category. Overlapping categories don't add.
- `discard` needs `invalidated: true`, `run` (string), `attempt` (positive
  integer), and optional `minutes` and actual `billedUSD`. A run attempt counts
  once. `revert` links the original merge SHA to `revertPR`; both landings
  must be verifiable by the cutoff.

Missing telemetry is unknown, not zero. Report observed subtotals and their
sample counts in your report; no history or scheduler is installed.
