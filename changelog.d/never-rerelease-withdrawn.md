**A withdrawn stable release never goes out again.**

### Fixed
- After a stable release was withdrawn, the next release run could put the same version back out to everyone. The release tool now refuses a version that was withdrawn and says so. The fix goes out under a new version as usual.
- A release that fails part-way no longer leaves its version tag behind. The tag and the `stable` branch now move together or not at all.
