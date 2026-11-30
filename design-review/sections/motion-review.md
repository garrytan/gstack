<!-- AUTO-GENERATED from motion-review.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
## Motion review: /design-review motion

**Motion table**, gstack's one source of motion rules and numbers (`[id]` is the catalog tell a break files under):

| Row | Rule |
|---|---|
| Gate | Used 100+ times a day or opened by a keyboard shortcut (command palette, list navigation): none [motion-on-high-frequency]. Tens a day: 150ms or none. Rare (modal, onboarding): full. |
| Purpose | One word (orient, confirm, connect, focus, delight), else no motion. |
| Tool | CSS transition; keyframes for one-shot motion, never on rapid triggers [keyframes-rapid-trigger]; Web Animations API; the project's spring library. |
| Properties | `transform`, `opacity`, `filter`, `clip-path` only; no `transition: all`; blur 14px at most. |
| Origin | Popovers, menus, tooltips grow from their trigger [popover-center-origin]; modals stay centered. UI enters from `scale(0.95)` plus opacity, page reveals from 0.85 up, never `scale(0)` [scale-zero-entrance]; only lines and bars grow from zero. |
| Curve | ease-out `cubic-bezier(0.16, 1, 0.3, 1)` to enter and exit, ease-in-out `cubic-bezier(0.65, 0, 0.35, 1)` to move, `linear` if constant; never ease-in on UI [ease-in-ui]; DESIGN.md's tokens win; only a spring passes 1. |
| Duration | UI 100-150ms press and hover, 150-250ms controls and popovers, 300ms max; 250-400ms dialogs, drawers, sheets, toasts; website sections 50-700ms; showcase slower [slow-ui-duration]. |
| Spring | Drag, swipe, throw: keep the gesture's velocity, barely overshoot. |
| Interrupt | A retrigger retargets from the current value, never restarts. |
| Asymmetry | Exit at about 75% of enter; hover-out faster than hover-in. |
| Reduced motion | `prefers-reduced-motion: reduce`: no movement or scale; opacity and color stay. |
| Pointer | Hover motion only in `@media (hover: hover) and (pointer: fine)` [ungated-hover-motion]. |
| Feel check | Play it at 10% speed, retrigger it five times fast, then try keyboard and reduced motion. |

A full audit grades category 7 against this table. A `motion` run reviews the branch's motion code (rule 4 binds the audit only) and changes nothing:

1. **Scope:** `git diff <base>...HEAD` (base as in Diff-aware mode), hunks touching transitions, animations, keyframes, transforms, `:hover`, reduced-motion or pointer queries, or a motion library. None: **Approve**, stop.
2. **Lint:** `~/.claude/skills/gstack/bin/gstack-design-lint <changed files> --scope component`; each motion `LINT:` line is a finding.
3. **Walk the table** over each hunk, reading the whole file for what opens the motion (keyboard or pointer) and how often.
4. **Report** one table with columns Before (`file:line`, `[id]`, code as written), After (exact fix), Why (what the user feels), grouped feel-breaking, noticeable, polish; then what already follows the table.
5. **Verdict:** **Block** while a feel-breaking row stands (a Gate, Origin, Curve, Duration, Interrupt, Reduced-motion or Pointer break), else **Approve**. It is this review's own verdict, advisory to /gstack-ship.
