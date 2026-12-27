### Fixed
- **Upgrading no longer leaves links to files gstack stopped shipping.** After an update from 1.115.0.0, `~/.claude/skills/gstack-ship/DRIVER.md` and a few others would have pointed at nothing. `./setup` now removes such a link when gstack made it and its file is gone.
