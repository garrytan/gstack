# Per-skill context bill

Per-skill token cost for every shipped top-level Claude-host gstack skill (non-Claude-host-only skills such as `/claude-code` have no top-level `SKILL.md` here): passive frontmatter loaded at session start, eager invoked body (`SKILL.md` plus forced `sections/preamble.md` and eager references), cumulative cached re-read tokens over 10-turn and 25-turn sessions, and counted public head-to-head results against plain Claude Opus.

Generated deterministically by `bin/gstack-context-bill --write docs/context-bill.md` and verified in CI by `bin/gstack-context-bill --check docs/context-bill.md`.

**Token mode:** Offline estimate (calibrated bytes/token per content class; 7.4% mean per-file error, <0.5% bias, up to ±40% worst single file). Run `bin/gstack-context-bill --exact --markdown` for exact Anthropic `count_tokens` counts. Bytes are exact.

**Pack classification source:** `packs/skill-packs.json` · **Measured delta ledger:** [docs/context-bill-measured.json](context-bill-measured.json).

## Summary totals

| Pack | Skills | Passive frontmatter | Invoked body sum | Median invoked body | Heaviest invoked body |
|---|---:|---:|---:|---:|---:|
| **Core (`core`)** | 10 | 8.5 KB (~2,194 tok) | 305.5 KB (~74,477 tok) | ~7,806 tok | ~13,772 tok (`/gstack-ship` (`ship`)) |
| **Opt-in (`opt-in`)** | 51 | 24.8 KB (~6,377 tok) | 1.1 MB (~279,956 tok) | ~4,651 tok | ~18,895 tok (`/design-review`) |
| **Total shipped top-level catalog** | 61 | 33.4 KB (~8,571 tok) | 1.4 MB (~354,433 tok) | ~4,926 tok | ~18,895 tok (`/design-review`) |

Installing only the Core pack (10 skills) instead of all 61 shipped top-level skills cuts passive session-start frontmatter by ~6,377 tok (74%).

Root router `SKILL.md` (`/gstack`, installed as `_gstack-command`): 423 B (~106 tok) passive, 14.3 KB (~3,472 tok) body (tracked separately from the 61 top-level skills).

## Top 10 heaviest invoked bodies

| Rank | Skill | Pack | `SKILL.md` | Forced preamble & refs | Invoked body | 10-turn re-read | 25-turn re-read |
|---:|---|---|---:|---:|---:|---:|---:|
| 1 | `/design-review` | opt-in | 76.3 KB (~18,550 tok) | 1.3 KB (~345 tok) | 77.6 KB (~18,895 tok) | ~188,950 tok | ~472,375 tok |
| 2 | `/gstack-ship` (`ship`) | core | 55.2 KB (~13,426 tok) | 1.3 KB (~345 tok) | 56.5 KB (~13,772 tok) | ~137,720 tok | ~344,300 tok |
| 3 | `/review` | core | 53.8 KB (~13,076 tok) | 1.3 KB (~345 tok) | 55.1 KB (~13,421 tok) | ~134,210 tok | ~335,525 tok |
| 4 | `/plan-ceo-review` | core | 53.2 KB (~12,935 tok) | 1.3 KB (~345 tok) | 54.5 KB (~13,281 tok) | ~132,810 tok | ~332,025 tok |
| 5 | `/devex-review` | opt-in | 52.9 KB (~12,874 tok) | 1.3 KB (~345 tok) | 54.2 KB (~13,219 tok) | ~132,190 tok | ~330,475 tok |
| 6 | `/plan-design-review` | opt-in | 47.8 KB (~11,615 tok) | 1.3 KB (~345 tok) | 49.1 KB (~11,960 tok) | ~119,600 tok | ~299,000 tok |
| 7 | `/retro` | opt-in | 47.2 KB (~11,483 tok) | 1.3 KB (~345 tok) | 48.5 KB (~11,829 tok) | ~118,290 tok | ~295,725 tok |
| 8 | `/plan-devex-review` | opt-in | 39.6 KB (~9,639 tok) | 1.3 KB (~345 tok) | 40.9 KB (~9,985 tok) | ~99,850 tok | ~249,625 tok |
| 9 | `/office-hours` | core | 37.5 KB (~9,124 tok) | 1.3 KB (~345 tok) | 38.8 KB (~9,469 tok) | ~94,690 tok | ~236,725 tok |
| 10 | `/autoplan` | core | 36.7 KB (~8,930 tok) | 1.3 KB (~345 tok) | 38.0 KB (~9,275 tok) | ~92,750 tok | ~231,875 tok |

