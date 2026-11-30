---
important: regression
---
**`/gstack-ship` no longer refuses a valid pull request that touches a file with tabs in it, such as a TSV file, a Makefile or Go code.** Since v1.105.3.0 the approval check read git's per-file line counts with the whole branch diff attached, so a changed line holding two tabs looked like a broken count and stopped the pull request with `APPROVAL_DIFF_UNREADABLE`, printing part of the diff in the error. The check now reads the counts alone, and it still refuses when git's counts are missing a changed file or hold anything other than one count per file. Nothing to do: the fix is automatic.
