### Fixed
- **You can ship from a fork.** `/gstack-ship` now pushes to the remote your branch is set to push to, which is `branch.<name>.pushRemote`, then `remote.pushDefault`, then `origin`. Before, it always pushed to `origin`, which failed for anyone without write access there. The check that keeps sealed files private now looks at that remote too. Contributed by @woodsonl.
