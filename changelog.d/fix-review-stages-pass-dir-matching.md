### Fixed
- **Review stage pass-directory discovery:** Unified pass-directory matching in `lib/review-stages.ts` under `PASS_DIR_RE = /^(?:pass-)?p(\d+)(?:-voices)?$/` so older `pass-pN` and `pass-pN-voices` directories are superseded by newer passes, `pass-pN` groups cleanly with `pass-pN-voices` and carries pass-level tree provenance, and non-pass directories stay active.
