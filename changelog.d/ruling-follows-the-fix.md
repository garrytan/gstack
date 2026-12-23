### Fixed
- A sign-off on a fixed finding no longer survives a later commit that takes the fix out. gstack runs the test the ruling names once for each new commit, and opens the finding again when it fails or can't run. A commit that leaves the fix alone needs no new ruling.
- A ruling that names no test, such as an accepted risk, stops counting when the finding's files change.
- A finding closed by a recorded test no longer blocks `verify` and `land` until another review runs.
