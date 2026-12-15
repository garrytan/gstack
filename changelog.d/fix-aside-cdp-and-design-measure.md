---
important: regression
---
**Browser and design skills (/canary, /qa, /browse, /design-review, /design-taste, /design-consultation, /devex-review, /scrape, /land-and-deploy) stop calling private Aside CDP methods so console-error capture, responsive viewports, hover measurements, dark mode, and auto-fallback work on Aside 1.26.1107.24+.**

### Fixed
- **Aside private-CDP compatibility**: Newer Aside releases reject `page._sendToTarget(...)` with `Browser protocol methods are private.`, breaking console-error capture, responsive screenshots, dark-mode checks, and site design measurement. Skill scripts now combine `pg.console.logs()` with commit-time `error` and `unhandledrejection` listeners, resize viewports with `pg.setViewportSize`, drive hover probes with `pg.mouse.move`, and emulate dark mode with `pg.emulateMedia`, while pointing touch and true mobile emulation to the fallback browser.
- **Renderer and design-measure fallback**: `lib/aside-render.ts` and `lib/design-measure-site.ts` now recognize `Browser protocol methods are private` as an unavailable Aside bridge and fall back to gstack's headless browser under `--engine auto`, while surfacing clear `--engine browse` retry guidance when `--engine aside` is explicitly selected.
