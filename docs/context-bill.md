# Per-skill context bill

Per-skill token cost for every shipped top-level Claude-host gstack skill (non-Claude-host-only skills such as `/claude-code` have no top-level `SKILL.md` here): passive frontmatter loaded at session start, eager invoked body (`SKILL.md` plus forced `sections/preamble.md` and eager references), cumulative cached re-read tokens over 10-turn and 25-turn sessions, and counted public head-to-head results against plain Claude Opus.

Generated deterministically by `bin/gstack-context-bill --write docs/context-bill.md` and verified in CI by `bin/gstack-context-bill --check docs/context-bill.md`.

**Token mode:** Offline estimate (calibrated bytes/token per content class; 7.4% mean per-file error, <0.5% bias, up to ±40% worst single file). Run `bin/gstack-context-bill --exact --markdown` for exact Anthropic `count_tokens` counts. Bytes are exact.

**Pack classification source:** `packs/skill-packs.json` · **Measured delta ledger:** [docs/context-bill-measured.json](context-bill-measured.json).

## Summary totals

| Pack | Skills | Passive frontmatter | Invoked body sum | Median invoked body | Heaviest invoked body |
|---|---:|---:|---:|---:|---:|
| **Core (`core`)** | 10 | 8.5 KB (~2,194 tok) | 259.9 KB (~63,400 tok) | ~6,219 tok | ~13,707 tok (`/gstack-ship` (`ship`)) |
| **Opt-in (`opt-in`)** | 51 | 24.8 KB (~6,377 tok) | 1.1 MB (~276,773 tok) | ~4,586 tok | ~18,828 tok (`/design-review`) |
| **Total shipped top-level catalog** | 61 | 33.4 KB (~8,571 tok) | 1.4 MB (~340,173 tok) | ~4,808 tok | ~18,828 tok (`/design-review`) |

Default `./setup` installs the Core pack (10 skills) plus always-enabled `/gstack-upgrade` (11 top-level skills; 50 opt-in skills omitted), cutting passive session-start frontmatter by ~6,306 tok (74%) vs all 61 shipped top-level skills (pack membership alone: 10 core vs 61 total is ~6,377 tok, 74%).

Root router `SKILL.md` (`/gstack`, installed as `_gstack-command`): 423 B (~106 tok) passive, 14.1 KB (~3,432 tok) body (tracked separately from the 61 top-level skills).

## Top 10 heaviest invoked bodies

| Rank | Skill | Pack | `SKILL.md` | Forced preamble & refs | Invoked body | 10-turn re-read | 25-turn re-read |
|---:|---|---|---:|---:|---:|---:|---:|
| 1 | `/design-review` | opt-in | 76.0 KB (~18,476 tok) | 1.3 KB (~352 tok) | 77.3 KB (~18,828 tok) | ~188,280 tok | ~470,700 tok |
| 2 | `/gstack-ship` (`ship`) | core | 54.9 KB (~13,355 tok) | 1.3 KB (~352 tok) | 56.2 KB (~13,707 tok) | ~137,070 tok | ~342,675 tok |
| 3 | `/plan-ceo-review` | core | 52.9 KB (~12,861 tok) | 1.3 KB (~352 tok) | 54.2 KB (~13,213 tok) | ~132,130 tok | ~330,325 tok |
| 4 | `/devex-review` | opt-in | 52.6 KB (~12,801 tok) | 1.3 KB (~352 tok) | 54.0 KB (~13,153 tok) | ~131,530 tok | ~328,825 tok |
| 5 | `/plan-design-review` | opt-in | 47.4 KB (~11,540 tok) | 1.3 KB (~352 tok) | 48.8 KB (~11,892 tok) | ~118,920 tok | ~297,300 tok |
| 6 | `/retro` | opt-in | 46.9 KB (~11,412 tok) | 1.3 KB (~352 tok) | 48.3 KB (~11,764 tok) | ~117,640 tok | ~294,100 tok |
| 7 | `/plan-devex-review` | opt-in | 39.3 KB (~9,565 tok) | 1.3 KB (~352 tok) | 40.7 KB (~9,917 tok) | ~99,170 tok | ~247,925 tok |
| 8 | `/office-hours` | core | 37.2 KB (~9,051 tok) | 1.3 KB (~352 tok) | 38.6 KB (~9,403 tok) | ~94,030 tok | ~235,075 tok |
| 9 | `/autoplan` | core | 36.4 KB (~8,857 tok) | 1.3 KB (~352 tok) | 37.8 KB (~9,210 tok) | ~92,100 tok | ~230,250 tok |
| 10 | `/sync-gbrain` | opt-in | 35.1 KB (~8,532 tok) | 1.3 KB (~352 tok) | 36.4 KB (~8,885 tok) | ~88,850 tok | ~222,125 tok |

