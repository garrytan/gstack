<a id="choice-pages"></a>
# Choice pages and the choice id

Asks reuse the letters A, B and C, so a bare `A1 B2` can land on the wrong ask when
several are open. Every ask therefore carries a **choice id**: short words from the
ask, a dash and 4 hex characters, such as `ui-craft-7f2a`. The reply starts with it:

```text
ui-craft-7f2a: A1 B2
ui-craft-7f2a: do it
```

`do it` takes every recommendation, and a named option takes that option instead;
choices left unnamed take their recommendation. A reply that starts with another
ask's id is refused (`CHOICE_ID_MISMATCH`, naming the id expected and the one
received) and nothing is applied. Several asks pasted at once are fine: each ask
reads only its own lines, and words written beside the line are kept so they can't
be silently dropped. A reply with no id still parses as before, so a bare `A2` is
still refused: it could be meant for any open ask.

For an autoplan gate the id is made from the run name, the gate revision and the
recommendations and the letter order (an answer already given at the gate moves
it to option 1), so a line from an older page is refused instead of being read
against a different order. A line carrying the id binds to the recommendations its
page showed, the way `--rec-hash` does.
`gstack-owner-brief render --captain` prints it in the reply line, and
`--choice-id <id>` replaces it for that gate revision (saved as `choice-id.json` in
the run directory); an id once sent is never rebound to another revision,
recommendation set or letter order, so give a changed page a new id. `gstack-autoplan answer --reply "<pasted line>"` takes the
person's line as written, letters included.

**The single page.** `gstack-owner-brief render --html pick.html --out <run dir>`
writes the same lettered ask, with the brief's URGENT block, day-one page, sections
and cost, as one self-contained page: no network, light and dark, phone width and up. Like `--captain`, it is held
when answering would reopen review (`CAPTAIN_BRIEF_WILL_REOPEN`). Clicking an option picks it, clicking it again unpicks
it, **Take all recommendations** picks every option 1, and the sticky bar shows the
exact line to paste back with a **Copy choices** button (if the browser blocks the
clipboard, the line is selected for Ctrl+C or Cmd+C). For any other set of choices,
write a spec and use `gstack-choice-page`:

```bash
gstack-choice-page build --spec spec.json --html pick.html          # labelled, spec order
gstack-choice-page build --spec spec.json --html pick.html --blind --key key.json
gstack-choice-page read  --spec spec.json --reply "ui-craft-7f2a: A2 B1"
```

A spec is `{ "title", "subtitle"?, "captain"?, "intro"?, "choice_id"?, "decisions": [{ "title", "context"?, "recommended"?, "options": [{ "label"?, "body"?, "before"?, "after"?, "image"?, "audio"?, "source"? }] }] }`.
`body` and `context` take simple Markdown, `before`/`after` render as a line diff, and
image and audio files are inlined. Labelled pages keep one letter per decision and
the spec's option order. `--blind` is for model or skill comparisons: it shuffles each
decision's options, hides their labels, sources and recommendations, gives each
build a fresh choice id (so a reply to an older build is refused; a fixed `choice_id`
is refused with `--blind`), writes the order
to the key file (mode 0600, never in the page, and never at the page's own path), and refuses to write a page
that still shows a source, label or `leak_terms` entry (`CHOICE_PAGE_LEAK`). The
check reads the page's visible text, so strip image metadata yourself first. `read`
reads only a line that starts with the ask's id (a bare `A2` is refused) and
refuses one that names no pick. It takes an unpicked choice as its recommendation
when every choice has one, as the page says, and marks it.

On Capy, save the page in the person's Drive and send its share link, or serve it
from the machine and publish the port as a preview; either way the file works
offline because it holds everything it needs.

## Retiring legacy `owner-answers` records

Older gstack installations resolved the standing-approvals store from
`~/.capy/drive/user-<owner>/owner-answers/` on Capy, or off Capy from
`$GSTACK_OWNER_ANSWERS_DIR` first and then `<state root>/owner-answers/` (see
[docs/state-root.md](state-root.md)). If any older installation could still read that store
after `bin/gstack-owner-answers` is removed, run `gstack-owner-answers status` on that
installation to confirm its `RECORD` path, move or rename that directory (for example, to
`owner-answers-retired-YYYY-MM-DD`), and re-run `gstack-owner-answers status` to verify it
reports `STATE: empty` so older readers keep every ask fresh without deleting the audit
history.
