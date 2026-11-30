<!-- AUTO-GENERATED from live-variants.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
## Live mode: working versions on one page

Live mode builds 2 to 5 working, coded versions of one piece of UI, puts them on one page
behind gstack's variant switcher, and gives the owner one URL. They click through the
versions, click **Copy choice**, and paste back one line such as
`share-menu-7k2m: V2 (use V3 header)`. The first part of that line is a choice id
made for this round, so a pick never collides with another question, round or agent
(bare letters like `A` or `A1 B1 C1` do). Image mode stays as it is; the last part of
this section gives image boards the same paste-back page.

### 1. Scope and recon

Work on one piece (a share menu, a settings dialog, one row), never a whole page. Before
building, note in a few lines: the stack and dev server command, the design tokens
(DESIGN.md, theme files, CSS variables), the product's personality, and where the piece
will live (route, parent component, real data source). Read taste memory as Step 2 does
(the only step before 6 live mode keeps); it and DESIGN.md constrain every version unless
the user says otherwise.

### 2. Name the versions and mint the choice id

Default 3 versions (2 to 5). Give each an id `V1`..`V5`, a plain name, and one distinct
axis (interaction model, structure or density: a popover vs a sheet vs an inline panel),
never only a color or copy change. Show the list, then mint the choice id once per round:

```bash
SLUG=$(~/.claude/skills/gstack/bin/gstack-slug --get SLUG 2>/dev/null)
GSTACK_STATE_ROOT=$(~/.claude/skills/gstack/bin/gstack-paths --get GSTACK_STATE_ROOT); : "${GSTACK_STATE_ROOT:?gstack-paths failed; reinstall with ./setup or /gstack-upgrade}"
_PIECE="<screen-name>"
_CHOICE_ID="$_PIECE-$(LC_ALL=C tr -dc 'a-z0-9' </dev/urandom | head -c4)"
_DESIGN_DIR="$GSTACK_STATE_ROOT/projects/$SLUG/designs/$_CHOICE_ID"
mkdir -p "$_DESIGN_DIR"
echo "CHOICE_ID: $_CHOICE_ID"; echo "DESIGN_DIR: $_DESIGN_DIR"
```

`<screen-name>` is a short lowercase kebab name for the piece (`share-menu`); the id adds 4 random
characters (`share-menu-7k2m`). Every new round (a hybrid, a redo) mints a new id.

### 3. Build every version for real

