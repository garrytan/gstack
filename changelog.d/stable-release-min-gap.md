### Changed
- **There is now at most one stable release a day.** Before, a scheduled release could follow the last one after 21 hours. A scheduled release now waits at least 23 hours and for the next day (UTC), and a release started by hand waits 24 hours. Two kinds can still go out sooner: a security release the owner approved, and a verified fix for something that worked in an earlier stable release. Regular Monday and Thursday releases keep their 72-hour spacing.
- **A security release within 24 hours of the last one now needs the owner's approval of that release.** The approval starts with the exact version it is for, names no other, and is written into the release's public tag. The release tool records it but cannot check who gave it.

### Fixed
- **Rolling `stable` back no longer lets a second release out early.** The wait now counts from the newest release, including one that was withdrawn. A withdrawn version is never released again. The rollback itself is never held.
- **A stable release that fails part-way no longer leaves its version tag behind.** The tag and `stable` now move together or not at all. If GitHub cannot show the last release, the tool releases nothing and says to try again later.
