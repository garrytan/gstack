# Build something new: try it, move it, break it, check it, remember it

When you build a new piece of UI with an agent (a share menu, a settings
dialog, a row in a list), the agent usually makes one guess and ships it. You
fix it by hand, the animation feels generic, the layout breaks on the first
long name, and next week a new session makes the same mistakes again.

This page is a five-step loop that fixes each of those. Step 3 (`/qa`) is in
the default Core-10 install; the design steps (`/design-shotgun`,
`/design-motion`, `/design-review`) live in the opt-in `design` pack and
`/learn` lives in `ops` (report-only `/qa-only` lives in `dev-tools`).

> **Prerequisite:** Add these opt-in skills without replacing saved packs using `~/.claude/skills/gstack/setup --add-include design-shotgun,design-motion,design-review,learn` (or set your active pack list with `~/.claude/skills/gstack/setup --pack design,ops`).

| Step | Say this | What you get |
|---|---|---|
| 1. Try a few real versions | `/design-shotgun live` | 2 to 4 working versions in your app, one page to flip between them, and a pick you paste back |
| 2. Decide how it moves | `/design-motion` (product mode) | whether it should animate at all, and if so the code for it |
| 3. Throw the worst data at it | `/qa worst-case` | long names, empty lists and huge numbers, and a report of what broke |
| 4. Check the motion before the PR | `/design-review motion` | a Before / After / Why table and an Approve or Block verdict |
| 5. Remember what you corrected | `/learn taste` | your corrections written into DESIGN.md as rules, after you approve them |

The idea comes from Emil Kowalski's "Build Something New" workflow at
[aiforui.dev/build-something-new](https://aiforui.dev/build-something-new).
gstack's versions are written from scratch and fold into skills it already
has; nothing from that project is copied or run.

## 1. Try a few real versions: `/design-shotgun live`

Pictures can show you how something looks, but not how it feels: you can't
click a screenshot, tab through it or watch it open. Live mode builds working
versions in your real app instead.

> /design-shotgun live: should the share menu be a modal or a popover?

gstack builds each version on a throwaway page that only exists while your dev
server runs, each one different on a named axis (modal vs popover, not just
blue vs green). You get one URL. Open it, switch versions with the keys 1 to N
or the arrows, press R to replay the opening, and click the one you want. The
page gives you a pick line to paste back, and the line starts with a choice ID
so it can never be confused with an answer to a different question:

> pick:share-menu-7k2m V2

You can add a short note to the pick (for example "use V3's header"), but
mixing two versions is a new round, not a pick. gstack moves the winner into
your real code, runs your checks, and only then deletes the throwaway page.
Plain `/design-shotgun` still makes image mockups when that is what you want.

## 2. Decide how it moves: `/design-motion`

> /design-motion animate the share menu

Inside a codebase, /design-motion first asks whether the thing should move at
all. Something you open dozens of times a day from the keyboard, like a
command palette, gets no animation. When motion helps, it picks the cheapest
way to do it, the properties, where the motion starts (from the button you
clicked), the curve and duration, what happens when you click again halfway
through, and what people who turn off motion in their system settings see.
Then it writes the code and runs the free design linter on what it touched.

## 3. Throw the worst data at it: `/qa worst-case`

> /qa worst-case the member row

Demo data is always polite. This step finds every value your component shows,
looks up its real limit (from the database schema, the API types or a max
length), and builds a believable worst case: a 60-character name with
accents, an email with no place to break, a count of 0 and a count of
1,284,000, an empty list. It swaps that data in through your mocks or fixtures
(never a real database), adds a dev-only switch between Demo, Worst case,
Empty, One and Many, and checks narrow screens, 200% zoom, dark mode and
right-to-left text. You get a report of what is Broken, Ugly or Fragile, with
the cause and the fix. /qa fixes the clear breaks; /qa-only reports and
changes nothing.

## 4. Check the motion before the PR: `/design-review motion`

> /design-review motion

This reads the motion code on your branch and returns a table: what it does
now, what it should do, and why, with the file and line. It ends with Approve
or Block. The same motion rules also run inside /review and the free design
linter, so they catch problems on every frontend change even when you skip
this step.

## 5. Remember what you corrected: `/learn taste`

> /learn taste

At the end of a session, gstack looks back for the corrections you made:
things you said ("too much padding"), files you fixed yourself without saying
anything, the same nudge given twice, changes you reverted or rejected, and
choices you confirmed on purpose. It skips plain bug fixes and one-off copy
edits. For each one it proposes a rule general enough to prevent the next
mistake, with the reason. When it had to guess the reason, it says so and
asks you.

> taste-7f3a: 1 3

Nothing is written until you answer, and you can approve some rules and not
others. The approved rules go into DESIGN.md together, each with the date and
your own words. gstack checks the new DESIGN.md before it replaces the old
one; if the check fails, no file changes at all. Every gstack design skill
reads DESIGN.md, so the next session starts with your taste instead of
guessing. `/learn taste prune` tidies the rules later by merging overlapping
ones and making vague ones specific.

## Then go round again

Start the next piece of UI at step 1. Each loop leaves DESIGN.md a little
more yours.
