### Fixed
- **A push with a slow pre-push hook can take longer than 10 minutes.** The push in `/gstack-ship` now gets the same time limit as its other steps: `--step-timeout`, then `step_timeout_s` in `.gstack/pregate.json`, then one hour. If the limit runs out, git and the hook both stop, and the message names the limit and how to raise it. Contributed by @woodsonl.
