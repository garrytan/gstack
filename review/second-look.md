# The second look

A change that can be undone needs tests and CI, and no reader. This page is for the other kind: harm that reverting the
change doesn't take back.

- Data is lost or corrupted.
- A secret or private data reaches someone without access.
- Money, messages, a release or published numbers go out.
- People or hardware are hurt.
- Outside code runs that we'd have to trust.

Below, `GS` is gstack's `bin` directory, `PR` the pull request's number, `SHA` the full commit it is at, `READER` who
really answered, and `READ` the commit an earlier reader read.

## 1. Say which kind it is

Put one of these lines in the pull request's description:

- `This can be undone by <how>.`
- `Can't be undone: <the harm, in one line>`

With the first line you're done here. A change that deletes stored data and says neither gets asked for a second look.

## 2. Get two readers

Take two models that the author isn't, from other companies than the author's model where you can. One of them looks for
attacks. A person who knows the code is as good as a model. Push first: they read the pushed commit.

1. Write what each one reads:
   ```bash
   mkdir -p .gstack/tmp
   "$GS/gstack-land-check" brief --pr "$PR" --sha "$SHA" --out .gstack/tmp/reader-1.md
   "$GS/gstack-land-check" brief --pr "$PR" --sha "$SHA" --out .gstack/tmp/reader-2.md --attack
   ```
   Leave out generated files with `--skip '<glob>'`; the reader still sees their names.
2. Give each reader its file as the whole prompt, and send the answer to a file. Any of these will do, with a time limit
   that fits the change:
   ```bash
   "$GS/gstack-codex-probe" run-with-timeout --user-invoked 1800 codex exec - -s read-only -c 'skills.include_instructions=false' -o .gstack/tmp/reply-1.md < .gstack/tmp/reader-1.md > .gstack/tmp/reader-1.log 2>&1
   claude -p --allowedTools Read,Grep,Glob < .gstack/tmp/reader-2.md > .gstack/tmp/reply-2.md 2> .gstack/tmp/reader-2.log
   ```
   A subagent on another company's model works too: tell it to read the file, answer in the form it asks for, and write
   the answer to a file. A reader only reads. It runs no long tests, edits nothing and doesn't wait for a fix.
3. Put each whole answer on the pull request, under the name of the model that really answered:
   ```bash
   "$GS/gstack-land-check" record --pr "$PR" --sha "$SHA" --by "$READER" --from .gstack/tmp/reply-1.md
   "$GS/gstack-land-check" record --pr "$PR" --sha "$SHA" --by "$READER" --from .gstack/tmp/reply-2.md --attack
   ```
   On Capy it prints `HOST_PUBLISH:` with a file instead of posting. Put that file's exact text on the pull request with
   Capy's comment tool. GitHub can take some seconds to show it, so before you ask in step 5, see that
   `gh pr view "$PR" --json comments --jq '.comments[].body'` holds what you just posted.

   It prints each serious finding with an ID. `LOOK: not finished` means the answer was cut off or didn't count its
   findings; what it did find still stands. Ask that reader again. A reader with the `--attack` brief that doesn't say
   `SECURITY_QUESTION: answered` hasn't finished either: give that brief to a model of another family.

Never record a look that didn't happen, and never leave out or soften a finding.

## 3. Settle what they found

Fix it, commit, push. Then close each finding by its ID:

- **It can be undone:** `close --pr "$PR" --id <F-...> --by <you> --fixed <commit>`, or `--answer '<why it's no problem>'`.
- **It can't be undone:** the same, plus one of these:
  - `--test <file> --test-name '<name>' --failed-at <commit>`: a new test that failed before the fix and
    passes now. The check sees that the test is new, isn't marked as skipped, and that the code changed since
    `<commit>`. That it failed there and ran in CI is your word: a suite around it can skip it while CI is green, so
    look for its name in CI's log first;
  - `--confirmed-by <someone else>`;
  - `--accepted-by <the owner> --words '<their exact words>'`.
  - Nothing to type when a fresh reader says it's closed (next step).

A closed finding stays closed unless the lines that settled it change.

## 4. After a fix, a fresh reader

If the fix touched the risky part, start a new reader. It gets the open findings and only what changed:

```bash
"$GS/gstack-land-check" brief --pr "$PR" --sha "$SHA" --since "$READ" --out .gstack/tmp/reader-3.md
"$GS/gstack-land-check" record --pr "$PR" --sha "$SHA" --since "$READ" --by "$READER" --from .gstack/tmp/reply-3.md
```

Go round as often as it takes. There's no limit.

## 5. Ask

`"$GS/gstack-land-check" --pr "$PR" --sha "$SHA"` prints `LAND_CHECK: yes` or `LAND_CHECK: no`, one line per question, and
how to fix each no. The merge asks the same questions again.

The answers live in comments on the pull request, so every machine sees the same list. Comments by accounts that can't
push count only when `.gstack/land-check.json` on the base branch names them; the others show as a `warning:`. On a public repository a finding's
words stay on the machine that recorded it.
