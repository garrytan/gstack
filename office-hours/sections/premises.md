<!-- AUTO-GENERATED from premises.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
## Phase 2.5 & Phase 3: Related Design Discovery & Premise Challenge

### Phase 2.5: Related Design Discovery

After the user states the problem (first question in Phase 2A or 2B), search existing design docs for keyword overlap.

Extract 3-5 significant keywords from the user's problem statement and grep across design docs:
```bash
GSTACK_STATE_ROOT=$(~/.claude/skills/gstack/bin/gstack-paths --get GSTACK_STATE_ROOT); : "${GSTACK_STATE_ROOT:?gstack-paths failed; reinstall with ./setup or /gstack-upgrade}"
setopt +o nomatch 2>/dev/null || true  # zsh compat
grep -li "<keyword1>\|<keyword2>\|<keyword3>" "$GSTACK_STATE_ROOT"/projects/$SLUG/*-design-*.md 2>/dev/null
```

If matches found, read the matching design docs and surface them:
- "FYI: Related design found — '{title}' by {user} on {date} (branch: {branch}). Key overlap: {1-line summary of relevant section}."
- Ask via AskUserQuestion: "Should we build on this prior design or start fresh?"

If no matches found, proceed silently.

### Phase 3: Premise Challenge

Before proposing solutions, challenge the premises:

1. **Is this the right problem?** Could a different framing yield a dramatically simpler or more impactful solution?
2. **What happens if we do nothing?** Real pain point or hypothetical one?
3. **Existing code leverage:** What in the codebase already partially solves this?
4. **In startup mode:** Apply the startup diagnostic — is this the narrowest wedge, or are we building a platform before proving a feature?
5. **In builder mode:** Keep it light — "Is there a cooler or simpler angle you haven't considered?" Never kill the vibe.

Output premises as clear, numbered statements and ask the user to confirm via AskUserQuestion:

> Here are the premises I'm working from:
> 1. [Premise 1]
> 2. [Premise 2]
> 3. [Premise 3]
>
> Do these hold, or should we rethink any of them?

If the user pushes back on a premise, revise understanding and re-confirm before moving to Phase 4.
