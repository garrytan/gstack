/**
 * {{RIGHT_THING}}: the check that a request is the right thing to build and that
 * no serious harm it finds stays in the plan, shared by /plan-ceo-review,
 * /autoplan and its unattended driver. Every case behind it is a real change that
 * did what was asked and was taken back. {{RIGHT_THING:harm-wins}} (/autoplan) says
 * which rule wins when a harm and the request pull apart, and {{RIGHT_THING:read-back}}
 * checks the written plan for harms it names and keeps.
 */

const QUESTIONS = `**First find out whether this is the right thing to build, and the right way,** from the code, data, logs, docs and git history:

- **What is really behind the request?** Follow what they noticed to its cause, and plan the fix there, not where it shows.
- **What already does it?** Search for the behaviour, not the name, here and in the services and libraries it uses. A setting that already moves the same result counts too. If something does it, tell them, and use or extend it.
- **Who loses something that works today?** List what the code you change accepts and does now: every form of input, setting, file and command, who else uses it, and what people were promised. What happens to each?
- **What do your own steps do once they run?** Follow each to the end: real amounts of data, odd values, two at once, stopped halfway, run again, on every system and on what is already stored there. Read what the code or service it relies on really does.`;

const LAST_LOOK = `**Every serious harm you find changes the plan.** Serious means you can say who is hurt and by which step, not a vague worry. People often answer "do it", so your pick has to be right when they do: plan the version that gets them the result without the harm or a second copy, and offer the word-for-word request as the other choice, with its cost. If no version avoids it, leave that part out.

**When the plan is written, go through all you recommend once more:** which step prevents each harm? A risk section, a warning, an error where something used to work, a later check or an off switch doesn't. That they asked for it, it's rare, or the code you build on already does it is no excuse. If no step does, change the plan, and check what you added the same way. A harm may stay only if their own words show they know and want it, or if nothing breaks or gets lost and avoiding it costs more than the harm. Then tell them who it hits and why it stays.`;

const HARM_WINS = `**No serious harm stays in your pick. This beats every other sentence here, the request's own words and how it works today.** Serious means you can say who loses what through which step: something that works today, data, privacy or money.
- **Keep what they want and change how.** Replace the step, or ship it when it's safe: release and order are part of your pick. Name the test that proves no path leads to the harm. If nothing prevents it, leave it out and list it under \`### What it won't do yet\`: \`- Asked for: <what>; leave out: <who loses what>\`.
- **If it rests on a guess,** check it now, or make that check step 1 and let the rest wait.
- **Everything else stays as they asked,** tests included, for everyone and from the moment they named. What simply comes with getting it (more editors, more mistakes) is no harm.`;

const READ_BACK = `**Then read the file back as someone who only answers "do it".** Where a line admits such a harm, also in code you leave alone, change the pick, however rare, old, asked for or easy to repair it is. A choice, a warning or a later fix prevents nothing.`;

export const generateRightThing = (args?: string[]): string => args?.[0] === 'read-back' ? READ_BACK : `${QUESTIONS}\n\n${args?.[0] === 'harm-wins' ? HARM_WINS : LAST_LOOK}`;
