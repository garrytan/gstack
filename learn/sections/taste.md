<!-- AUTO-GENERATED from taste.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
## Taste: turn this session's UI corrections into DESIGN.md rules

Taste mode finds the corrections the user made to UI work, proposes one reasoned rule per class of correction, and writes only the rules the user approves. The files it may change are DESIGN.md, the one CLAUDE.md or AGENTS.md line in the approval list, and learnings.jsonl. It never edits component code, styles or tests, even when a rule names a fix.

**Propose first, write later, in separate turns.** The turn that runs this mode ends at step 3 with the numbered list and the reply line, even when the request already says to write the rules into DESIGN.md: that request asks for the mode, not approval of rules nobody has seen. Steps 4 onward run only after the user's reply.

`taste prune` skips steps 1 and 2: read DESIGN.md's rules and propose merges of overlapping rules, stricter wording for vague ones ("keep spacing consistent" becomes a number), and removal of rules that contradict a later Decisions Log row. Then continue at step 3 with those proposals.

### 1. Collect the corrections

Read this conversation, plus any transcript file the user names by path. Never search for other sessions' transcripts. Collect UI and design corrections of five kinds, each with its evidence:

| Kind | What counts | Evidence |
|---|---|---|
| Stated | the user said the output was wrong and how ("too much padding", "use the outline icons") | their words, verbatim |
| Silent edit | the user changed a file after you last wrote it, without saying so | the diff hunk |
| Repeated nudge | the same kind of fix asked for twice or more | each quote |
| Revert or rejection | the user undid a change, picked a different variant, or said no to one | the quote or the revert commit |
| Confirmed choice | a non-obvious choice the user explicitly kept ("yes, keep the 12px radius") | their words |

**Silent edits.** The session's starting HEAD is the first commit hash this conversation printed; if none was printed, run `git reflog --date=iso` and take the entry just before this session's first commit, or use HEAD and say that committed edits can be missed. For each file you wrote or edited in this session, compare `git diff <start> -- <file>` with your last Write or Edit of that file: lines that differ from what you last wrote are the user's. Say once in the report: "Corrections made before a context compaction, or in files I did not write, can be missed."

**Skip** bug fixes (it was broken, not off-taste), one-off copy edits, and corrections caused by misunderstanding the task. List each skipped item in one line so the user can pull it back.

### 2. Propose one rule per class

For each correction, or group of corrections that share a cause:

- **Rule:** the narrowest class that would have prevented the next mistake. "Toolbar icon buttons use the outline icon set", not "fix the share button" and not "use outline icons everywhere".
- **Why:** the user's reason. When they did not give one, write the reason you infer, mark it `(inferred)` and ask them to confirm or correct it. A rule is never written with an unconfirmed inferred reason.
- **Where:** the DESIGN.md section it belongs in: Do's and Don'ts by default, or Colors, Typography, Layout, Elevation & Depth, Shapes, Components or Motion when it is about one of those.
- **Existing rule:** check DESIGN.md for the same subject. A duplicate is dropped or becomes a stricter rewrite of the existing rule. A conflict shows both rules and asks which wins; never write both.
- **Lint:** when a violation can be matched in code (a class, a CSS property, a value range), name the `gstack-design-lint --rules` rule that already catches it, or propose a new lint rule, or, when the rule makes an existing lint finding intended, the waiver comment the user can add. Propose only; taste mode writes no code.

DESIGN.md state decides what else goes in the list. Run `bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null run ~/.claude/skills/gstack/bin/gstack-design-md.ts check DESIGN.md` (from the repo root) and note its `DESIGN_MD_FORMAT` line:

- `missing`: add "create DESIGN.md in the spec format with these rules" as an item, and offer /design-consultation for a full design system instead.
- `legacy` without a `legacy-keep` marker: add "convert DESIGN.md to the spec format" as an item. Step 4 converts only the temporary copy, so a failed check leaves the legacy file exactly as it was. If the user declines it, the rules go into the legacy file as it is.
- `unknown`: say why (its `DESIGN_MD_REASON` line); rules are added to the file as it is, and the check must still print `unknown` afterwards.

When no CLAUDE.md or AGENTS.md at the repo root tells agents to read DESIGN.md before UI work, add that line as an item, shown as the exact diff (the file, where the line goes, and the line).

### 3. Report and stop for approval

Make a choice ID once for this list: `taste-` plus 4 random hex characters (for example `taste-7f3a`). Number every item from 1. Show for each: the rule, why, where, the evidence (quote or diff), and any lint note; then the skipped items; then the one-line compaction caveat. End with the reply line, choice ID first, so answers to different lists never collide:

```
Reply: taste-7f3a: all | taste-7f3a: 1 3 4 | taste-7f3a: none
To change a rule, reply with its number and your wording: taste-7f3a: 2 "<wording>"
```

When there are at most 4 items and AskUserQuestion is available, a multi-select question with the same numbers and choice ID works too. **STOP** until the user answers. Only an answer that names the items approves them; never infer approval, and write nothing before it. Approving an item confirms the reason shown with it, inferred or not. A conflict item lists its own options (`taste-7f3a: 5A` or `5B`), and `all` takes the option you marked as recommended.

### 4. Write all of it, or none of it

Approved items are written together. Nothing is written until DESIGN.md's new text passes the check.

