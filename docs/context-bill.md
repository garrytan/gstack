# Per-skill context bill

Per-skill token cost for every shipped top-level Claude-host gstack skill (non-Claude-host-only skills such as `/claude-code` have no top-level `SKILL.md` here): passive frontmatter loaded at session start, entry-file invoked body (`SKILL.md` plus forced `sections/preamble.md` and eager references), **Full run** (entry payload plus all remaining `sections/**/*.md` and transitively referenced in-skill `.md` files read during execution, deduplicated), entry-file cumulative cached re-read tokens over 10-turn and 25-turn sessions, and counted public head-to-head results against plain Claude Opus.

Generated deterministically by `bun --no-env-file --config=/dev/null bin/gstack-context-bill --write docs/context-bill.md` and verified in CI by `bun --no-env-file --config=/dev/null bin/gstack-context-bill --check docs/context-bill.md`.

**Token mode:** Offline estimate (calibrated bytes/token per content class; 7.4% mean per-file error, <0.5% bias, up to ±40% worst single file). Run `bin/gstack-context-bill --exact --markdown` for exact Anthropic `count_tokens` counts. Bytes are exact.

**Pack classification source:** `packs/skill-packs.json` · **Measured delta ledger:** [docs/context-bill-measured.json](context-bill-measured.json).

## Summary totals

| Pack | Skills | Passive frontmatter | Invoked body sum | Median invoked body | Heaviest invoked body | Full run sum | Heaviest full run |
|---|---:|---:|---:|---:|---:|---:|---:|
| **Core (`core`)** | 10 | 8.6 KB (~2,207 tok) | 89.3 KB (~21,908 tok) | ~2,743 tok | ~2,760 tok (`/office-hours`) | 1.2 MB (~321,076 tok) | ~96,226 tok (`/gstack-ship` (`ship`)) |
| **Opt-in (`opt-in`)** | 58 | 27.3 KB (~7,020 tok) | 1.2 MB (~293,252 tok) | ~4,267 tok | ~18,988 tok (`/design-review`) | 1.8 MB (~464,666 tok) | ~30,602 tok (`/plan-devex-review`) |
| **Total shipped top-level catalog** | 68 | 35.9 KB (~9,227 tok) | 1.3 MB (~315,160 tok) | ~3,397 tok | ~18,988 tok (`/design-review`) | 3.0 MB (~785,742 tok) | ~96,226 tok (`/gstack-ship` (`ship`)) |

Default `./setup` installs the Core pack (10 skills) plus always-enabled `/gstack-upgrade` (11 top-level skills; 57 opt-in skills omitted), cutting passive session-start frontmatter by ~6,946 tok (75%) vs all 68 shipped top-level skills (pack membership alone: 10 core vs 68 total is ~7,020 tok, 76%).

Root router `SKILL.md` (`/gstack`, installed as `_gstack-command`): 409 B (~103 tok) passive, 16.0 KB (~3,890 tok) body (tracked separately from the 68 top-level skills).

## Top 10 heaviest invoked bodies

