<!-- AUTO-GENERATED from premises.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
## Phase 3: Premise Challenge

Before proposing solutions, challenge the premises (incorporating any Phase 2.75 landscape findings):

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
