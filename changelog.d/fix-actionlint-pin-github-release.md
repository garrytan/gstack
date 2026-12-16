### Fixed
- **Workflow lint CI reliability:** Replaced the Docker Hub `rhysd/actionlint` pull in `.github/workflows/actionlint.yml` with a SHA-256-verified direct download of the `v1.7.11` binary from GitHub Releases so pull-request workflow lint runs no longer fail on Docker Hub anonymous rate limits.
