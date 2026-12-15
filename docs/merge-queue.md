# What can land now?

`/merge-queue` checks every open pull request targeting one branch. It separates
permission to merge from a clean diff. Start with the report, not a write.

Install with `./setup --add-include merge-queue` (or `./setup --pack release`, which replaces your saved pack list).
Use GitHub.com, GitHub CLI 2.50.0 or newer and a signed-in account that can read
the repository, checks and branch rules. The helper is `bin/gstack-merge-queue`
in your gstack installation. You don't need a team, service or ship policy file.

```text
/merge-queue
/merge-queue --repo example/app --base main --handoff label:finished
/merge-queue drain --dry-run
/merge-queue retro --since 2026-05-01 --until 2026-06-01 --handoff label:finished
```

For example, seven clean changes can still mean **Land now: 0**. Six are
waiting for tests. The seventh needs approval after a push. Ask the requested
reviewer to check the new revision. Don't send a second merge request.

## Reading the result

The default is origin and its default branch. The report includes the actor,
destination, base commit, time and coverage. `--json` returns schema version 1.
The CLI lists every target PR once, plus same-repository stack children as
context only. It orders actionable roots by descendants, then oldest known
handoff, then PR number. The first assignee is the contact, then a supplied
handoff owner, then the author. A draft is not proof of active work.

- **Land now** means eligible for the named route at observation time.
  A required check, approval or exact ship receipt cannot be inferred from
  `CLEAN`. An older approval is advisory unless freshness is required. An
  explicit no-check policy still leaves the landing skill's approval in place.
- **Finish next** names a blocker, action and evidence. Review the other
  reasons too. `/landing-report` checks version slots. `/gstack-ship` produces
  missing ship evidence. The configured lander checks its own records again.
- **Follow up** includes outstanding requests, dependencies, pending CI and
  explicit `hold`, `blocked`, `do not merge` or `do-not-merge` labels. Fix
  dependency cycles before acting. No age or inactivity heuristic removes a hold.

Unknown rules block admission. A failed sweep is not an empty queue. The helper
prints observed rows and a [recovery code](troubleshooting.md#merge-queue).
For other providers, use their own policy, reviews and checks to make a work
list by hand. Don't point GitHub actions at a similarly named project.

## Drain

`drain` groups independent tasks and previews the serial order. To request
specific work, preview one of these separately:

```text
/merge-queue drain --prepare 4,7
/merge-queue drain --assign 4:alex,7:sam
/merge-queue drain acquire --land 9
/merge-queue drain --enqueue 9
```

Review the scope, operation ID and digest with the account holder. Only after
explicit approval repeat the exact command with `--execute --confirm DIGEST`.
Missing either option or supplying `--dry-run` means preview. The digest binds
actor, target, base, policy, ordered PR/head pairs, dependencies, actions and
the requested items' full evidence and check results (so unrelated comment or
timestamp churn does not invalidate consent). It is not a credential. Changed inputs need another preview and grant.
Keep the same target and evidence options throughout. The helper never prompts.

Preparation returns a work list, not a worker pool. Give independent finishers
separate checkouts. Assignments add only named assignable users to unassigned PRs
sequentially. Neither grants merge permission. Writes need a matching origin,
repository write access and permission to push the remote notes lease.

1. **Configured lander.** Read the exact handoff from the base policy. Direct
   uses `gstack-ship-queue land --pr N --pin HEAD`, a verified train uses
   `gstack-ship-queue train land --train NONCE --pr N`, and a single stamp
   uses `gstack-ship-queue land --pr N`. Use a checkout whose local `origin/<base>`
   and `refs/notes/gstack-trains` match `origin` with a pushed READY receipt and
   current train records. Only the lander owns its lock, checks, journal and write.
   No fallback when the route is blocked.
2. **Direct GitHub handoff.** With no configured lander, acquire from the
   verified PR checkout. A head match protects one PR; the remote lease
   serializes cooperating writers across different PRs. It cannot lock the UI.
   Run `/land-and-deploy` through setup and approval. Use `drain renew --op ID`
   between long steps, before the ten-minute deadline. Use `drain arm --op ID`
   immediately before the one approved, head-matched attempt, after final
   checks. Supply the original `--execute --confirm DIGEST` for each authorized
   step. Do not proceed on expiry or lock loss. The helper never runs a merge
   or deploy command itself.
3. **Provider queue.** Use enqueue only on a queue-required target with
   verifiable required checks. GitHub owns accepted entries; they can land
   later. `--enqueue 9,10` explicitly requests two independent entries in
   that order on an empty ALLGREEN queue with parallel builds. The provider
   tests A and A+B. `drain --depth-two` reports only observable, linked group
   commits with their exact tree, inputs and checks. If proof is unavailable,
   stay serial. A failed, moved or removed predecessor invalidates the suffix.
   No local proof replaces a required check.
4. **Read back before release.** `drain --reconcile ID` reads state without
   repeating the action. With the original execution grant it records an
   authoritative result. Then `drain release --op ID` with that grant releases
   the lease **before deploy**. An unarmed handoff can be reconciled as not
   sent. Assignments and enqueue normally read back and release automatically.
   Unknown effects retain the marker even after process exit or expiry.
   Do not retry, break the lease or treat an open PR as proof nothing happened.
   Deterministic provider refusals with zero side effects release the lease
   automatically. For a failed, evicted or timed-out pending write whose lease
   has expired and maintainer verification confirms nothing is in flight, run
   `drain --reconcile ID --abort --execute --confirm DIGEST` followed by
   `drain release --op ID --execute --confirm DIGEST` to release it cleanly.

## Where finished work waited

`retro` prints UTC bounds for a half-open window. A date alone means UTC
midnight. The first designated label addition or supplied handoff starts the
clock, even on a draft. Without `--handoff`, starts are unknown. A verified
landing needs the merge commit in the target's history. A deployment or queue
entry isn't a landing. Review opening backlog, arrivals, reopens, verified
landings, withdrawals and survivors together. Median averages the middle pair;
p90 uses nearest rank. Open ages are measured at the cutoff, not today.

Use `--events FILE` for additional explicit evidence, or `--handoff events:FILE`
to read handoffs and other events together. Use one trusted JSON array, up to
50,000 rows and 8 MiB. Each row needs an event ID unique within the PR, exact
repository, base, PR, applicable SHA and timestamp with timezone. For example:

```json
[
  {"repo":"example/app","base":"main","pr":9,"id":"done","sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","at":"2026-05-03T11:00:00Z","kind":"handoff","owner":"alex"},
  {"repo":"example/app","base":"main","pr":9,"id":"build","sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","at":"2026-05-03T11:10:00Z","kind":"test","end":"2026-05-03T11:35:00Z"}
]
```

- `depends` adds a `predecessor` PR number, keyed to the dependent's head.
  An external predecessor must be verified landed on this target.
- `review` (request to submission), `test` (check start to end), `reservation`
  and `idle` use explicit `at` and `end`. For idle also supply `eligible: true`,
  `available: true`, `active: false`. Spans are clipped to open time in the
  window and unioned per PR and category. Overlapping categories don't add.
- `discard` needs `invalidated: true`, `run` (string), `attempt` (positive
  integer), and optional `minutes` and actual `billedUSD`. A run attempt counts
  once. `revert` links the original merge SHA to `revertPR`; both landings
  must be verifiable by the cutoff.

Missing telemetry is unknown, not zero. Report observed subtotals and their
sample counts in `/retro`; no history or scheduler is installed.
