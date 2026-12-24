<!-- AUTO-GENERATED from qa-patterns.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
# Testing an app in the browser

## 1. Work out what it should do

Read the app's code first: the repository, or the scripts the page loads. In a large bundle, search for API paths, event handlers and caches. List every page, every control and every action that saves something, and mark what looks wrong. Labels, messages and the README say what is intended.

On a branch, start with the pages the diff touches and the pages that show the same data.

## 2. Use it like a person, in long scripts

Put many checks into each script, print what you see, and carry on when one fails. Two or three scripts usually cover a small app. Write no notes between scripts, and don't repeat a check that gave a clear answer.

- **Every page:** loads with no console error or failed request, at desktop width and at 375 px. Look at a screenshot of each kind of page.
- **Every control:** does what its label says. That includes filters, sorting, search, exports and the keyboard.
- **Every action that saves:** each field is stored as entered (read it back from the server), and every other page that shows it is right before a reload as well as after.
- **Every form:** empty, invalid, boundary and very long values. A refusal says why and keeps what was typed.
- **When things go wrong:** a failed or slow request, a double click, Back and Forward, leaving halfway, a second tab with old data. Nothing is lost, and the user is told.
- **Every message that disappears by itself** (toast, banner, caption): stays at least max(4s, wordCount * 400ms + 2s), or until the user closes it.

`--quick`: main flows only, about 3 minutes. `--regression <report>`: repeat each finding in that report first, then test as usual; say which are fixed, which remain and which are new.

## 3. Report what you saw

**Report a bug only after you saw it happen in the running app.** Code tells you where to look; it is never a finding by itself. Repeat a finding once if timing could explain it. What the app says is intended is not a bug; if you can't tell, ask at the end.

Order findings by severity: **critical** (data loss, private data exposed, app unusable), **high** (a main task fails, or saved data is wrong), **medium** (a task is harder, with a way around it), **low** (cosmetic). For each: what happens, the steps, what should happen, the cause if you know it, and a screenshot when it shows something words don't.

Then say what worked, what you didn't test, what you simulated, and which test data you left behind.
