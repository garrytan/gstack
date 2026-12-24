---
important: security
---
### Fixed
- Includes a security fix. Please update.

### Changed
- `browse` opens only browser profiles that gstack made on this machine. If a project folder already holds another one, gstack renames it, starts a new one and says where the old one is. If you moved or renamed a project, the message also says how to get your logins back.
- If you use `BROWSE_EXTENSIONS_DIR`, this happens once in each project after you update, because gstack didn't keep a list of those profiles before. Put the old one back to keep your logins.
