# Per-skill context bill

Per-skill token cost for every shipped top-level Claude-host gstack skill (non-Claude-host-only skills such as `/claude-code` have no top-level `SKILL.md` here): passive frontmatter loaded at session start, entry-file invoked body (`SKILL.md` plus forced `sections/preamble.md` and eager references), **Full run** (entry payload plus all remaining `sections/**/*.md` and transitively referenced in-skill `.md` files read during execution, deduplicated), entry-file cumulative cached re-read tokens over 10-turn and 25-turn sessions, and counted public head-to-head results against plain Claude Opus.

Generated deterministically by `bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null bin/gstack-context-bill --write docs/context-bill.md` at each release, so it describes the last released version.

**Token mode:** Offline estimate (calibrated bytes/token per content class; 7.4% mean per-file error, <0.5% bias, up to ±40% worst single file). Run `bin/gstack-context-bill --exact --markdown` for exact Anthropic `count_tokens` counts. Bytes are exact.

**Pack classification source:** `packs/skill-packs.json` · **Measured delta ledger:** [docs/context-bill-measured.json](context-bill-measured.json).

## Summary totals

| Pack | Skills | Passive frontmatter | Invoked body sum | Median invoked body | Heaviest invoked body | Full run sum | Heaviest full run |
|---|---:|---:|---:|---:|---:|---:|---:|
| **Core (`core`)** | 11 | 6.3 KB (~1,622 tok) | 96.6 KB (~23,612 tok) | ~1,803 tok | ~6,342 tok (`/benchmark`) | 167.8 KB (~42,330 tok) | ~12,649 tok (`/autoplan`) |
| **Opt-in (`opt-in`)** | 54 | 25.0 KB (~6,418 tok) | 759.0 KB (~185,463 tok) | ~2,156 tok | ~11,645 tok (`/plan-design-review`) | 1.0 MB (~264,169 tok) | ~24,334 tok (`/plan-design-review`) |
| **Total shipped top-level catalog** | 65 | 31.3 KB (~8,040 tok) | 855.6 KB (~209,075 tok) | ~2,026 tok | ~11,645 tok (`/plan-design-review`) | 1.2 MB (~306,499 tok) | ~24,334 tok (`/plan-design-review`) |

Default `./setup` installs the Core pack (11 skills) plus always-enabled `/gstack-upgrade` (12 top-level skills; 53 opt-in skills omitted), cutting passive session-start frontmatter by ~6,344 tok (79%) vs all 65 shipped top-level skills (pack membership alone: 11 core vs 65 total is ~6,418 tok, 80%).

By file size, core currently loads ~1,622 tokens of passive frontmatter at session start (~1,696 tokens including `/gstack-upgrade`, cutting passive overhead by 79% compared with all 65 shipped top-level skills). That counts each skill's whole header, so it is higher than what a session really gains: the default install of v1.115.0.0 added 710 tokens to a new Claude Code session, router included. We sent the same prompt with `claude -p` with and without gstack, twice, on Claude Code 2.1.358 and `claude-opus-5-6`: 18,433 against 17,723 input tokens, then 18,603 against 17,893.

Root router `SKILL.md` (`/gstack`, installed as `_gstack-command`): 409 B (~103 tok) passive, 15.7 KB (~3,828 tok) body (tracked separately from the 65 top-level skills).

## Top 10 heaviest invoked bodies

