/**
 * {{RIGHT_THING}}: the check that a request is the right thing to build and that
 * no serious harm it finds stays in the plan, shared by /plan-ceo-review,
 * /autoplan and its unattended driver. Every case behind it is a real change that
 * did what was asked and was taken back.
 */

export const generateRightThing = (): string => `**First find out whether this is the right thing to build, and the right way,** from the code, data, logs, docs and git history:

- **What is really behind the request?** Follow what they noticed to its cause, and plan the fix there, not where it shows.
- **What already does it?** Search for the behaviour, not the name, here and in the services and libraries it uses. A setting that already moves the same result counts too. If something does it, tell them, and use or extend it.
- **Who loses something that works today?** List what the code you change accepts and does now: every form of input, setting, file and command, who else uses it, and what people were promised. What happens to each?
- **What do your own steps do once they run?** Follow each to the end: real amounts of data, odd values, two at once, stopped halfway, run again, on every system and on what is already stored there. Read what the code or service it relies on really does.

**Every serious harm you find changes the plan.** Serious means you can say who is hurt and by which step, not a vague worry. People often answer "do it", so your pick has to be right when they do: plan the version that gets them the result without the harm or a second copy, and offer the word-for-word request as the other choice, with its cost. If no version avoids it, leave that part out.

**When the plan is written, go through all you recommend once more:** which step prevents each harm? A risk section, a warning, an error where something used to work, a later check or an off switch doesn't. That they asked for it, it's rare, or the code you build on already does it is no excuse. If no step does, change the plan, and check what you added the same way. A harm may stay only if their own words show they know and want it, or if nothing breaks or gets lost and avoiding it costs more than the harm. Then tell them who it hits and why it stays.`;
