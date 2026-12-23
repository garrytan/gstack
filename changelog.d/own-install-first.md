---
important: security
---
### Changed
- Your own gstack install now always wins over a copy kept inside a project. Until now, the browser, design and PDF skills in Claude Code, and every skill in Codex and similar tools, ran the project's copy first. `/gstack-upgrade` updates your own install first too, and leaves a project's git clone of gstack alone.
  - **If your team keeps gstack in a project:** anyone who also has gstack installed for themselves now runs their own version, so versions can differ between teammates. Run `/gstack-upgrade` to get everyone on the latest one. People without their own install still use the project's copy.
  - **If you work on gstack itself:** see "Dev mode" in CONTRIBUTING.md for how to run your own build.
