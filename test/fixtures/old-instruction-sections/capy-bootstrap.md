## gstack (Software Factory)

At the start of each session on a Capy cloud machine, load the `gstack` skill and run its installation check (`bash scripts/install.sh --check`, resolved relative to the `gstack` skill's `SKILL.md`) before starting work. If the check fails, follow the skill's session-start steps; treat a session with no `gstack: ok` line from this machine as having no gstack and run no gstack workflow. Repeat this check on each separate task machine.

Read `factory.md` once per session for the Software Factory workflow rules (plan new functionality with `/autoplan` including a zero-LLM baseline check, run `/gstack-ship` to a verified receipt before calling a PR ready, use a different provider model family for outside-voice reviews and eval judges, and keep plain Markdown `notes/` + your 10-line Owner Card up to date).

- **Merge policy (safe default):** Never merge a pull request without the user's explicit approval in the conversation. Stop at a verified `READY` PR and wait for the user's word.
- **Work autonomously, ask plainly:** Keep working on scoped tasks without asking whether to continue; stop only for a product decision, spend over your stated cap (or before starting paid cloud resources or paid evals when no cap is set), access, or credentials. Never rotate keys automatically or expose secrets.
