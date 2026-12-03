**Updated model-overlay error suggestions, documented legacy overlays, and added a Full run column to `docs/context-bill.md`.**

- Replaced stale `claude-opus-4-8` suggestions in `scripts/models.ts` overlay error messages with the current canonical Claude model IDs from `lib/model-families.ts`.
- Documented in `docs/model-policy.md` why setup-time behavioral overlays for older models (`opus-4-7`, `opus-4-8`, `sonnet-5`, `gpt-5.4`, `gpt-5.6-sol`) remain in `model-overlays/` alongside the recommended tier catalog for backwards compatibility and active contracts.
- Updated `bin/gstack-context-bill` (`lib/context-bill.ts` and `lib/context-bill-markdown.ts`) and regenerated `docs/context-bill.md` with a deterministic **Full run** column and **Top 10 heaviest full runs** table measuring each skill's entry payload plus all `sections/**/*.md` and transitively referenced in-skill Markdown files alongside the entry-only numbers.
