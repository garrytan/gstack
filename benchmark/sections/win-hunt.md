<!-- AUTO-GENERATED from win-hunt.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
## Hunt for slow code

Find where people wait and prove that a change shortens it. A tenfold win is something to look for, not something to promise: a hunt may end with none. Inspired by [Theo Browne's prompt](https://x.com/theo/status/2136193758953976207). No URL or browser is needed. Read `vet-the-number.md` beside this file before timing anything; its seven questions apply to every number here.

1. **Measure before you theorize.** Read the project's instructions. Hunt in the given path, otherwise in the whole repository. Pick an operation people really run, with a realistic input size, and record its end-to-end time and a profile. Then map startup, rendering, network, storage, memory and background work to measured time, or name what you could not measure. Code that looks slow is only a lead: time it at a realistic size before touching it, and drop it when its share of the wait is too small to notice. Use throwaway data, never live writes. Keep to the user's limits on time and money.
2. **Split the search.** Give independent readers separate paths where the host and the user allow it, otherwise go one by one. Ask each for a measured time, the limiter, and a test that would prove the idea wrong. Build each promising change in its own worktree from the same commit, and leave the user's uncommitted edits alone. Time one thing at a time on a quiet machine.
3. **Try to break it.** Write a test that fails if the change alters behavior. Run original and changed code in turns, at least seven pairs per workload, with the same settings, warmup and amount of work. Compare output, errors and side effects on every run, and try large, empty, malformed, interrupted and out-of-order input where they apply. Also time small, everyday input: a change that makes the common case noticeably slower is not a win. Look at memory and the slowest runs too. Any difference in results rejects the change, however fast it is.
4. **Keep hunting.** Profile again after each win and look for a different bottleneck, not the same time counted twice. Before claiming a combined saving, measure the changes together. Stop when the leads or the budget run out.
5. **Rank and report.** Keep one log in `.gstack/benchmark-reports/`: commit, commands, input, every raw pair, checks, limiter, what was not covered, and how to undo each change. For each workload save a JSON array there, such as `hunt.json`, with one row per change: `name` (unique), `risk` (`low`, `medium` or `high`), `beforeMs` and `afterMs` (equal length), and `parity` (same results), `adverse` (difficult and small input tried), `completed` (all work done, no errors) and `limiterVerified`. Set one to `true` only with evidence. Then run:

   ```bash
   ~/.claude/skills/gstack/bin/gstack-hunt-rank .gstack/benchmark-reports/hunt.json
   ```

   It only reads the file, and leaves out unproven rows with the reason. Report wins by milliseconds saved, then how much of the wait each removes and how often people meet it. A saving in one function is never a saving for the whole program. List rejected and inconclusive ideas apart, with the measurement that settled each.

When the user asked you to make something faster, apply the proven change to their checkout. Otherwise hand over each win as a separate patch. Open pull requests only when the user asked for them: one per win, `10WH (10x Win Hunt)` at the top of the description, with the measurements and how to undo it. The hunt ends here; skip the page benchmark below.
