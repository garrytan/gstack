**Give `/captain` one goal, say what it may cost and whether it may merge and go live, and it comes back when the result is live and has been used.** Before, it stopped at the merge. Now it releases the finished pieces together, uses what changed where your users use it, and looks again ten minutes later. What you said counts for the whole goal; it asks once for what's missing. Where you allowed less, it stops there: finished pull requests without your yes to merging, "merged, not live" without your yes to going live.

- You don't have to type `/captain`. A goal with a budget starts it, a small request doesn't. With `gstack-config set proactive off` only typing it does.
- A small job gets no workers and no planning skill: it does the work itself.
- The budget now counts everything from your message with the goal on, not only from its first `gstack-crew` command.
- A Codex worker is stopped in the middle of its turn when it reaches its cap. Before, its cost was known only when the turn ended.
- In Codex it has a second name, `$take-goal-live-within-budget`, so that Codex can find it by itself: since version 0.176 Codex shows its model only the names of skills. `$captain` works as before. For a goal that only allows merging, type it.
- `/land-and-deploy` comes with every install now, for a pull request you want merged, released and checked without `/captain`. An upgrade adds it; if you turned it off, it stays off. Only typing it starts it, so Claude Code reads nothing more at the start of a session.
