---
important: regression
---

### Fixed
- **Windows `./setup` hook registration failure (`Argument list too long`, Fixes #5613):** Moved the JavaScript implementation out of inline `bun -e` arguments in `bin/gstack-settings-hook` into sibling runner and core modules (`bin/gstack-settings-hook-runner.ts` and `bin/gstack-settings-hook-core.ts`), keeping `bun` command lines under 4 KB across all Claude (`settings.json`) and Codex (`hooks.json`) hook operations so `./setup` registers hooks reliably under Windows' 32,767-character `CreateProcess` limit (thanks to @hydrogeosolutions, @juanpabloescamilla-ing, and @RazvanCalin13).
