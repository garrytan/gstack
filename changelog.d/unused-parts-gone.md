### Removed
- **gstack is about 14,000 lines smaller, and everything you use still works.** These parts were no longer used by any skill:
  - `gstack-security-dashboard` showed attacks found by the page checker that was already removed, so it had nothing new to show.
  - `gstack-design-detect.ts` ran the optional impeccable checker. It now prints what to use instead: `gstack-design-lint <page>`, or your own `impeccable detect <page>`. The settings `design_detector` and `design_detector_install_prompted` do nothing any more; a line you have in `config.yaml` can stay.
  - `$B domain-skill` saved notes about a website, but no skill read them back. It now points to `gstack-learnings-log`. Notes you saved stay on your disk.
