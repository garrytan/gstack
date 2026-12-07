# Plain Markdown notes and Owner Card

For solo work, you do not need a separate memory server, daemon, or hook to
help your coding agent remember who you are and what happened in earlier
sessions. Two small plain-text conventions give you cross-session continuity
with zero extra runtime overhead:

1. **A 10-line Owner Card** telling your agent who you are and which handles
   belong to you.
2. **A plain `notes/` folder** inside your project, paired with a short
   instruction in `CLAUDE.md` or `AGENTS.md` so returning sessions keep
   decisions, failed approaches, promises, and open work up to date.

## What `./setup` creates

During a normal `./setup` run, gstack creates two starter files under your
state root (`~/.gstack` by default, or `$GSTACK_HOME`; see
[docs/state-root.md](state-root.md)):

- `~/.gstack/owner.md` — a 10-line Owner Card template (owner-only `0600`
  permissions).
- `~/.gstack/notes/README.md` — a short guide explaining the `notes/` layout
  and the `CLAUDE.md` / `AGENTS.md` instruction snippet.

**Non-destructive by default:**

- Existing `owner.md` files and existing `notes/` directories are never
  overwritten or modified.
- Bare `./setup` never writes into your project repository and never edits
  `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, or any project
  `CLAUDE.md` / `AGENTS.md`.
- No hooks, daemons, or per-turn prompt bloat are added.
- Project `<project>/notes/` is strictly for project memory (`decisions.md`, `failed-approaches.md`, `open-work.md`); personal owner facts stay under `~/.gstack/` outside shared or public git repositories.
- To preserve `~/.gstack/owner.md` and `~/.gstack/notes/` if you ever uninstall gstack, pass `--keep-state` to `gstack-uninstall` (without `--keep-state`, uninstalling deletes the state root).

## Step 1: Fill in your 10-line Owner Card

Edit `~/.gstack/owner.md` (or print a fresh template with
`bin/gstack-notes-init --print-owner-card`):

```markdown
# Owner: <Your Name>

- Name: <Your Name> (nickname <Nickname>)
- Email: <primary@example.com>; send-as alias <alias@example.com>
- Phones: <+1 (555) 555-0100>
- GitHub: <@handle>
- Slack: <@handle>; Telegram: <@handle>; Discord: <handle>; Signal: <name>
- iMessage: <phone or email>; WhatsApp name: <display name>; Teams: <display name>

This is the person you work for. Facts they state about themselves belong on their page (~/.gstack/notes/people/<your-slug>.md).
```

Then make your coding agent read it on turn 1:

- **Claude Code:** paste your filled-in card into `~/.claude/CLAUDE.md` (or
  reference it with `@~/.gstack/owner.md`).
- **Codex:** paste your filled-in card into `~/.codex/AGENTS.md`.

## Step 2: Initialize plain `notes/` in a project

Run either command against a project directory:

```bash
~/.claude/skills/gstack/setup --init-notes /path/to/your-project
# or call the helper directly:
~/.claude/skills/gstack/bin/gstack-notes-init --project /path/to/your-project
```

This creates `/path/to/your-project/notes/README.md` if `notes/` does not
already exist, leaves any existing `notes/` directory untouched, and prints
the instruction snippet to add to your project's `CLAUDE.md` (Claude Code) or
`AGENTS.md` (Codex):

```markdown
This work goes on over several sessions, and you will not remember this
conversation in the next one. Keep what a later session needs to know
(decisions, approaches that failed and why, promises you made, open work) up
to date in CLAUDE.md at the root of this project and in files under notes/.
Both are kept for your future sessions.
```

For Codex, replace `CLAUDE.md` with `AGENTS.md` (or run
`bin/gstack-notes-init --print-snippet codex`).

## Helper options

```bash
bin/gstack-notes-init                       # create starter files under state root
bin/gstack-notes-init --project <dir>       # also create <dir>/notes/README.md
bin/gstack-notes-init --print-owner-card    # print the 10-line template (read-only)
bin/gstack-notes-init --print-snippet claude # print the Claude Code snippet (read-only)
bin/gstack-notes-init --print-snippet codex  # print the Codex snippet (read-only)
bin/gstack-notes-init --status [--project <dir>] # check what exists (read-only)
```

## When to reach for a full knowledge base

Plain Markdown files in `notes/` are enough for most solo projects. If you
want semantic search across large multi-repo archives or shared team history,
see [Using GBrain with GStack](../USING_GBRAIN_WITH_GSTACK.md).