## All shipped top-level skills

Sorted by invoked body tokens descending (tie-broken by invoked bytes descending, then skill folder name). Cumulative re-read columns apply the transparent formula `invoked_tokens × 10` and `invoked_tokens × 25`.

| Skill | Pack | Passive frontmatter | Invoked body | 10-turn re-read | 25-turn re-read | Measured delta vs plain Opus |
|---|---|---:|---:|---:|---:|---|
| `/design-review` | opt-in | 570 B (~143 tok) | 77.6 KB (~18,895 tok); +1.3 KB preamble | ~188,950 tok | ~472,375 tok | pending counted run |
| `/gstack-ship` (`ship`) | core | 457 B (~115 tok) | 56.5 KB (~13,772 tok); +1.3 KB preamble | ~137,720 tok | ~344,300 tok | pending counted run |
| `/review` | core | 1.0 KB (~259 tok) | 55.1 KB (~13,421 tok); +1.3 KB preamble | ~134,210 tok | ~335,525 tok | +22.6pp [+11.0, +33.7] blocking recall (26.2% vs 3.6%, 84 chances across 42 known bugs), 8.9x session cost ([gstack-evals#211](https://github.com/garrytan/gstack-evals/pull/211); [note 1](#measured-eval-notes)) |
| `/plan-ceo-review` | core | 1.3 KB (~341 tok) | 54.5 KB (~13,281 tok); +1.3 KB preamble | ~132,810 tok | ~332,025 tok | +0.0pp [-7.3, +7.2] (34.3% vs 34.3%); GPT-6.1 Sol +0.0pp [-6.0, +6.0] ([gstack-evals#402](https://github.com/garrytan/gstack-evals/pull/402); [note 2](#measured-eval-notes)) |
| `/devex-review` | opt-in | 405 B (~102 tok) | 54.2 KB (~13,219 tok); +1.3 KB preamble | ~132,190 tok | ~330,475 tok | pending counted run |
| `/plan-design-review` | opt-in | 420 B (~105 tok) | 49.1 KB (~11,960 tok); +1.3 KB preamble | ~119,600 tok | ~299,000 tok | pending counted run |
| `/retro` | opt-in | 1.0 KB (~259 tok) | 48.5 KB (~11,829 tok); +1.3 KB preamble | ~118,290 tok | ~295,725 tok | pending counted run |
| `/plan-devex-review` | opt-in | 432 B (~108 tok) | 40.9 KB (~9,985 tok); +1.3 KB preamble | ~99,850 tok | ~249,625 tok | pending counted run |
| `/office-hours` | core | 1.2 KB (~308 tok) | 38.8 KB (~9,469 tok); +1.3 KB preamble | ~94,690 tok | ~236,725 tok | pending counted run |
| `/autoplan` | core | 1.6 KB (~410 tok) | 38.0 KB (~9,275 tok); +1.3 KB preamble | ~92,750 tok | ~231,875 tok | pending counted run ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364); [note 3](#measured-eval-notes)) |
| `/sync-gbrain` | opt-in | 466 B (~117 tok) | 36.7 KB (~8,951 tok); +1.3 KB preamble | ~89,510 tok | ~223,775 tok | pending counted run |
| `/setup-gbrain` | opt-in | 535 B (~134 tok) | 36.0 KB (~8,775 tok); +1.3 KB preamble | ~87,750 tok | ~219,375 tok | pending counted run |
| `/design-consultation` | opt-in | 1.2 KB (~297 tok) | 35.7 KB (~8,702 tok); +1.3 KB preamble | ~87,020 tok | ~217,550 tok | pending counted run |
| `/design-shotgun` | opt-in | 1.1 KB (~284 tok) | 33.9 KB (~8,266 tok); +1.3 KB preamble | ~82,660 tok | ~206,650 tok | pending counted run |
| `/plan-tune` | opt-in | 529 B (~133 tok) | 33.0 KB (~8,053 tok); +1.3 KB preamble | ~80,530 tok | ~201,325 tok | pending counted run |
| `/codex` | opt-in | 395 B (~99 tok) | 32.2 KB (~7,861 tok); +1.3 KB preamble | ~78,610 tok | ~196,525 tok | pending counted run |
| `/spec` | opt-in | 487 B (~122 tok) | 30.8 KB (~7,514 tok); +1.3 KB preamble | ~75,140 tok | ~187,850 tok | pending counted run |
| `/design-html` | opt-in | 449 B (~113 tok) | 30.3 KB (~7,403 tok); +1.3 KB preamble | ~74,030 tok | ~185,075 tok | pending counted run |
| `/browse` | opt-in | 441 B (~111 tok) | 29.1 KB (~7,078 tok) | ~70,780 tok | ~176,950 tok | pending counted run |
| `/eval-plan` | opt-in | 487 B (~122 tok) | 28.2 KB (~6,873 tok); +1.3 KB preamble | ~68,730 tok | ~171,825 tok | pending counted run |
| `/land-and-deploy` | opt-in | 403 B (~101 tok) | 27.9 KB (~6,811 tok); +1.3 KB preamble | ~68,110 tok | ~170,275 tok | pending counted run |
| `/canary` | opt-in | 368 B (~92 tok) | 27.2 KB (~6,649 tok); +1.3 KB preamble | ~66,490 tok | ~166,225 tok | pending counted run |
| `/captain` | opt-in | 589 B (~148 tok) | 27.0 KB (~6,590 tok); +1.3 KB preamble | ~65,900 tok | ~164,750 tok | pending counted run |
| `/qa` | core | 432 B (~108 tok) | 25.9 KB (~6,337 tok); +1.3 KB preamble | ~63,370 tok | ~158,425 tok | pending counted run |
| `/benchmark` | opt-in | 402 B (~101 tok) | 25.8 KB (~6,280 tok) | ~62,800 tok | ~157,000 tok | pending counted run |
| `/plan-eng-review` | core | 562 B (~141 tok) | 25.5 KB (~6,232 tok); +1.3 KB preamble | ~62,320 tok | ~155,800 tok | pending counted run ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364); [note 4](#measured-eval-notes)) |
| `/gstack-upgrade` | opt-in | 285 B (~71 tok) | 23.5 KB (~5,726 tok) | ~57,260 tok | ~143,150 tok | pending counted run |
| `/scrape` | opt-in | 431 B (~108 tok) | 22.6 KB (~5,496 tok) | ~54,960 tok | ~137,400 tok | pending counted run |
| `/context-restore` | opt-in | 458 B (~115 tok) | 21.8 KB (~5,328 tok); +1.3 KB preamble | ~53,280 tok | ~133,200 tok | pending counted run |
| `/document-generate` | opt-in | 554 B (~139 tok) | 20.8 KB (~5,076 tok); +1.3 KB preamble | ~50,760 tok | ~126,900 tok | pending counted run |
| `/skillify` | opt-in | 435 B (~109 tok) | 20.1 KB (~4,926 tok); +1.3 KB preamble | ~49,260 tok | ~123,150 tok | pending counted run |
| `/setup-deploy` | opt-in | 395 B (~99 tok) | 19.9 KB (~4,874 tok); +1.3 KB preamble | ~48,740 tok | ~121,850 tok | pending counted run |
| `/health` | opt-in | 378 B (~95 tok) | 19.0 KB (~4,651 tok); +1.3 KB preamble | ~46,510 tok | ~116,275 tok | pending counted run |
| `/qa-only` | opt-in | 395 B (~99 tok) | 18.5 KB (~4,528 tok); +1.3 KB preamble | ~45,280 tok | ~113,200 tok | pending counted run |
| `/ios-qa` | opt-in | 453 B (~114 tok) | 18.5 KB (~4,524 tok); +1.3 KB preamble | ~45,240 tok | ~113,100 tok | pending counted run |
| `/pair-agent` | opt-in | 359 B (~90 tok) | 18.3 KB (~4,481 tok); +1.3 KB preamble | ~44,810 tok | ~112,025 tok | pending counted run |
| `/context-save` | opt-in | 385 B (~96 tok) | 17.4 KB (~4,249 tok); +1.3 KB preamble | ~42,490 tok | ~106,225 tok | pending counted run |
| `/design-motion` | opt-in | 479 B (~120 tok) | 15.8 KB (~3,869 tok); +1.3 KB preamble | ~38,690 tok | ~96,725 tok | pending counted run |
| `/test-audit` | opt-in | 440 B (~110 tok) | 15.7 KB (~3,833 tok); +1.3 KB preamble | ~38,330 tok | ~95,825 tok | pending counted run |
| `/make-pdf` | opt-in | 461 B (~116 tok) | 15.5 KB (~3,766 tok) | ~37,660 tok | ~94,150 tok | pending counted run |
| `/document-release` | opt-in | 402 B (~101 tok) | 14.9 KB (~3,662 tok); +1.3 KB preamble | ~36,620 tok | ~91,550 tok | pending counted run |
| `/ubicloud` | opt-in | 447 B (~112 tok) | 14.4 KB (~3,537 tok); +1.3 KB preamble | ~35,370 tok | ~88,425 tok | pending counted run |
| `/open-gstack-browser` | opt-in | 404 B (~101 tok) | 13.3 KB (~3,242 tok) | ~32,420 tok | ~81,050 tok | pending counted run |
| `/modernize` | opt-in | 481 B (~121 tok) | 12.8 KB (~3,134 tok); +1.3 KB preamble | ~31,340 tok | ~78,350 tok | pending counted run |
| `/deslop-shared-libs` | opt-in | 292 B (~73 tok) | 12.8 KB (~3,109 tok) | ~31,090 tok | ~77,725 tok | pending counted run |
| `/runaway-stopper` | opt-in | 423 B (~106 tok) | 11.2 KB (~2,729 tok) | ~27,290 tok | ~68,225 tok | pending counted run |
| `/diagram` | opt-in | 546 B (~137 tok) | 11.1 KB (~2,704 tok) | ~27,040 tok | ~67,600 tok | pending counted run |
| `/benchmark-models` | opt-in | 427 B (~107 tok) | 10.9 KB (~2,639 tok) | ~26,390 tok | ~65,975 tok | pending counted run |
| `/landing-report` | opt-in | 396 B (~99 tok) | 10.5 KB (~2,589 tok); +1.3 KB preamble | ~25,890 tok | ~64,725 tok | pending counted run |
| `/setup-browser-cookies` | opt-in | 429 B (~108 tok) | 8.2 KB (~1,999 tok) | ~19,990 tok | ~49,975 tok | pending counted run |
| `/ios-design-review` | opt-in | 425 B (~107 tok) | 8.0 KB (~1,980 tok); +1.3 KB preamble | ~19,800 tok | ~49,500 tok | pending counted run |
| `/ios-sync` | opt-in | 482 B (~121 tok) | 7.5 KB (~1,851 tok); +1.3 KB preamble | ~18,510 tok | ~46,275 tok | pending counted run |
| `/ios-clean` | opt-in | 457 B (~115 tok) | 7.4 KB (~1,824 tok); +1.3 KB preamble | ~18,240 tok | ~45,600 tok | pending counted run |
| `/build-check` | opt-in | 472 B (~118 tok) | 7.3 KB (~1,775 tok) | ~17,750 tok | ~44,375 tok | pending counted run |
| `/learn` | opt-in | 384 B (~96 tok) | 7.2 KB (~1,770 tok); +1.3 KB preamble | ~17,700 tok | ~44,250 tok | pending counted run |
| `/write-skill` | opt-in | 501 B (~126 tok) | 7.1 KB (~1,764 tok); +1.3 KB preamble | ~17,640 tok | ~44,100 tok | pending counted run |
| `/ios-fix` | opt-in | 384 B (~96 tok) | 6.9 KB (~1,697 tok); +1.3 KB preamble | ~16,970 tok | ~42,425 tok | pending counted run |
| `/careful` | core | 743 B (~186 tok) | 5.1 KB (~1,249 tok) | ~12,490 tok | ~31,225 tok | pending counted run |
| `/freeze` | core | 991 B (~248 tok) | 4.3 KB (~1,057 tok) | ~10,570 tok | ~26,425 tok | pending counted run |
| `/guard` | opt-in | 1.4 KB (~361 tok) | 3.8 KB (~930 tok) | ~9,300 tok | ~23,250 tok | pending counted run |
| `/unfreeze` | core | 312 B (~78 tok) | 1.6 KB (~384 tok) | ~3,840 tok | ~9,600 tok | pending counted run |

## Measured eval notes

1. **`/review`** ([gstack-evals#211](https://github.com/garrytan/gstack-evals/pull/211), baseline `claude-opus-5-5`, full procedure, R2 home-field (stacks-r1; 42 known bugs, 2 passes)): +22.6pp [+11.0, +33.7] blocking recall (26.2% vs 3.6%, 84 chances across 42 known bugs), 8.9x session cost. Caveats: 41/42 bugs are home-field (stacks-r1 development suite, so no release claim and +22.6pp may run high); 42/66 sessions ran readers only after the contract Stop hook blocked them; new/false-blocker rows withdrawn in gstack-evals#458; judge checked against Gemini 4 Neon, not people.
2. **`/plan-ceo-review`** ([gstack-evals#402](https://github.com/garrytan/gstack-evals/pull/402), baseline `claude-opus-5-5`, CEO plan review counted head-to-head): +0.0pp [-7.3, +7.2] (34.3% vs 34.3%). Secondary model arm: GPT-6.1 Sol +0.0pp [-6.0, +6.0]. Caveats: Checked against model labels only (not human labels).
3. **`/autoplan`** ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364)): pending counted run — plain Opus hit 100% ceiling on gstack-evals#364 (FIX-METHOD).
4. **`/plan-eng-review`** ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364)): pending counted run — plain Opus hit 100% ceiling on gstack-evals#364 (FIX-METHOD).

### Pack-level and historical context (not attributed to individual active skills)

- **Skill-pack head-to-head (pack-level only)** ([gstack-evals#352](https://github.com/garrytan/gstack-evals/pull/352)): 58/100 vs 61/99 fixes, with 0/150 bug/security skill invocations — pack-level result only; not attributed to any individual active skill.
- **Removed /cso** ([gstack-evals#462](https://github.com/garrytan/gstack-evals/pull/462)): Claude Opus 5.5 -7.8pp [-19.6, +2.0] against a plain security audit prompt; skill removed in gstack#4833 (see [cut-skills.md](cut-skills.md)).
- **Removed test-first B2** ([gstack-evals#426](https://github.com/garrytan/gstack-evals/pull/426)): -1.5pp [-3.8, +0.9] pass-rate delta; removed in gstack#4707. Earlier retired/renamed names (/investigate removed; /verify renamed to /build-check) are excluded from the active-skill rows above.

## Methodology

- **Passive frontmatter:** exact UTF-8 byte length of each skill's YAML `--- ... ---` frontmatter block loaded into the host skill scanner at session start. Excludes each host's own per-skill XML/JSON wrapper, which varies by client.
- **Invoked body:** exact UTF-8 bytes of `SKILL.md` plus any forced `sections/preamble.md` (when `SKILL.md` invokes `gstack-skill-load preamble` or instructs reading `sections/preamble.md`) plus any eager `references/*.md` marked `for every invocation`. On-demand `sections/` and `references/` read conditionally during execution are excluded.
- **Token estimation & error band:** offline estimates divide exact bytes by calibrated per-content-class divisors (`frontmatter` /3.99, `skillmd` /4.21, `reference` /4.15, `artifact` /3.67, `legacy` /3.47, fallback /3.9; binary units `1 KB = 1,024 B`). Across the 219-file calibration corpus, offline estimates have 7.4% mean per-file error, <0.5% systematic bias, and up to ±40% worst-case single-file error (dense path/table files). Token sub-components sum before rounding, so displayed sub-columns may differ from their total by ±1 tok under offline estimates. Passing `--exact` replaces estimates with live Anthropic `count_tokens` counts and drops the `~` prefix.
- **Cumulative multi-turn re-read cost:** `10-turn re-read = invoked_tokens × 10` and `25-turn re-read = invoked_tokens × 25` (computed from each row's rounded invoked token count). Once a skill loads into conversation context, every later turn re-sends that body as cached input tokens until compaction or session end — so a ~15,000-token invoked skill becomes ~150,000 cached input tokens across 10 follow-up turns and ~375,000 across 25 turns. Real session spend varies with cache hit rates, compaction timing, and conditional section reads.
- **Pack classification:** reads `packs/skill-packs.json` when present; otherwise falls back to the Core-10 list (`/office-hours`, `/autoplan`, `/plan-ceo-review`, `/plan-eng-review`, `/review`, `/qa`, `/gstack-ship` (`ship`), `/careful`, `/freeze`, `/unfreeze`). All other shipped top-level skills are labeled `opt-in`. Directory symlink aliases pointing to another shipped skill are deduplicated to their canonical folder.
- **Measured delta vs plain Opus:** sourced exclusively from [docs/context-bill-measured.json](context-bill-measured.json), which records only counted public head-to-head runs against plain Claude Opus with public links and full suite caveats (exploratory quick-looks and uncounted runs are excluded). Every unmeasured active skill defaults to `pending counted run`. Safety guardrails (`/careful`, `/freeze`, `/unfreeze`, `/guard`) are kept as safety guards per [inventory.md](inventory.md) and have no counted head-to-head Opus delta.

### Regenerating and checking

```bash
bun bin/gstack-context-bill --markdown                     # print table to stdout
bun bin/gstack-context-bill --write docs/context-bill.md   # regenerate docs/context-bill.md
bun bin/gstack-context-bill --check docs/context-bill.md   # exit 1 if docs/context-bill.md drifted
bun bin/gstack-context-bill --exact --markdown             # opt-in live Anthropic count_tokens
```
