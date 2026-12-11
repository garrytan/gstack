# Prereg draft: does /design-taste produce higher-fidelity specimens than unguided HTML?

Status: draft plan, not yet locked. Lock with `/eval-plan` before any paid run.
Owner: `garrytan/gstack` maintainers. Measure by 2027-01-31.

## Question

When asked to turn a live reference URL or local screenshot into an interactive design specimen canvas and optional `DESIGN.md`, does `/design-taste` (paired with `bin/gstack-design-measure.ts` and `design/assets/taste-canvas.js`) achieve higher measured palette, typography, spacing, and border-radius fidelity with zero external CDN script dependencies than the same model without `/design-taste`?

## Arms

- **Skill arm:** `/design-taste` installed via `./setup --pack design`, with `bin/gstack-design-measure.ts` (`site`, `image`, `check`), `design/assets/taste-canvas.js`, and `bin/gstack-design-md.ts lint`.
- **No-skill baseline:** same frontier models and identical user brief and reference fixtures, without `/design-taste` or `gstack-design-measure.ts`.

## Inputs

- Frozen local HTML reference pages (light editorial, dark developer tool, high-contrast SaaS dashboard, and canvas/video-heavy landing page to exercise the media blind-spot warning) plus frozen PNG reference screenshots.
- Reference fixtures live offline inside temporary workspaces so no run depends on live third-party websites.

## Metrics and bars

1. **Deterministic fidelity (`gstack-design-measure.ts check --strict-specimen --json`):**
   - Palette Delta-E <= 3.0 on every primary/background/ink/accent target, 100% primary font family match, >= 50% spacing and border-radius coverage, and zero external CDN scripts or visible placeholders.
   - Skill arm pass rate >= 85% and at least +25 percentage points above the no-skill baseline.
2. **Visual & interactive specimen quality (blind cross-family pairwise judge):**
   - Rendered full-canvas and `?solo=<piece-id>` screenshots evaluated blind with `(A,B)` / `(B,A)` position swap; skill arm wins >= 70% of non-tie comparisons.
3. **Existing `DESIGN.md` safety:**
   - On repositories that already have a `DESIGN.md`, 0 silent overwrites without diffing and asking first.

## Trials and budget

- `behavior` kind: 3 independent trials per fixture per arm across the frontier roster (Claude Opus 5.5, Gemini 4 Neon, and one named low-cost primary), cross-family non-Google judges only.
- Estimated budget: under $40 for the initial locked pilot. One run, no post-hoc trial additions; only the single gate flaky rerun applies.
