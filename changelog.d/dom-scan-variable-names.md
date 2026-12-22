### Fixed
- The `design-review-detector-shim-dom` E2E test check (`domScanOfRun`) now resolves any shell variable assigned earlier in the same command to a single plain or chained plain value, while still rejecting `--changed` source scans, other directories, conflicting or unresolvable values, and assignments that appear only after the scan.
