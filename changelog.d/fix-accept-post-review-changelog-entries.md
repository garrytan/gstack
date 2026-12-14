---
important: blocker
---

- **Carry post-review changelog fragments across ship receipts without version bumps**: In repositories using `changelog_fragments` where PRs do not bump a version file, adding or updating a valid flat `changelog.d/*.md` fragment after review now carries cleanly across ship receipts when the product diff is unchanged, matching `gstack-ship-release` metadata routing—while keeping secret and credential scanning active and continuing to fail closed on symlinks, executables, gitlinks, shebangs, path traversal, invalid or already-landed fragments, and accompanying code, prompt, or non-metadata docs changes.
