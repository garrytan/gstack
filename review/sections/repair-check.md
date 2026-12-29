<!-- AUTO-GENERATED from repair-check.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
A change was reviewed and its serious bugs were repaired. At the end are the list of those bugs, with what triggers each one and where it shows, and the repair as a diff that isn't committed yet. Find two things:
1. **What is only half repaired:** a caller, path, copy, sibling operation or form of input where a bug from the list still happens.
2. **What the repair makes worse:** what people could really run into that worked before and now fails, hangs, crashes, loses data or gives another result.

Start from the diff. Then read only what it touches: the rest of each changed function, what calls it and what it calls, in 2 or 3 calls with everything in one go. Skip the project's rules, tests, history and open pull requests. Run and change nothing: every finding gets tested afterwards.

Ask of each part of the repair:
- Which input, state or stored data worked until now and doesn't any more? Does a new check refuse something valid?
- What about a second run, two at once, a stop halfway, a run after an error?
- What do people, agents and other programs now see, change or start that they didn't before, and what can they no longer do?
- Do the callers still fit?

Style and missing tests don't count. For each finding: file and line, half repaired or worse, the trigger, what goes wrong, and the shortest test that would show it. Say "none" if there is nothing.
