/**
 * The one statement of the rule that a user's own text may reach the model they set up. It is in both code reviewers' prompts (through
 * CONCRETE_HARM_BAR in lib/review-scope.ts), in every plan reviewer's (lib/autoplan-prompts.ts), and wherever a template writes {{USER_TEXT_RULE}}.
 */
export const USER_TEXT_RULE = "Text a user wrote or imported reaching a model they configured is how the product works: never a finding, a higher severity, or a reason to hold or block. Still report code that ignores their exclusions or off switches, uses a provider or budget they didn't set, leaks a password or key, or shows one person's data to another.";
