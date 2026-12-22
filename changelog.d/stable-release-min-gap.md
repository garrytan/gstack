### Changed
- **Two stable releases are now at least 23 hours apart.** A scheduled release could follow the last one after 21 hours, and a regression fix could skip the wait completely. Now an important fix goes out 23 hours after the previous release at the earliest, however the release was started. A regression fix waits like any other important fix. Regular Monday and Thursday releases keep their 72-hour spacing.
- **A security release within 23 hours of the last one now needs the owner's approval of that release.** The approval covers one version and is written into the release's public tag. The release tool records it but cannot check who gave it.

### Fixed
- **Rolling `stable` back no longer lets a second release out early.** The wait now counts from the newest release, including one that was withdrawn. A withdrawn version is never released again. The rollback itself is never held.
- **A release that stopped half-way is finished by the next run.** Before, if a newer commit was ready, the next run could release that one instead.
