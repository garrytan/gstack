# Per-skill context bill

Per-skill token cost for every shipped top-level Claude-host gstack skill (non-Claude-host-only skills such as `/claude-code` have no top-level `SKILL.md` here): passive frontmatter loaded at session start, entry-file invoked body (`SKILL.md` plus forced `sections/preamble.md` and eager references), **Full run** (entry payload plus all remaining `sections/**/*.md` and transitively referenced in-skill `.md` files read during execution, deduplicated), entry-file cumulative cached re-read tokens over 10-turn and 25-turn sessions, and counted public head-to-head results against plain Claude Opus.

Generated deterministically by `bun --no-env-file --config=/dev/null bin/gstack-context-bill --write docs/context-bill.md` and verified in CI by `bun --no-env-file --config=/dev/null bin/gstack-context-bill --check docs/context-bill.md`.

**Token mode:** Offline estimate (calibrated bytes/token per content class; 7.4% mean per-file error, <0.5% bias, up to ±40% worst single file). Run `bin/gstack-context-bill --exact --markdown` for exact Anthropic `count_tokens` counts. Bytes are exact.

**Pack classification source:** `packs/skill-packs.json` · **Measured delta ledger:** [docs/context-bill-measured.json](context-bill-measured.json).

## Summary totals

| Pack | Skills | Passive frontmatter | Invoked body sum | Median invoked body | Heaviest invoked body | Full run sum | Heaviest full run |
|---|---:|---:|---:|---:|---:|---:|---:|
| **Core (`core`)** | 10 | 8.5 KB (~2,174 tok) | 89.0 KB (~21,842 tok) | ~2,729 tok | ~2,754 tok (`/review`) | 1.1 MB (~305,835 tok) | ~90,905 tok (`/gstack-ship` (`ship`)) |
| **Opt-in (`opt-in`)** | 54 | 25.8 KB (~6,611 tok) | 1.1 MB (~278,355 tok) | ~4,441 tok | ~18,815 tok (`/design-review`) | 1.7 MB (~439,194 tok) | ~30,417 tok (`/plan-devex-review`) |
| **Total shipped top-level catalog** | 64 | 34.2 KB (~8,785 tok) | 1.2 MB (~300,197 tok) | ~3,619 tok | ~18,815 tok (`/design-review`) | 2.9 MB (~745,029 tok) | ~90,905 tok (`/gstack-ship` (`ship`)) |

Default `./setup` installs the Core pack (10 skills) plus always-enabled `/gstack-upgrade` (11 top-level skills; 53 opt-in skills omitted), cutting passive session-start frontmatter by ~6,540 tok (74%) vs all 64 shipped top-level skills (pack membership alone: 10 core vs 64 total is ~6,611 tok, 75%).

Root router `SKILL.md` (`/gstack`, installed as `_gstack-command`): 409 B (~103 tok) passive, 14.2 KB (~3,457 tok) body (tracked separately from the 64 top-level skills).

## Top 10 heaviest invoked bodies

