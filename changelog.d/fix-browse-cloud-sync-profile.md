---
important: security
---

- Relocate browse state and `chromium-profile` out of cloud-synced folders (macOS `Library/CloudStorage`, iCloud Drive, OneDrive, Dropbox, Google Drive, Box, pCloud, Nextcloud, ownCloud, and Windows `%OneDrive%` roots, including symlinks into them) to an isolated owner-only local directory under `~/.gstack/browse-state/`, preventing cloud sync storms and credential/cookie uploads (#5258, thanks @YogiAdhik).
