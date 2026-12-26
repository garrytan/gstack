**`/review` no longer starts over after each fix.** It used to read the whole diff again, with both extra readers, every
time it changed something. Now it proves each fix with a test or a run that failed before and passes now, and reads its
own patch once. A second model looks at the patch only if the fix touched the part that can do lasting harm.

- The two extra readers start only when the agent can name what a revert wouldn't undo, or when you ask for them. Being
  unsure isn't enough.
- `/review` still has no limit on rounds, time or money.
