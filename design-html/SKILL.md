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

**Run this first.** It prints the folder with this project's designs and plans, and an id for this run that line 8 needs:

```bash
GSTACK_STATE_ROOT=$(~/.claude/skills/gstack/bin/gstack-paths --get GSTACK_STATE_ROOT); : "${GSTACK_STATE_ROOT:?gstack-paths failed; reinstall with ./setup or /gstack-upgrade}"
echo "$GSTACK_STATE_ROOT/projects/$(~/.claude/skills/gstack/bin/gstack-slug --get SLUG)"; echo "$$-$(date +%s)"
```

1. **Find what the page must match:** a mockup, a `DESIGN.md`, the project's own styles. In the folder you just printed, `designs/*/approved.json` names approved pictures and their sections, and `ceo-plans/` holds plans; use only this screen's. Open images and look at them. The mockup wins over your taste.

2. **With no mockup, decide before you code.** Write three lines: who reads this and what they came to do; one visual idea that only this subject could have; the typefaces, colors and layout that follow from it. If those would suit another company as well, choose again.

3. **Show the thing itself.** Give the most space to the real subject: the working product, the drawn data, the place. No filler: icon cards, gradient blobs, rows of big numbers.

4. **Don't make up facts.** Numbers, quotes, customers, prices and dates come from the user. If one is missing, leave it out or say so in words a visitor may read, like "price coming soon". Never leave a placeholder on the page; tell the user at the end what is missing. Made-up data belongs only in an example that says it is one.

5. **Every control works, or it isn't there.** On a phone nothing can be hovered, so whatever opens or can be pressed has to look like it.

6. **Give it a title and a description.**

7. **Use it before you hand it over.** Open it in a browser at 390 and 1440 pixels wide, next to the mockup if there is one. Try every control by mouse and by keyboard. On the phone, look for what got squeezed: a table with too many columns, a name broken in two, text that touches the next thing. Fix what's wrong and look again, until nothing is. A fault in the project outside your page you only report. With no browser of your own, use gstack's: put the HTML file, or the address of the running project, where it says PAGE. It saves one picture per screen in a temporary folder.

   ```bash
   bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null run ~/.claude/skills/gstack/bin/gstack-render.ts "PAGE" --screens
   ```

8. **Record the run,** also when you stop early: `error` or `abort` instead of `success`. ID is the run id and TS the part of it after the dash. YN is `yes` if you used gstack's browser, else `no`. MODEL_FAMILY is your model's name. It sends no usage data unless the user turned telemetry on.

   ```bash
   ~/.claude/skills/gstack/bin/gstack-skill-end --skill design-html --outcome success --session-id ID --tel-start TS --used-browse YN --model-family MODEL_FAMILY
   ```
