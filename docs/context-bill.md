# Per-skill context bill

Per-skill token cost for every shipped top-level Claude-host gstack skill (non-Claude-host-only skills such as `/claude-code` have no top-level `SKILL.md` here): passive frontmatter loaded at session start, entry-file invoked body (`SKILL.md` plus forced `sections/preamble.md` and eager references), **Full run** (entry payload plus all remaining `sections/**/*.md` and transitively referenced in-skill `.md` files read during execution, deduplicated), entry-file cumulative cached re-read tokens over 10-turn and 25-turn sessions, and counted public head-to-head results against plain Claude Opus.

Generated deterministically by `bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null bin/gstack-context-bill --write docs/context-bill.md` at each release, so it describes the last released version.

**Token mode:** Offline estimate (calibrated bytes/token per content class; 7.4% mean per-file error, <0.5% bias, up to ±40% worst single file). Run `bin/gstack-context-bill --exact --markdown` for exact Anthropic `count_tokens` counts. Bytes are exact.

**Pack classification source:** `packs/skill-packs.json` · **Measured delta ledger:** [docs/context-bill-measured.json](context-bill-measured.json).

## Summary totals

| Pack | Skills | Passive frontmatter | Invoked body sum | Median invoked body | Heaviest invoked body | Full run sum | Heaviest full run |
|---|---:|---:|---:|---:|---:|---:|---:|
| **Core (`core`)** | 10 | 7.3 KB (~1,865 tok) | 87.4 KB (~21,441 tok) | ~2,729 tok | ~2,760 tok (`/office-hours`) | 994.1 KB (~259,225 tok) | ~87,705 tok (`/gstack-ship` (`ship`)) |
| **Opt-in (`opt-in`)** | 57 | 26.9 KB (~6,896 tok) | 1.1 MB (~287,140 tok) | ~4,272 tok | ~19,005 tok (`/design-review`) | 1.8 MB (~453,412 tok) | ~30,406 tok (`/plan-devex-review`) |
| **Total shipped top-level catalog** | 67 | 34.1 KB (~8,761 tok) | 1.2 MB (~308,581 tok) | ~3,193 tok | ~19,005 tok (`/design-review`) | 2.7 MB (~712,637 tok) | ~87,705 tok (`/gstack-ship` (`ship`)) |

Default `./setup` installs the Core pack (10 skills) plus always-enabled `/gstack-upgrade` (11 top-level skills; 56 opt-in skills omitted), cutting passive session-start frontmatter by ~6,822 tok (78%) vs all 67 shipped top-level skills (pack membership alone: 10 core vs 67 total is ~6,896 tok, 79%).

Root router `SKILL.md` (`/gstack`, installed as `_gstack-command`): 409 B (~103 tok) passive, 15.9 KB (~3,867 tok) body (tracked separately from the 67 top-level skills).

## Top 10 heaviest invoked bodies

| Rank | Skill | Pack | `SKILL.md` | Forced preamble & refs | Invoked body | Full run | 10-turn re-read | 25-turn re-read |
|---:|---|---|---:|---:|---:|---:|---:|---:|
| 1 | `/design-review` | opt-in | 76.7 KB (~18,647 tok) | 1.4 KB (~358 tok) | 78.0 KB (~19,005 tok) | 118.6 KB (~29,645 tok) | ~190,050 tok | ~475,125 tok |
| 2 | `/devex-review` | opt-in | 53.3 KB (~12,968 tok) | 1.4 KB (~358 tok) | 54.7 KB (~13,327 tok) | 54.7 KB (~13,327 tok) | ~133,270 tok | ~333,175 tok |
| 3 | `/retro` | opt-in | 48.4 KB (~11,781 tok) | 1.4 KB (~358 tok) | 49.8 KB (~12,140 tok) | 57.1 KB (~14,051 tok) | ~121,400 tok | ~303,500 tok |
| 4 | `/plan-design-review` | opt-in | 47.6 KB (~11,566 tok) | 1.4 KB (~358 tok) | 48.9 KB (~11,925 tok) | 98.3 KB (~24,888 tok) | ~119,250 tok | ~298,125 tok |
| 5 | `/plan-devex-review` | opt-in | 38.9 KB (~9,455 tok) | 1.4 KB (~358 tok) | 40.2 KB (~9,813 tok) | 118.7 KB (~30,406 tok) | ~98,130 tok | ~245,325 tok |
| 6 | `/sync-gbrain` | opt-in | 35.4 KB (~8,611 tok) | 1.4 KB (~358 tok) | 36.8 KB (~8,969 tok) | 36.8 KB (~8,969 tok) | ~89,690 tok | ~224,225 tok |
| 7 | `/design-consultation` | opt-in | 35.3 KB (~8,592 tok) | 1.4 KB (~358 tok) | 36.7 KB (~8,950 tok) | 79.2 KB (~20,109 tok) | ~89,500 tok | ~223,750 tok |
| 8 | `/setup-gbrain` | opt-in | 35.1 KB (~8,545 tok) | 1.4 KB (~358 tok) | 36.5 KB (~8,904 tok) | 85.2 KB (~21,682 tok) | ~89,040 tok | ~222,600 tok |
| 9 | `/design-shotgun` | opt-in | 32.8 KB (~7,967 tok) | 1.4 KB (~358 tok) | 34.1 KB (~8,325 tok) | 48.7 KB (~12,151 tok) | ~83,250 tok | ~208,125 tok |
| 10 | `/plan-tune` | opt-in | 31.6 KB (~7,685 tok) | 1.4 KB (~358 tok) | 33.0 KB (~8,043 tok) | 33.0 KB (~8,043 tok) | ~80,430 tok | ~201,075 tok |

