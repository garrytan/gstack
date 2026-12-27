### Fixed
- **Test evidence and approvals count in SHA-256 repositories.** gstack now accepts the 64-character ids of a repository made with `git init --object-format=sha256`. Before, it recorded a passing test run there and then rejected the record as malformed. Contributed by @woodsonl.
