---
bump: minor
---
- **Opt-in `/digital-twin` skill, local end-to-end verifier, and additive `--add-include` setup:** Added the opt-in `/digital-twin` skill (`dev-tools` pack; install without replacing saved packs via `./setup --add-include digital-twin`), the `bin/gstack-e2e-receipt` CLI (`run`, `verify`, `summarize`, `import`, `demo`, `prune`, `schema`) with fail-closed loopback-only `BASE_URL` checks and chunked secret scanning, an offline zero-key Stripe webhook demo, and optional `.gstack/e2e.json` verification in `/gstack-ship`.