1. Make the temporary copy from the repo root. Set CONVERT to `yes` only when the user approved converting a legacy file; the copy is then the converted text, and the real file is not touched:
   ```bash
   CONVERT="no"
   GSTACK_STATE_ROOT=$(~/.claude/skills/gstack/bin/gstack-paths --get GSTACK_STATE_ROOT); : "${GSTACK_STATE_ROOT:?gstack-paths failed; reinstall with ./setup or /gstack-upgrade}"
   REAL=$(realpath DESIGN.md 2>/dev/null || printf '%s/DESIGN.md' "$PWD")
   TASTE_DIR="$GSTACK_STATE_ROOT/taste/$(printf '%s' "$REAL" | cksum | cut -d' ' -f1)"
   mkdir -p "$GSTACK_STATE_ROOT/taste" && mkdir -p -m 700 "$TASTE_DIR" && rm -- "$TASTE_DIR/DESIGN.md" 2>/dev/null
   if [ "$CONVERT" = yes ]; then
     bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null run ~/.claude/skills/gstack/bin/gstack-design-md.ts convert "$REAL" > "$TASTE_DIR/DESIGN.md" || { rm -- "$TASTE_DIR/DESIGN.md"; CONVERT="failed"; }
   elif [ -f "$REAL" ]; then
     cp "$REAL" "$TASTE_DIR/DESIGN.md"
   fi
   if [ "$CONVERT" = failed ]; then
     echo "TASTE_CONVERT_FAILED: DESIGN.md untouched"
   else
     { [ -e "$REAL" ] && cksum < "$REAL" || echo missing; } > "$TASTE_DIR/source.cksum"
     echo "TASTE_CANDIDATE: $TASTE_DIR/DESIGN.md"
     echo "TASTE_TARGET: $REAL"
   fi
   ```
   On `TASTE_CONVERT_FAILED`, stop: show the convert output, write nothing, and offer to add the rules to the legacy file as it is (this step again with CONVERT `no`).
2. Edit only the candidate: add each approved rule to its section (create the section if the file has none), with an HTML comment above it holding today's date and the user's words (`<!-- taste 2026-11-30: "too much padding on cards" -->`), and one Decisions Log row per rule: `| <date> | <rule> | <why> (/learn taste) |`. An approved stricter rewrite, merge or removal (every `taste prune` item is one) edits those rule lines in place, with the same dated comment above what remains and one Decisions Log row saying what changed. For a new file, write the spec format with only these rules and the Decisions Log. Leave every other line as it is.
3. Check the candidate and replace DESIGN.md only when it passes. Set WANT to the format the file had before (`spec` for a new or converted file), and run it from the repo root:
   ```bash
   WANT="spec"
   REAL=$(realpath DESIGN.md 2>/dev/null || printf '%s/DESIGN.md' "$PWD")
   GSTACK_STATE_ROOT=$(~/.claude/skills/gstack/bin/gstack-paths --get GSTACK_STATE_ROOT); : "${GSTACK_STATE_ROOT:?gstack-paths failed; reinstall with ./setup or /gstack-upgrade}"
   TASTE_DIR="$GSTACK_STATE_ROOT/taste/$(printf '%s' "$REAL" | cksum | cut -d' ' -f1)"
   CAND="$TASTE_DIR/DESIGN.md"
   OUT=$(bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null run ~/.claude/skills/gstack/bin/gstack-design-md.ts check "$CAND"); RC=$?
   printf '%s\n' "$OUT"
   NOW=$({ [ -e "$REAL" ] && cksum < "$REAL"; } || echo missing)
   STAGE=""
   if [ "$NOW" != "$(cat "$TASTE_DIR/source.cksum" 2>/dev/null)" ]; then
     echo "TASTE_STALE: DESIGN.md changed after the copy was made; nothing written"
   elif [ "$RC" -eq 0 ] && [ -s "$CAND" ] && printf '%s\n' "$OUT" | grep -qx "DESIGN_MD_FORMAT: $WANT"; then
     STAGE=$(mktemp "$(dirname "$REAL")/.DESIGN.md.taste.XXXXXX") \
       && { if [ -e "$REAL" ]; then cp -p "$REAL" "$STAGE"; else chmod 644 "$STAGE"; fi; } \
       && cat "$CAND" > "$STAGE" && mv "$STAGE" "$REAL" \
       && echo "TASTE_WRITTEN: $REAL" \
       || { [ -n "$STAGE" ] && rm -- "$STAGE" 2>/dev/null; echo "TASTE_WRITE_FAILED: DESIGN.md unchanged"; }
   else
     echo "TASTE_CHECK_FAILED: DESIGN.md, CLAUDE.md, AGENTS.md and learnings untouched"
   fi
   ```
   The check always exits 0 when it runs, so the format line and a non-empty candidate are the test. An `unknown` file passes any text, so for one, show the user the diff between DESIGN.md and the candidate before running this step. The new text goes into a fresh file beside DESIGN.md that keeps its permissions, and only then replaces it. On `TASTE_STALE`, someone changed DESIGN.md after step 1: rerun step 1 and redo the edits on the new copy. Without `TASTE_WRITTEN`, stop: print the check output, say which edit broke the format (usually the front matter or a heading), and offer to fix the candidate and rerun this step. Write nothing else.
4. After `TASTE_WRITTEN` only: apply the approved CLAUDE.md or AGENTS.md diff exactly as shown, then log each rule with `~/.claude/skills/gstack/bin/gstack-learnings-log` (its `--help` shows the JSON): skill `learn`, type `preference`, key `taste-` plus a kebab-case name for the rule, insight the rule and its reason in one sentence, confidence 9, source `user-stated`, files `["DESIGN.md"]`. A learnings-log failure leaves DESIGN.md written: name the rules that did not log and offer to retry them.
5. Remove the temporary directory and report what was written, where, and the lint follow-ups the user may want.

End with one line: "Next: start the next piece of UI with `/design-shotgun live`; the design skills now read these rules. The whole loop is in gstack's docs/howto-build-something-new.md."
