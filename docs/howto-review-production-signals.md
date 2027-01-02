# Review production signals

The Captain owns the review. On a team without a Captain, name a product owner. Start with a nightly check of grouped Sentry errors and a weekly check of PostHog funnel changes.

An agent may read only approved, read-only summaries of error groups and aggregate usage. If the available view exposes individual events, an authorized human prepares the summary. Keep raw payloads, request bodies, user identifiers, session replays, and credentials out of agent context, issues, and specs.

Compare complete windows of equal length with the same filters, time zone, and event definitions. Record both windows, the affected release, event counts, the denominator for any rate, and the owner. If the review is quiet, stop without opening a work item.

## Nightly Sentry review

Maya, the Captain, sees the checkout “empty discount” error group rise from 1 event across 2,000 checkout attempts on release 4.1 to 18 across 2,100 attempts on 4.2. Each window covers a full UTC day, April 7 and April 8 respectively.

Using a synthetic cart, Maya reproduces the error on 4.2 by applying a test discount, removing it, and submitting checkout against a fake payment service. She files a bug with those steps and a regression test that asserts checkout succeeds. She verifies that the assertion fails on 4.2 and passes with the fix. After the first full UTC day on the fixed release, Maya rechecks the same group's count and checkout attempts against the April 8 rate.

## Weekly PostHog review

Ravi, the named product owner, counts started checkouts that complete within an hour, allowing the final starts in each window an hour to finish. He gives the following aggregate summary and question to `/spec`:

> For production web checkout, 800 of 1,000 starts completed during the March 2–8 UTC cohort on release 4.1 (80%). For March 9–15 on 4.2, 720 of 1,200 completed (60%). Question for Ravi: which checkout step should we investigate first, and what aggregate evidence would justify a change?

The cause is open. If a change ships, Ravi measures the same funnel for the first full Monday–Sunday UTC cohort on the new release, waits the final hour, and compares completions, starts, and rate with March 9–15.

## Try the review

From the docs index, follow **Review production signals**. Using only the fictional summaries above, draft the Sentry bug and the question for `/spec`. Check that each draft names the owner, release, comparison windows, counts, and post-ship measurement date or trigger. The bug should include a repeatable synthetic test. The spec should give the owner a question the counts leave unanswered.
