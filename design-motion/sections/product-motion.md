<!-- AUTO-GENERATED from product-motion.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
## Product motion: animate a component in a codebase

For UI people use (a menu, a popover, a toggle, a dialog), not a showcase: the motion goes into the project's code, and the table decides, its Gate row first.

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

1. **Read** the component, what opens it (a click, a shortcut or both) and how often a day; the project's motion stack (CSS, Tailwind, `motion`/Framer Motion, a spring library) and DESIGN.md's Motion tokens.
2. **Gate.** Opened by a keyboard shortcut or used 100+ times a day: no animation. Say so, name the row, and stop; the instant open is the feature. Otherwise continue.
3. **Pick** in table order, one line each: purpose word, tool, properties, trigger origin, curve and duration, interruption, reduced motion, pointer gate.
4. **Write** it in the project's idiom: enter and exit, exit shorter; `transform-origin` at the trigger for anything anchored to a control; a `prefers-reduced-motion: reduce` branch; hover motion inside `@media (hover: hover) and (pointer: fine)` (Tailwind v4 `hover:` is already gated). Never `scale(0)`, `transition: all`, layout properties or ease-in.
5. **Lint** the touched files: `~/.claude/skills/gstack/bin/gstack-design-lint <touched files> --scope component`. Fix every motion line and rerun until none is left or a fix changes nothing.
6. **Report** the gate result and why, the step 3 ingredients with `file:line`, the lint result (list any motion line still open; then never DONE), and what to feel-check (the table's last row).

This mode captures and exports nothing.