## Top 10 heaviest full runs

Ranked by full-run tokens descending: entry-file invoked body plus all remaining `sections/**/*.md` and transitively referenced in-skill `.md` files (deduplicated; see [Methodology](#methodology)).

| Rank | Skill | Pack | Invoked body | Additional sections & refs | Full run |
|---:|---|---|---:|---:|---:|
| 1 | `/gstack-ship` (`ship`) | core | 11.2 KB (~2,741 tok) | 323.6 KB (~84,964 tok) (20 files) | 334.8 KB (~87,705 tok) |
| 2 | `/plan-ceo-review` | core | 11.1 KB (~2,731 tok) | 128.3 KB (~33,681 tok) (2 files) | 139.4 KB (~36,412 tok) |
| 3 | `/plan-eng-review` | core | 11.1 KB (~2,726 tok) | 120.5 KB (~31,644 tok) (2 files) | 131.6 KB (~34,370 tok) |
| 4 | `/office-hours` | core | 11.2 KB (~2,760 tok) | 116.1 KB (~30,490 tok) (11 files) | 127.4 KB (~33,250 tok) |
| 5 | `/plan-devex-review` | opt-in | 40.2 KB (~9,813 tok) | 78.4 KB (~20,593 tok) (3 files) | 118.7 KB (~30,406 tok) |
| 6 | `/design-review` | opt-in | 78.0 KB (~19,005 tok) | 40.5 KB (~10,640 tok) (5 files) | 118.6 KB (~29,645 tok) |
| 7 | `/review` | core | 10.2 KB (~2,507 tok) | 103.4 KB (~27,018 tok) (8 files) | 113.6 KB (~29,525 tok) |
| 8 | `/plan-design-review` | opt-in | 48.9 KB (~11,925 tok) | 49.4 KB (~12,963 tok) (2 files) | 98.3 KB (~24,888 tok) |
| 9 | `/qa` | core | 11.2 KB (~2,753 tok) | 79.6 KB (~20,750 tok) (13 files) | 90.8 KB (~23,503 tok) |
| 10 | `/land-and-deploy` | opt-in | 27.9 KB (~6,807 tok) | 61.3 KB (~16,088 tok) (4 files) | 89.2 KB (~22,895 tok) |

## All shipped top-level skills

Sorted by invoked body tokens descending (tie-broken by invoked bytes descending, then skill folder name). `Invoked body` measures the entry payload (`SKILL.md` + forced `sections/preamble.md` + eager `references/*.md`). `Full run` adds every remaining `sections/**/*.md` in the skill folder plus every other in-skill `.md` file transitively referenced outside fenced code blocks (excluding `test/` fixtures and foreign host files, deduplicated by real path). Cumulative re-read columns apply `invoked_tokens × 10` and `invoked_tokens × 25` to the entry-file invoked body only.

| Skill | Pack | Passive frontmatter | Invoked body | Full run | 10-turn re-read | 25-turn re-read | Measured delta vs plain Opus |
|---|---|---:|---:|---:|---:|---:|---|
| `/design-review` | opt-in | 494 B (~124 tok) | 78.0 KB (~19,005 tok); +1.4 KB preamble | 118.6 KB (~29,645 tok); +5 sections | ~190,050 tok | ~475,125 tok | pending counted run |
| `/devex-review` | opt-in | 405 B (~102 tok) | 54.7 KB (~13,327 tok); +1.4 KB preamble | 54.7 KB (~13,327 tok) | ~133,270 tok | ~333,175 tok | pending counted run |
| `/retro` | opt-in | 1.0 KB (~259 tok) | 49.8 KB (~12,140 tok); +1.4 KB preamble | 57.1 KB (~14,051 tok); +1 section | ~121,400 tok | ~303,500 tok | pending counted run |
| `/plan-design-review` | opt-in | 439 B (~110 tok) | 48.9 KB (~11,925 tok); +1.4 KB preamble | 98.3 KB (~24,888 tok); +2 sections | ~119,250 tok | ~298,125 tok | pending counted run |
| `/plan-devex-review` | opt-in | 432 B (~108 tok) | 40.2 KB (~9,813 tok); +1.4 KB preamble | 118.7 KB (~30,406 tok); +2 sections, +1 ref | ~98,130 tok | ~245,325 tok | pending counted run |
| `/sync-gbrain` | opt-in | 459 B (~115 tok) | 36.8 KB (~8,969 tok); +1.4 KB preamble | 36.8 KB (~8,969 tok) | ~89,690 tok | ~224,225 tok | pending counted run |
| `/design-consultation` | opt-in | 1.1 KB (~284 tok) | 36.7 KB (~8,950 tok); +1.4 KB preamble | 79.2 KB (~20,109 tok); +1 section | ~89,500 tok | ~223,750 tok | pending counted run |
| `/setup-gbrain` | opt-in | 484 B (~121 tok) | 36.5 KB (~8,904 tok); +1.4 KB preamble | 85.2 KB (~21,682 tok); +5 sections, +1 ref | ~89,040 tok | ~222,600 tok | pending counted run |
| `/design-shotgun` | opt-in | 1.1 KB (~277 tok) | 34.1 KB (~8,325 tok); +1.4 KB preamble | 48.7 KB (~12,151 tok); +2 sections | ~83,250 tok | ~208,125 tok | pending counted run |
| `/plan-tune` | opt-in | 529 B (~133 tok) | 33.0 KB (~8,043 tok); +1.4 KB preamble | 33.0 KB (~8,043 tok) | ~80,430 tok | ~201,075 tok | pending counted run |
| `/codex` | opt-in | 392 B (~98 tok) | 32.0 KB (~7,805 tok); +1.4 KB preamble | 69.3 KB (~17,591 tok); +3 sections | ~78,050 tok | ~195,125 tok | pending counted run |
| `/spec` | opt-in | 487 B (~122 tok) | 31.4 KB (~7,660 tok); +1.4 KB preamble | 66.0 KB (~16,755 tok); +1 section | ~76,600 tok | ~191,500 tok | pending counted run |
| `/design-html` | opt-in | 449 B (~113 tok) | 30.1 KB (~7,351 tok); +1.4 KB preamble | 54.2 KB (~13,665 tok); +4 sections | ~73,510 tok | ~183,775 tok | pending counted run |
| `/browse` | opt-in | 411 B (~103 tok) | 29.9 KB (~7,280 tok) | 48.7 KB (~12,221 tok); +1 section | ~72,800 tok | ~182,000 tok | pending counted run |
| `/canary` | opt-in | 368 B (~92 tok) | 28.6 KB (~6,989 tok); +1.4 KB preamble | 28.6 KB (~6,989 tok) | ~69,890 tok | ~174,725 tok | pending counted run |
| `/captain` | opt-in | 513 B (~129 tok) | 28.5 KB (~6,963 tok); +1.4 KB preamble | 72.4 KB (~18,498 tok); +14 refs | ~69,630 tok | ~174,075 tok | pending counted run |
| `/land-and-deploy` | opt-in | 403 B (~101 tok) | 27.9 KB (~6,807 tok); +1.4 KB preamble | 89.2 KB (~22,895 tok); +4 sections | ~68,070 tok | ~170,175 tok | pending counted run |
| `/eval-plan` | opt-in | 472 B (~118 tok) | 27.1 KB (~6,618 tok); +1.4 KB preamble | 27.1 KB (~6,618 tok) | ~66,180 tok | ~165,450 tok | pending counted run |
| `/benchmark` | opt-in | 402 B (~101 tok) | 26.0 KB (~6,319 tok) | 29.6 KB (~7,279 tok); +1 section | ~63,190 tok | ~157,975 tok | pending counted run |
| `/gstack-upgrade` | opt-in | 294 B (~74 tok) | 23.5 KB (~5,724 tok) | 23.5 KB (~5,724 tok) | ~57,240 tok | ~143,100 tok | pending counted run |
| `/scrape` | opt-in | 429 B (~108 tok) | 23.1 KB (~5,611 tok) | 23.1 KB (~5,611 tok) | ~56,110 tok | ~140,275 tok | pending counted run |
| `/document-generate` | opt-in | 554 B (~139 tok) | 20.5 KB (~5,015 tok); +1.4 KB preamble | 20.5 KB (~5,015 tok) | ~50,150 tok | ~125,375 tok | pending counted run |
| `/skillify` | opt-in | 435 B (~109 tok) | 19.9 KB (~4,861 tok); +1.4 KB preamble | 19.9 KB (~4,861 tok) | ~48,610 tok | ~121,525 tok | pending counted run |
| `/setup-deploy` | opt-in | 404 B (~101 tok) | 19.7 KB (~4,816 tok); +1.4 KB preamble | 19.7 KB (~4,816 tok) | ~48,160 tok | ~120,400 tok | pending counted run |
| `/health` | opt-in | 448 B (~112 tok) | 19.0 KB (~4,645 tok); +1.4 KB preamble | 19.0 KB (~4,645 tok) | ~46,450 tok | ~116,125 tok | pending counted run |
| `/qa-only` | opt-in | 420 B (~105 tok) | 18.5 KB (~4,537 tok); +1.4 KB preamble | 31.7 KB (~7,999 tok); +2 sections | ~45,370 tok | ~113,425 tok | pending counted run |
| `/ios-qa` | opt-in | 453 B (~114 tok) | 18.2 KB (~4,465 tok); +1.4 KB preamble | 23.5 KB (~5,843 tok); +1 ref | ~44,650 tok | ~111,625 tok | pending counted run |
| `/pair-agent` | opt-in | 359 B (~90 tok) | 18.1 KB (~4,422 tok); +1.4 KB preamble | 18.1 KB (~4,422 tok) | ~44,220 tok | ~110,550 tok | pending counted run |
| `/test-audit` | opt-in | 458 B (~115 tok) | 17.5 KB (~4,272 tok); +1.4 KB preamble | 17.5 KB (~4,272 tok) | ~42,720 tok | ~106,800 tok | pending counted run |
| `/make-pdf` | opt-in | 391 B (~98 tok) | 16.5 KB (~4,006 tok) | 16.5 KB (~4,006 tok) | ~40,060 tok | ~100,150 tok | pending counted run |
| `/design-motion` | opt-in | 479 B (~120 tok) | 15.6 KB (~3,813 tok); +1.4 KB preamble | 38.6 KB (~9,858 tok); +4 sections | ~38,130 tok | ~95,325 tok | pending counted run |
| `/ubicloud` | opt-in | 403 B (~101 tok) | 14.9 KB (~3,641 tok); +1.4 KB preamble | 14.9 KB (~3,641 tok) | ~36,410 tok | ~91,025 tok | pending counted run |
| `/document-release` | opt-in | 402 B (~101 tok) | 14.7 KB (~3,600 tok); +1.4 KB preamble | 61.5 KB (~15,892 tok); +2 sections | ~36,000 tok | ~90,000 tok | pending counted run |
| `/open-gstack-browser` | opt-in | 410 B (~103 tok) | 13.1 KB (~3,193 tok) | 13.1 KB (~3,193 tok) | ~31,930 tok | ~79,825 tok | pending counted run |
| `/deslop-shared-libs` | opt-in | 320 B (~80 tok) | 13.0 KB (~3,161 tok) | 13.0 KB (~3,161 tok) | ~31,610 tok | ~79,025 tok | pending counted run |
| `/modernize` | opt-in | 481 B (~121 tok) | 12.5 KB (~3,075 tok); +1.4 KB preamble | 12.5 KB (~3,075 tok) | ~30,750 tok | ~76,875 tok | pending counted run |
| `/runaway-stopper` | opt-in | 414 B (~104 tok) | 11.8 KB (~2,882 tok) | 14.4 KB (~3,559 tok); +2 refs | ~28,820 tok | ~72,050 tok | pending counted run |
| `/office-hours` | core | 1.2 KB (~320 tok) | 11.2 KB (~2,760 tok); +1.4 KB preamble | 127.4 KB (~33,250 tok); +11 sections | ~27,600 tok | ~69,000 tok | pending counted run |
| `/autoplan` | core | 452 B (~113 tok) | 11.2 KB (~2,758 tok); +1.4 KB preamble | 46.4 KB (~11,995 tok); +1 ref | ~27,580 tok | ~68,950 tok | pending counted run ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364); [note 1](#measured-eval-notes)) |
| `/qa` | core | 456 B (~114 tok) | 11.2 KB (~2,753 tok); +1.4 KB preamble | 90.8 KB (~23,503 tok); +9 sections, +4 refs | ~27,530 tok | ~68,825 tok | pending counted run |
| `/landing-report` | opt-in | 396 B (~99 tok) | 11.2 KB (~2,751 tok); +1.4 KB preamble | 11.2 KB (~2,751 tok) | ~27,510 tok | ~68,775 tok | pending counted run |
| `/gstack-ship` (`ship`) | core | 457 B (~115 tok) | 11.2 KB (~2,741 tok); +1.4 KB preamble | 334.8 KB (~87,705 tok); +19 sections, +1 ref | ~27,410 tok | ~68,525 tok | pending counted run |
| `/plan-ceo-review` | core | 1.3 KB (~341 tok) | 11.1 KB (~2,731 tok); +1.4 KB preamble | 139.4 KB (~36,412 tok); +2 sections | ~27,310 tok | ~68,275 tok | +0.0pp [-7.3, +7.2] (34.3% vs 34.3%); GPT-6.1 Sol +0.0pp [-6.0, +6.0] ([gstack-evals#273](https://github.com/garrytan/gstack-evals/pull/273); [note 2](#measured-eval-notes)) |
| `/plan-eng-review` | core | 494 B (~124 tok) | 11.1 KB (~2,726 tok); +1.4 KB preamble | 131.6 KB (~34,370 tok); +2 sections | ~27,260 tok | ~68,150 tok | pending counted run ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364); [note 3](#measured-eval-notes)) |
| `/diagram` | opt-in | 484 B (~121 tok) | 10.9 KB (~2,656 tok) | 10.9 KB (~2,656 tok) | ~26,560 tok | ~66,400 tok | pending counted run |
| `/benchmark-models` | opt-in | 427 B (~107 tok) | 10.6 KB (~2,590 tok) | 10.6 KB (~2,590 tok) | ~25,900 tok | ~64,750 tok | pending counted run |
| `/review` | core | 860 B (~216 tok) | 10.2 KB (~2,507 tok); +1.4 KB preamble | 113.6 KB (~29,525 tok); +5 sections, +3 refs | ~25,070 tok | ~62,675 tok | +33.33pp [+16.67, +50.00] Recall@minP>=0.5 (33.33% [10/30] vs 0.00% [0/30] two-pass plain Opus none-2x, sign-flip p=0.00199, McNemar p=0.00195), F1 +31.33pp [+16.67, +46.89] (31.33% vs 0.00%, p=0.00097; $2.95 vs $1.17/PR metered API cost, $1.26/PR ledger-committed); vs intact #5002 (n=29): 34.48% vs 13.79% (+20.69pp [-3.45, +41.38], NI p=0.00236), F1 32.41% vs 13.79% (+18.62pp [-1.84, +38.62], NI p=0.00140), -19.5% API cost/PR ($2.92 vs $3.63, p=0.00178), -70.7% $/grader-matched blocker ($7.70 vs $26.30), -36.0% specialists (110 vs 172) ([gstack-evals#535 @ fe84a7ba84aa](https://github.com/garrytan/gstack-evals/blob/fe84a7ba84aa23536609fe30ac16c8a4c0ba2889/wiki/board/2026-12-05-review-5088-heldout-confirmation-results/README.md); [note 4](#measured-eval-notes)) |
| `/design-taste` | opt-in | 452 B (~113 tok) | 9.8 KB (~2,387 tok) | 9.8 KB (~2,387 tok) | ~23,870 tok | ~59,675 tok | pending counted run |
| `/port` | opt-in | 465 B (~117 tok) | 9.0 KB (~2,192 tok) | 17.1 KB (~4,181 tok); +1 ref | ~21,920 tok | ~54,800 tok | pending counted run |
| `/digital-twin` | opt-in | 522 B (~131 tok) | 8.9 KB (~2,172 tok) | 18.8 KB (~4,597 tok); +2 refs | ~21,720 tok | ~54,300 tok | pending counted run |
| `/setup-browser-cookies` | opt-in | 429 B (~108 tok) | 8.6 KB (~2,093 tok) | 8.6 KB (~2,093 tok) | ~20,930 tok | ~52,325 tok | pending counted run |
| `/context-restore` | opt-in | 388 B (~97 tok) | 8.3 KB (~2,026 tok) | 15.0 KB (~3,766 tok); +1 section | ~20,260 tok | ~50,650 tok | pending counted run |
| `/ios-design-review` | opt-in | 425 B (~107 tok) | 7.8 KB (~1,918 tok); +1.4 KB preamble | 7.8 KB (~1,918 tok) | ~19,180 tok | ~47,950 tok | pending counted run |
| `/build-check` | opt-in | 472 B (~118 tok) | 7.8 KB (~1,894 tok) | 7.8 KB (~1,894 tok) | ~18,940 tok | ~47,350 tok | pending counted run |
| `/ci-audit` | opt-in | 445 B (~112 tok) | 7.4 KB (~1,803 tok) | 7.4 KB (~1,803 tok) | ~18,030 tok | ~45,075 tok | pending counted run |
| `/ios-sync` | opt-in | 482 B (~121 tok) | 7.3 KB (~1,792 tok); +1.4 KB preamble | 7.3 KB (~1,792 tok) | ~17,920 tok | ~44,800 tok | pending counted run |
| `/ios-clean` | opt-in | 457 B (~115 tok) | 7.1 KB (~1,764 tok); +1.4 KB preamble | 7.1 KB (~1,764 tok) | ~17,640 tok | ~44,100 tok | pending counted run |
| `/learn` | opt-in | 393 B (~98 tok) | 7.0 KB (~1,718 tok); +1.4 KB preamble | 17.9 KB (~4,598 tok); +1 section | ~17,180 tok | ~42,950 tok | pending counted run |
| `/write-skill` | opt-in | 487 B (~122 tok) | 6.9 KB (~1,701 tok); +1.4 KB preamble | 10.1 KB (~2,496 tok); +1 ref | ~17,010 tok | ~42,525 tok | pending counted run |
| `/ios-fix` | opt-in | 384 B (~96 tok) | 6.7 KB (~1,646 tok); +1.4 KB preamble | 6.7 KB (~1,646 tok) | ~16,460 tok | ~41,150 tok | pending counted run |
| `/complexity-killer` | opt-in | 425 B (~107 tok) | 6.6 KB (~1,610 tok) | 6.6 KB (~1,610 tok) | ~16,100 tok | ~40,250 tok | pending counted run |
| `/merge-queue` | opt-in | 237 B (~59 tok) | 5.8 KB (~1,433 tok); +1.4 KB preamble | 5.8 KB (~1,433 tok) | ~14,330 tok | ~35,825 tok | pending counted run |
| `/careful` | core | 781 B (~196 tok) | 5.1 KB (~1,248 tok) | 5.1 KB (~1,248 tok) | ~12,480 tok | ~31,200 tok | pending counted run |
| `/context-save` | opt-in | 327 B (~82 tok) | 4.9 KB (~1,196 tok) | 4.9 KB (~1,196 tok) | ~11,960 tok | ~29,900 tok | pending counted run |
| `/freeze` | core | 991 B (~248 tok) | 3.9 KB (~945 tok) | 3.9 KB (~945 tok) | ~9,450 tok | ~23,625 tok | pending counted run |
| `/guard` | opt-in | 1.4 KB (~361 tok) | 3.6 KB (~866 tok) | 3.6 KB (~866 tok) | ~8,660 tok | ~21,650 tok | pending counted run |
| `/unfreeze` | core | 312 B (~78 tok) | 1.1 KB (~272 tok) | 1.1 KB (~272 tok) | ~2,720 tok | ~6,800 tok | pending counted run |

## Measured eval notes

1. **`/autoplan`** ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364)): pending counted run — plain Opus hit 100% ceiling on gstack-evals#364 (FIX-METHOD).
2. **`/plan-ceo-review`** ([gstack-evals#273](https://github.com/garrytan/gstack-evals/pull/273), baseline `claude-opus-5-5`, CEO plan review counted head-to-head): +0.0pp [-7.3, +7.2] (34.3% vs 34.3%). Secondary model arm: GPT-6.1 Sol +0.0pp [-6.0, +6.0]. Caveats: Checked against model labels only (not human labels).
3. **`/plan-eng-review`** ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364)): pending counted run — plain Opus hit 100% ceiling on gstack-evals#364 (FIX-METHOD).
4. **`/review`** ([gstack-evals#535 @ fe84a7ba84aa](https://github.com/garrytan/gstack-evals/blob/fe84a7ba84aa23536609fe30ac16c8a4c0ba2889/wiki/board/2026-12-05-review-5088-heldout-confirmation-results/README.md), baseline `claude-opus-5-5`, sealed held-out confirmation on 30 fresh garrytan/gstack PRs (review-units-r2-heldout, 30 blockers, 15 <=300L / 15 >300L, deterministic review-units-grader-v2 +/-25L; tested /review --army multi-agent specialist mode at gstack@679b8829215f [#5069+#5088], --no-voice; preregistered verdict: Row 1 KEEP AND PUBLISH CONTEXT-BILL)): +33.33pp [+16.67, +50.00] Recall@minP>=0.5 (33.33% [10/30] vs 0.00% [0/30] two-pass plain Opus none-2x, sign-flip p=0.00199, McNemar p=0.00195), F1 +31.33pp [+16.67, +46.89] (31.33% vs 0.00%, p=0.00097; $2.95 vs $1.17/PR metered API cost, $1.26/PR ledger-committed); vs intact #5002 (n=29): 34.48% vs 13.79% (+20.69pp [-3.45, +41.38], NI p=0.00236), F1 32.41% vs 13.79% (+18.62pp [-1.84, +38.62], NI p=0.00140), -19.5% API cost/PR ($2.92 vs $3.63, p=0.00178), -70.7% $/grader-matched blocker ($7.70 vs $26.30), -36.0% specialists (110 vs 172). Caveats: (1) Automated false blockers/PR rose to 0.63/PR (19 unmatched of 30 emitted blockers; Kuhn micro precision 36.7%, FBR 63.3%) vs 0.20/PR (#5002, 6/10, 40.0% precision; 0.21/PR scored, paired n=29 +0.41/PR p=0.0467) and 0.03/PR (none-2x, 1 unmatched of 1 emitted, 0 true hits), with 30/30 (100.0%) pointing to real files/lines on disk (0 invalid-anchor speculative FPs; 3 duplicates within +/-25L of a matched blocker, 6 in the GT file outside +/-25L, 10 valid-anchor findings in other files; deterministic severity, file-path, and +/-25L grading rather than semantic human verification). (2) Structural self-host bundle overlap on garrytan/gstack PRs (24/30 touched paths, 19/30 blocker files, 11/30 zero blocker-file overlap, 1/19 differential post-fix only in candidate); 100% parent+subagent transcript audit across all 4,815 tool calls in all 120 counted sessions found 0 unauthorized reads and 0 repo instruction loads; candidate scored higher on the 11/30 zero-overlap subset (36.36% vs 31.58% ITT Recall@minP>=0.5), and excluding the 1/19 differential PR changes zero decision-table rows. (3) Mode scope: measured /review --army (multi-agent specialist mode, 3.67 specialists/PR, --no-voice) at gstack@679b8829215f before Dec 9 #5231 switched standalone /review to a lean single-pass inline default (0 default subagents); the lean default has not yet completed a counted 30-PR held-out confirmation on Claude Opus 5.5 or Gemini 4 Neon.

### Pack-level and historical context (not attributed to individual active skills)

- **Skill-pack head-to-head (pack-level only)** ([gstack-evals#352](https://github.com/garrytan/gstack-evals/pull/352)): 58/100 vs 61/99 fixes, with 0/150 bug/security skill invocations — pack-level result only; not attributed to any individual active skill.
- **Removed /cso** ([gstack-evals#462](https://github.com/garrytan/gstack-evals/pull/462)): Claude Opus 5.5 -7.8pp [-19.6, +2.0] against a plain security audit prompt; skill removed in gstack#4833 (see [cut-skills.md](cut-skills.md)).
- **Removed test-first B2** ([gstack-evals#426](https://github.com/garrytan/gstack-evals/pull/426)): -1.5pp [-3.8, +0.9] pass-rate delta; removed in gstack#4707. Earlier retired/renamed names (/investigate removed; /verify renamed to /build-check) are excluded from the active-skill rows above.

## Methodology

- **Passive frontmatter:** exact UTF-8 byte length of each skill's YAML `--- ... ---` frontmatter block loaded into the host skill scanner at session start. Excludes each host's own per-skill XML/JSON wrapper, which varies by client.
- **Invoked body:** exact UTF-8 bytes of `SKILL.md` plus any forced `sections/preamble.md` (when `SKILL.md` invokes `gstack-skill-load preamble` or instructs reading `sections/preamble.md`) plus any eager `references/*.md` marked `for every invocation`. Measures the entry-file payload only; deferred workflow files appear in the `Full run` column.
- **Full run:** deterministic in-skill ceiling computed as `unique(SKILL.md ∪ forced_preamble ∪ eager_refs ∪ sections/**/*.md ∪ transitive_in_skill_refs)`. Starts from the entry payload, adds every remaining `sections/**/*.md` file inside the skill directory, and then transitively includes every other in-skill `.md` file whose skill-relative path appears outside fenced code blocks in any already-included file (such as `review/checklist.md`, `review/specialists/*.md`, `ship/DRIVER.md`, `qa/templates/*.md`, and `digital-twin/references/*.md`). Deduplicates by canonical real path so `sections/preamble.md` and eager references are never double-counted, and excludes `test/`/`tests/` fixture folders and root foreign-host files (`AGENTS.md`, etc.). Conditional branches may load a subset in a given session; cross-skill reads (for example `/gstack-ship` loading `review/checklist.md` and `review/specialists/*.md`, or `/autoplan` invoking phase skills) and the opt-in shared `references/preamble-full.md` stay under their owning skill or shared doc rather than double-counting across rows.
- **Token estimation & error band:** offline estimates divide exact bytes by calibrated per-content-class divisors (`frontmatter` /3.99, `skillmd` /4.21, `reference` /4.15, `artifact` /3.67, `legacy` /3.47, fallback /3.9; binary units `1 KB = 1,024 B`). Across the 219-file calibration corpus, offline estimates have 7.4% mean per-file error, <0.5% systematic bias, and up to ±40% worst-case single-file error (dense path/table files). Token sub-components sum before rounding, so displayed sub-columns may differ from their total by ±1 tok under offline estimates. Passing `--exact` replaces estimates with live Anthropic `count_tokens` counts and drops the `~` prefix.
- **Cumulative multi-turn re-read cost:** `10-turn re-read = invoked_tokens × 10` and `25-turn re-read = invoked_tokens × 25` (computed from each row's rounded entry-file invoked token count). Once a skill loads into conversation context, every later turn re-sends that entry body as cached input tokens until compaction or session end — so a ~15,000-token invoked skill becomes ~150,000 cached input tokens across 10 follow-up turns and ~375,000 across 25 turns. These projections cover the entry-file invoked body only, not full-conversation cost after workflow sections load; real session spend also includes any `sections/*.md` and `references/*.md` read during execution (conditional or required once a workflow begins) and varies with cache hit rates and compaction timing.
- **Pack classification:** reads `packs/skill-packs.json` when present; otherwise falls back to the Core-10 list (`/office-hours`, `/autoplan`, `/plan-ceo-review`, `/plan-eng-review`, `/review`, `/qa`, `/gstack-ship` (`ship`), `/careful`, `/freeze`, `/unfreeze`). All other shipped top-level skills are labeled `opt-in`. Directory symlink aliases pointing to another shipped skill are deduplicated to their canonical folder.
- **Measured delta vs plain Opus:** sourced exclusively from [docs/context-bill-measured.json](context-bill-measured.json), which records only counted public head-to-head runs against plain Claude Opus with public links and full suite caveats (exploratory quick-looks and uncounted runs are excluded). Every unmeasured active skill defaults to `pending counted run`. Safety guardrails (`/careful`, `/freeze`, `/unfreeze`, `/guard`) are kept as safety guards per [inventory.md](inventory.md) and have no counted head-to-head Opus delta.

### Regenerating and checking

```bash
bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null bin/gstack-context-bill --markdown                     # print table to stdout
bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null bin/gstack-context-bill --write docs/context-bill.md   # regenerate docs/context-bill.md
bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null bin/gstack-context-bill --check docs/context-bill.md   # exit 1 if docs/context-bill.md drifted
bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null bin/gstack-context-bill --exact --markdown             # opt-in live Anthropic count_tokens
```
