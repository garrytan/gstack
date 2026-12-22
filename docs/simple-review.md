# The small review path (`gstack-simple-review`)

A small replacement for gstack's review bookkeeping, kept beside the current one. It is off by default: `/review` and `/gstack-ship` do not call it.

## How it works

1. `gstack-simple-review plan --family <model family>` prints one reviewer prompt for the exact commit. Give it to a model that did not write the change and can read the repository.
2. `gstack-simple-review record --reviewer <name> --family <model family> --reply <file>` saves the reply.
3. `gstack-simple-review status` says what is still needed. `gstack-simple-review ship --repo <owner/name> --pr <number>` says whether this commit may ship. It never merges.

After a fix, run the same three steps. There is no round count and nothing to approve.

## Rules

- **One reviewer.** A sensitive change (auth, secrets, money, release gates, permanent deletion, migrations, stored-format versions, rollback, or a preview that must not act) needs two, from different model families. A change that cannot be classified counts as sensitive.
- **A reviewer can make a change sensitive, never less so.** Every reviewer answers whether the change could do harm that undoing it would not repair, including what an older copy still running would do. "Yes", or no answer, brings in a second model family. It does not block by itself.
- **A blocker needs proof:** a failing test, a reproduction, or a traced path to the harm. Everything else is a note, and notes never stop a release. A blocker claimed without proof leaves the review unfinished until another reviewer proves or dismisses it.
- **Only a reviewer closes a blocker.** The reviewer must name it, give proof, and see changed code. The reviewer who raised it may also withdraw it. A later review that does not mention it leaves it open.
- **A recheck covers more than the changed lines.** The reviewer checks the original problem and, for a change in behavior, the callers and paths that depend on it. A new source file needs a full review.
- **The last review must cover this exact commit and contents.** Any later change needs a recheck, including putting old code back. Merging a newer base branch with no conflict and no other edit does not. Moving the pull request to a wider base needs a full review.
- **A crashed, empty, refused or cut-off reply is never a pass.** Run it again.
- **Shipping needs** a clean checkout, the reviews above, no open blocker, no owner hold, green required checks, satisfied branch rules, and a pull request at the same commit.
- **Spend:** `GSTACK_OBJECTIVE_MAX_COST_USD` stops new reviews once reached. Record costs with `--cost`. If a review was recorded without one, `gstack-simple-review settle --through <run> --cost <total usd>` adds it later without a new review. Give one total for every run without a cost, refused replies included; the spend message prints the exact command. It stops if another run arrived meanwhile.

## What it stores

One record per branch in `<state root>/projects/<slug>/simple-review/`: the commit, the reviewers, the open blockers, how each closed one was resolved, and the saved replies with their hashes. Open blockers are worked out again from the saved replies on every read. A missing or edited reply, or a record that disagrees with the replies, stops the release.

`gstack-simple-review status --public` prints counts only, for a public pull request.

## What it does not do

- The automatic rules read names, so they miss some deletions. They read the names of files, functions and classes, and of new methods, but not the name of the method that an edit inside a class sits in. The reviewer's answer covers those.
- Rating a change sensitive does not mean the bug will be found. The saved cases in `test/fixtures/simple-review-lasting-harm.json` check the rating only.
- It cannot prove that a saved reply came from an independent model. It refuses a made-up count, but not a made-up reply.
- Reviews follow the branch name. A renamed branch starts again with a full review, and does not inherit open blockers.
- Files the base branch's policy marks as generated or data are named to the reviewer. A branch cannot mark its own files that way.
