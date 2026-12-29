`/document-release` now has one job: making the docs you already have true again after a long branch or a release. It goes through the commits one at a time, writes down what was true before and what is true now, and corrects every sentence that still says the old thing. It corrected more outdated statements on two long branches we tried.

It no longer edits your changelog, version, TODOS or pull request description, lists what has no docs yet, checks your list of forbidden words, or asks a second model to review. For pages that don't exist yet, use `/document-generate`.
