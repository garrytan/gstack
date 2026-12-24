### Removed
- **`/qa` and `/qa-only` are gone, because a plain request does as well for the same money.** @HARDER-TEST@ To test your app, ask your agent: "Test <address or command> like a user would. Report what you saw happen; don't fix anything yet." The numbers and what to do instead are in [Skills we deleted](docs/cut-skills.md).
- **Upgrading removes gstack's own `/qa` and `/qa-only` on every host.** A skill of your own with that name stays, a copy you edited moves to `~/.gstack/backups/skills/`, and saved test plans and reports stay where they are. If your CLAUDE.md or AGENTS.md still tells your agent to run `/qa`, gstack's skills point that out.

### Changed
- **The default install is nine skills instead of ten.** Unless you ask for more, gstack now suggests only `/office-hours`, `/review` and `/gstack-ship` by itself.
- **`/gstack-ship` no longer writes a test plan file for `/qa`.** `/plan-eng-review` still writes one, and `gstack-test-plan-find` prints it.
