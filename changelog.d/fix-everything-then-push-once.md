### Added
- **`bun run test:before-push` finds most test failures before you push.** It checks test types, runs the quick tests, then the test files your branch changed and the ones that name a file you changed, and stops adding tests at about 10 minutes. It lists every failed file with the command that reruns them first, and says which tests it left to CI. It never blocks a push.

### Changed
- **`/gstack-ship` now fixes everything, then pushes once.** Before each push it runs the tests most likely to fail. After a failed CI run it waits for every review and test result, fixes them all, and reruns the failed files before pushing again. A fix for data loss or security can still go at once.
