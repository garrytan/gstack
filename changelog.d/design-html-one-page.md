---
bump: minor
---
### Changed
- **`/design-html` is one short page of instructions now.** It was about 7,300 words, and most of them told the model how to write HTML it already knows how to write. What is left is what models skip: find the approved mockup or plan and match it, decide who the page is for before writing code, make every control work, and look at the result on a phone and a desktop screen. We haven't measured whether the pages look better.
- `/design-html` saves the page where you work, not in gstack's own folder, and builds with plain CSS. It no longer adds the Pretext text layout script (30 to 40 kB on every page), a live-reload server, text you can edit in the browser, or dark mode. It also stops running the design lint and the optional design checker; `/design-review` still does. To change a page, say what you want in the chat.

### Fixed
- `/design-html` asks before it replaces a file it didn't make, a page from an earlier run included, and saves beside it when nobody can answer. Before, a second page on the same day could replace the first one, and adding the text layout script could replace a file named `t` in the current folder.
