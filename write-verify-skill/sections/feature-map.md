<!-- AUTO-GENERATED from feature-map.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
<!-- The feature map contract derives from pstack's create-verification-skill feature-map example (Lauren Tan, MIT), rethought and rewritten for gstack. See NOTICE.md. -->
## The feature map

The map is the record a verify skill is checked against: `features/README.md` beside the generated `SKILL.md`, and one file for each user-facing feature. A run through the easiest entry alone does not prove a feature the map lists with three ways in. Write it from the outside. Source paths, function names and implementation notes stay out of it. The maintain pass reads source. The map records what a person can do.

### `features/README.md`

Four parts, in this order:

1. **Baseline preconditions.** The state every recipe starts from: the URL, the disposable data folder, the seeded records, the tools on `PATH`, the Doctor command and what it must print. One line says that an instance this run did not start is never driven.
2. **Driving conventions.** How recipes are written and run. Start from the baseline unless the recipe says otherwise. Prefer accessible names to CSS or a position in the page. Take every command literally. Say which helper runs browser actions and which runs terminal actions. After a recipe changes seeded data, put the data back. Keep proof artifacts at cleanup.
3. **Proof and skip reporting.** What a proof holds on each surface: for a UI, a screenshot that shows which app it is, and the accessibility tree beside it; for a CLI, the command, stdout, stderr and exit code; for a change, a second read-only look at the stored value. Every artifact records its feature id and entry point. An unreachable path is reported with the command tried and the precondition that was missing. A skipped entry point is never reported as verified through another one.
4. **Features.** One link to each feature file, with a line on what it covers.

### One file per feature

Start with an H1 and one paragraph on what a person can do. Then exactly four H2s, in this order:

| H2 | Holds |
|---|---|
| `Behaviors` | Short ids, one line each. |
| `Ways in` | Every entry point a person has. |
| `Steps with <harness>` | `Preconditions:` first, then labeled steps that pair the action with the exact command and what to look for. |
| `Traps` | The things that cost a run its time or its validity. |

#### A short example

```markdown
# Reset a password

A person who forgot a password asks for a reset link by email and sets a new one.

## Behaviors

- `reset-request` sends a reset email for a known address.
- `reset-unknown` shows the same message for an unknown address and sends nothing.

## Ways in

- Choose `Forgot password` on the sign-in page.
- Run `app password reset <email>` in a terminal.

## Steps with app-verify

Preconditions:

- The app answers its Doctor check at `http://127.0.0.1:4173`.
- A user `lee@example.com` exists in the disposable data folder.

- **Request from the browser.** Choose `Forgot password` and enter the address. Run `./app-verify browser click --name "Forgot password"`, then `./app-verify browser fill --name "Email" --value lee@example.com`. A status named `Reset link sent` appears.
- **Proof.** Run `./app-verify mail last --format json`. stdout holds one message to `lee@example.com`.

## Traps

- The link expires 30 minutes after it is sent. Read the mail in the same drive.
- The same status appears for an unknown address. Prove `reset-unknown` from the mail log, not from the screen.
```

### What stays out

- Implementation detail. Name user paths, stable handles, the state a step needs, commands and observable proof.
- A recipe that depends on data the seed does not create. That is a trap, and the traps section says so.
- A claim that was not driven. In create mode, the handover names the mapped features that have not been driven yet.
