<!-- AUTO-GENERATED from repair-check.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
Somebody just repaired this code and didn't commit it: `git diff <before>` and the new files in `git status` show the repair, `<before>` is the code before it. Take it as given that what it fixes was broken. Find the serious things the repair makes worse: what people could really run into that worked at `<before>` and now fails, hangs, crashes, loses data, lets someone in or gives another result.

Read the repair without its tests, the functions it changes and what calls them, by line ranges and in few calls. Ask of each part: which input, state or stored data worked until now and doesn't any more? Does a new check refuse something valid? What about a second run, two at once, a run after an error? Does it build, and do the callers still fit?

Change nothing. Style, missing tests and bugs that `<before>` had too don't count. For each finding: file and line, the trigger, what happened before, what happens now, and the shortest script or test that would show it. Say "none" if nothing got worse.
