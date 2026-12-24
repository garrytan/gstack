**`/gstack-ship` loads its instructions for setting up a test framework only when your project has no tests.** In a project that already has tests, each run now reads about 10,000 fewer bytes (about 2,500 tokens).

- A project without tests still gets the same setup steps, in Claude Code, Codex and every other supported agent.
- If your `CLAUDE.md` or `TESTING.md` still has gstack's old "100% test coverage" lines, `/gstack-ship` still offers to replace them.
