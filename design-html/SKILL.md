---
name: design-html
version: 2.0.0
description: "Build a finished HTML page from a mockup, a plan or a description. Use for: build the design, code the mockup, make design real. (gstack)"
triggers:
  - build the design
  - code the mockup
  - make design real
allowed-tools:
  - Bash
  - Read
  - Write
  - Edit
  - Glob
  - Grep
  - AskUserQuestion
---
<!-- AUTO-GENERATED from SKILL.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->

# Build the page

**Keep the user's files.** Before you write, move or copy to a path, check that nothing is there. If you find a file you didn't create in this session, an earlier page included, name it and ask: replace it, or save beside it? If nobody can answer, save beside it. Don't ask when the user told you to change that file. Never print keys or run `env`.

**Run this first.** It prints the folder with this project's designs and plans, and an id for this run that line 9 needs:

```bash
echo "$(~/.claude/skills/gstack/bin/gstack-paths --get GSTACK_STATE_ROOT)/projects/$(~/.claude/skills/gstack/bin/gstack-slug --get SLUG)"; echo "$$-$(date +%s)"
```

1. **Find what the page must match:** a mockup, a `DESIGN.md`, the project's own styles. In the folder you just printed, `designs/*/approved.json` names approved pictures and their sections, and `ceo-plans/` holds plans; use only this screen's. Open images and look at them. The mockup wins over your taste: copy its layout, type sizes, colors, spacing and exact words.

2. **With no mockup, decide before you code.** Write three lines: who reads this and what they came to do; one visual idea that only this subject could have; the typefaces, colors and layout that follow from it. If those would suit another company as well, choose again.

3. **Show the thing itself.** Give the most space to the real subject: the working product, the drawn data, the place. No filler: icon cards, gradient blobs, rows of big numbers.

4. **Don't make up facts.** Numbers, quotes, customers, prices and dates come from the user. If one is missing, leave it out or mark it, like `[price]`. Invent data only for a sample screen, or when asked for sample content.

5. **Every control works, or it isn't there.** Links go somewhere, menus open, wrong input gets a useful message, and a double click never sends a form twice.

6. **Add what a picture doesn't show:** a page title and description, a skip link, visible keyboard focus, and reduced motion when asked for.

7. **Fit where it will live.** In a project with a framework, write a component for it. Otherwise write one HTML file that needs no build step.

8. **Look at it.** Take screenshots at 390 and 1440 pixels wide. With no browser of your own, use gstack's:

   ```bash
   T=$(mktemp -d) && bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null run ~/.claude/skills/gstack/bin/gstack-render.ts <page.html> --screenshot "$T/phone.png" --width 390 --screenshot "$T/desktop.png" --width 1440 && echo "$T"
   ```

   For a component, run the project and use its address instead:

   ```bash
   T=$(mktemp -d) && B=~/.claude/skills/gstack/bin/../browse/dist/browse && "$B" goto <address> && "$B" responsive "$T/page" && echo "$T"
   ```

   Open each picture, next to the mockup if there is one. Fix text that is cut off, overlapping or hard to read, a first screen that doesn't say what this is, and anything unfinished. Look again after a fix, until nothing is left.

9. **Record the run,** also when you stop early: `error` or `abort` instead of `success`, `yes` if you used gstack's browser. The time is the part of the run id after the dash. Nothing is sent unless the user turned telemetry on.

   ```bash
   ~/.claude/skills/gstack/bin/gstack-skill-end --skill design-html --outcome success --session-id <run id> --tel-start <time> --used-browse no --model-family <your model>
   ```

10. **Hand it over briefly.** Give the path, what is missing and what you couldn't check. Ask a question only when the answer would change the page.
