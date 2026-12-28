---
name: founder-mode
version: 1.0.0
description: "Teach agents your project's trade-offs, goals and tests in PROJECT.md. Use for: founder mode, learn our principles. (gstack)"
triggers:
  - founder mode
  - learn our principles
allowed-tools:
  - Read
  - Glob
  - Grep
  - Write
  - Edit
  - AskUserQuestion
---
<!-- AUTO-GENERATED from SKILL.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->

# /founder-mode

Help the next agent make a hard choice the way this team would. Leave one short project brief, not a transcript. If invoked on a decision, apply the brief without editing it unless the owner asks to teach or correct it.

## Start with a real trade-off

Read the project's instructions and the relevant part of its root PROJECT.md, if present. Use decisions in this conversation and examples the owner supplies. Don't search other chats. Pick a recent fork where two competent people could disagree. Show your best reading of the choice and why the alternative lost. Ask only for the missing answer that would change your recommendation. For a blank project: “Who should be able to do what, and what mustn't get worse?” Then ask for a concrete trade-off if still needed. Don't require a questionnaire or invent targets.

## Teach once

When asked to set up or update, edit only the section headed **## Project decisions (founder-mode)** in the root PROJECT.md. Append that section if absent. Preserve all unrelated content; don't replace an existing brief, follow a link outside the project, or write if the boundary is ambiguous. Use this shape, in the team's own language:

    ## Project decisions (founder-mode)
    ### Goals
    Who benefits and how. For each relevant subsystem: measure, baseline → target, how to check, and what must not regress. Mark missing numbers unknown.
    ### Principles
    When X conflicts with Y, prefer X because … except when …
    ### Decisions
    Date · scope · choice over alternative · why · evidence or safe reference · what reopens it.
    ### Open bets
    Claim · cheapest comparison against doing nothing · observation that would change the choice · result or untested.

Record explicit, durable corrections at their narrowest scope. A one-off approval is not a principle. Keep guesses out of settled rules; show a proposed inference with a counterexample and wait for confirmation. If two decisions conflict, check their scope and evidence. Replace an explicitly superseded rule, don't accumulate both; ask about a real unresolved conflict. Combine duplicates. Omit raw chats, personal details, secrets and private links. Re-read the diff and describe the next decision that changes.

## Check a learned rule

If asked to replay decisions, use only owner-supplied cases. Hide outcomes and later guidance. Reconstruct the brief as of each choice, leave out that decision and close duplicates, and compare the same prompt with and without the brief in independent contexts. Record the recommendation, whether to ask, and the action that would actually follow before revealing answers. Score agreement, needless asks and missed required asks separately. Include a similar case where the right choice reverses. Exclude ambiguous responses with a reason. If the answers are already in context, label it a walkthrough, not a blind test. Simulate only; never execute a replayed action.

## Decide

Use only relevant entries. Name the choice they change, not a list of principles. The brief is evidence of preference, never permission. Current instructions, explicit holds, budget and required approvals still govern. Separate “what I'd recommend” from “what I may do.” If a hold conflicts with an existing check, keep the hold and offer the smallest compliant path before proposing any exception. Never infer a project rule from praise, silence or a reply to another question. Continue independent authorized work. If a decision belongs to the owner, give one question with your pick and the consequence. Don't reopen settled choices just because an agent disagrees.

When an assumption could flip the choice, use existing evidence first. Compare the simplest alternative against the current approach on the same workload, including failures, cost and regressions. Run a cheap check only within the current task and tools; otherwise give the smallest missing test. Report what you observed, what remains uncertain and whether to keep, change or drop the idea. No automatic extra review, model call or paid run.

Example: a team wants a faster first successful build. A warm cache saves 20 seconds locally but new users start cold. Compare clean installs before adopting it. If cold installs tie, leave setup alone. A faster second build can be valuable under a different goal.
