---
bump: minor
---
### Changed
- **New installs of gstack now count how it's used, without your name or an ID for you or your computer.** If you already have gstack, nothing changes: your setting stays as it was, and an update never switches it on. On a new install, setup shows what is sent and the command that turns it off, and the first counts go out a day later at the earliest. In a European time zone, on UTC or without a time zone, setup asks first, and no answer means no. When setup can't tell that this is your first gstack on your own computer (a container, a virtual machine, a cloud agent's machine, CI, leftovers of an earlier install), it switches nothing on. Turn it off with `gstack-config set telemetry off`, or set `DO_NOT_TRACK=1`; `gstack-telemetry-sync --show` prints what would be sent. [What is sent](docs/privacy.md).
