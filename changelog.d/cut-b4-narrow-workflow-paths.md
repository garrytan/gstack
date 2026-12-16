### Improved
- **Scoped CI path filters:** Narrowed GitHub Actions trigger paths on the ARM setup smoke, Codex hooks, PDF gate, and Windows end-to-end workflows so unrelated release bumps, docs edits, and non-matching files skip redundant runs, and narrowed the required PR title workflow to a sparse base checkout while skipping commit-list API reads on edit-only events.
