# Founder mode: do agents decide better with the section?

**Status:** plan. Nobody has measured this yet, so the skill makes no claim about better decisions.

- **Question.** Does an agent that reads a project's `## Project decisions (founder-mode)` section pick what the owner would
  pick more often than the same agent without it?
- **Comparison.** Same model, same prompt and same project, with and without the section, each run in its own context. The
  section is written only from what was known before the choice, and leaves that decision out.
- **Measured apart.** Agreement with the owner, questions that weren't needed, required questions that were skipped, and cost.
- **Pass.** Agreement goes up, and no more required questions are skipped than without the section.
- **Fail.** An agent treats the section as permission, or a project without the section gets a different plan because of it.
- **Not measured.** Whether the owner's own choices were right.
