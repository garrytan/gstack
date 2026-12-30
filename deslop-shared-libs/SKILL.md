---
name: deslop-shared-libs
version: 2.0.0
description: "Find duplicated utilities and deduplicate shared code in recent work (report-only). Use for: find code worth sharing. (gstack)"
allowed-tools:
  - Bash
  - Read
  - Glob
  - Grep
triggers:
  - find code worth sharing
  - shared-code extraction opportunities
---
<!-- AUTO-GENERATED from SKILL.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->

# Find code worth sharing

Name at most three pieces of duplicated code that are worth sharing. Change nothing, and stop after the recommendations. Fewer is fine, and so is none: two short copies are often better than one function with options.

**Look** at what changed in the last two weeks, uncommitted work included, or the time the user names, and search the rest of the code for copies of it, also under other names. Check first whether the shared function already exists. Generated and third-party copies don't count.

**Before you call two copies the same, compare them line by line** for what they do with bad input, failures, stored state and where they run, and say every difference. If you can't tell by reading, run both on the same input outside the repository. A copy that differs for a reason stays where it is: name it, so nobody merges it later. If only a part is the same, share that part and leave the rest to each caller.

**Look in the git history and the open pull requests** for someone who already tried it or is doing it, and read why an attempt was taken back. If you can't see the pull requests, say so.

**For each recommendation** give the places with file and line, the name of the shared function and where it goes, what stays with each caller, what could go wrong, and which test is missing today and has to come first.

**Then list what you'd leave alone,** with the reason in one line each.
