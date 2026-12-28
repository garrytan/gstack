Includes a security fix. Please update.

- If you use gstack's side panel in your own Chrome, connect it with a key now, once: run `gstack-extension key` in your project's folder, click "enter key" at the bottom right of the side panel and paste. After that it finds the browse server again by itself, also after a restart. `gstack-extension key --new` replaces the key. The browser that gstack opens itself connects as before.
- The side panel now also finds a browse server that isn't on port 34567.
- While an agent is paired, your tabs in that browser open local files only from the project and the temp folder.
