<!-- AUTO-GENERATED from unattended.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
## Unattended profile

`SESSION_KIND: unattended`: parent drives `~/.claude/skills/gstack/bin/gstack-autoplan` (DRIVER.md; docs/unattended.md) via artifacts, not prose. Phases self-close, Eng runs last, outside voice runs per DRIVER.md (`codex_reviews` enabled = consent; foreground only). Never invent restrictions without concrete named harm or default a narrower/restrictive option as recommended without named harm.

**The gate, unattended.** Never approve it on your own judgment: with no owner reply, the run stops at `status=gate_pending`. Record an owner's reply relayed to you yourself, never handing them the command: `gstack-autoplan answer --out <dir> --gate-rev <n> --reply "<reply>" --by agent:<id> --owner-reply-file <file of their words>`.

`gstack-artifact validate <dir>/run.json` is the completion check. End with
`GSTACK_RESULT: skill=autoplan status=<status> run=<dir>`.
