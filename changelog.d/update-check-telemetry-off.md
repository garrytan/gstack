### Fixed
- **The update check no longer sends your gstack version and operating system when you turned telemetry off with a word other than `off`.** `false`, `none`, `OFF` and a quoted or commented `off` now count as off here, as they already did for usage data. Only `anonymous` or `community` sends it.
