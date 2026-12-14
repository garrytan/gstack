---
important: blocker
---

- **Scope unchanged-number docs checks to claim-bearing sentences**: When a post-review docs edit updates unrelated sentences on a multi-sentence bullet that already contains an unchanged numeric claim (such as `(1.4 s)`), the docs classifier now compares ordered claim signatures and subject-swap checks per claim-bearing prose sentence instead of across the whole line—keeping edits that add lead-in sentences, semicolons in sibling sentences, ordinary wording, or backticked non-claim UI labels plain while still failing closed on claim-sentence edits, semicolon-qualified statistic/polarity changes, unquoted prose count changes, data files and Markdown tables, same-sentence or cross-sentence swaps, currency claims, duplicated claim sentences, or new numeric claims in sibling sentences.
