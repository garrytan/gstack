`/ci-audit` can now tell you whether a CI change made things faster. Give `gstack-ci-audit compare` the runs from before and after, at least five each, and it answers "faster", "no benefit" or "can't tell", with the numbers behind it.

- **What doesn't count as faster:** fewer tests, more skipped tests, a missing job, ignored failures, added retries, longer timeouts or a different runner. The answer is then "can't tell", and it names the reason.
- **A longer look at one job:** `--job <name>` compares a single job, also when it runs in several parts at once.

`gstack-ci-audit run` no longer stops with an error when GitHub fails on single requests. It finishes with what it got, lists what is missing and says so in its exit code; run it again to try those requests once more.
