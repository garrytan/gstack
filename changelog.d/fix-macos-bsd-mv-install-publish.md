---
important: blocker
---
- Fixed `gstack-capy-install` and `gstack-upgrade` failing on macOS (`mv: illegal option -- T`) by replacing GNU-only `mv -T` and `mv -fT` calls with POSIX/BSD-portable publish helpers.
