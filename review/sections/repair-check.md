<!-- AUTO-GENERATED from repair-check.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
A change was reviewed and repaired. Two diffs are at the end, without tests: first the whole change as it now stands, then only the repair in it, which isn't committed yet. `<before>` is the change before the repair. If there are no diffs at the end, get both yourself; `git diff <before>` is the repair. Find two things:
1. Serious bugs that are still in the change.
2. What the repair makes worse: what people could really run into that worked at `<before>` and now fails, hangs, crashes, loses data or gives another result.

Start from the diffs. Then read only what they touch: the rest of each changed function, what calls it and what it calls, in 2 or 3 calls with everything in one go. Skip the project's rules, tests, history and open pull requests. Run and change nothing: the person who repaired it tests every finding afterwards.

Ask of each part:
- Which input, state or stored data worked until now and doesn't any more? Does a new check refuse something valid?
- What about a second run, two at once, a stop halfway, a run after an error?
- What do people, agents and other programs now see, change or start that they didn't before, and what do they still see or start that was meant to end? What can they no longer do? Compare the program's behaviour before and now.
- Do the callers still fit?

Serious means it can lose data, show it to the wrong person, crash, give a wrong result or break what the change promises. Style and missing tests don't count. Text a user wrote or imported reaching a model they configured is how the product works: never a finding, a higher severity, or a reason to hold or block. Still report code that ignores their exclusions or off switches, uses a provider or budget they didn't set, leaks a password or key, or shows one person's data to another. For each finding: file and line, whether the repair caused it, the trigger, what goes wrong, and the shortest test that would show it. Say "none" if there is nothing.

End your findings with one line: `Left out: none`, or each question above that you didn't answer or answered only in part, and why.