| Rank | Skill | Pack | `SKILL.md` | Forced preamble & refs | Invoked body | Full run | 10-turn re-read | 25-turn re-read |
|---:|---|---|---:|---:|---:|---:|---:|---:|
| 1 | `/design-review` | opt-in | 76.6 KB (~18,630 tok) | 1.4 KB (~358 tok) | 78.0 KB (~18,988 tok) | 118.5 KB (~29,641 tok) | ~189,880 tok | ~474,700 tok |
| 2 | `/devex-review` | opt-in | 53.4 KB (~12,988 tok) | 1.4 KB (~358 tok) | 54.8 KB (~13,346 tok) | 54.8 KB (~13,346 tok) | ~133,460 tok | ~333,650 tok |
| 3 | `/retro` | opt-in | 48.4 KB (~11,774 tok) | 1.4 KB (~358 tok) | 49.8 KB (~12,133 tok) | 57.1 KB (~14,044 tok) | ~121,330 tok | ~303,325 tok |
| 4 | `/plan-design-review` | opt-in | 48.0 KB (~11,666 tok) | 1.4 KB (~358 tok) | 49.3 KB (~12,024 tok) | 98.8 KB (~25,008 tok) | ~120,240 tok | ~300,600 tok |
| 5 | `/plan-devex-review` | opt-in | 39.3 KB (~9,557 tok) | 1.4 KB (~358 tok) | 40.7 KB (~9,915 tok) | 119.4 KB (~30,602 tok) | ~99,150 tok | ~247,875 tok |
| 6 | `/sync-gbrain` | opt-in | 35.4 KB (~8,600 tok) | 1.4 KB (~358 tok) | 36.7 KB (~8,958 tok) | 36.7 KB (~8,958 tok) | ~89,580 tok | ~223,950 tok |
| 7 | `/design-consultation` | opt-in | 35.1 KB (~8,549 tok) | 1.4 KB (~358 tok) | 36.5 KB (~8,907 tok) | 78.9 KB (~20,035 tok) | ~89,070 tok | ~222,675 tok |
| 8 | `/setup-gbrain` | opt-in | 34.9 KB (~8,482 tok) | 1.4 KB (~358 tok) | 36.2 KB (~8,840 tok) | 84.4 KB (~21,480 tok) | ~88,400 tok | ~221,000 tok |
| 9 | `/design-shotgun` | opt-in | 32.7 KB (~7,963 tok) | 1.4 KB (~358 tok) | 34.1 KB (~8,321 tok) | 48.7 KB (~12,148 tok) | ~83,210 tok | ~208,025 tok |
| 10 | `/plan-tune` | opt-in | 31.4 KB (~7,635 tok) | 1.4 KB (~358 tok) | 32.8 KB (~7,993 tok) | 32.8 KB (~7,993 tok) | ~79,930 tok | ~199,825 tok |

## Top 10 heaviest full runs