| Rank | Skill | Pack | `SKILL.md` | Forced preamble & refs | Invoked body | Full run | 10-turn re-read | 25-turn re-read |
|---:|---|---|---:|---:|---:|---:|---:|---:|
| 1 | `/plan-design-review` | opt-in | 46.4 KB (~11,298 tok) | 1.3 KB (~347 tok) | 47.8 KB (~11,645 tok) | 96.1 KB (~24,334 tok) | ~116,450 tok | ~291,125 tok |
| 2 | `/design-consultation` | opt-in | 35.4 KB (~8,621 tok) | 1.3 KB (~347 tok) | 36.8 KB (~8,967 tok) | 79.1 KB (~20,086 tok) | ~89,670 tok | ~224,175 tok |
| 3 | `/setup-gbrain` | opt-in | 34.5 KB (~8,388 tok) | 1.3 KB (~347 tok) | 35.8 KB (~8,735 tok) | 84.0 KB (~21,392 tok) | ~87,350 tok | ~218,375 tok |
| 4 | `/design-shotgun` | opt-in | 32.3 KB (~7,854 tok) | 1.3 KB (~347 tok) | 33.6 KB (~8,201 tok) | 48.2 KB (~12,027 tok) | ~82,010 tok | ~205,025 tok |
| 5 | `/sync-gbrain` | opt-in | 30.9 KB (~7,527 tok) | 1.3 KB (~347 tok) | 32.3 KB (~7,874 tok) | 32.3 KB (~7,874 tok) | ~78,740 tok | ~196,850 tok |
| 6 | `/plan-tune` | opt-in | 30.0 KB (~7,304 tok) | 1.3 KB (~347 tok) | 31.3 KB (~7,650 tok) | 31.3 KB (~7,650 tok) | ~76,500 tok | ~191,250 tok |
| 7 | `/codex` | opt-in | 29.3 KB (~7,128 tok) | 1.3 KB (~347 tok) | 30.6 KB (~7,474 tok) | 68.3 KB (~17,372 tok) | ~74,740 tok | ~186,850 tok |
| 8 | `/browse` | opt-in | 30.0 KB (~7,299 tok) | 0 B (0 tok) | 30.0 KB (~7,299 tok) | 48.4 KB (~12,135 tok) | ~72,990 tok | ~182,475 tok |
| 9 | `/canary` | opt-in | 26.1 KB (~6,339 tok) | 1.3 KB (~347 tok) | 27.4 KB (~6,685 tok) | 27.4 KB (~6,685 tok) | ~66,850 tok | ~167,125 tok |
| 10 | `/eval-plan` | opt-in | 25.1 KB (~6,105 tok) | 1.3 KB (~347 tok) | 26.4 KB (~6,451 tok) | 26.4 KB (~6,451 tok) | ~64,510 tok | ~161,275 tok |

## Top 10 heaviest full runs

