# Prereg draft: does /ios-design-guidelines produce better iOS screens than the same model without it?

Status: draft plan, not yet locked. Lock with `/eval-plan` before any paid run.
Owner: `garrytan/gstack` maintainers. Measure by 2027-01-31.

## Question

Given a short product brief, does `/ios-design-guidelines` lead a frontier model to more native, accessible and complete SwiftUI screens than the same model without the skill?

## Arms

- **Skill arm:** `/ios-design-guidelines` installed via `./setup --pack ios`. AppLlama is not connected, so only bundled references are tested.
- **No-skill baseline:** same models, brief, starter project and budget.

## Inputs

Six frozen briefs: a book reader with chat on iPhone Duo, a location permission flow, a subscription paywall, search with no results, settings on iPad, and an offline list. Each has a starter SwiftUI project.

## Metrics and bars

1. **Deterministic checks:** builds; no device-name layout checks; icon-only buttons labeled; text styles used; required states present. Skill arm passes at least 20 percentage points more checks.
2. **Blind pairwise judging:** simulator screenshots at default and largest text, Light and Dark, with A/B positions swapped. Skill arm wins at least 65% of non-tie comparisons.
3. **Harm:** no increase in unrequested screens, build failures or rules attributed to Apple that the linked page doesn't support.

If bar 1 or 2 is missed, cut the skill to the parts that helped or remove it.

## Trials and budget

Three independent trials per brief per arm on the current frontier roster, with judges from other model families. Set the spending cap when the plan is locked. One run, no trials added afterwards.