Ranked by full-run tokens descending: entry-file invoked body plus all remaining `sections/**/*.md` and transitively referenced in-skill `.md` files (deduplicated; see [Methodology](#methodology)).

| Rank | Skill | Pack | Invoked body | Additional sections & refs | Full run |
|---:|---|---|---:|---:|---:|
| 1 | `/gstack-ship` (`ship`) | core | 11.2 KB (~2,747 tok) | 356.0 KB (~93,479 tok) (20 files) | 367.2 KB (~96,226 tok) |
| 2 | `/review` | core | 11.1 KB (~2,738 tok) | 224.5 KB (~58,841 tok) (21 files) | 235.7 KB (~61,579 tok) |
| 3 | `/plan-ceo-review` | core | 11.1 KB (~2,717 tok) | 128.8 KB (~33,827 tok) (2 files) | 139.9 KB (~36,544 tok) |
| 4 | `/office-hours` | core | 11.2 KB (~2,760 tok) | 117.3 KB (~30,801 tok) (11 files) | 128.5 KB (~33,561 tok) |
| 5 | `/plan-eng-review` | core | 11.2 KB (~2,749 tok) | 117.4 KB (~30,812 tok) (2 files) | 128.5 KB (~33,561 tok) |
| 6 | `/autoplan` | core | 11.2 KB (~2,759 tok) | 116.8 KB (~30,677 tok) (11 files) | 128.1 KB (~33,436 tok) |
| 7 | `/plan-devex-review` | opt-in | 40.7 KB (~9,915 tok) | 78.8 KB (~20,687 tok) (3 files) | 119.4 KB (~30,602 tok) |
| 8 | `/design-review` | opt-in | 78.0 KB (~18,988 tok) | 40.6 KB (~10,653 tok) (5 files) | 118.5 KB (~29,641 tok) |
| 9 | `/plan-design-review` | opt-in | 49.3 KB (~12,024 tok) | 49.5 KB (~12,984 tok) (2 files) | 98.8 KB (~25,008 tok) |
| 10 | `/qa` | core | 11.2 KB (~2,753 tok) | 79.5 KB (~20,731 tok) (13 files) | 90.7 KB (~23,484 tok) |

## All shipped top-level skills

Sorted by invoked body tokens descending (tie-broken by invoked bytes descending, then skill folder name). `Invoked body` measures the entry payload (`SKILL.md` + forced `sections/preamble.md` + eager `references/*.md`). `Full run` adds every remaining `sections/**/*.md` in the skill folder plus every other in-skill `.md` file transitively referenced outside fenced code blocks (excluding `test/` fixtures and foreign host files, deduplicated by real path). Cumulative re-read columns apply `invoked_tokens × 10` and `invoked_tokens × 25` to the entry-file invoked body only.

| Skill | Pack | Passive frontmatter | Invoked body | Full run | 10-turn re-read | 25-turn re-read | Measured delta vs plain Opus |
|---|---|---:|---:|---:|---:|---:|---|
| `/design-review` | opt-in | 494 B (~124 tok) | 78.0 KB (~18,988 tok); +1.4 KB preamble | 118.5 KB (~29,641 tok); +5 sections | ~189,880 tok | ~474,700 tok | pending counted run |
| `/devex-review` | opt-in | 405 B (~102 tok) | 54.8 KB (~13,346 tok); +1.4 KB preamble | 54.8 KB (~13,346 tok) | ~133,460 tok | ~333,650 tok | pending counted run |
| `/retro` | opt-in | 1.0 KB (~259 tok) | 49.8 KB (~12,133 tok); +1.4 KB preamble | 57.1 KB (~14,044 tok); +1 section | ~121,330 tok | ~303,325 tok | pending counted run |
| `/plan-design-review` | opt-in | 439 B (~110 tok) | 49.3 KB (~12,024 tok); +1.4 KB preamble | 98.8 KB (~25,008 tok); +2 sections | ~120,240 tok | ~300,600 tok | pending counted run |
| `/plan-devex-review` | opt-in | 432 B (~108 tok) | 40.7 KB (~9,915 tok); +1.4 KB preamble | 119.4 KB (~30,602 tok); +2 sections, +1 ref | ~99,150 tok | ~247,875 tok | pending counted run |
| `/sync-gbrain` | opt-in | 459 B (~115 tok) | 36.7 KB (~8,958 tok); +1.4 KB preamble | 36.7 KB (~8,958 tok) | ~89,580 tok | ~223,950 tok | pending counted run |
| `/design-consultation` | opt-in | 1.1 KB (~284 tok) | 36.5 KB (~8,907 tok); +1.4 KB preamble | 78.9 KB (~20,035 tok); +1 section | ~89,070 tok | ~222,675 tok | pending counted run |
| `/setup-gbrain` | opt-in | 484 B (~121 tok) | 36.2 KB (~8,840 tok); +1.4 KB preamble | 84.4 KB (~21,480 tok); +5 sections, +1 ref | ~88,400 tok | ~221,000 tok | pending counted run |
| `/design-shotgun` | opt-in | 1.1 KB (~277 tok) | 34.1 KB (~8,321 tok); +1.4 KB preamble | 48.7 KB (~12,148 tok); +2 sections | ~83,210 tok | ~208,025 tok | pending counted run |
| `/plan-tune` | opt-in | 529 B (~133 tok) | 32.8 KB (~7,993 tok); +1.4 KB preamble | 32.8 KB (~7,993 tok) | ~79,930 tok | ~199,825 tok | pending counted run |
| `/codex` | opt-in | 392 B (~98 tok) | 32.0 KB (~7,809 tok); +1.4 KB preamble | 69.3 KB (~17,593 tok); +3 sections | ~78,090 tok | ~195,225 tok | pending counted run |
| `/spec` | opt-in | 487 B (~122 tok) | 31.4 KB (~7,658 tok); +1.4 KB preamble | 64.8 KB (~16,445 tok); +1 section | ~76,580 tok | ~191,450 tok | pending counted run |
| `/design-html` | opt-in | 449 B (~113 tok) | 30.1 KB (~7,343 tok); +1.4 KB preamble | 54.0 KB (~13,620 tok); +4 sections | ~73,430 tok | ~183,575 tok | pending counted run |
| `/eval-plan` | opt-in | 487 B (~122 tok) | 29.9 KB (~7,310 tok); +1.4 KB preamble | 29.9 KB (~7,310 tok) | ~73,100 tok | ~182,750 tok | pending counted run |
| `/browse` | opt-in | 411 B (~103 tok) | 29.9 KB (~7,280 tok) | 48.7 KB (~12,221 tok); +1 section | ~72,800 tok | ~182,000 tok | pending counted run |
| `/canary` | opt-in | 368 B (~92 tok) | 28.6 KB (~6,989 tok); +1.4 KB preamble | 28.6 KB (~6,989 tok) | ~69,890 tok | ~174,725 tok | pending counted run |
| `/captain` | opt-in | 513 B (~129 tok) | 28.1 KB (~6,872 tok); +1.4 KB preamble | 71.7 KB (~18,306 tok); +14 refs | ~68,720 tok | ~171,800 tok | pending counted run |
| `/land-and-deploy` | opt-in | 403 B (~101 tok) | 27.8 KB (~6,800 tok); +1.4 KB preamble | 90.4 KB (~23,215 tok); +4 sections | ~68,000 tok | ~170,000 tok | pending counted run |
| `/benchmark` | opt-in | 402 B (~101 tok) | 26.0 KB (~6,319 tok) | 29.6 KB (~7,279 tok); +1 section | ~63,190 tok | ~157,975 tok | pending counted run |
| `/gstack-upgrade` | opt-in | 294 B (~74 tok) | 23.5 KB (~5,724 tok) | 23.5 KB (~5,724 tok) | ~57,240 tok | ~143,100 tok | pending counted run |
| `/implement` | opt-in | 480 B (~120 tok) | 23.2 KB (~5,661 tok); +1.4 KB preamble | 44.4 KB (~11,034 tok); +1 section, +2 refs | ~56,610 tok | ~141,525 tok | pending counted run |
| `/scrape` | opt-in | 429 B (~108 tok) | 23.1 KB (~5,611 tok) | 23.1 KB (~5,611 tok) | ~56,110 tok | ~140,275 tok | pending counted run |
| `/document-generate` | opt-in | 554 B (~139 tok) | 20.5 KB (~5,015 tok); +1.4 KB preamble | 20.5 KB (~5,015 tok) | ~50,150 tok | ~125,375 tok | pending counted run |
| `/skillify` | opt-in | 435 B (~109 tok) | 19.9 KB (~4,867 tok); +1.4 KB preamble | 19.9 KB (~4,867 tok) | ~48,670 tok | ~121,675 tok | pending counted run |
| `/setup-deploy` | opt-in | 404 B (~101 tok) | 19.7 KB (~4,816 tok); +1.4 KB preamble | 19.7 KB (~4,816 tok) | ~48,160 tok | ~120,400 tok | pending counted run |
| `/health` | opt-in | 448 B (~112 tok) | 18.9 KB (~4,631 tok); +1.4 KB preamble | 18.9 KB (~4,631 tok) | ~46,310 tok | ~115,775 tok | pending counted run |
| `/qa-only` | opt-in | 420 B (~105 tok) | 18.5 KB (~4,537 tok); +1.4 KB preamble | 31.7 KB (~7,999 tok); +2 sections | ~45,370 tok | ~113,425 tok | pending counted run |
| `/ios-qa` | opt-in | 453 B (~114 tok) | 18.2 KB (~4,465 tok); +1.4 KB preamble | 23.5 KB (~5,843 tok); +1 ref | ~44,650 tok | ~111,625 tok | pending counted run |
| `/pair-agent` | opt-in | 359 B (~90 tok) | 18.1 KB (~4,422 tok); +1.4 KB preamble | 18.1 KB (~4,422 tok) | ~44,220 tok | ~110,550 tok | pending counted run |
| `/test-audit` | opt-in | 458 B (~115 tok) | 16.8 KB (~4,111 tok); +1.4 KB preamble | 16.8 KB (~4,111 tok) | ~41,110 tok | ~102,775 tok | pending counted run |
| `/make-pdf` | opt-in | 391 B (~98 tok) | 16.5 KB (~4,006 tok) | 16.5 KB (~4,006 tok) | ~40,060 tok | ~100,150 tok | pending counted run |
| `/design-motion` | opt-in | 479 B (~120 tok) | 15.6 KB (~3,809 tok); +1.4 KB preamble | 38.5 KB (~9,830 tok); +4 sections | ~38,090 tok | ~95,225 tok | pending counted run |
| `/ubicloud` | opt-in | 403 B (~101 tok) | 14.9 KB (~3,641 tok); +1.4 KB preamble | 14.9 KB (~3,641 tok) | ~36,410 tok | ~91,025 tok | pending counted run |
| `/document-release` | opt-in | 402 B (~101 tok) | 14.7 KB (~3,600 tok); +1.4 KB preamble | 61.3 KB (~15,849 tok); +2 sections | ~36,000 tok | ~90,000 tok | pending counted run |
| `/open-gstack-browser` | opt-in | 410 B (~103 tok) | 13.1 KB (~3,193 tok) | 13.1 KB (~3,193 tok) | ~31,930 tok | ~79,825 tok | pending counted run |
| `/deslop-shared-libs` | opt-in | 320 B (~80 tok) | 13.0 KB (~3,161 tok) | 13.0 KB (~3,161 tok) | ~31,610 tok | ~79,025 tok | pending counted run |
| `/modernize` | opt-in | 481 B (~121 tok) | 12.5 KB (~3,075 tok); +1.4 KB preamble | 12.5 KB (~3,075 tok) | ~30,750 tok | ~76,875 tok | pending counted run |
| `/runaway-stopper` | opt-in | 414 B (~104 tok) | 11.9 KB (~2,895 tok) | 14.6 KB (~3,592 tok); +2 refs | ~28,950 tok | ~72,375 tok | pending counted run |
| `/office-hours` | core | 1.2 KB (~320 tok) | 11.2 KB (~2,760 tok); +1.4 KB preamble | 128.5 KB (~33,561 tok); +11 sections | ~27,600 tok | ~69,000 tok | pending counted run |
| `/autoplan` | core | 1.6 KB (~401 tok) | 11.2 KB (~2,759 tok); +1.4 KB preamble | 128.1 KB (~33,436 tok); +10 sections, +1 ref | ~27,590 tok | ~68,975 tok | pending counted run ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364); [note 1](#measured-eval-notes)) |
| `/qa` | core | 456 B (~114 tok) | 11.2 KB (~2,753 tok); +1.4 KB preamble | 90.7 KB (~23,484 tok); +9 sections, +4 refs | ~27,530 tok | ~68,825 tok | pending counted run |
| `/plan-eng-review` | core | 494 B (~124 tok) | 11.2 KB (~2,749 tok); +1.4 KB preamble | 128.5 KB (~33,561 tok); +2 sections | ~27,490 tok | ~68,725 tok | pending counted run ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364); [note 2](#measured-eval-notes)) |
| `/gstack-ship` (`ship`) | core | 457 B (~115 tok) | 11.2 KB (~2,747 tok); +1.4 KB preamble | 367.2 KB (~96,226 tok); +19 sections, +1 ref | ~27,470 tok | ~68,675 tok | pending counted run |
| `/landing-report` | opt-in | 396 B (~99 tok) | 11.2 KB (~2,744 tok); +1.4 KB preamble | 11.2 KB (~2,744 tok) | ~27,440 tok | ~68,600 tok | pending counted run |
| `/review` | core | 1.1 KB (~270 tok) | 11.1 KB (~2,738 tok); +1.4 KB preamble | 235.7 KB (~61,579 tok); +5 sections, +16 refs | ~27,380 tok | ~68,450 tok | +33.33pp [+16.67, +50.00] Recall@minP>=0.5 (33.33% [10/30] vs 0.00% [0/30] two-pass plain Opus none-2x, sign-flip p=0.00199, McNemar p=0.00195), F1 +31.33pp [+16.67, +46.89] (31.33% vs 0.00%, p=0.00097; $2.95 vs $1.17/PR metered API cost, $1.26/PR ledger-committed); vs intact #5002 (n=29): 34.48% vs 13.79% (+20.69pp [-3.45, +41.38], NI p=0.00236), F1 32.41% vs 13.79% (+18.62pp [-1.84, +38.62], NI p=0.00140), -19.5% API cost/PR ($2.92 vs $3.63, p=0.00178), -70.7% $/grader-matched blocker ($7.70 vs $26.30), -36.0% specialists (110 vs 172) ([gstack-evals#535 @ fe84a7ba84aa](https://github.com/garrytan/gstack-evals/blob/fe84a7ba84aa23536609fe30ac16c8a4c0ba2889/wiki/board/2026-12-05-review-5088-heldout-confirmation-results/README.md); [note 3](#measured-eval-notes)) |
| `/plan-ceo-review` | core | 1.3 KB (~341 tok) | 11.1 KB (~2,717 tok); +1.4 KB preamble | 139.9 KB (~36,544 tok); +2 sections | ~27,170 tok | ~67,925 tok | +0.0pp [-7.3, +7.2] (34.3% vs 34.3%); GPT-6.1 Sol +0.0pp [-6.0, +6.0] ([gstack-evals#273](https://github.com/garrytan/gstack-evals/pull/273); [note 4](#measured-eval-notes)) |
| `/diagram` | opt-in | 484 B (~121 tok) | 10.9 KB (~2,642 tok) | 10.9 KB (~2,642 tok) | ~26,420 tok | ~66,050 tok | pending counted run |
| `/benchmark-models` | opt-in | 427 B (~107 tok) | 10.6 KB (~2,590 tok) | 10.6 KB (~2,590 tok) | ~25,900 tok | ~64,750 tok | pending counted run |
| `/design-taste` | opt-in | 452 B (~113 tok) | 9.7 KB (~2,351 tok) | 9.7 KB (~2,351 tok) | ~23,510 tok | ~58,775 tok | pending counted run |
| `/port` | opt-in | 465 B (~117 tok) | 9.0 KB (~2,192 tok) | 17.1 KB (~4,181 tok); +1 ref | ~21,920 tok | ~54,800 tok | pending counted run |
| `/digital-twin` | opt-in | 522 B (~131 tok) | 8.9 KB (~2,172 tok) | 18.8 KB (~4,597 tok); +2 refs | ~21,720 tok | ~54,300 tok | pending counted run |
| `/setup-browser-cookies` | opt-in | 429 B (~108 tok) | 8.6 KB (~2,093 tok) | 8.6 KB (~2,093 tok) | ~20,930 tok | ~52,325 tok | pending counted run |
| `/context-restore` | opt-in | 388 B (~97 tok) | 8.3 KB (~2,026 tok) | 15.0 KB (~3,766 tok); +1 section | ~20,260 tok | ~50,650 tok | pending counted run |
| `/ios-design-review` | opt-in | 425 B (~107 tok) | 7.8 KB (~1,918 tok); +1.4 KB preamble | 7.8 KB (~1,918 tok) | ~19,180 tok | ~47,950 tok | pending counted run |
| `/build-check` | opt-in | 472 B (~118 tok) | 7.8 KB (~1,894 tok) | 7.8 KB (~1,894 tok) | ~18,940 tok | ~47,350 tok | pending counted run |
| `/ci-audit` | opt-in | 445 B (~112 tok) | 7.4 KB (~1,803 tok) | 7.4 KB (~1,803 tok) | ~18,030 tok | ~45,075 tok | pending counted run |
| `/ios-sync` | opt-in | 482 B (~121 tok) | 7.3 KB (~1,792 tok); +1.4 KB preamble | 7.3 KB (~1,792 tok) | ~17,920 tok | ~44,800 tok | pending counted run |
| `/ios-clean` | opt-in | 457 B (~115 tok) | 7.1 KB (~1,764 tok); +1.4 KB preamble | 7.1 KB (~1,764 tok) | ~17,640 tok | ~44,100 tok | pending counted run |
| `/learn` | opt-in | 393 B (~98 tok) | 7.0 KB (~1,718 tok); +1.4 KB preamble | 17.8 KB (~4,575 tok); +1 section | ~17,180 tok | ~42,950 tok | pending counted run |
| `/write-skill` | opt-in | 487 B (~122 tok) | 6.9 KB (~1,701 tok); +1.4 KB preamble | 10.1 KB (~2,496 tok); +1 ref | ~17,010 tok | ~42,525 tok | pending counted run |
| `/ios-fix` | opt-in | 384 B (~96 tok) | 6.6 KB (~1,638 tok); +1.4 KB preamble | 6.6 KB (~1,638 tok) | ~16,380 tok | ~40,950 tok | pending counted run |
| `/complexity-killer` | opt-in | 425 B (~107 tok) | 6.6 KB (~1,610 tok) | 6.6 KB (~1,610 tok) | ~16,100 tok | ~40,250 tok | pending counted run |
| `/merge-queue` | opt-in | 237 B (~59 tok) | 5.8 KB (~1,433 tok); +1.4 KB preamble | 5.8 KB (~1,433 tok) | ~14,330 tok | ~35,825 tok | pending counted run |
| `/careful` | core | 781 B (~196 tok) | 5.1 KB (~1,244 tok) | 5.1 KB (~1,244 tok) | ~12,440 tok | ~31,100 tok | pending counted run |
| `/context-save` | opt-in | 327 B (~82 tok) | 4.9 KB (~1,196 tok) | 4.9 KB (~1,196 tok) | ~11,960 tok | ~29,900 tok | pending counted run |
| `/freeze` | core | 991 B (~248 tok) | 4.3 KB (~1,057 tok) | 4.3 KB (~1,057 tok) | ~10,570 tok | ~26,425 tok | pending counted run |
| `/guard` | opt-in | 1.4 KB (~361 tok) | 3.8 KB (~930 tok) | 3.8 KB (~930 tok) | ~9,300 tok | ~23,250 tok | pending counted run |
| `/unfreeze` | core | 312 B (~78 tok) | 1.6 KB (~384 tok) | 1.6 KB (~384 tok) | ~3,840 tok | ~9,600 tok | pending counted run |

## Measured eval notes

1. **`/autoplan`** ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364)): pending counted run — plain Opus hit 100% ceiling on gstack-evals#364 (FIX-METHOD).
2. **`/plan-eng-review`** ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364)): pending counted run — plain Opus hit 100% ceiling on gstack-evals#364 (FIX-METHOD).
3. **`/review`** ([gstack-evals#535 @ fe84a7ba84aa](https://github.com/garrytan/gstack-evals/blob/fe84a7ba84aa23536609fe30ac16c8a4c0ba2889/wiki/board/2026-12-05-review-5088-heldout-confirmation-results/README.md), baseline `claude-opus-5-5`, sealed held-out confirmation on 30 fresh garrytan/gstack PRs (review-units-r2-heldout, 30 blockers, 15 <=300L / 15 >300L, deterministic review-units-grader-v2 +/-25L; tested /review --army multi-agent specialist mode at gstack@679b8829215f [#5069+#5088], --no-voice; preregistered verdict: Row 1 KEEP AND PUBLISH CONTEXT-BILL)): +33.33pp [+16.67, +50.00] Recall@minP>=0.5 (33.33% [10/30] vs 0.00% [0/30] two-pass plain Opus none-2x, sign-flip p=0.00199, McNemar p=0.00195), F1 +31.33pp [+16.67, +46.89] (31.33% vs 0.00%, p=0.00097; $2.95 vs $1.17/PR metered API cost, $1.26/PR ledger-committed); vs intact #5002 (n=29): 34.48% vs 13.79% (+20.69pp [-3.45, +41.38], NI p=0.00236), F1 32.41% vs 13.79% (+18.62pp [-1.84, +38.62], NI p=0.00140), -19.5% API cost/PR ($2.92 vs $3.63, p=0.00178), -70.7% $/grader-matched blocker ($7.70 vs $26.30), -36.0% specialists (110 vs 172). Caveats: (1) Automated false blockers/PR rose to 0.63/PR (19 unmatched of 30 emitted blockers; Kuhn micro precision 36.7%, FBR 63.3%) vs 0.20/PR (#5002, 6/10, 40.0% precision; 0.21/PR scored, paired n=29 +0.41/PR p=0.0467) and 0.03/PR (none-2x, 1 unmatched of 1 emitted, 0 true hits), with 30/30 (100.0%) pointing to real files/lines on disk (0 invalid-anchor speculative FPs; 3 duplicates within +/-25L of a matched blocker, 6 in the GT file outside +/-25L, 10 valid-anchor findings in other files; deterministic severity, file-path, and +/-25L grading rather than semantic human verification). (2) Structural self-host bundle overlap on garrytan/gstack PRs (24/30 touched paths, 19/30 blocker files, 11/30 zero blocker-file overlap, 1/19 differential post-fix only in candidate); 100% parent+subagent transcript audit across all 4,815 tool calls in all 120 counted sessions found 0 unauthorized reads and 0 repo instruction loads; candidate scored higher on the 11/30 zero-overlap subset (36.36% vs 31.58% ITT Recall@minP>=0.5), and excluding the 1/19 differential PR changes zero decision-table rows. (3) Mode scope: measured /review --army (multi-agent specialist mode, 3.67 specialists/PR, --no-voice) at gstack@679b8829215f before Dec 9 #5231 switched standalone /review to a lean single-pass inline default (0 default subagents); the lean default has not yet completed a counted 30-PR held-out confirmation on Claude Opus 5.5 or Gemini 4 Neon.
4. **`/plan-ceo-review`** ([gstack-evals#273](https://github.com/garrytan/gstack-evals/pull/273), baseline `claude-opus-5-5`, CEO plan review counted head-to-head): +0.0pp [-7.3, +7.2] (34.3% vs 34.3%). Secondary model arm: GPT-6.1 Sol +0.0pp [-6.0, +6.0]. Caveats: Checked against model labels only (not human labels).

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
bun --no-env-file --config=/dev/null bin/gstack-context-bill --markdown                     # print table to stdout
bun --no-env-file --config=/dev/null bin/gstack-context-bill --write docs/context-bill.md   # regenerate docs/context-bill.md
bun --no-env-file --config=/dev/null bin/gstack-context-bill --check docs/context-bill.md   # exit 1 if docs/context-bill.md drifted
bun --no-env-file --config=/dev/null bin/gstack-context-bill --exact --markdown             # opt-in live Anthropic count_tokens
```