Ranked by full-run tokens descending: entry-file invoked body plus all remaining `sections/**/*.md` and transitively referenced in-skill `.md` files (deduplicated; see [Methodology](#methodology)).

| Rank | Skill | Pack | Invoked body | Additional sections & refs | Full run |
|---:|---|---|---:|---:|---:|
| 1 | `/plan-design-review` | opt-in | 47.8 KB (~11,645 tok) | 48.3 KB (~12,689 tok) (2 files) | 96.1 KB (~24,334 tok) |
| 2 | `/setup-gbrain` | opt-in | 35.8 KB (~8,735 tok) | 48.2 KB (~12,657 tok) (5 files) | 84.0 KB (~21,392 tok) |
| 3 | `/design-consultation` | opt-in | 36.8 KB (~8,967 tok) | 42.3 KB (~11,119 tok) (1 file) | 79.1 KB (~20,086 tok) |
| 4 | `/codex` | opt-in | 30.6 KB (~7,474 tok) | 37.7 KB (~9,898 tok) (3 files) | 68.3 KB (~17,372 tok) |
| 5 | `/autoplan` | core | 11.2 KB (~2,747 tok) | 37.7 KB (~9,902 tok) (1 file) | 48.9 KB (~12,649 tok) |
| 6 | `/browse` | opt-in | 30.0 KB (~7,299 tok) | 18.4 KB (~4,836 tok) (1 file) | 48.4 KB (~12,135 tok) |
| 7 | `/design-shotgun` | opt-in | 33.6 KB (~8,201 tok) | 14.6 KB (~3,826 tok) (2 files) | 48.2 KB (~12,027 tok) |
| 8 | `/design-motion` | opt-in | 15.6 KB (~3,814 tok) | 23.0 KB (~6,045 tok) (4 files) | 38.6 KB (~9,859 tok) |
| 9 | `/benchmark` | core | 26.1 KB (~6,342 tok) | 7.2 KB (~1,885 tok) (2 files) | 33.3 KB (~8,227 tok) |
| 10 | `/office-hours` | core | 11.2 KB (~2,751 tok) | 19.7 KB (~5,177 tok) (1 file) | 30.9 KB (~7,928 tok) |

## All shipped top-level skills

Sorted by invoked body tokens descending (tie-broken by invoked bytes descending, then skill folder name). `Invoked body` measures the entry payload (`SKILL.md` + forced `sections/preamble.md` + eager `references/*.md`). `Full run` adds every remaining `sections/**/*.md` in the skill folder plus every other in-skill `.md` file transitively referenced outside fenced code blocks (excluding `test/` fixtures and foreign host files, deduplicated by real path). Cumulative re-read columns apply `invoked_tokens × 10` and `invoked_tokens × 25` to the entry-file invoked body only.

| Skill | Pack | Passive frontmatter | Invoked body | Full run | 10-turn re-read | 25-turn re-read | Measured delta vs plain Opus |
|---|---|---:|---:|---:|---:|---:|---|
| `/plan-design-review` | opt-in | 393 B (~98 tok) | 47.8 KB (~11,645 tok); +1.3 KB preamble | 96.1 KB (~24,334 tok); +2 sections | ~116,450 tok | ~291,125 tok | pending counted run |
| `/design-consultation` | opt-in | 1.1 KB (~284 tok) | 36.8 KB (~8,967 tok); +1.3 KB preamble | 79.1 KB (~20,086 tok); +1 section | ~89,670 tok | ~224,175 tok | pending counted run |
| `/setup-gbrain` | opt-in | 484 B (~121 tok) | 35.8 KB (~8,735 tok); +1.3 KB preamble | 84.0 KB (~21,392 tok); +4 sections, +1 ref | ~87,350 tok | ~218,375 tok | pending counted run |
| `/design-shotgun` | opt-in | 1.1 KB (~277 tok) | 33.6 KB (~8,201 tok); +1.3 KB preamble | 48.2 KB (~12,027 tok); +2 sections | ~82,010 tok | ~205,025 tok | pending counted run |
| `/sync-gbrain` | opt-in | 459 B (~115 tok) | 32.3 KB (~7,874 tok); +1.3 KB preamble | 32.3 KB (~7,874 tok) | ~78,740 tok | ~196,850 tok | pending counted run |
| `/plan-tune` | opt-in | 529 B (~133 tok) | 31.3 KB (~7,650 tok); +1.3 KB preamble | 31.3 KB (~7,650 tok) | ~76,500 tok | ~191,250 tok | pending counted run |
| `/codex` | opt-in | 392 B (~98 tok) | 30.6 KB (~7,474 tok); +1.3 KB preamble | 68.3 KB (~17,372 tok); +3 sections | ~74,740 tok | ~186,850 tok | pending counted run |
| `/browse` | opt-in | 411 B (~103 tok) | 30.0 KB (~7,299 tok) | 48.4 KB (~12,135 tok); +1 section | ~72,990 tok | ~182,475 tok | pending counted run |
| `/canary` | opt-in | 368 B (~92 tok) | 27.4 KB (~6,685 tok); +1.3 KB preamble | 27.4 KB (~6,685 tok) | ~66,850 tok | ~167,125 tok | pending counted run |
| `/eval-plan` | opt-in | 472 B (~118 tok) | 26.4 KB (~6,451 tok); +1.3 KB preamble | 26.4 KB (~6,451 tok) | ~64,510 tok | ~161,275 tok | pending counted run |
| `/benchmark` | core | 419 B (~105 tok) | 26.1 KB (~6,342 tok) | 33.3 KB (~8,227 tok); +2 sections | ~63,420 tok | ~158,550 tok | pending counted run |
| `/gstack-upgrade` | opt-in | 294 B (~74 tok) | 23.5 KB (~5,728 tok) | 23.5 KB (~5,728 tok) | ~57,280 tok | ~143,200 tok | pending counted run |
| `/scrape` | opt-in | 429 B (~108 tok) | 23.5 KB (~5,714 tok) | 23.5 KB (~5,714 tok) | ~57,140 tok | ~142,850 tok | pending counted run |
| `/skillify` | opt-in | 435 B (~109 tok) | 20.1 KB (~4,926 tok); +1.3 KB preamble | 20.1 KB (~4,926 tok) | ~49,260 tok | ~123,150 tok | pending counted run |
| `/setup-deploy` | opt-in | 404 B (~101 tok) | 19.6 KB (~4,789 tok); +1.3 KB preamble | 19.6 KB (~4,789 tok) | ~47,890 tok | ~119,725 tok | pending counted run |
| `/document-generate` | opt-in | 554 B (~139 tok) | 19.0 KB (~4,654 tok); +1.3 KB preamble | 19.0 KB (~4,654 tok) | ~46,540 tok | ~116,350 tok | pending counted run |
| `/ios-qa` | opt-in | 453 B (~114 tok) | 18.2 KB (~4,453 tok); +1.3 KB preamble | 23.5 KB (~5,831 tok); +1 ref | ~44,530 tok | ~111,325 tok | pending counted run |
| `/pair-agent` | opt-in | 359 B (~90 tok) | 18.1 KB (~4,417 tok); +1.3 KB preamble | 18.1 KB (~4,417 tok) | ~44,170 tok | ~110,425 tok | pending counted run |
| `/design-motion` | opt-in | 479 B (~120 tok) | 15.6 KB (~3,814 tok); +1.3 KB preamble | 38.6 KB (~9,859 tok); +4 sections | ~38,140 tok | ~95,350 tok | pending counted run |
| `/ubicloud` | opt-in | 403 B (~101 tok) | 14.8 KB (~3,629 tok); +1.3 KB preamble | 14.8 KB (~3,629 tok) | ~36,290 tok | ~90,725 tok | pending counted run |
| `/make-pdf` | opt-in | 391 B (~98 tok) | 14.6 KB (~3,558 tok) | 14.6 KB (~3,558 tok) | ~35,580 tok | ~88,950 tok | pending counted run |
| `/open-gstack-browser` | opt-in | 410 B (~103 tok) | 12.9 KB (~3,149 tok) | 12.9 KB (~3,149 tok) | ~31,490 tok | ~78,725 tok | pending counted run |
| `/office-hours` | core | 1.2 KB (~318 tok) | 11.2 KB (~2,751 tok); +1.3 KB preamble | 30.9 KB (~7,928 tok); +1 section | ~27,510 tok | ~68,775 tok | pending counted run |
| `/autoplan` | core | 455 B (~114 tok) | 11.2 KB (~2,747 tok); +1.3 KB preamble | 48.9 KB (~12,649 tok); +1 ref | ~27,470 tok | ~68,675 tok | pending counted run ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364); [note 1](#measured-eval-notes)) |
| `/diagram` | opt-in | 484 B (~121 tok) | 10.9 KB (~2,645 tok) | 10.9 KB (~2,645 tok) | ~26,450 tok | ~66,125 tok | pending counted run |
| `/benchmark-models` | opt-in | 427 B (~107 tok) | 10.6 KB (~2,584 tok) | 10.6 KB (~2,584 tok) | ~25,840 tok | ~64,600 tok | pending counted run |
| `/ios-design-guidelines` | opt-in | 463 B (~116 tok) | 9.9 KB (~2,416 tok) | 26.6 KB (~6,521 tok); +2 refs | ~24,160 tok | ~60,400 tok | pending counted run |
| `/design-taste` | opt-in | 452 B (~113 tok) | 9.8 KB (~2,376 tok) | 9.8 KB (~2,376 tok) | ~23,760 tok | ~59,400 tok | pending counted run |
| `/port` | opt-in | 465 B (~117 tok) | 9.0 KB (~2,181 tok) | 17.0 KB (~4,170 tok); +1 ref | ~21,810 tok | ~54,525 tok | pending counted run |
| `/spec` | opt-in | 504 B (~126 tok) | 8.9 KB (~2,180 tok); +1.3 KB preamble | 17.7 KB (~4,505 tok); +1 section | ~21,800 tok | ~54,500 tok | pending counted run |
| `/digital-twin` | opt-in | 522 B (~131 tok) | 8.8 KB (~2,132 tok) | 18.6 KB (~4,556 tok); +2 refs | ~21,320 tok | ~53,300 tok | pending counted run |
| `/setup-browser-cookies` | opt-in | 429 B (~108 tok) | 8.6 KB (~2,082 tok) | 8.6 KB (~2,082 tok) | ~20,820 tok | ~52,050 tok | pending counted run |
| `/context-restore` | opt-in | 388 B (~97 tok) | 8.3 KB (~2,026 tok) | 15.0 KB (~3,766 tok); +1 section | ~20,260 tok | ~50,650 tok | pending counted run |
| `/review` | core | 486 B (~122 tok) | 8.2 KB (~1,991 tok) | 10.4 KB (~2,560 tok); +1 section | ~19,910 tok | ~49,775 tok | +33.33pp [+16.67, +50.00] Recall@minP>=0.5 (33.33% [10/30] vs 0.00% [0/30] two-pass plain Opus none-2x, sign-flip p=0.00199, McNemar p=0.00195), F1 +31.33pp [+16.67, +46.89] (31.33% vs 0.00%, p=0.00097; $2.95 vs $1.17/PR metered API cost, $1.26/PR ledger-committed); vs intact #5002 (n=29): 34.48% vs 13.79% (+20.69pp [-3.45, +41.38], NI p=0.00236), F1 32.41% vs 13.79% (+18.62pp [-1.84, +38.62], NI p=0.00140), -19.5% API cost/PR ($2.92 vs $3.63, p=0.00178), -70.7% $/grader-matched blocker ($7.70 vs $26.30), -36.0% specialists (110 vs 172) ([gstack-evals#535 @ fe84a7ba84aa](https://github.com/garrytan/gstack-evals/blob/fe84a7ba84aa23536609fe30ac16c8a4c0ba2889/wiki/board/2026-12-05-review-5088-heldout-confirmation-results/README.md); [note 2](#measured-eval-notes)) |
| `/ios-design-review` | opt-in | 425 B (~107 tok) | 7.7 KB (~1,907 tok); +1.3 KB preamble | 7.7 KB (~1,907 tok) | ~19,070 tok | ~47,675 tok | pending counted run |
| `/land-and-deploy` | opt-in | 483 B (~121 tok) | 7.5 KB (~1,848 tok); +1.3 KB preamble | 7.5 KB (~1,848 tok) | ~18,480 tok | ~46,200 tok | pending counted run |
| `/ci-audit` | opt-in | 445 B (~112 tok) | 7.6 KB (~1,839 tok) | 7.6 KB (~1,839 tok) | ~18,390 tok | ~45,975 tok | pending counted run |
| `/plan-ceo-review` | core | 465 B (~117 tok) | 7.3 KB (~1,810 tok); +1.3 KB preamble | 7.3 KB (~1,810 tok) | ~18,100 tok | ~45,250 tok | +0.0pp [-7.3, +7.2] (34.3% vs 34.3%); GPT-6.1 Sol +0.0pp [-6.0, +6.0] ([gstack-evals#273](https://github.com/garrytan/gstack-evals/pull/273); [note 3](#measured-eval-notes)) |
| `/plan-eng-review` | core | 503 B (~126 tok) | 7.3 KB (~1,803 tok); +1.3 KB preamble | 7.3 KB (~1,803 tok) | ~18,030 tok | ~45,075 tok | pending counted run ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364); [note 4](#measured-eval-notes)) |
| `/gstack-ship` (`ship`) | core | 439 B (~110 tok) | 7.3 KB (~1,801 tok); +1.3 KB preamble | 11.8 KB (~2,986 tok); +1 section | ~18,010 tok | ~45,025 tok | pending counted run |
| `/ios-sync` | opt-in | 482 B (~121 tok) | 7.2 KB (~1,780 tok); +1.3 KB preamble | 7.2 KB (~1,780 tok) | ~17,800 tok | ~44,500 tok | pending counted run |
| `/ios-clean` | opt-in | 457 B (~115 tok) | 7.1 KB (~1,752 tok); +1.3 KB preamble | 7.1 KB (~1,752 tok) | ~17,520 tok | ~43,800 tok | pending counted run |
| `/learn` | opt-in | 393 B (~98 tok) | 6.9 KB (~1,706 tok); +1.3 KB preamble | 17.9 KB (~4,586 tok); +1 section | ~17,060 tok | ~42,650 tok | pending counted run |
| `/health` | opt-in | 421 B (~106 tok) | 6.9 KB (~1,699 tok); +1.3 KB preamble | 6.9 KB (~1,699 tok) | ~16,990 tok | ~42,475 tok | pending counted run |
| `/write-skill` | opt-in | 487 B (~122 tok) | 6.8 KB (~1,689 tok); +1.3 KB preamble | 10.1 KB (~2,484 tok); +1 ref | ~16,890 tok | ~42,225 tok | pending counted run |
| `/captain` | core | 352 B (~88 tok) | 6.8 KB (~1,656 tok) | 6.8 KB (~1,656 tok) | ~16,560 tok | ~41,400 tok | pending counted run |
| `/ios-fix` | opt-in | 384 B (~96 tok) | 6.6 KB (~1,634 tok); +1.3 KB preamble | 6.6 KB (~1,634 tok) | ~16,340 tok | ~40,850 tok | pending counted run |
| `/retro` | opt-in | 433 B (~109 tok) | 6.6 KB (~1,626 tok); +1.3 KB preamble | 6.6 KB (~1,626 tok) | ~16,260 tok | ~40,650 tok | pending counted run |
| `/runaway-stopper` | opt-in | 433 B (~109 tok) | 6.7 KB (~1,622 tok) | 6.7 KB (~1,622 tok) | ~16,220 tok | ~40,550 tok | pending counted run |
| `/document-release` | opt-in | 467 B (~117 tok) | 6.6 KB (~1,622 tok); +1.3 KB preamble | 6.6 KB (~1,622 tok) | ~16,220 tok | ~40,550 tok | pending counted run |
| `/complexity-killer` | opt-in | 425 B (~107 tok) | 6.6 KB (~1,599 tok) | 6.6 KB (~1,599 tok) | ~15,990 tok | ~39,975 tok | pending counted run |
| `/plan-devex-review` | opt-in | 469 B (~118 tok) | 6.3 KB (~1,552 tok); +1.3 KB preamble | 6.3 KB (~1,552 tok) | ~15,520 tok | ~38,800 tok | pending counted run |
| `/modernize` | opt-in | 464 B (~116 tok) | 5.8 KB (~1,442 tok); +1.3 KB preamble | 5.8 KB (~1,442 tok) | ~14,420 tok | ~36,050 tok | pending counted run |
| `/merge-queue` | opt-in | 237 B (~59 tok) | 5.7 KB (~1,421 tok); +1.3 KB preamble | 5.7 KB (~1,421 tok) | ~14,210 tok | ~35,525 tok | pending counted run |
| `/devex-review` | opt-in | 453 B (~114 tok) | 5.7 KB (~1,413 tok); +1.3 KB preamble | 5.7 KB (~1,413 tok) | ~14,130 tok | ~35,325 tok | pending counted run |
| `/test-audit` | opt-in | 460 B (~115 tok) | 5.6 KB (~1,386 tok); +1.3 KB preamble | 5.6 KB (~1,386 tok) | ~13,860 tok | ~34,650 tok | pending counted run |
| `/landing-report` | opt-in | 441 B (~111 tok) | 5.2 KB (~1,290 tok); +1.3 KB preamble | 5.2 KB (~1,290 tok) | ~12,900 tok | ~32,250 tok | pending counted run |
| `/careful` | core | 781 B (~196 tok) | 5.1 KB (~1,249 tok) | 5.1 KB (~1,249 tok) | ~12,490 tok | ~31,225 tok | pending counted run |
| `/context-save` | opt-in | 327 B (~82 tok) | 4.9 KB (~1,196 tok) | 4.9 KB (~1,196 tok) | ~11,960 tok | ~29,900 tok | pending counted run |
| `/freeze` | core | 991 B (~248 tok) | 4.8 KB (~1,156 tok) | 4.8 KB (~1,156 tok) | ~11,560 tok | ~28,900 tok | pending counted run |
| `/guard` | opt-in | 1.4 KB (~361 tok) | 4.0 KB (~962 tok) | 4.0 KB (~962 tok) | ~9,620 tok | ~24,050 tok | pending counted run |
| `/design-html` | opt-in | 356 B (~89 tok) | 3.7 KB (~891 tok) | 3.7 KB (~891 tok) | ~8,910 tok | ~22,275 tok | pending counted run |
| `/build-check` | opt-in | 402 B (~101 tok) | 2.9 KB (~711 tok) | 2.9 KB (~711 tok) | ~7,110 tok | ~17,775 tok | pending counted run |
| `/deslop-shared-libs` | opt-in | 320 B (~80 tok) | 1.8 KB (~442 tok) | 1.8 KB (~442 tok) | ~4,420 tok | ~11,050 tok | pending counted run |
| `/unfreeze` | core | 312 B (~78 tok) | 1.3 KB (~306 tok) | 1.3 KB (~306 tok) | ~3,060 tok | ~7,650 tok | pending counted run |

## Measured eval notes

1. **`/autoplan`** ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364)): pending counted run — plain Opus hit 100% ceiling on gstack-evals#364 (FIX-METHOD).
2. **`/review`** ([gstack-evals#535 @ fe84a7ba84aa](https://github.com/garrytan/gstack-evals/blob/fe84a7ba84aa23536609fe30ac16c8a4c0ba2889/wiki/board/2026-12-05-review-5088-heldout-confirmation-results/README.md), baseline `claude-opus-5-5`, sealed held-out confirmation on 30 fresh garrytan/gstack PRs (review-units-r2-heldout, 30 blockers, 15 <=300L / 15 >300L, deterministic review-units-grader-v2 +/-25L; tested /review --army multi-agent specialist mode at gstack@679b8829215f [#5069+#5088], --no-voice; preregistered verdict: Row 1 KEEP AND PUBLISH CONTEXT-BILL)): +33.33pp [+16.67, +50.00] Recall@minP>=0.5 (33.33% [10/30] vs 0.00% [0/30] two-pass plain Opus none-2x, sign-flip p=0.00199, McNemar p=0.00195), F1 +31.33pp [+16.67, +46.89] (31.33% vs 0.00%, p=0.00097; $2.95 vs $1.17/PR metered API cost, $1.26/PR ledger-committed); vs intact #5002 (n=29): 34.48% vs 13.79% (+20.69pp [-3.45, +41.38], NI p=0.00236), F1 32.41% vs 13.79% (+18.62pp [-1.84, +38.62], NI p=0.00140), -19.5% API cost/PR ($2.92 vs $3.63, p=0.00178), -70.7% $/grader-matched blocker ($7.70 vs $26.30), -36.0% specialists (110 vs 172). Caveats: (1) Automated false blockers/PR rose to 0.63/PR (19 unmatched of 30 emitted blockers; Kuhn micro precision 36.7%, FBR 63.3%) vs 0.20/PR (#5002, 6/10, 40.0% precision; 0.21/PR scored, paired n=29 +0.41/PR p=0.0467) and 0.03/PR (none-2x, 1 unmatched of 1 emitted, 0 true hits), with 30/30 (100.0%) pointing to real files/lines on disk (0 invalid-anchor speculative FPs; 3 duplicates within +/-25L of a matched blocker, 6 in the GT file outside +/-25L, 10 valid-anchor findings in other files; deterministic severity, file-path, and +/-25L grading rather than semantic human verification). (2) Structural self-host bundle overlap on garrytan/gstack PRs (24/30 touched paths, 19/30 blocker files, 11/30 zero blocker-file overlap, 1/19 differential post-fix only in candidate); 100% parent+subagent transcript audit across all 4,815 tool calls in all 120 counted sessions found 0 unauthorized reads and 0 repo instruction loads; candidate scored higher on the 11/30 zero-overlap subset (36.36% vs 31.58% ITT Recall@minP>=0.5), and excluding the 1/19 differential PR changes zero decision-table rows. (3) Mode scope: measured /review --army (multi-agent specialist mode, 3.67 specialists/PR, --no-voice) at gstack@679b8829215f before Dec 9 #5231 switched standalone /review to a lean single-pass inline default (0 default subagents); the lean default has not yet completed a counted 30-PR held-out confirmation on Claude Opus 5.5 or Gemini 4 Neon.
3. **`/plan-ceo-review`** ([gstack-evals#273](https://github.com/garrytan/gstack-evals/pull/273), baseline `claude-opus-5-5`, CEO plan review counted head-to-head): +0.0pp [-7.3, +7.2] (34.3% vs 34.3%). Secondary model arm: GPT-6.1 Sol +0.0pp [-6.0, +6.0]. Caveats: Checked against model labels only (not human labels).
4. **`/plan-eng-review`** ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364)): pending counted run — plain Opus hit 100% ceiling on gstack-evals#364 (FIX-METHOD).

### Pack-level and historical context (not attributed to individual active skills)

- **Skill-pack head-to-head (pack-level only)** ([gstack-evals#352](https://github.com/garrytan/gstack-evals/pull/352)): 58/100 vs 61/99 fixes, with 0/150 bug/security skill invocations — pack-level result only; not attributed to any individual active skill.
- **Removed /cso** ([gstack-evals#462](https://github.com/garrytan/gstack-evals/pull/462)): Claude Opus 5.5 -7.8pp [-19.6, +2.0] against a plain security audit prompt; skill removed in gstack#4833 (see [cut-skills.md](cut-skills.md)).
- **Removed test-first B2** ([gstack-evals#426](https://github.com/garrytan/gstack-evals/pull/426)): -1.5pp [-3.8, +0.9] pass-rate delta; removed in gstack#4707. Earlier retired/renamed names (/investigate removed; /verify renamed to /build-check) are excluded from the active-skill rows above.

## Methodology

- **Passive frontmatter:** exact UTF-8 byte length of each skill's YAML `--- ... ---` frontmatter block loaded into the host skill scanner at session start. Excludes each host's own per-skill XML/JSON wrapper, which varies by client.
- **Invoked body:** exact UTF-8 bytes of `SKILL.md` plus any forced `sections/preamble.md` (when `SKILL.md` invokes `gstack-skill-load preamble` or instructs reading `sections/preamble.md`) plus any eager `references/*.md` marked `for every invocation`. Measures the entry-file payload only; deferred workflow files appear in the `Full run` column.
- **Full run:** deterministic in-skill ceiling computed as `unique(SKILL.md ∪ forced_preamble ∪ eager_refs ∪ sections/**/*.md ∪ transitive_in_skill_refs)`. Starts from the entry payload, adds every remaining `sections/**/*.md` file inside the skill directory, and then transitively includes every other in-skill `.md` file whose skill-relative path appears outside fenced code blocks in any already-included file (such as `review/specialists/cross-cutting.md`, `autoplan/DRIVER.md`, `qa/templates/*.md`, and `digital-twin/references/*.md`). Deduplicates by canonical real path so `sections/preamble.md` and eager references are never double-counted, and excludes `test/`/`tests/` fixture folders and root foreign-host files (`AGENTS.md`, etc.). Conditional branches may load a subset in a given session; cross-skill reads (for example `/gstack-ship` loading `review/specialists/cross-cutting.md`, or `/autoplan` invoking phase skills) and the opt-in shared `references/preamble-full.md` stay under their owning skill or shared doc rather than double-counting across rows.
- **Token estimation & error band:** offline estimates divide exact bytes by calibrated per-content-class divisors (`frontmatter` /3.99, `skillmd` /4.21, `reference` /4.15, `artifact` /3.67, `legacy` /3.47, fallback /3.9; binary units `1 KB = 1,024 B`). Across the 219-file calibration corpus, offline estimates have 7.4% mean per-file error, <0.5% systematic bias, and up to ±40% worst-case single-file error (dense path/table files). Token sub-components sum before rounding, so displayed sub-columns may differ from their total by ±1 tok under offline estimates. Passing `--exact` replaces estimates with live Anthropic `count_tokens` counts and drops the `~` prefix.
- **Cumulative multi-turn re-read cost:** `10-turn re-read = invoked_tokens × 10` and `25-turn re-read = invoked_tokens × 25` (computed from each row's rounded entry-file invoked token count). Once a skill loads into conversation context, every later turn re-sends that entry body as cached input tokens until compaction or session end — so a ~15,000-token invoked skill becomes ~150,000 cached input tokens across 10 follow-up turns and ~375,000 across 25 turns. These projections cover the entry-file invoked body only, not full-conversation cost after workflow sections load; real session spend also includes any `sections/*.md` and `references/*.md` read during execution (conditional or required once a workflow begins) and varies with cache hit rates and compaction timing.
- **Pack classification:** reads `packs/skill-packs.json` when present; otherwise falls back to the core list (`/office-hours`, `/autoplan`, `/plan-ceo-review`, `/plan-eng-review`, `/review`, `/gstack-ship` (`ship`), `/captain`, `/benchmark`, `/careful`, `/freeze`, `/unfreeze`). All other shipped top-level skills are labeled `opt-in`. Directory symlink aliases pointing to another shipped skill are deduplicated to their canonical folder.
- **Measured delta vs plain Opus:** sourced exclusively from [docs/context-bill-measured.json](context-bill-measured.json), which records only counted public head-to-head runs against plain Claude Opus with public links and full suite caveats (exploratory quick-looks and uncounted runs are excluded). Every unmeasured active skill defaults to `pending counted run`. Safety guardrails (`/careful`, `/freeze`, `/unfreeze`, `/guard`) are kept as safety guards per [inventory.md](inventory.md) and have no counted head-to-head Opus delta.

### Regenerating and checking

```bash
bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null bin/gstack-context-bill --markdown                     # print table to stdout
bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null bin/gstack-context-bill --write docs/context-bill.md   # regenerate docs/context-bill.md
bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null bin/gstack-context-bill --check docs/context-bill.md   # exit 1 if docs/context-bill.md drifted
bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null bin/gstack-context-bill --exact --markdown             # opt-in live Anthropic count_tokens
```
