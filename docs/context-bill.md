# Per-skill context bill

Per-skill token cost for every shipped top-level Claude-host gstack skill (non-Claude-host-only skills such as `/claude-code` have no top-level `SKILL.md` here): passive frontmatter loaded at session start, entry-file invoked body (`SKILL.md` plus forced `sections/preamble.md` and eager references), **Full run** (entry payload plus all remaining `sections/**/*.md` and transitively referenced in-skill `.md` files read during execution, deduplicated), entry-file cumulative cached re-read tokens over 10-turn and 25-turn sessions, and counted public head-to-head results against plain Claude Opus.

Generated deterministically by `bun --no-env-file --config=/dev/null bin/gstack-context-bill --write docs/context-bill.md` and verified in CI by `bun --no-env-file --config=/dev/null bin/gstack-context-bill --check docs/context-bill.md`.

**Token mode:** Offline estimate (calibrated bytes/token per content class; 7.4% mean per-file error, <0.5% bias, up to ±40% worst single file). Run `bin/gstack-context-bill --exact --markdown` for exact Anthropic `count_tokens` counts. Bytes are exact.

**Pack classification source:** `packs/skill-packs.json` · **Measured delta ledger:** [docs/context-bill-measured.json](context-bill-measured.json).

## Summary totals

| Pack | Skills | Passive frontmatter | Invoked body sum | Median invoked body | Heaviest invoked body | Full run sum | Heaviest full run |
|---|---:|---:|---:|---:|---:|---:|---:|
| **Core (`core`)** | 10 | 8.6 KB (~2,202 tok) | 89.0 KB (~21,826 tok) | ~2,730 tok | ~2,746 tok (`/office-hours`) | 1.2 MB (~307,812 tok) | ~90,968 tok (`/gstack-ship` (`ship`)) |
| **Opt-in (`opt-in`)** | 55 | 26.1 KB (~6,695 tok) | 1.1 MB (~279,702 tok) | ~4,419 tok | ~18,630 tok (`/design-review`) | 1.7 MB (~441,742 tok) | ~30,417 tok (`/plan-devex-review`) |
| **Total shipped top-level catalog** | 65 | 34.7 KB (~8,897 tok) | 1.2 MB (~301,528 tok) | ~3,598 tok | ~18,630 tok (`/design-review`) | 2.9 MB (~749,554 tok) | ~90,968 tok (`/gstack-ship` (`ship`)) |

Default `./setup` installs the Core pack (10 skills) plus always-enabled `/gstack-upgrade` (11 top-level skills; 54 opt-in skills omitted), cutting passive session-start frontmatter by ~6,624 tok (74%) vs all 65 shipped top-level skills (pack membership alone: 10 core vs 65 total is ~6,695 tok, 75%).

Root router `SKILL.md` (`/gstack`, installed as `_gstack-command`): 409 B (~103 tok) passive, 14.2 KB (~3,457 tok) body (tracked separately from the 65 top-level skills).

## Top 10 heaviest invoked bodies

