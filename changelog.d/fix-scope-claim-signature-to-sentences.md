---
important: blocker
---

- **Scope unchanged-number docs checks to claim-bearing sentences**: When a post-review docs edit updates unrelated sentences on a multi-sentence bullet that already contains an unchanged numeric claim (such as `(1.4 s)`), the docs classifier now compares ordered claim signatures and subject-swap checks per claim-bearing sentence/clause instead of across the whole line—keeping edits that add lead-in sentences, semicolons, ordinary wording, or backticked non-claim UI labels plain while still failing closed on claim-sentence edits, same-sentence or cross-clause swaps, currency claims, duplicated claim sentences, or new numeric claims in sibling sentences.
