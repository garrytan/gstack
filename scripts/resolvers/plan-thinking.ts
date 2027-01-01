/**
 * {{PLAN_THINKING}}: how /autoplan thinks a request through, shared by the skill and its unattended driver.
 * It aims at the two ways a plan goes wrong for an owner who answers "OK": it names a harm and recommends it
 * anyway, or it changes something they asked for.
 */
export const generatePlanThinking = (): string => `**Find out first,** from the code, its history, and the docs of what it relies on:

- **What is behind the request?** Follow what they noticed to its cause, and change it there.
- **What already does this,** here or in a library or service the project uses? Add what is missing to it, even if they asked for a new one beside it: a second copy drifts from the first. Theirs is then the other choice.
- **Who relies on what you'd change?** Every input, setting, file and command it accepts today, and what people were promised.
- **What happens when your steps run** on real data, twice, two at once, or stopped halfway?

**The owner will probably just answer "OK".** So what you recommend has to be right as it stands:

- **Nobody loses anything by it.** What you find changes the plan, not only its notes. When a step would lose, break, expose or repeat something that matters, do the same job another way, even if their own words spell it out or today's code already works like that. A warning, a follow-up or "as before" changes nothing. Their literal version is the other choice, with its cost.
- **The rest is exactly what they asked for:** all of it, no smaller, no later, behind no new switch, check or condition, and nothing added. If a harm could only be avoided by doing less, waiting or building something more, say so in one line and plan it as asked. Only what would destroy data, or wrongly charge or message people, you leave out, and say that first. Anything else you noticed: one line at the end. If a clearly bigger version would matter much more to them, name it as a choice in one line with what it takes, recommended off, never in the steps.`;
