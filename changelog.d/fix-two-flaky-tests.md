### Fixed
- Two tests no longer fail at random in CI. The browser restart test waits until the process it killed is gone, and the review log test no longer hashes the whole repository on every call.
