### Fixed
- When an earlier gstack process had died while saving the list of browser profiles, two projects that opened a visible browser at the same moment could get in each other's way. One could stop with an `EPERM` error on macOS, or a project's profile could be missing from the list, so gstack set it aside the next time. Both now start, and both profiles stay on the list.