| Rank | Skill | Pack | `SKILL.md` | Forced preamble & refs | Invoked body | Full run | 10-turn re-read | 25-turn re-read |
|---:|---|---|---:|---:|---:|---:|---:|---:|
| 1 | `/design-review` | opt-in | 75.9 KB (~18,458 tok) | 1.4 KB (~356 tok) | 77.2 KB (~18,815 tok) | 117.2 KB (~29,296 tok) | ~188,150 tok | ~470,375 tok |
| 2 | `/devex-review` | opt-in | 52.6 KB (~12,801 tok) | 1.4 KB (~356 tok) | 54.0 KB (~13,157 tok) | 54.0 KB (~13,157 tok) | ~131,570 tok | ~328,925 tok |
| 3 | `/plan-design-review` | opt-in | 47.4 KB (~11,540 tok) | 1.4 KB (~356 tok) | 48.8 KB (~11,896 tok) | 98.3 KB (~24,881 tok) | ~118,960 tok | ~297,400 tok |
| 4 | `/retro` | opt-in | 46.9 KB (~11,412 tok) | 1.4 KB (~356 tok) | 48.3 KB (~11,768 tok) | 55.2 KB (~13,592 tok) | ~117,680 tok | ~294,200 tok |
| 5 | `/plan-devex-review` | opt-in | 39.3 KB (~9,565 tok) | 1.4 KB (~356 tok) | 40.7 KB (~9,921 tok) | 118.7 KB (~30,417 tok) | ~99,210 tok | ~248,025 tok |
| 6 | `/sync-gbrain` | opt-in | 35.1 KB (~8,531 tok) | 1.4 KB (~356 tok) | 36.4 KB (~8,887 tok) | 36.4 KB (~8,887 tok) | ~88,870 tok | ~222,175 tok |
| 7 | `/setup-gbrain` | opt-in | 34.6 KB (~8,414 tok) | 1.4 KB (~356 tok) | 36.0 KB (~8,770 tok) | 83.8 KB (~21,341 tok) | ~87,700 tok | ~219,250 tok |
| 8 | `/design-consultation` | opt-in | 34.0 KB (~8,270 tok) | 1.4 KB (~356 tok) | 35.4 KB (~8,626 tok) | 76.9 KB (~19,522 tok) | ~86,260 tok | ~215,650 tok |
| 9 | `/design-shotgun` | opt-in | 32.2 KB (~7,840 tok) | 1.4 KB (~356 tok) | 33.6 KB (~8,196 tok) | 48.2 KB (~12,022 tok) | ~81,960 tok | ~204,900 tok |
| 10 | `/plan-tune` | opt-in | 31.4 KB (~7,635 tok) | 1.4 KB (~356 tok) | 32.7 KB (~7,991 tok) | 32.7 KB (~7,991 tok) | ~79,910 tok | ~199,775 tok |

## Top 10 heaviest full runs

