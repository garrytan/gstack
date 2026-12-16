### Fixed
- **Workflow lint CI reliability:** Replaced the Docker Hub `rhysd/actionlint` pull in `.github/workflows/actionlint.yml` with SHA-256-verified GitHub Release downloads of `actionlint` `v1.7.11` and `shellcheck` `v0.11.0`, removing the Docker Hub dependency while keeping identical lint coverage.
