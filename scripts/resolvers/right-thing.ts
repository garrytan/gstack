/**
 * {{RIGHT_THING}}: the check that a request is the right thing to build, shared
 * by /plan-ceo-review, /autoplan and its unattended driver. Every case behind it
 * is a real change that did what was asked and was taken back.
 */

export const generateRightThing = (): string => `**First find out whether this is the right thing to build,** from the code, the data, the logs, the docs and the git history:

- **What is really behind the request?** Follow what they noticed to its cause. The request may fix the place where it shows, not where it comes from.
- **What already does it?** Search for the behaviour, not the name, in this project and in the services and libraries it uses. A setting people can already turn that moves the same result counts too. If something does it, tell them, and use or extend it instead of building a second one.
- **Would a much smaller change be enough?**
- **Who loses something that works today?** List what the code accepts and does now in the place you change: every form of input, setting, file and command, and what people were promised. Say what happens to each.
- **Which rare cases slip past?** Follow each kind that passes through, and each step that can fail or stop halfway, to the end.

**What you find changes the plan, not only the notes.** People often answer just "do it", so what you recommend has to be right when they do. If the request, taken word for word, would take away something that works, do harm in a rare case or build a second copy, then plan the version that doesn't, and offer the word-for-word version as the other choice, with what it costs. A harm you list as a risk while your own steps still cause it isn't handled. That also goes for a fault in the existing code that your change builds on.`;
