<!-- AUTO-GENERATED from worst-case.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
# Worst-case data pass

Use this section only for a worst-case request (`/qa worst-case`, `/qa-only worst-case`,
"worst-case data the member row"). It fills one named component or screen with the hardest
plausible data, checks it at hard sizes and reports what broke. /qa may add a dev-only
fixture and fix clear breaks; /qa-only changes nothing in the repository.

## 1. Data safety comes first

- Worst-case data enters only through in-memory or mock layers: the fixture file the demo
  data already comes from, a mock or stubbed API handler, component props or a story, or an
  in-memory store. Never write it to a database (local, shared or production), a database
  seed file included, and never send it to a remote API, staging included.
- If the screen gets its data only from a live database, a database seed or a remote API, stop before any
  write and use AskUserQuestion: A) add a small dev-only mock at the fetch boundary, B) skip
  the worst-case pass and report why. /qa-only skips and reports why. Never inject into a
  live-backed page: autosave, sync or an offline queue can send the values back.
- Swap data at the same boundary the demo data uses. Never fake a state by editing markup,
  copy or CSS; component and CSS changes wait for /qa's fix loop, after the report.

## 2. Map every rendered value

Read the component and its data path. Record one row per rendered value:

| Value | Rendered at (file:line) | Source | Type | Real limit | Mismatch |
|-------|-------------------------|--------|------|------------|----------|

The real limit comes from a schema or migration column, an API type or validator, or a
form `maxLength`; write "no limit found" when none exists. Mismatch names a frontend and
backend disagreement (input allows 100 characters, the column holds 50) or no limit on
either side.

## 3. Build the fixture and states