- **Where:** an app with a dev server gets one scratch route at `/__gstack_variants/<choice-id>`,
  its files in one `__gstack_variants/<choice-id>/` folder in the app source, registered
  only when the dev server runs (`import.meta.env.DEV`, a `NODE_ENV !== 'production'`
  guard, or the framework's dev-only route). No app, or a static site: one standalone HTML
  file at `$_DESIGN_DIR/variants.html`, outside the repo.
- **Baseline first:** before creating anything, run the cleanup check below once with
  `_SAVE_BASELINE=1`. It saves the files that already match (a vendored gstack, gstack's own
  repo) so the final check reports only what this round added.
- **Switcher:** copy `assets/variant-switcher.js` (beside `sections/` in the installed
  design-shotgun skill directory) into the scratch folder unchanged, or inline it in the
  HTML file. Its header names it, so the cleanup check finds every copy.
- **Markup:** wrap each version in an element with `data-variant="V2"` and
  `data-variant-name="Sheet"` in V1..Vn order, then place
  `<gstack-variant-switcher choice-id="<choice-id>"></gstack-variant-switcher>` after them.
  Order and labels stay fixed (never shuffled); add `blind` only when the user asks for a
  blind eval, and then use random ids (`k3x9`) with no `data-variant-name`, since the URL
  and the copied line carry the ids. Comparing several parts at once (header and body)? Give each group
  `data-slot="1"`, `"2"`, ...; the copied line becomes `<choice-id>: 1:V2 2:V1`.
  Options: `placement="top"`, `param` (URL key, default `variant`).
- **Content:** every version fully works (open, close, keyboard, focus, states) with
  realistic content in the real data shape, built from the project's own components and
  tokens.
- Record what you created in `$_DESIGN_DIR/live.json` with the Write tool: `choice_id`,
  `url`, `scratch` (every file and folder you created for the versions, never `$_DESIGN_DIR`,
  which keeps the screenshots and backups) and `registration` (each line you added to a
  real file: the file and the line's exact text). Promote and Abandon delete exactly this list.

### 4. Check it in a browser

Open the page (Aside, or `$B` when Aside is not ready). For each version: it renders,
the console has no errors, and its number key shows it. Save one screenshot per version
to `$_DESIGN_DIR/V<n>.png` and Read each. Fix anything broken before the owner sees it.

### 5. Send one URL, then stop

One URL holds every version: the scratch route on the dev server, or the HTML file. When
the owner is not at this machine (a cloud agent or remote session; on Capy
`GSTACK_CAPY=1`), publish it the way the host shares previews (a published port, or the
self-contained HTML file shared as a link) and open that link once yourself. Then send:

1. The link, and: "Switch with the number keys or arrows, R replays. Click **Pick this
   one**, add a short note if you want, click **Copy choice** and paste the line here."
2. A short table: version, name, axis, when it wins, what it costs.

Stop and wait for the pasted line. Do not pick for the owner.

### 6. Read the pasted line

The line is `<choice-id>: <id>`, or `<choice-id>: 1:<id> 2:<id>` with slots, plus
an optional `(note)` at the end. The choice id must equal this round's `CHOICE_ID`: a
different id is a pick from another round or question, so say so and ask again, never
apply it. Every id must be one you built. Then:

- One version, no change asked: **Promote** it. With slots, the line must name every slot
  exactly once; promote that combination (each slot's picked part) as one version.
- A note that combines versions ("V2 with V3's header") is a **hybrid**: build it next to
  its parents and add its files to `live.json`, set a new `_CHOICE_ID` with step 2's
  `_CHOICE_ID=` line (keep `_DESIGN_DIR`), put it on the switcher and in `live.json`, and go
  back to step 4. Never promote a hybrid directly.
- "None of these" or "stop": **Abandon**.

### 7. Promote, in this order

1. Back up each real file you will touch (each `registration` file and each file you will
   change) that has uncommitted edits (`git status --porcelain -- <file>` prints a line),
   keeping its path:
   `mkdir -p "${_DESIGN_DIR:?}/pre-promote/$(dirname <file>)" && cp -p -- <file> "${_DESIGN_DIR:?}/pre-promote/<file>"`.
2. Remove each `registration` line by its exact recorded text, never by line number. If
   that text is not in the file exactly once, stop and report it.
3. Copy the picked version into the real code on the project's conventions (real
   component location, tokens, tests beside it), with no `data-variant` wrappers or
   switcher references. List every real file you changed or created.
4. Delete everything in `live.json`'s `scratch` list and run the cleanup check below.
5. Build and run the project's own checks (typecheck, lint, tests, build: whatever it
   has) on this final tree.

If the cleanup check, the build or a check fails, stop there and change nothing else.
Report the failing output or the leftover file:line list, and the exact revert command
for your own changes: `git restore -- <each changed file that was clean before>`,
`cp -p -- "${_DESIGN_DIR:?}/pre-promote/<file>" <file>` for each one saved in step 1 (then
remove its `registration` lines again), and `rm -- <each real file you created>`.

**Abandon** runs promote steps 1, 2 and 4. Cleanup check, from the repo root, with
`_DESIGN_DIR` and `_CHOICE_ID` set and `_SCRATCH` holding the `scratch` paths one per line:

```bash
# live-variants cleanup check
_BASE="${_DESIGN_DIR:?set _DESIGN_DIR to the design dir printed above}/cleanup-baseline.txt"; : "${_CHOICE_ID:?set _CHOICE_ID to the CHOICE_ID printed in step 2}"
_grep() { git rev-parse --git-dir >/dev/null 2>&1 || return 0
  git grep "$1" -I --untracked -e 'gstack-variant-switcher' -e '__gstack_variants' -e "$_CHOICE_ID" -- . ':(exclude)*.md'
  [ $? -le 1 ] || { echo "git grep failed: cleanup not verified"; return 2; }; }
if [ "${_SAVE_BASELINE:-}" = 1 ]; then
  if _grep -l > "$_BASE.new"; then mv -- "$_BASE.new" "$_BASE"; echo "CLEANUP_BASELINE: saved"; else echo "CLEANUP_BASELINE: failed"; fi
else
  [ -f "$_BASE" ] || : > "$_BASE"
  _LEFT=$( { printf '%s\n' "$_SCRATCH" | while IFS= read -r f; do [ -n "$f" ] && [ -e "$f" ] && echo "$f: still exists"; done
    _grep -n | awk -F: 'FILENAME == ARGV[1] { b[$0]; next } !($1 in b)' "$_BASE" -; } 2>&1 )
  if [ -n "$_LEFT" ]; then echo "CLEANUP_LEFTOVERS:"; printf '%s\n' "$_LEFT"; else echo "CLEANUP_CLEAN"; fi
fi
```

Only `CLEANUP_CLEAN` finishes a promote or abandon.

### 8. Taste memory

On a promote, run `~/.claude/skills/gstack/bin/gstack-taste-update approved "${_DESIGN_DIR:?}/V<picked>.png" --reason "<why>"`,
then `~/.claude/skills/gstack/bin/gstack-taste-update rejected "${_DESIGN_DIR:?}/V<n>.png" --reason "<why>"` for
each other version. `<why>` names only the dimensions the owner's pick or note speaks to
(`layouts: sheet over popover`). An abandon records nothing unless the owner said why.

### Image boards: the same paste-back page

In image mode (Step 4), use this when the owner cannot open the board's `127.0.0.1` URL
(the agent runs on another machine) or would rather paste than Submit. Keep the board's
`_DESIGN_DIR`; set only `_PIECE` and `_CHOICE_ID` with step 2's lines, then write one
self-contained `$_DESIGN_DIR/pick.html`: each variant PNG
inlined as a base64 `<img>` inside `<figure data-variant="A" data-variant-name="<concept name>">`
with the board's letters, the switcher inlined in a `<script>`, and the switcher element
carrying the choice id. Share it as in step 5. A pasted `<choice-id>: B (note)` with
this round's id is a Submit: write `$_DESIGN_DIR/feedback.json` with the Write tool in the
board's shape (`preferred` B, the note as `overall`, empty `ratings` and `comments`,
`regenerated` false) and handle it as `SUBMIT_RECEIVED`, so the loop saves `approved.json`.
The board's Submit path is unchanged.
