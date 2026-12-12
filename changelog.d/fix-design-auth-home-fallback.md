---
important: security
---
- **Design auth home-directory resolution:** Fixed `design/src/auth.ts` falling back to literal `"~"` when `HOME` is unset, blank, or non-absolute, which caused `$D setup` to write API keys into `<cwd>/~/.gstack/<provider>.json` and allowed a planted project file at `<cwd>/~/.gstack/<provider>.json` to override `OPENAI_API_KEY` and `GEMINI_API_KEY`. Auth config paths now resolve via `os.homedir()` (with `USERPROFILE` fallback on Windows) and fail closed when no absolute home directory is available. Reported by @Barack-zero-to-one (#5295).
