### Fixed
- **If you set `GSTACK_SKIP_ASIDE=1`, gstack no longer asks you to download Aside.** On a Mac, the browser skills used to treat "skip Aside" like "Aside is missing" and told you to download it, and `./setup` ended with the same suggestion. Now they say that Aside was skipped and use gstack's own browser. Reported by @keskinonur (#5928).
