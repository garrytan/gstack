<!-- AUTO-GENERATED from repair-check.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
A change was reviewed and repaired. Two diffs are at the end, without tests: first the whole change as it now stands, then only the repair in it, which isn't committed yet. `<before>` is the change before the repair. If there are no diffs at the end, get both yourself; `git diff <before>` is the repair. Find two things:
1. Serious bugs that are still in the change.
2. What the repair makes worse: what people could really run into that worked at `<before>` and now fails, hangs, crashes, loses data, lets someone in or gives another result.

Start from the diffs. Then read only what they touch: the rest of each changed function, what calls it and what it calls, in 2 or 3 calls with everything in one go. Skip the project's rules, tests, history and open pull requests. Run and change nothing: the person who repaired it tests every finding afterwards.

Ask of each part:
- Which input, state or stored data worked until now and doesn't any more? Does a new check refuse something valid?
- What about a second run, two at once, a stop halfway, a run after an error?
- Who can now see, use or change something that they couldn't before, or keeps access that was taken away? Who is locked out?
- Do the callers still fit?

Serious means it can lose or expose data, let someone in, crash, give a wrong result or break what the change promises. Style and missing tests don't count. For each finding: file and line, whether the repair caused it, the trigger, what goes wrong, and the shortest test that would show it. Say "none" if there is nothing.
