### Added
- **`DO_NOT_TRACK=1` now turns gstack's usage counts off, whatever is saved.** Nothing is logged or sent, and gstack doesn't ask about it.
- **`gstack-telemetry-sync --show` prints exactly what the next send would hold, and sends nothing.**

### Changed
- **Usage counts send less.** Only the rows `gstack-telemetry-log` writes leave your machine; other lines in the same file, which the server never stored, now stay on it. So does a row whose label looks like a sentence rather than a short word.
- **Uninstalling remembers a no to usage counts.** If you had turned them off or never answered, `gstack-uninstall` leaves one empty file, `~/.gstack-telemetry-off`, so a later reinstall keeps them off. Nobody's setting changes with this release.
