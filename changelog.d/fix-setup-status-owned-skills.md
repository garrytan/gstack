### Fixed
- Scope `./setup --status` section-link checks to gstack-owned installed skills and skip prose placeholder tokens containing `<` or `>` (such as `gstack-<name>/SKILL.md`), preventing false-positive broken section link failures from unrelated user skills while keeping fail-closed `exit 1` checks for real broken links inside gstack-owned skills (Fixes #5624; thanks to @dark264sh).