| Rank | Skill | Pack | `SKILL.md` | Forced preamble & refs | Invoked body | Full run | 10-turn re-read | 25-turn re-read |
|---:|---|---|---:|---:|---:|---:|---:|---:|
| 1 | `/design-review` | opt-in | 75.1 KB (~18,274 tok) | 1.4 KB (~356 tok) | 76.5 KB (~18,630 tok) | 116.6 KB (~29,152 tok) | ~186,300 tok | ~465,750 tok |
| 2 | `/devex-review` | opt-in | 52.6 KB (~12,801 tok) | 1.4 KB (~356 tok) | 54.0 KB (~13,157 tok) | 54.0 KB (~13,157 tok) | ~131,570 tok | ~328,925 tok |
| 3 | `/plan-design-review` | opt-in | 47.4 KB (~11,540 tok) | 1.4 KB (~356 tok) | 48.8 KB (~11,896 tok) | 98.3 KB (~24,881 tok) | ~118,960 tok | ~297,400 tok |
| 4 | `/retro` | opt-in | 46.9 KB (~11,412 tok) | 1.4 KB (~356 tok) | 48.3 KB (~11,768 tok) | 55.2 KB (~13,592 tok) | ~117,680 tok | ~294,200 tok |
| 5 | `/plan-devex-review` | opt-in | 39.3 KB (~9,565 tok) | 1.4 KB (~356 tok) | 40.7 KB (~9,921 tok) | 118.7 KB (~30,417 tok) | ~99,210 tok | ~248,025 tok |
| 6 | `/sync-gbrain` | opt-in | 35.1 KB (~8,531 tok) | 1.4 KB (~356 tok) | 36.4 KB (~8,887 tok) | 36.4 KB (~8,887 tok) | ~88,870 tok | ~222,175 tok |
| 7 | `/design-consultation` | opt-in | 35.0 KB (~8,515 tok) | 1.4 KB (~356 tok) | 36.4 KB (~8,871 tok) | 78.2 KB (~19,868 tok) | ~88,710 tok | ~221,775 tok |
| 8 | `/setup-gbrain` | opt-in | 34.9 KB (~8,482 tok) | 1.4 KB (~356 tok) | 36.2 KB (~8,838 tok) | 84.1 KB (~21,409 tok) | ~88,380 tok | ~220,950 tok |
| 9 | `/design-shotgun` | opt-in | 32.7 KB (~7,963 tok) | 1.4 KB (~356 tok) | 34.1 KB (~8,319 tok) | 48.7 KB (~12,145 tok) | ~83,190 tok | ~207,975 tok |
| 10 | `/plan-tune` | opt-in | 31.4 KB (~7,635 tok) | 1.4 KB (~356 tok) | 32.7 KB (~7,991 tok) | 32.7 KB (~7,991 tok) | ~79,910 tok | ~199,775 tok |

## Top 10 heaviest full runs

