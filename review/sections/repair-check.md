<!-- AUTO-GENERATED from repair-check.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
The serious bugs of a change were repaired. Their list and the repair, an uncommitted diff, are at the end. Find two things:
1. **What is only half repaired:** a caller, path, copy, sibling operation or form of input where a bug from the list still happens.
2. **What the repair makes worse:** what people could really run into that worked before and now fails, hangs, crashes, loses data or gives another result.

Start from the diff. Then read only the rest of each changed function, its callers and what it calls, in 2 or 3 calls; no project rules, tests or history. Run and change nothing.

Ask of each part of the repair:
- Which input, state or stored data worked until now and doesn't any more? Does a new check refuse something valid?
- What about a second run, two at once, a stop halfway, a run after an error?

Style, missing tests and triggers nobody runs into don't count, nor do data and files that only the unreleased change wrote. For each finding: file and line, half repaired or worse, the trigger, what goes wrong, and the shortest test that shows it. Nothing: say "none".
