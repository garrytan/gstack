---
bump: patch
---

- **Default early draft pull requests after local checks pass**: `/gstack-ship` now defaults eligible feature branches to pushing and opening a draft pull request right after Step 5 local checks pass (`gstack-ship-release early-draft`), so CI runs in parallel with Steps 7–11 review even when a repository does not configure `ship_lanes_from` or Greptile. Fail-closed controls refuse dirty trees, failing local checks, base branches, and secret, sealed-output, or guard hits; skip opt-outs (`--no-early-draft`, `.gstack/no-early-draft`, `ship_early_draft=false`), pre-publication or local-only restrictions, missing remotes, and already-open pull requests; preserve public-repository consent; and keep final checks, reviews, and verification bound strictly to the exact final commit and tree.