Read `references/worst-case-values.md` in the installed qa directory (the parent of this
section's `sections/` folder) in full. If it is missing, say so and use the value classes
it would cover: names, emails and URLs, labels and translations, counts, locale numbers,
long lists and missing optional fields.

Pick plausible values that fit each row's type and stay within its real limit. Build one worst-case
fixture next to the demo data, in the same format and loader. Spread the failures across
the first visible rows (the hardest value in row 1, one hard field per row) so one screen
shows them, and keep some rows ordinary. Add **empty**, **one** and **many** states (many
overflows the container and passes the first page when paging exists).

Dev-only switch (/qa): one URL parameter, `?qa-data=demo|worst-case|empty|one|many`, read
at that data boundary, so a state is a URL. It works only in development builds (the
framework's dev flag or `NODE_ENV !== 'production'`) and the production build must not
contain the fixture. An unknown value falls back to demo with a console warning naming the
valid values. If the app already carries gstack's variant switcher (a `variant-switcher.js`
copy with a gstack version header), also list the five states in it as that file
documents; never add the switcher for this pass alone.

/qa-only: create this repository's scratch folder outside it and keep the fixture there:

```bash
_WC_REPO=$(cd "$(git rev-parse --show-toplevel 2>/dev/null || pwd)" && pwd -P)
_WC_DIR="${TMPDIR:-/tmp}/gstack-worst-case-$(printf '%s' "$_WC_REPO" | cksum | cut -d ' ' -f 1)"
_wc_tree() { _x=':(exclude).gstack/qa-reports'; git -C "$_WC_REPO" rev-parse -q --verify HEAD; git -C "$_WC_REPO" symbolic-ref -q HEAD; git -C "$_WC_REPO" status --porcelain=v1 --untracked-files=all -- . "$_x"; git -C "$_WC_REPO" diff --binary -- . "$_x"; git -C "$_WC_REPO" diff --cached --binary -- . "$_x"; git -C "$_WC_REPO" ls-files -z -o --exclude-standard -- . "$_x" | (cd "$_WC_REPO" && xargs -0 cksum 2>&1); }
mkdir -p "$_WC_DIR" && [ ! -L "$_WC_DIR" ] && [ -O "$_WC_DIR" ] && chmod 700 "$_WC_DIR" && _WC_REAL=$(cd "$_WC_DIR" && pwd -P) || _WC_REAL=
case "$_WC_REAL/" in
  /) echo "WORST_CASE_SCRATCH: unavailable (not created, a symlink or not yours)" ;;
  "$_WC_REPO"/*) rmdir "$_WC_DIR" 2>/dev/null; echo "WORST_CASE_SCRATCH: refused (inside the repository; set TMPDIR outside it)" ;;
  *) git -C "$_WC_REPO" rev-parse --git-dir >/dev/null 2>&1 && _wc_tree > "$_WC_REAL/tree-before.txt"; echo "WORST_CASE_SCRATCH: $_WC_REAL" ;;
esac
```

The snapshot leaves out `.gstack/qa-reports`, the default report folder; a custom output
folder inside the repository will read as a change, so name it in the report. A refused or
unavailable scratch folder blocks the pass. Prefer a switch the app already has (an
earlier /qa run's `?qa-data=`). Otherwise, for local data only, inject in the browser: feed the fixture to
the page's own data layer (the response it fetches, a store or a mock hook it exposes) and
re-render. Replacing rendered
text in the page is the last resort; label those findings "text-only injection: layout
checked, plurals, initials and formatting not exercised".

## 4. Check every state

Check demo first, then worst-case, empty, one and many, at the real container width,
320 px, the widest layout, 200% zoom (half the CSS viewport at device scale 2), dark mode
and RTL when the app supports them (a dark theme, an RTL locale or `dir` handling).
Dark without an app toggle: `$B cdp Emulation.setEmulatedMedia '{"features":[{"name":"prefers-color-scheme","value":"dark"}]}'`
(Aside: `await pg.emulateMedia({ colorScheme: "dark" })`; its raw CDP is private). RTL without a locale switch: set
`document.documentElement.dir = 'rtl'` in the page. Screenshot each and read every screenshot.

Lint each URL-reachable state. In the same command, set `_WC_SEL` to the component's
selector, `_WC_READY` to a selector present once the state renders (the last row; the
empty-state container for empty), `_WC_WIDE` to the widest layout (`1920x1080`) and
`_WC_URL` to the state's address; `720x480` is 200% zoom of a 1440 px window:

```bash
~/.claude/skills/gstack/bin/gstack-design-lint --scope app --full-house --within "$_WC_SEL" --wait-for "$_WC_READY" --viewport 320x800 --viewport "$_WC_WIDE" --viewport 720x480 --url "$_WC_URL"
```

States injected only in the browser cannot be linted (it opens its own page); record
"design-lint not run: browser-injected state".

## 5. Report

List findings in three groups. Each names the value, effect (what the user sees), cause,
fix, file:line, and the state and width where it shows.

- **Broken:** information is lost or wrong: text cut with no way to read it, overlap,
  content past the viewport, "1 members", a crash or blank screen.
- **Ugly:** readable but degraded: awkward wraps, misaligned or uneven rows, a squeezed
  avatar or button.
- **Fragile:** holds today only by luck: a fixed width that fits the current longest value,
  a flex child without `min-width: 0`, no limit on either side.

Then **Decisions for you**: judgment calls with more than one reasonable fix (truncate or
wrap, paginate or virtualize). Give the list one choice id, `wc-` plus 4 random lowercase
letters or digits, number the calls 1, 2, 3 and letter their options a, b, c, so a reply
reads `wc-7k2q: 1b 2a` and cannot collide with another open ask. Then **Held up**: each
field that handled every state, with the values it was tested with.

## 6. After the report

- **/qa:** Broken findings, and Ugly findings with one obvious fix, enter Phase 7 as
  issues; each fix gets a regression test that uses the fixture. Decisions stay listed, not
  decided. Re-check every affected fixture state and viewport width before and after the fixes (comparing against the worst-case pass screenshots/findings — no exploratory Phase 5 evidence or browser health-score delta is required). Keep the fixture and switch as a regression
  fixture, committed as `test(qa): worst-case fixture for <component>`.
- **/qa-only:** compare the tree with the scratch folder's snapshot, then write the report:

```bash
_WC_REPO=$(cd "$(git rev-parse --show-toplevel 2>/dev/null || pwd)" && pwd -P)
_WC_DIR="${TMPDIR:-/tmp}/gstack-worst-case-$(printf '%s' "$_WC_REPO" | cksum | cut -d ' ' -f 1)"
_wc_tree() { _x=':(exclude).gstack/qa-reports'; git -C "$_WC_REPO" rev-parse -q --verify HEAD; git -C "$_WC_REPO" symbolic-ref -q HEAD; git -C "$_WC_REPO" status --porcelain=v1 --untracked-files=all -- . "$_x"; git -C "$_WC_REPO" diff --binary -- . "$_x"; git -C "$_WC_REPO" diff --cached --binary -- . "$_x"; git -C "$_WC_REPO" ls-files -z -o --exclude-standard -- . "$_x" | (cd "$_WC_REPO" && xargs -0 cksum 2>&1); }
if ! git -C "$_WC_REPO" rev-parse --git-dir >/dev/null 2>&1; then echo "WORST_CASE_TREE: unavailable (not a git repository)"
elif [ -L "$_WC_DIR" ] || [ ! -O "$_WC_DIR" ] || [ ! -f "$_WC_DIR/tree-before.txt" ]; then echo "WORST_CASE_TREE: unavailable (no snapshot from this run)"
elif _wc_tree | cmp -s - "$_WC_DIR/tree-before.txt"; then echo "WORST_CASE_TREE: unchanged"
else echo "WORST_CASE_TREE: CHANGED"; fi
```

  CHANGED is a contract breach: report the changed paths and do not try to restore them.
  Unavailable means the tree was not compared; say so, never report it as unchanged.
  Ignored files are outside the comparison.
