**One top model from another family now reads your whole `/autoplan` plan, once, before you approve it.** Claude's plan is read by the top OpenAI model your settings name, and a Codex plan by the top Claude model.

- The agent fixes what it agrees with. A serious point it disagrees with comes to you as a choice, with both views side by side.
- The approval step names the model that read the plan, lists what it raised, and says what changed because of it.
- It looks for harm you can't undo as part of that one read. This replaces the reader that started only when the plan itself named a harm.
- If no such model is set up, or the call fails, you still get the plan, and the approval step says no other model read it and why. To skip the read, pass `--no-outside`, or run `gstack-config set codex_reviews disabled`.
- `/autoplan --full` still asks for every reviewer. A run you started on an older version finishes on this one.
- For scripts: `gstack-autoplan next` and `run` take `--native-model <the model that wrote the plan>`, and `run` now needs it.