## All shipped top-level skills

Sorted by invoked body tokens descending (tie-broken by invoked bytes descending, then skill folder name). Cumulative re-read columns apply the transparent formula `invoked_tokens × 10` and `invoked_tokens × 25`.

| Skill | Pack | Passive frontmatter | Invoked body | 10-turn re-read | 25-turn re-read | Measured delta vs plain Opus |
|---|---|---:|---:|---:|---:|---|
| `/design-review` | opt-in | 570 B (~143 tok) | 77.3 KB (~18,828 tok); +1.3 KB preamble | ~188,280 tok | ~470,700 tok | pending counted run |
| `/gstack-ship` (`ship`) | core | 457 B (~115 tok) | 56.2 KB (~13,707 tok); +1.3 KB preamble | ~137,070 tok | ~342,675 tok | pending counted run |
| `/plan-ceo-review` | core | 1.3 KB (~341 tok) | 54.2 KB (~13,213 tok); +1.3 KB preamble | ~132,130 tok | ~330,325 tok | +0.0pp [-7.3, +7.2] (34.3% vs 34.3%); GPT-6.1 Sol +0.0pp [-6.0, +6.0] ([gstack-evals#402](https://github.com/garrytan/gstack-evals/pull/402); [note 1](#measured-eval-notes)) |
| `/devex-review` | opt-in | 405 B (~102 tok) | 54.0 KB (~13,153 tok); +1.3 KB preamble | ~131,530 tok | ~328,825 tok | pending counted run |
| `/plan-design-review` | opt-in | 420 B (~105 tok) | 48.8 KB (~11,892 tok); +1.3 KB preamble | ~118,920 tok | ~297,300 tok | pending counted run |
| `/retro` | opt-in | 1.0 KB (~259 tok) | 48.3 KB (~11,764 tok); +1.3 KB preamble | ~117,640 tok | ~294,100 tok | pending counted run |
| `/plan-devex-review` | opt-in | 432 B (~108 tok) | 40.7 KB (~9,917 tok); +1.3 KB preamble | ~99,170 tok | ~247,925 tok | pending counted run |
| `/office-hours` | core | 1.2 KB (~308 tok) | 38.6 KB (~9,403 tok); +1.3 KB preamble | ~94,030 tok | ~235,075 tok | pending counted run |
| `/autoplan` | core | 1.6 KB (~410 tok) | 37.8 KB (~9,210 tok); +1.3 KB preamble | ~92,100 tok | ~230,250 tok | pending counted run ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364); [note 2](#measured-eval-notes)) |
| `/sync-gbrain` | opt-in | 466 B (~117 tok) | 36.4 KB (~8,885 tok); +1.3 KB preamble | ~88,850 tok | ~222,125 tok | pending counted run |
| `/setup-gbrain` | opt-in | 535 B (~134 tok) | 35.7 KB (~8,709 tok); +1.3 KB preamble | ~87,090 tok | ~217,725 tok | pending counted run |
| `/design-consultation` | opt-in | 1.2 KB (~297 tok) | 35.4 KB (~8,634 tok); +1.3 KB preamble | ~86,340 tok | ~215,850 tok | pending counted run |
| `/design-shotgun` | opt-in | 1.1 KB (~284 tok) | 33.6 KB (~8,199 tok); +1.3 KB preamble | ~81,990 tok | ~204,975 tok | pending counted run |
| `/plan-tune` | opt-in | 529 B (~133 tok) | 32.7 KB (~7,987 tok); +1.3 KB preamble | ~79,870 tok | ~199,675 tok | pending counted run |
| `/codex` | opt-in | 395 B (~99 tok) | 31.9 KB (~7,796 tok); +1.3 KB preamble | ~77,960 tok | ~194,900 tok | pending counted run |
| `/spec` | opt-in | 487 B (~122 tok) | 30.5 KB (~7,450 tok); +1.3 KB preamble | ~74,500 tok | ~186,250 tok | pending counted run |
| `/design-html` | opt-in | 449 B (~113 tok) | 30.1 KB (~7,337 tok); +1.3 KB preamble | ~73,370 tok | ~183,425 tok | pending counted run |
| `/browse` | opt-in | 441 B (~111 tok) | 28.8 KB (~7,013 tok) | ~70,130 tok | ~175,325 tok | pending counted run |
| `/eval-plan` | opt-in | 487 B (~122 tok) | 27.9 KB (~6,807 tok); +1.3 KB preamble | ~68,070 tok | ~170,175 tok | pending counted run |
| `/land-and-deploy` | opt-in | 403 B (~101 tok) | 27.6 KB (~6,744 tok); +1.3 KB preamble | ~67,440 tok | ~168,600 tok | pending counted run |
| `/canary` | opt-in | 368 B (~92 tok) | 27.0 KB (~6,584 tok); +1.3 KB preamble | ~65,840 tok | ~164,600 tok | pending counted run |
| `/captain` | opt-in | 589 B (~148 tok) | 26.7 KB (~6,525 tok); +1.3 KB preamble | ~65,250 tok | ~163,125 tok | pending counted run |
| `/qa` | core | 432 B (~108 tok) | 25.7 KB (~6,273 tok); +1.3 KB preamble | ~62,730 tok | ~156,825 tok | pending counted run |
| `/benchmark` | opt-in | 402 B (~101 tok) | 25.5 KB (~6,214 tok) | ~62,140 tok | ~155,350 tok | pending counted run |
| `/plan-eng-review` | core | 562 B (~141 tok) | 25.2 KB (~6,165 tok); +1.3 KB preamble | ~61,650 tok | ~154,125 tok | pending counted run ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364); [note 3](#measured-eval-notes)) |
| `/gstack-upgrade` | opt-in | 285 B (~71 tok) | 23.5 KB (~5,726 tok) | ~57,260 tok | ~143,150 tok | pending counted run |
| `/scrape` | opt-in | 431 B (~108 tok) | 22.3 KB (~5,430 tok) | ~54,300 tok | ~135,750 tok | pending counted run |
| `/context-restore` | opt-in | 458 B (~115 tok) | 21.5 KB (~5,261 tok); +1.3 KB preamble | ~52,610 tok | ~131,525 tok | pending counted run |
| `/document-generate` | opt-in | 554 B (~139 tok) | 20.5 KB (~5,009 tok); +1.3 KB preamble | ~50,090 tok | ~125,225 tok | pending counted run |
| `/skillify` | opt-in | 435 B (~109 tok) | 19.9 KB (~4,860 tok); +1.3 KB preamble | ~48,600 tok | ~121,500 tok | pending counted run |
| `/setup-deploy` | opt-in | 395 B (~99 tok) | 19.7 KB (~4,808 tok); +1.3 KB preamble | ~48,080 tok | ~120,200 tok | pending counted run |
| `/health` | opt-in | 378 B (~95 tok) | 18.7 KB (~4,586 tok); +1.3 KB preamble | ~45,860 tok | ~114,650 tok | pending counted run |
| `/qa-only` | opt-in | 395 B (~99 tok) | 18.2 KB (~4,463 tok); +1.3 KB preamble | ~44,630 tok | ~111,575 tok | pending counted run |
| `/ios-qa` | opt-in | 453 B (~114 tok) | 18.2 KB (~4,458 tok); +1.3 KB preamble | ~44,580 tok | ~111,450 tok | pending counted run |
| `/pair-agent` | opt-in | 359 B (~90 tok) | 18.0 KB (~4,415 tok); +1.3 KB preamble | ~44,150 tok | ~110,375 tok | pending counted run |
| `/context-save` | opt-in | 385 B (~96 tok) | 17.1 KB (~4,182 tok); +1.3 KB preamble | ~41,820 tok | ~104,550 tok | pending counted run |
| `/design-motion` | opt-in | 479 B (~120 tok) | 15.5 KB (~3,803 tok); +1.3 KB preamble | ~38,030 tok | ~95,075 tok | pending counted run |
| `/test-audit` | opt-in | 440 B (~110 tok) | 15.4 KB (~3,767 tok); +1.3 KB preamble | ~37,670 tok | ~94,175 tok | pending counted run |
| `/make-pdf` | opt-in | 461 B (~116 tok) | 15.2 KB (~3,700 tok) | ~37,000 tok | ~92,500 tok | pending counted run |
| `/document-release` | opt-in | 402 B (~101 tok) | 14.7 KB (~3,594 tok); +1.3 KB preamble | ~35,940 tok | ~89,850 tok | pending counted run |
| `/ubicloud` | opt-in | 447 B (~112 tok) | 14.2 KB (~3,472 tok); +1.3 KB preamble | ~34,720 tok | ~86,800 tok | pending counted run |
| `/open-gstack-browser` | opt-in | 404 B (~101 tok) | 13.0 KB (~3,173 tok) | ~31,730 tok | ~79,325 tok | pending counted run |
| `/deslop-shared-libs` | opt-in | 292 B (~73 tok) | 12.8 KB (~3,109 tok) | ~31,090 tok | ~77,725 tok | pending counted run |
| `/modernize` | opt-in | 481 B (~121 tok) | 12.5 KB (~3,068 tok); +1.3 KB preamble | ~30,680 tok | ~76,700 tok | pending counted run |
| `/review` | core | 1.0 KB (~259 tok) | 11.2 KB (~2,739 tok); +1.3 KB preamble | ~27,390 tok | ~68,475 tok | +22.6pp [+11.0, +33.7] blocking recall (26.2% vs 3.6%, 84 chances across 42 known bugs), 8.9x session cost ([gstack-evals#211](https://github.com/garrytan/gstack-evals/pull/211); [note 4](#measured-eval-notes)) |
| `/runaway-stopper` | opt-in | 423 B (~106 tok) | 10.9 KB (~2,662 tok) | ~26,620 tok | ~66,550 tok | pending counted run |
| `/diagram` | opt-in | 546 B (~137 tok) | 10.8 KB (~2,638 tok) | ~26,380 tok | ~65,950 tok | pending counted run |
| `/benchmark-models` | opt-in | 427 B (~107 tok) | 10.6 KB (~2,571 tok) | ~25,710 tok | ~64,275 tok | pending counted run |
| `/landing-report` | opt-in | 396 B (~99 tok) | 10.3 KB (~2,522 tok); +1.3 KB preamble | ~25,220 tok | ~63,050 tok | pending counted run |
| `/setup-browser-cookies` | opt-in | 429 B (~108 tok) | 7.9 KB (~1,930 tok) | ~19,300 tok | ~48,250 tok | pending counted run |
| `/ios-design-review` | opt-in | 425 B (~107 tok) | 7.8 KB (~1,912 tok); +1.3 KB preamble | ~19,120 tok | ~47,800 tok | pending counted run |
| `/ios-sync` | opt-in | 482 B (~121 tok) | 7.2 KB (~1,786 tok); +1.3 KB preamble | ~17,860 tok | ~44,650 tok | pending counted run |
| `/ios-clean` | opt-in | 457 B (~115 tok) | 7.1 KB (~1,758 tok); +1.3 KB preamble | ~17,580 tok | ~43,950 tok | pending counted run |
| `/build-check` | opt-in | 472 B (~118 tok) | 7.0 KB (~1,708 tok) | ~17,080 tok | ~42,700 tok | pending counted run |
| `/learn` | opt-in | 384 B (~96 tok) | 6.9 KB (~1,705 tok); +1.3 KB preamble | ~17,050 tok | ~42,625 tok | pending counted run |
| `/write-skill` | opt-in | 501 B (~126 tok) | 6.9 KB (~1,698 tok); +1.3 KB preamble | ~16,980 tok | ~42,450 tok | pending counted run |
| `/ios-fix` | opt-in | 384 B (~96 tok) | 6.6 KB (~1,631 tok); +1.3 KB preamble | ~16,310 tok | ~40,775 tok | pending counted run |
| `/careful` | core | 743 B (~186 tok) | 5.1 KB (~1,249 tok) | ~12,490 tok | ~31,225 tok | pending counted run |
| `/freeze` | core | 991 B (~248 tok) | 4.3 KB (~1,057 tok) | ~10,570 tok | ~26,425 tok | pending counted run |
| `/guard` | opt-in | 1.4 KB (~361 tok) | 3.8 KB (~930 tok) | ~9,300 tok | ~23,250 tok | pending counted run |
| `/unfreeze` | core | 312 B (~78 tok) | 1.6 KB (~384 tok) | ~3,840 tok | ~9,600 tok | pending counted run |

## Measured eval notes

1. **`/plan-ceo-review`** ([gstack-evals#402](https://github.com/garrytan/gstack-evals/pull/402), baseline `claude-opus-5-5`, CEO plan review counted head-to-head): +0.0pp [-7.3, +7.2] (34.3% vs 34.3%). Secondary model arm: GPT-6.1 Sol +0.0pp [-6.0, +6.0]. Caveats: Checked against model labels only (not human labels).
2. **`/autoplan`** ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364)): pending counted run — plain Opus hit 100% ceiling on gstack-evals#364 (FIX-METHOD).
3. **`/plan-eng-review`** ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364)): pending counted run — plain Opus hit 100% ceiling on gstack-evals#364 (FIX-METHOD).
4. **`/review`** ([gstack-evals#211](https://github.com/garrytan/gstack-evals/pull/211), baseline `claude-opus-5-5`, full procedure, R2 home-field (stacks-r1; 42 known bugs, 2 passes)): +22.6pp [+11.0, +33.7] blocking recall (26.2% vs 3.6%, 84 chances across 42 known bugs), 8.9x session cost. Caveats: 41/42 bugs are home-field (stacks-r1 development suite, so no release claim and +22.6pp may run high); 42/66 sessions ran readers only after the contract Stop hook blocked them; new/false-blocker rows withdrawn in gstack-evals#458; judge checked against Gemini 4 Neon, not people.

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