Ranked by full-run tokens descending: entry-file invoked body plus all remaining `sections/**/*.md` and transitively referenced in-skill `.md` files (deduplicated; see [Methodology](#methodology)).

| Rank | Skill | Pack | Invoked body | Additional sections & refs | Full run |
|---:|---|---|---:|---:|---:|
| 1 | `/gstack-ship` (`ship`) | core | 11.1 KB (~2,726 tok) | 335.8 KB (~88,179 tok) (20 files) | 346.9 KB (~90,905 tok) |
| 2 | `/review` | core | 11.2 KB (~2,754 tok) | 212.0 KB (~55,516 tok) (21 files) | 223.2 KB (~58,270 tok) |
| 3 | `/plan-ceo-review` | core | 11.1 KB (~2,714 tok) | 123.9 KB (~32,527 tok) (2 files) | 134.9 KB (~35,241 tok) |
| 4 | `/office-hours` | core | 11.2 KB (~2,746 tok) | 114.1 KB (~29,970 tok) (11 files) | 125.3 KB (~32,716 tok) |
| 5 | `/plan-eng-review` | core | 11.1 KB (~2,736 tok) | 112.7 KB (~29,598 tok) (2 files) | 123.9 KB (~32,334 tok) |
| 6 | `/autoplan` | core | 11.1 KB (~2,731 tok) | 107.5 KB (~28,215 tok) (11 files) | 118.6 KB (~30,946 tok) |
| 7 | `/plan-devex-review` | opt-in | 40.7 KB (~9,921 tok) | 78.1 KB (~20,496 tok) (3 files) | 118.7 KB (~30,417 tok) |
| 8 | `/design-review` | opt-in | 77.2 KB (~18,815 tok) | 39.9 KB (~10,481 tok) (5 files) | 117.2 KB (~29,296 tok) |
| 9 | `/plan-design-review` | opt-in | 48.8 KB (~11,896 tok) | 49.5 KB (~12,985 tok) (2 files) | 98.3 KB (~24,881 tok) |
| 10 | `/land-and-deploy` | opt-in | 27.6 KB (~6,747 tok) | 61.7 KB (~16,210 tok) (4 files) | 89.4 KB (~22,957 tok) |

## All shipped top-level skills

Sorted by invoked body tokens descending (tie-broken by invoked bytes descending, then skill folder name). `Invoked body` measures the entry payload (`SKILL.md` + forced `sections/preamble.md` + eager `references/*.md`). `Full run` adds every remaining `sections/**/*.md` in the skill folder plus every other in-skill `.md` file transitively referenced outside fenced code blocks (excluding `test/` fixtures and foreign host files, deduplicated by real path). Cumulative re-read columns apply `invoked_tokens × 10` and `invoked_tokens × 25` to the entry-file invoked body only.

| Skill | Pack | Passive frontmatter | Invoked body | Full run | 10-turn re-read | 25-turn re-read | Measured delta vs plain Opus |
|---|---|---:|---:|---:|---:|---:|---|
| `/design-review` | opt-in | 496 B (~124 tok) | 77.2 KB (~18,815 tok); +1.4 KB preamble | 117.2 KB (~29,296 tok); +5 sections | ~188,150 tok | ~470,375 tok | pending counted run |
| `/devex-review` | opt-in | 405 B (~102 tok) | 54.0 KB (~13,157 tok); +1.4 KB preamble | 54.0 KB (~13,157 tok) | ~131,570 tok | ~328,925 tok | pending counted run |
| `/plan-design-review` | opt-in | 420 B (~105 tok) | 48.8 KB (~11,896 tok); +1.4 KB preamble | 98.3 KB (~24,881 tok); +2 sections | ~118,960 tok | ~297,400 tok | pending counted run |
| `/retro` | opt-in | 1.0 KB (~259 tok) | 48.3 KB (~11,768 tok); +1.4 KB preamble | 55.2 KB (~13,592 tok); +1 section | ~117,680 tok | ~294,200 tok | pending counted run |
| `/plan-devex-review` | opt-in | 432 B (~108 tok) | 40.7 KB (~9,921 tok); +1.4 KB preamble | 118.7 KB (~30,417 tok); +2 sections, +1 ref | ~99,210 tok | ~248,025 tok | pending counted run |
| `/sync-gbrain` | opt-in | 459 B (~115 tok) | 36.4 KB (~8,887 tok); +1.4 KB preamble | 36.4 KB (~8,887 tok) | ~88,870 tok | ~222,175 tok | pending counted run |
| `/setup-gbrain` | opt-in | 484 B (~121 tok) | 36.0 KB (~8,770 tok); +1.4 KB preamble | 83.8 KB (~21,341 tok); +5 sections, +1 ref | ~87,700 tok | ~219,250 tok | pending counted run |
| `/design-consultation` | opt-in | 1.1 KB (~284 tok) | 35.4 KB (~8,626 tok); +1.4 KB preamble | 76.9 KB (~19,522 tok); +1 section | ~86,260 tok | ~215,650 tok | pending counted run |
| `/design-shotgun` | opt-in | 1.1 KB (~277 tok) | 33.6 KB (~8,196 tok); +1.4 KB preamble | 48.2 KB (~12,022 tok); +2 sections | ~81,960 tok | ~204,900 tok | pending counted run |
| `/plan-tune` | opt-in | 529 B (~133 tok) | 32.7 KB (~7,991 tok); +1.4 KB preamble | 32.7 KB (~7,991 tok) | ~79,910 tok | ~199,775 tok | pending counted run |
| `/codex` | opt-in | 395 B (~99 tok) | 32.0 KB (~7,800 tok); +1.4 KB preamble | 69.1 KB (~17,561 tok); +3 sections | ~78,000 tok | ~195,000 tok | pending counted run |
| `/spec` | opt-in | 487 B (~122 tok) | 30.5 KB (~7,454 tok); +1.4 KB preamble | 60.2 KB (~15,254 tok); +1 section | ~74,540 tok | ~186,350 tok | pending counted run |
| `/design-html` | opt-in | 449 B (~113 tok) | 30.1 KB (~7,341 tok); +1.4 KB preamble | 53.8 KB (~13,578 tok); +4 sections | ~73,410 tok | ~183,525 tok | pending counted run |
| `/browse` | opt-in | 411 B (~103 tok) | 28.8 KB (~7,009 tok) | 46.9 KB (~11,765 tok); +1 section | ~70,090 tok | ~175,225 tok | pending counted run |
| `/eval-plan` | opt-in | 487 B (~122 tok) | 27.9 KB (~6,811 tok); +1.4 KB preamble | 27.9 KB (~6,811 tok) | ~68,110 tok | ~170,275 tok | pending counted run |
| `/land-and-deploy` | opt-in | 403 B (~101 tok) | 27.6 KB (~6,747 tok); +1.4 KB preamble | 89.4 KB (~22,957 tok); +4 sections | ~67,470 tok | ~168,675 tok | pending counted run |
| `/canary` | opt-in | 368 B (~92 tok) | 27.0 KB (~6,588 tok); +1.4 KB preamble | 27.0 KB (~6,588 tok) | ~65,880 tok | ~164,700 tok | pending counted run |
| `/captain` | opt-in | 513 B (~129 tok) | 26.7 KB (~6,510 tok); +1.4 KB preamble | 68.3 KB (~17,432 tok); +14 refs | ~65,100 tok | ~162,750 tok | pending counted run |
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
| `/context-restore` | opt-in | 446 B (~112 tok) | 11.6 KB (~2,853 tok); +1.4 KB preamble | 18.3 KB (~4,594 tok); +1 section | ~28,530 tok | ~71,325 tok | pending counted run |
| `/review` | core | 1.0 KB (~264 tok) | 11.2 KB (~2,754 tok); +1.4 KB preamble | 223.2 KB (~58,270 tok); +5 sections, +16 refs | ~27,540 tok | ~68,850 tok | +22.6pp [+11.0, +33.7] blocking recall (26.2% vs 3.6%, 84 chances across 42 known bugs), 8.9x session cost ([gstack-evals#211](https://github.com/garrytan/gstack-evals/pull/211); [note 1](#measured-eval-notes)) |
| `/office-hours` | core | 1.2 KB (~308 tok) | 11.2 KB (~2,746 tok); +1.4 KB preamble | 125.3 KB (~32,716 tok); +11 sections | ~27,460 tok | ~68,650 tok | pending counted run |
| `/qa` | core | 432 B (~108 tok) | 11.2 KB (~2,745 tok); +1.4 KB preamble | 87.8 KB (~22,733 tok); +9 sections, +4 refs | ~27,450 tok | ~68,625 tok | pending counted run |
| `/plan-eng-review` | core | 494 B (~124 tok) | 11.1 KB (~2,736 tok); +1.4 KB preamble | 123.9 KB (~32,334 tok); +2 sections | ~27,360 tok | ~68,400 tok | pending counted run ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364); [note 2](#measured-eval-notes)) |
| `/autoplan` | core | 1.6 KB (~402 tok) | 11.1 KB (~2,731 tok); +1.4 KB preamble | 118.6 KB (~30,946 tok); +10 sections, +1 ref | ~27,310 tok | ~68,275 tok | pending counted run ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364); [note 3](#measured-eval-notes)) |
| `/gstack-ship` (`ship`) | core | 457 B (~115 tok) | 11.1 KB (~2,726 tok); +1.4 KB preamble | 346.9 KB (~90,905 tok); +19 sections, +1 ref | ~27,260 tok | ~68,150 tok | pending counted run |
| `/landing-report` | opt-in | 396 B (~99 tok) | 11.1 KB (~2,722 tok); +1.4 KB preamble | 11.1 KB (~2,722 tok) | ~27,220 tok | ~68,050 tok | pending counted run |
| `/plan-ceo-review` | core | 1.3 KB (~341 tok) | 11.1 KB (~2,714 tok); +1.4 KB preamble | 134.9 KB (~35,241 tok); +2 sections | ~27,140 tok | ~67,850 tok | +0.0pp [-7.3, +7.2] (34.3% vs 34.3%); GPT-6.1 Sol +0.0pp [-6.0, +6.0] ([gstack-evals#273](https://github.com/garrytan/gstack-evals/pull/273); [note 4](#measured-eval-notes)) |
| `/runaway-stopper` | opt-in | 423 B (~106 tok) | 11.0 KB (~2,665 tok) | 13.5 KB (~3,332 tok); +2 refs | ~26,650 tok | ~66,625 tok | pending counted run |
| `/diagram` | opt-in | 484 B (~121 tok) | 10.8 KB (~2,627 tok) | 10.8 KB (~2,627 tok) | ~26,270 tok | ~65,675 tok | pending counted run |
| `/benchmark-models` | opt-in | 427 B (~107 tok) | 10.6 KB (~2,575 tok) | 10.6 KB (~2,575 tok) | ~25,750 tok | ~64,375 tok | pending counted run |
| `/digital-twin` | opt-in | 522 B (~131 tok) | 8.9 KB (~2,157 tok) | 18.7 KB (~4,582 tok); +2 refs | ~21,570 tok | ~53,925 tok | pending counted run |
| `/context-save` | opt-in | 385 B (~96 tok) | 8.2 KB (~2,016 tok); +1.4 KB preamble | 8.2 KB (~2,016 tok) | ~20,160 tok | ~50,400 tok | pending counted run |
| `/setup-browser-cookies` | opt-in | 429 B (~108 tok) | 7.9 KB (~1,933 tok) | 7.9 KB (~1,933 tok) | ~19,330 tok | ~48,325 tok | pending counted run |
| `/ios-design-review` | opt-in | 425 B (~107 tok) | 7.8 KB (~1,916 tok); +1.4 KB preamble | 7.8 KB (~1,916 tok) | ~19,160 tok | ~47,900 tok | pending counted run |
| `/ci-audit` | opt-in | 473 B (~119 tok) | 7.6 KB (~1,853 tok) | 7.6 KB (~1,853 tok) | ~18,530 tok | ~46,325 tok | pending counted run |
| `/ios-sync` | opt-in | 482 B (~121 tok) | 7.2 KB (~1,789 tok); +1.4 KB preamble | 7.2 KB (~1,789 tok) | ~17,890 tok | ~44,725 tok | pending counted run |
| `/ios-clean` | opt-in | 457 B (~115 tok) | 7.1 KB (~1,762 tok); +1.4 KB preamble | 7.1 KB (~1,762 tok) | ~17,620 tok | ~44,050 tok | pending counted run |
| `/learn` | opt-in | 384 B (~96 tok) | 6.9 KB (~1,714 tok); +1.4 KB preamble | 17.8 KB (~4,571 tok); +1 section | ~17,140 tok | ~42,850 tok | pending counted run |
| `/build-check` | opt-in | 472 B (~118 tok) | 7.0 KB (~1,711 tok) | 7.0 KB (~1,711 tok) | ~17,110 tok | ~42,775 tok | pending counted run |
| `/write-skill` | opt-in | 487 B (~122 tok) | 6.9 KB (~1,699 tok); +1.4 KB preamble | 10.1 KB (~2,494 tok); +1 ref | ~16,990 tok | ~42,475 tok | pending counted run |
| `/port` | opt-in | 465 B (~117 tok) | 6.8 KB (~1,652 tok) | 12.7 KB (~3,122 tok); +1 ref | ~16,520 tok | ~41,300 tok | pending counted run |
| `/ios-fix` | opt-in | 384 B (~96 tok) | 6.6 KB (~1,635 tok); +1.4 KB preamble | 6.6 KB (~1,635 tok) | ~16,350 tok | ~40,875 tok | pending counted run |
| `/careful` | core | 743 B (~186 tok) | 5.1 KB (~1,249 tok) | 5.1 KB (~1,249 tok) | ~12,490 tok | ~31,225 tok | pending counted run |
| `/freeze` | core | 991 B (~248 tok) | 4.3 KB (~1,057 tok) | 4.3 KB (~1,057 tok) | ~10,570 tok | ~26,425 tok | pending counted run |
| `/guard` | opt-in | 1.4 KB (~361 tok) | 3.8 KB (~930 tok) | 3.8 KB (~930 tok) | ~9,300 tok | ~23,250 tok | pending counted run |
| `/unfreeze` | core | 312 B (~78 tok) | 1.6 KB (~384 tok) | 1.6 KB (~384 tok) | ~3,840 tok | ~9,600 tok | pending counted run |

## Measured eval notes

1. **`/review`** ([gstack-evals#211](https://github.com/garrytan/gstack-evals/pull/211), baseline `claude-opus-5-5`, full procedure, R2 home-field (stacks-r1; 42 known bugs, 2 passes)): +22.6pp [+11.0, +33.7] blocking recall (26.2% vs 3.6%, 84 chances across 42 known bugs), 8.9x session cost. Caveats: 41/42 bugs are home-field (stacks-r1 development suite, so no release claim and +22.6pp may run high); 42/66 sessions ran readers only after the contract Stop hook blocked them; new/false-blocker rows withdrawn in gstack-evals#458; judge checked against Gemini 4 Neon, not people.
2. **`/plan-eng-review`** ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364)): pending counted run — plain Opus hit 100% ceiling on gstack-evals#364 (FIX-METHOD).
3. **`/autoplan`** ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364)): pending counted run — plain Opus hit 100% ceiling on gstack-evals#364 (FIX-METHOD).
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
