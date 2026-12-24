<!-- AUTO-GENERATED from maintain.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
<!-- The maintain pass derives from pstack's maintain-verification-skill (Lauren Tan, MIT), rewritten for gstack. See NOTICE.md. -->
## Maintain: keep an existing skill honest

A feature map starts to rot the day the app changes. A button is renamed, a command gains a flag, a flow moves to another page. This pass reads every feature file against the current source, then drives every feature live, and changes only what it proved wrong.

### Outcome: pick one and say which

- **clean.** Every feature was read from source and driven live. There is nothing worth shipping, so there is no branch and no PR.
- **changed.** One PR carries the corrections that were proven.
- **blocked.** The pass could not cover every feature, or a fix you proved has no safe way to ship. Say precisely what got in the way.

The unit is the feature, not the sentence. Every feature file gets a source read and a live drive. No single bullet needs a proof of its own.

### 0. Find the skill

Look for the project skill whose `SKILL.md` has Launch and Drive sections and a `features/` folder beside it, usually `verify-*/`. Several and none is named: ask which. None: stop and point the user at create mode. Do not invent a target.

### 1. Index

Read `features/README.md` and list the files beside it. Fix entries that are missing, extra, duplicated or dead. Keep it light. Nothing here is generated.

### 2. Source wave

Give each feature file its own read-only reader, all at once where the host can run helper agents. Where it cannot, read the files yourself in the same order, one at a time. Each reader answers "how does this feature work for the person using it?" from source, names likely drift with the file and line, and returns one short live recipe.

A reader does not start the app and changes nothing. Its return has four parts: what the feature is, where it starts in source, the drift it suspects or none, and one recipe.

### 3. Reconcile

Check that every feature file came back with a summary. Where recipes overlap, combine them, so the pass has to set the app up as few times as possible. Spot-check the drift a reader cited. A reader's clean claim is not re-proven here. The live pass does that.

Then sweep the commits since the last pass for user-facing surfaces that the map does not list. Call a surface missing only with a source path in hand.

### 4. Live pass

Required, even when the source looked clean. You own all of the driving. The verify skill's own Launch section decides the model: one long-lived instance driven in turn for a server or a UI, or a separate session per drive when the CLI lives only for one command. Drive every feature at least once.

Hold three invariants for the whole pass, whatever fails:

1. **Doctor before every drive.** Before the first drive, again on every new session when each drive gets its own, and again after any failed drive. Where Doctor cannot see the failure (a healthy process behind a stuck screen), go back to a state you know, or start the instance again. Waiting rarely helps.
2. **Evidence outlives cleanup.** After each cleanup, look for the evidence at its named path. Do not assume it is there.
3. **Nothing outlives its use.** Each drive leaves nothing running once it is over. That holds for a session that hung, for one that exited and for one that is shared. With a shared instance, take the residue out and leave the instance alone.

A Doctor failure that the skill's own drift caused is drift. Fix it within the edit scope, restart only what the fix invalidated, and retry once before you call the pass blocked.

Count a feature as `verified-unreachable` only when you name the missing prerequisite (sign-in, entitlement, operating system, outside state) and the path you took to it. When the map leaves that prerequisite out, that is drift.

A harness fix from triage is driven live again before it ships. Tear down once, at the end, and count the re-proofs as drives.

### 5. Triage

| What the live pass showed | Kind | What to do |
|---|---|---|
| The description is wrong or missing from the person's point of view | drift in the map | Fix the map. |
| The behavior works and the harness cannot reach it | gap in the harness | Fix the helper. It stays executable and its invocation stays in the skill body. |
| The app itself is broken | gap in the product | Record it for the user. It does not belong in this PR. |

Never edit product code in this pass. When the app stopped doing something the map says it does, one of two things is true: the map is stale, or the product went backwards. Bending the map to match a regression hides the regression.

### 6. Ship or stop

- **changed:** open one PR with the corrections that were proven. Read every changed file again before you open it.
- **clean** or **blocked:** no PR. Report the outcome with the features covered, the unreachable ones and their prerequisites, the drift you confirmed and the product gaps you recorded.

Keep run notes in a scratch location. Do not commit them.
