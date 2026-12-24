### Changed
- **`/gstack-ship` starts both reviewers at the same time, and it no longer tells the agent to wait for CI first.** When a change needs a review, the red team and the second model read it side by side while CI runs. Your quick tests still pass before either one starts, both answers are still read, and CI must still be green on the exact commit before anything lands.
- If the code changes after that, because CI failed or a reviewer found something, both reviewers read only the changed part. Before, only the red team did, so each such fix now uses one more short second-model review.
