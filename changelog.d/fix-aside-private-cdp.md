---
important: regression
---
**Browser skills (/canary, /qa, /browse, /design-review, /devex-review, /scrape, /land-and-deploy) stop calling private Aside CDP methods so console-error capture, responsive viewports, dark mode, and auto-fallback work on Aside 1.26.1107.24+.**

### Fixed
- **Aside private-CDP compatibility**: Newer Aside releases reject `page._sendToTarget(...)` with `Browser protocol methods are private.`, aborting the console-error hook, responsive capture, and dark-mode steps in Aside skill scripts. Skill recipes now read `pg.console.logs()` alongside commit-time `error`/`unhandledrejection` listeners, resize viewports with `pg.setViewportSize`, and emulate dark mode with `pg.emulateMedia`, while dropping the unsupported Aside touch recipe in favor of the fallback browser.
- **Renderer & design-measure auto-fallback**: `lib/aside-render.ts` and `lib/design-measure-site.ts` now recognize `Browser protocol methods are private` as an unavailable Aside bridge and fall back cleanly to gstack's headless browser instead of failing.
