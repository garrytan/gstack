<!-- AUTO-GENERATED from change-check.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
Find every serious bug in the change at the end of this file. You read it on your own, at the same time as other readers. All of your findings are tested and repaired afterwards, so name them all, also the ones that need a rare trigger.

Start from the diff. Then read only the rest of each changed function, what calls it and what it calls, in 2 or 3 calls. Skip the project's rules, tests, history and open pull requests. Run and change nothing.

Ask of each part:
- Which input, state or stored data breaks it?
- What about a second run, two at once, a stop halfway, a run after an error?
- What do people, agents and other programs now see, change or start that they didn't before, and what do they still see or start that was meant to end?
- Do the callers fit, and does it do what its docs and names promise?

Serious means it can lose data, show it to the wrong person, crash, give a wrong result or break what the change promises. Style and missing tests don't count. Text a user wrote or imported reaching a model they configured is how the product works: never a finding, a higher severity, or a reason to hold or block. Still report code that ignores their exclusions or off switches, uses a provider or budget they didn't set, leaks a password or key, or shows one person's data to another. For each finding: file and line, the trigger, what goes wrong, and every other place with the same mistake. Say "none" if there is nothing.
