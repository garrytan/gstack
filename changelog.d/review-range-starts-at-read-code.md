### Fixed
- A follow-up review no longer skips commits nobody has read. If it's asked to start at a commit that no review on this machine read up to, every reviewer now reads the whole pull request, and `gstack-review-dispatch` prints `RANGE_BASE_UNREAD:`. A recheck that starts at a reviewed commit still reads only what changed since.