Ranked by full-run tokens descending: entry-file invoked body plus all remaining `sections/**/*.md` and transitively referenced in-skill `.md` files (deduplicated; see [Methodology](#methodology)).

| Rank | Skill | Pack | Invoked body | Additional sections & refs | Full run |
|---:|---|---|---:|---:|---:|
| 1 | `/gstack-ship` (`ship`) | core | 11.1 KB (~2,726 tok) | 336.1 KB (~88,242 tok) (20 files) | 347.2 KB (~90,968 tok) |
| 2 | `/review` | core | 11.1 KB (~2,734 tok) | 219.1 KB (~57,384 tok) (21 files) | 230.2 KB (~60,118 tok) |
| 3 | `/plan-ceo-review` | core | 11.1 KB (~2,714 tok) | 123.9 KB (~32,527 tok) (2 files) | 134.9 KB (~35,241 tok) |
| 4 | `/office-hours` | core | 11.2 KB (~2,746 tok) | 114.1 KB (~29,970 tok) (11 files) | 125.3 KB (~32,716 tok) |
| 5 | `/plan-eng-review` | core | 11.1 KB (~2,736 tok) | 112.7 KB (~29,597 tok) (2 files) | 123.9 KB (~32,333 tok) |
| 6 | `/autoplan` | core | 11.1 KB (~2,735 tok) | 107.7 KB (~28,278 tok) (11 files) | 118.8 KB (~31,013 tok) |
| 7 | `/plan-devex-review` | opt-in | 40.7 KB (~9,921 tok) | 78.1 KB (~20,496 tok) (3 files) | 118.7 KB (~30,417 tok) |
| 8 | `/design-review` | opt-in | 76.5 KB (~18,630 tok) | 40.1 KB (~10,522 tok) (5 files) | 116.6 KB (~29,152 tok) |
| 9 | `/plan-design-review` | opt-in | 48.8 KB (~11,896 tok) | 49.5 KB (~12,985 tok) (2 files) | 98.3 KB (~24,881 tok) |
| 10 | `/land-and-deploy` | opt-in | 27.8 KB (~6,797 tok) | 61.8 KB (~16,219 tok) (4 files) | 89.6 KB (~23,016 tok) |

## All shipped top-level skills

Sorted by invoked body tokens descending (tie-broken by invoked bytes descending, then skill folder name). `Invoked body` measures the entry payload (`SKILL.md` + forced `sections/preamble.md` + eager `references/*.md`). `Full run` adds every remaining `sections/**/*.md` in the skill folder plus every other in-skill `.md` file transitively referenced outside fenced code blocks (excluding `test/` fixtures and foreign host files, deduplicated by real path). Cumulative re-read columns apply `invoked_tokens × 10` and `invoked_tokens × 25` to the entry-file invoked body only.

| Skill | Pack | Passive frontmatter | Invoked body | Full run | 10-turn re-read | 25-turn re-read | Measured delta vs plain Opus |
|---|---|---:|---:|---:|---:|---:|---|
| `/design-review` | opt-in | 496 B (~124 tok) | 76.5 KB (~18,630 tok); +1.4 KB preamble | 116.6 KB (~29,152 tok); +5 sections | ~186,300 tok | ~465,750 tok | pending counted run |
| `/devex-review` | opt-in | 405 B (~102 tok) | 54.0 KB (~13,157 tok); +1.4 KB preamble | 54.0 KB (~13,157 tok) | ~131,570 tok | ~328,925 tok | pending counted run |
| `/plan-design-review` | opt-in | 420 B (~105 tok) | 48.8 KB (~11,896 tok); +1.4 KB preamble | 98.3 KB (~24,881 tok); +2 sections | ~118,960 tok | ~297,400 tok | pending counted run |
| `/retro` | opt-in | 1.0 KB (~259 tok) | 48.3 KB (~11,768 tok); +1.4 KB preamble | 55.2 KB (~13,592 tok); +1 section | ~117,680 tok | ~294,200 tok | pending counted run |
| `/plan-devex-review` | opt-in | 432 B (~108 tok) | 40.7 KB (~9,921 tok); +1.4 KB preamble | 118.7 KB (~30,417 tok); +2 sections, +1 ref | ~99,210 tok | ~248,025 tok | pending counted run |
| `/sync-gbrain` | opt-in | 459 B (~115 tok) | 36.4 KB (~8,887 tok); +1.4 KB preamble | 36.4 KB (~8,887 tok) | ~88,870 tok | ~222,175 tok | pending counted run |
| `/design-consultation` | opt-in | 1.1 KB (~284 tok) | 36.4 KB (~8,871 tok); +1.4 KB preamble | 78.2 KB (~19,868 tok); +1 section | ~88,710 tok | ~221,775 tok | pending counted run |
| `/setup-gbrain` | opt-in | 484 B (~121 tok) | 36.2 KB (~8,838 tok); +1.4 KB preamble | 84.1 KB (~21,409 tok); +5 sections, +1 ref | ~88,380 tok | ~220,950 tok | pending counted run |
| `/design-shotgun` | opt-in | 1.1 KB (~277 tok) | 34.1 KB (~8,319 tok); +1.4 KB preamble | 48.7 KB (~12,145 tok); +2 sections | ~83,190 tok | ~207,975 tok | pending counted run |
| `/plan-tune` | opt-in | 529 B (~133 tok) | 32.7 KB (~7,991 tok); +1.4 KB preamble | 32.7 KB (~7,991 tok) | ~79,910 tok | ~199,775 tok | pending counted run |
| `/codex` | opt-in | 395 B (~99 tok) | 32.0 KB (~7,800 tok); +1.4 KB preamble | 69.1 KB (~17,561 tok); +3 sections | ~78,000 tok | ~195,000 tok | pending counted run |
| `/spec` | opt-in | 487 B (~122 tok) | 31.4 KB (~7,656 tok); +1.4 KB preamble | 64.3 KB (~16,312 tok); +1 section | ~76,560 tok | ~191,400 tok | pending counted run |
| `/design-html` | opt-in | 449 B (~113 tok) | 30.1 KB (~7,341 tok); +1.4 KB preamble | 54.0 KB (~13,618 tok); +4 sections | ~73,410 tok | ~183,525 tok | pending counted run |
| `/browse` | opt-in | 411 B (~103 tok) | 28.8 KB (~7,009 tok) | 46.9 KB (~11,765 tok); +1 section | ~70,090 tok | ~175,225 tok | pending counted run |
| `/eval-plan` | opt-in | 487 B (~122 tok) | 28.1 KB (~6,866 tok); +1.4 KB preamble | 28.1 KB (~6,866 tok) | ~68,660 tok | ~171,650 tok | pending counted run |
| `/land-and-deploy` | opt-in | 403 B (~101 tok) | 27.8 KB (~6,797 tok); +1.4 KB preamble | 89.6 KB (~23,016 tok); +4 sections | ~67,970 tok | ~169,925 tok | pending counted run |
| `/canary` | opt-in | 368 B (~92 tok) | 27.0 KB (~6,588 tok); +1.4 KB preamble | 27.0 KB (~6,588 tok) | ~65,880 tok | ~164,700 tok | pending counted run |
| `/captain` | opt-in | 513 B (~129 tok) | 26.7 KB (~6,510 tok); +1.4 KB preamble | 68.8 KB (~17,587 tok); +14 refs | ~65,100 tok | ~162,750 tok | pending counted run |
| `/benchmark` | opt-in | 402 B (~101 tok) | 25.6 KB (~6,217 tok) | 29.2 KB (~7,177 tok); +1 section | ~62,170 tok | ~155,425 tok | pending counted run |
| `/gstack-upgrade` | opt-in | 285 B (~71 tok) | 23.5 KB (~5,726 tok) | 23.5 KB (~5,726 tok) | ~57,260 tok | ~143,150 tok | pending counted run |
| `/scrape` | opt-in | 431 B (~108 tok) | 22.3 KB (~5,433 tok) | 22.3 KB (~5,433 tok) | ~54,330 tok | ~135,825 tok | pending counted run |
| `/document-generate` | opt-in | 554 B (~139 tok) | 20.5 KB (~5,012 tok); +1.4 KB preamble | 20.5 KB (~5,012 tok) | ~50,120 tok | ~125,300 tok | pending counted run |
| `/skillify` | opt-in | 435 B (~109 tok) | 19.9 KB (~4,864 tok); +1.4 KB preamble | 19.9 KB (~4,864 tok) | ~48,640 tok | ~121,600 tok | pending counted run |
| `/setup-deploy` | opt-in | 395 B (~99 tok) | 19.7 KB (~4,812 tok); +1.4 KB preamble | 19.7 KB (~4,812 tok) | ~48,120 tok | ~120,300 tok | pending counted run |
| `/health` | opt-in | 378 B (~95 tok) | 18.8 KB (~4,590 tok); +1.4 KB preamble | 18.8 KB (~4,590 tok) | ~45,900 tok | ~114,750 tok | pending counted run |
| `/qa-only` | opt-in | 395 B (~99 tok) | 18.3 KB (~4,467 tok); +1.4 KB preamble | 31.4 KB (~7,929 tok); +2 sections | ~44,670 tok | ~111,675 tok | pending counted run |
| `/ios-qa` | opt-in | 453 B (~114 tok) | 18.2 KB (~4,462 tok); +1.4 KB preamble | 23.5 KB (~5,841 tok); +1 ref | ~44,620 tok | ~111,550 tok | pending counted run |
| `/pair-agent` | opt-in | 359 B (~90 tok) | 18.1 KB (~4,419 tok); +1.4 KB preamble | 18.1 KB (~4,419 tok) | ~44,190 tok | ~110,475 tok | pending counted run |
| `/design-motion` | opt-in | 479 B (~120 tok) | 15.5 KB (~3,807 tok); +1.4 KB preamble | 38.5 KB (~9,828 tok); +4 sections | ~38,070 tok | ~95,175 tok | pending counted run |
| `/test-audit` | opt-in | 440 B (~110 tok) | 15.4 KB (~3,770 tok); +1.4 KB preamble | 15.4 KB (~3,770 tok) | ~37,700 tok | ~94,250 tok | pending counted run |
| `/make-pdf` | opt-in | 393 B (~98 tok) | 15.2 KB (~3,686 tok) | 15.2 KB (~3,686 tok) | ~36,860 tok | ~92,150 tok | pending counted run |
| `/ubicloud` | opt-in | 403 B (~101 tok) | 14.9 KB (~3,639 tok); +1.4 KB preamble | 14.9 KB (~3,639 tok) | ~36,390 tok | ~90,975 tok | pending counted run |
| `/document-release` | opt-in | 402 B (~101 tok) | 14.7 KB (~3,598 tok); +1.4 KB preamble | 53.9 KB (~13,895 tok); +2 sections | ~35,980 tok | ~89,950 tok | pending counted run |
| `/open-gstack-browser` | opt-in | 404 B (~101 tok) | 13.1 KB (~3,176 tok) | 13.1 KB (~3,176 tok) | ~31,760 tok | ~79,400 tok | pending counted run |
| `/deslop-shared-libs` | opt-in | 292 B (~73 tok) | 12.8 KB (~3,109 tok) | 12.8 KB (~3,109 tok) | ~31,090 tok | ~77,725 tok | pending counted run |
| `/modernize` | opt-in | 481 B (~121 tok) | 12.5 KB (~3,072 tok); +1.4 KB preamble | 12.5 KB (~3,072 tok) | ~30,720 tok | ~76,800 tok | pending counted run |
| `/office-hours` | core | 1.2 KB (~308 tok) | 11.2 KB (~2,746 tok); +1.4 KB preamble | 125.3 KB (~32,716 tok); +11 sections | ~27,460 tok | ~68,650 tok | pending counted run |
| `/qa` | core | 432 B (~108 tok) | 11.2 KB (~2,745 tok); +1.4 KB preamble | 87.8 KB (~22,733 tok); +9 sections, +4 refs | ~27,450 tok | ~68,625 tok | pending counted run |
| `/landing-report` | opt-in | 396 B (~99 tok) | 11.2 KB (~2,742 tok); +1.4 KB preamble | 11.2 KB (~2,742 tok) | ~27,420 tok | ~68,550 tok | pending counted run |
| `/plan-eng-review` | core | 494 B (~124 tok) | 11.1 KB (~2,736 tok); +1.4 KB preamble | 123.9 KB (~32,333 tok); +2 sections | ~27,360 tok | ~68,400 tok | pending counted run ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364); [note 1](#measured-eval-notes)) |
| `/autoplan` | core | 1.6 KB (~402 tok) | 11.1 KB (~2,735 tok); +1.4 KB preamble | 118.8 KB (~31,013 tok); +10 sections, +1 ref | ~27,350 tok | ~68,375 tok | pending counted run ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364); [note 2](#measured-eval-notes)) |
| `/review` | core | 1.1 KB (~292 tok) | 11.1 KB (~2,734 tok); +1.4 KB preamble | 230.2 KB (~60,118 tok); +5 sections, +16 refs | ~27,340 tok | ~68,350 tok | +33.33pp [+16.67, +50.00] Recall@minP>=0.5 (33.33% [10/30] vs 0.00% [0/30] two-pass plain Opus none-2x, sign-flip p=0.00199, McNemar p=0.00195), F1 +31.33pp [+16.67, +46.89] (31.33% vs 0.00%, p=0.00097; $2.95 vs $1.17/PR metered API cost, $1.26/PR ledger-committed); vs intact #5002 (n=29): 34.48% vs 13.79% (+20.69pp [-3.45, +41.38], NI p=0.00236), F1 32.41% vs 13.79% (+18.62pp [-1.84, +38.62], NI p=0.00140), -19.5% API cost/PR ($2.92 vs $3.63, p=0.00178), -70.7% $/grader-matched blocker ($7.70 vs $26.30), -36.0% specialists (110 vs 172) ([gstack-evals#535 @ fe84a7ba84aa](https://github.com/garrytan/gstack-evals/blob/fe84a7ba84aa23536609fe30ac16c8a4c0ba2889/wiki/board/2026-12-05-review-5088-heldout-confirmation-results/README.md); [note 3](#measured-eval-notes)) |
| `/gstack-ship` (`ship`) | core | 457 B (~115 tok) | 11.1 KB (~2,726 tok); +1.4 KB preamble | 347.2 KB (~90,968 tok); +19 sections, +1 ref | ~27,260 tok | ~68,150 tok | pending counted run |
| `/plan-ceo-review` | core | 1.3 KB (~341 tok) | 11.1 KB (~2,714 tok); +1.4 KB preamble | 134.9 KB (~35,241 tok); +2 sections | ~27,140 tok | ~67,850 tok | +0.0pp [-7.3, +7.2] (34.3% vs 34.3%); GPT-6.1 Sol +0.0pp [-6.0, +6.0] ([gstack-evals#273](https://github.com/garrytan/gstack-evals/pull/273); [note 4](#measured-eval-notes)) |
| `/runaway-stopper` | opt-in | 423 B (~106 tok) | 11.0 KB (~2,665 tok) | 13.5 KB (~3,332 tok); +2 refs | ~26,650 tok | ~66,625 tok | pending counted run |
| `/diagram` | opt-in | 484 B (~121 tok) | 10.8 KB (~2,627 tok) | 10.8 KB (~2,627 tok) | ~26,270 tok | ~65,675 tok | pending counted run |
| `/benchmark-models` | opt-in | 427 B (~107 tok) | 10.6 KB (~2,575 tok) | 10.6 KB (~2,575 tok) | ~25,750 tok | ~64,375 tok | pending counted run |
| `/design-taste` | opt-in | 452 B (~113 tok) | 9.7 KB (~2,362 tok) | 9.7 KB (~2,362 tok) | ~23,620 tok | ~59,050 tok | pending counted run |
| `/digital-twin` | opt-in | 522 B (~131 tok) | 8.9 KB (~2,157 tok) | 18.7 KB (~4,582 tok); +2 refs | ~21,570 tok | ~53,925 tok | pending counted run |
| `/context-restore` | opt-in | 388 B (~97 tok) | 8.3 KB (~2,026 tok) | 15.0 KB (~3,766 tok); +1 section | ~20,260 tok | ~50,650 tok | pending counted run |
| `/setup-browser-cookies` | opt-in | 429 B (~108 tok) | 7.9 KB (~1,933 tok) | 7.9 KB (~1,933 tok) | ~19,330 tok | ~48,325 tok | pending counted run |
| `/ios-design-review` | opt-in | 425 B (~107 tok) | 7.8 KB (~1,916 tok); +1.4 KB preamble | 7.8 KB (~1,916 tok) | ~19,160 tok | ~47,900 tok | pending counted run |
| `/ci-audit` | opt-in | 473 B (~119 tok) | 7.6 KB (~1,853 tok) | 7.6 KB (~1,853 tok) | ~18,530 tok | ~46,325 tok | pending counted run |
| `/ios-sync` | opt-in | 482 B (~121 tok) | 7.2 KB (~1,789 tok); +1.4 KB preamble | 7.2 KB (~1,789 tok) | ~17,890 tok | ~44,725 tok | pending counted run |
| `/ios-clean` | opt-in | 457 B (~115 tok) | 7.1 KB (~1,762 tok); +1.4 KB preamble | 7.1 KB (~1,762 tok) | ~17,620 tok | ~44,050 tok | pending counted run |
| `/learn` | opt-in | 384 B (~96 tok) | 6.9 KB (~1,714 tok); +1.4 KB preamble | 17.8 KB (~4,571 tok); +1 section | ~17,140 tok | ~42,850 tok | pending counted run |
| `/build-check` | opt-in | 472 B (~118 tok) | 7.0 KB (~1,711 tok) | 7.0 KB (~1,711 tok) | ~17,110 tok | ~42,775 tok | pending counted run |
| `/port` | opt-in | 465 B (~117 tok) | 7.0 KB (~1,706 tok) | 13.0 KB (~3,176 tok); +1 ref | ~17,060 tok | ~42,650 tok | pending counted run |
| `/write-skill` | opt-in | 487 B (~122 tok) | 6.9 KB (~1,699 tok); +1.4 KB preamble | 10.1 KB (~2,494 tok); +1 ref | ~16,990 tok | ~42,475 tok | pending counted run |
| `/ios-fix` | opt-in | 384 B (~96 tok) | 6.6 KB (~1,635 tok); +1.4 KB preamble | 6.6 KB (~1,635 tok) | ~16,350 tok | ~40,875 tok | pending counted run |
| `/careful` | core | 743 B (~186 tok) | 5.1 KB (~1,249 tok) | 5.1 KB (~1,249 tok) | ~12,490 tok | ~31,225 tok | pending counted run |
| `/context-save` | opt-in | 327 B (~82 tok) | 4.9 KB (~1,196 tok) | 4.9 KB (~1,196 tok) | ~11,960 tok | ~29,900 tok | pending counted run |
| `/freeze` | core | 991 B (~248 tok) | 4.3 KB (~1,057 tok) | 4.3 KB (~1,057 tok) | ~10,570 tok | ~26,425 tok | pending counted run |
| `/guard` | opt-in | 1.4 KB (~361 tok) | 3.8 KB (~930 tok) | 3.8 KB (~930 tok) | ~9,300 tok | ~23,250 tok | pending counted run |
| `/unfreeze` | core | 312 B (~78 tok) | 1.6 KB (~384 tok) | 1.6 KB (~384 tok) | ~3,840 tok | ~9,600 tok | pending counted run |

## Measured eval notes

1. **`/plan-eng-review`** ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364)): pending counted run — plain Opus hit 100% ceiling on gstack-evals#364 (FIX-METHOD).
2. **`/autoplan`** ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364)): pending counted run — plain Opus hit 100% ceiling on gstack-evals#364 (FIX-METHOD).
3. **`/review`** ([gstack-evals#535 @ fe84a7ba84aa](https://github.com/garrytan/gstack-evals/blob/fe84a7ba84aa23536609fe30ac16c8a4c0ba2889/wiki/board/2026-12-05-review-5088-heldout-confirmation-results/README.md), baseline `claude-opus-5-5`, sealed held-out confirmation on 30 fresh garrytan/gstack PRs (review-units-r2-heldout, 30 blockers, 15 <=300L / 15 >300L, deterministic review-units-grader-v2 +/-25L; tested gstack@679b8829215f [#5069+#5088], preregistered verdict: Row 1 KEEP AND PUBLISH CONTEXT-BILL)): +33.33pp [+16.67, +50.00] Recall@minP>=0.5 (33.33% [10/30] vs 0.00% [0/30] two-pass plain Opus none-2x, sign-flip p=0.00199, McNemar p=0.00195), F1 +31.33pp [+16.67, +46.89] (31.33% vs 0.00%, p=0.00097; $2.95 vs $1.17/PR metered API cost, $1.26/PR ledger-committed); vs intact #5002 (n=29): 34.48% vs 13.79% (+20.69pp [-3.45, +41.38], NI p=0.00236), F1 32.41% vs 13.79% (+18.62pp [-1.84, +38.62], NI p=0.00140), -19.5% API cost/PR ($2.92 vs $3.63, p=0.00178), -70.7% $/grader-matched blocker ($7.70 vs $26.30), -36.0% specialists (110 vs 172). Caveats: (1) Automated false blockers/PR rose to 0.63/PR (19 unmatched of 30 emitted blockers; Kuhn micro precision 36.7%, FBR 63.3%) vs 0.20/PR (#5002, 6/10, 40.0% precision; 0.21/PR scored, paired n=29 +0.41/PR p=0.0467) and 0.03/PR (none-2x, 1 unmatched of 1 emitted, 0 true hits), with 30/30 (100.0%) pointing to real files/lines on disk (0 invalid-anchor speculative FPs; 3 duplicates within +/-25L of a matched blocker, 6 in the GT file outside +/-25L, 10 valid-anchor findings in other files; deterministic severity, file-path, and +/-25L grading rather than semantic human verification). (2) Structural self-host bundle overlap on garrytan/gstack PRs (24/30 touched paths, 19/30 blocker files, 11/30 zero blocker-file overlap, 1/19 differential post-fix only in candidate); 100% parent+subagent transcript audit across all 4,815 tool calls in all 120 counted sessions found 0 unauthorized reads and 0 repo instruction loads; candidate scored higher on the 11/30 zero-overlap subset (36.36% vs 31.58% ITT Recall@minP>=0.5), and excluding the 1/19 differential PR changes zero decision-table rows.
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
