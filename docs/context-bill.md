# Per-skill context bill

Per-skill token cost for every shipped top-level Claude-host gstack skill (non-Claude-host-only skills such as `/claude-code` have no top-level `SKILL.md` here): passive frontmatter loaded at session start, eager invoked body (`SKILL.md` plus forced `sections/preamble.md` and eager references), cumulative cached re-read tokens over 10-turn and 25-turn sessions, and counted public head-to-head results against plain Claude Opus.

Generated deterministically by `bin/gstack-context-bill --write docs/context-bill.md` and verified in CI by `bin/gstack-context-bill --check docs/context-bill.md`.

**Token mode:** Offline estimate (calibrated bytes/token per content class; 7.4% mean per-file error, <0.5% bias, up to ±40% worst single file). Run `bin/gstack-context-bill --exact --markdown` for exact Anthropic `count_tokens` counts. Bytes are exact.

**Pack classification source:** `built-in Core-10 fallback` · **Measured delta ledger:** [docs/context-bill-measured.json](context-bill-measured.json).

## Summary totals

| Pack | Skills | Passive frontmatter | Invoked body sum | Median invoked body | Heaviest invoked body |
|---|---:|---:|---:|---:|---:|
| **Core (`core`)** | 10 | 8.5 KB (~2,194 tok) | 460.3 KB (~115,030 tok) | ~14,534 tok | ~20,699 tok (`/gstack-ship` (`ship`)) |
| **Opt-in (`opt-in`)** | 51 | 24.8 KB (~6,377 tok) | 2.1 MB (~545,961 tok) | ~10,721 tok | ~25,825 tok (`/design-review`) |
| **Total shipped top-level catalog** | 61 | 33.4 KB (~8,571 tok) | 2.6 MB (~660,991 tok) | ~10,953 tok | ~25,825 tok (`/design-review`) |

Using only the Core-10 subset (10 skills) instead of all 61 shipped top-level skills would cut passive session-start frontmatter by ~6,377 tok (74%).

Root router `SKILL.md` (`/gstack`, installed as `_gstack-command`): 423 B (~106 tok) passive, 20.3 KB (~4,945 tok) body (tracked separately from the 61 top-level skills).

## Top 10 heaviest invoked bodies

| Rank | Skill | Pack | `SKILL.md` | Forced preamble & refs | Invoked body | 10-turn re-read | 25-turn re-read |
|---:|---|---|---:|---:|---:|---:|---:|
| 1 | `/design-review` | opt-in | 81.6 KB (~19,851 tok) | 22.8 KB (~5,973 tok) | 104.4 KB (~25,825 tok) | ~258,250 tok | ~645,625 tok |
| 2 | `/gstack-ship` (`ship`) | core | 60.5 KB (~14,726 tok) | 22.8 KB (~5,973 tok) | 83.3 KB (~20,699 tok) | ~206,990 tok | ~517,475 tok |
| 3 | `/plan-ceo-review` | core | 59.8 KB (~14,535 tok) | 22.8 KB (~5,973 tok) | 82.5 KB (~20,508 tok) | ~205,080 tok | ~512,700 tok |
| 4 | `/devex-review` | opt-in | 58.3 KB (~14,176 tok) | 22.8 KB (~5,973 tok) | 81.0 KB (~20,149 tok) | ~201,490 tok | ~503,725 tok |
| 5 | `/plan-design-review` | opt-in | 55.0 KB (~13,390 tok) | 22.8 KB (~5,973 tok) | 77.8 KB (~19,363 tok) | ~193,630 tok | ~484,075 tok |
| 6 | `/retro` | opt-in | 50.7 KB (~12,326 tok) | 22.8 KB (~5,973 tok) | 73.4 KB (~18,299 tok) | ~182,990 tok | ~457,475 tok |
| 7 | `/plan-devex-review` | opt-in | 46.2 KB (~11,239 tok) | 22.8 KB (~5,973 tok) | 69.0 KB (~17,213 tok) | ~172,130 tok | ~430,325 tok |
| 8 | `/office-hours` | core | 43.6 KB (~10,613 tok) | 22.8 KB (~5,973 tok) | 66.4 KB (~16,586 tok) | ~165,860 tok | ~414,650 tok |
| 9 | `/autoplan` | core | 42.1 KB (~10,230 tok) | 22.8 KB (~5,973 tok) | 64.8 KB (~16,203 tok) | ~162,030 tok | ~405,075 tok |
| 10 | `/plan-eng-review` | core | 40.4 KB (~9,831 tok) | 22.8 KB (~5,973 tok) | 63.2 KB (~15,804 tok) | ~158,040 tok | ~395,100 tok |

## All shipped top-level skills

Sorted by invoked body tokens descending (tie-broken by invoked bytes descending, then skill folder name). Cumulative re-read columns apply the transparent formula `invoked_tokens × 10` and `invoked_tokens × 25`.

| Skill | Pack | Passive frontmatter | Invoked body | 10-turn re-read | 25-turn re-read | Measured delta vs plain Opus |
|---|---|---:|---:|---:|---:|---|
| `/design-review` | opt-in | 570 B (~143 tok) | 104.4 KB (~25,825 tok); +22.8 KB preamble | ~258,250 tok | ~645,625 tok | pending counted run |
| `/gstack-ship` (`ship`) | core | 457 B (~115 tok) | 83.3 KB (~20,699 tok); +22.8 KB preamble | ~206,990 tok | ~517,475 tok | pending counted run |
| `/plan-ceo-review` | core | 1.3 KB (~341 tok) | 82.5 KB (~20,508 tok); +22.8 KB preamble | ~205,080 tok | ~512,700 tok | +0.0pp [-7.3, +7.2] (34.3% vs 34.3%); GPT-6.1 Sol +0.0pp [-6.0, +6.0] ([gstack-evals#402](https://github.com/garrytan/gstack-evals/pull/402); [note 1](#measured-eval-notes)) |
| `/devex-review` | opt-in | 405 B (~102 tok) | 81.0 KB (~20,149 tok); +22.8 KB preamble | ~201,490 tok | ~503,725 tok | pending counted run |
| `/plan-design-review` | opt-in | 420 B (~105 tok) | 77.8 KB (~19,363 tok); +22.8 KB preamble | ~193,630 tok | ~484,075 tok | pending counted run |
| `/retro` | opt-in | 1.0 KB (~259 tok) | 73.4 KB (~18,299 tok); +22.8 KB preamble | ~182,990 tok | ~457,475 tok | pending counted run |
| `/plan-devex-review` | opt-in | 432 B (~108 tok) | 69.0 KB (~17,213 tok); +22.8 KB preamble | ~172,130 tok | ~430,325 tok | pending counted run |
| `/office-hours` | core | 1.2 KB (~308 tok) | 66.4 KB (~16,586 tok); +22.8 KB preamble | ~165,860 tok | ~414,650 tok | pending counted run |
| `/autoplan` | core | 1.6 KB (~410 tok) | 64.8 KB (~16,203 tok); +22.8 KB preamble | ~162,030 tok | ~405,075 tok | pending counted run ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364); [note 2](#measured-eval-notes)) |
| `/plan-eng-review` | core | 562 B (~141 tok) | 63.2 KB (~15,804 tok); +22.8 KB preamble | ~158,040 tok | ~395,100 tok | pending counted run ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364); [note 3](#measured-eval-notes)) |
| `/design-consultation` | opt-in | 1.2 KB (~297 tok) | 62.5 KB (~15,633 tok); +22.8 KB preamble | ~156,330 tok | ~390,825 tok | pending counted run |
| `/sync-gbrain` | opt-in | 466 B (~117 tok) | 61.6 KB (~15,423 tok); +22.8 KB preamble | ~154,230 tok | ~385,575 tok | pending counted run |
| `/setup-gbrain` | opt-in | 535 B (~134 tok) | 60.9 KB (~15,248 tok); +22.8 KB preamble | ~152,480 tok | ~381,200 tok | pending counted run |
| `/codex` | opt-in | 395 B (~99 tok) | 59.0 KB (~14,789 tok); +22.8 KB preamble | ~147,890 tok | ~369,725 tok | pending counted run |
| `/design-shotgun` | opt-in | 1.1 KB (~284 tok) | 58.8 KB (~14,738 tok); +22.8 KB preamble | ~147,380 tok | ~368,450 tok | pending counted run |
| `/plan-tune` | opt-in | 529 B (~133 tok) | 57.9 KB (~14,525 tok); +22.8 KB preamble | ~145,250 tok | ~363,125 tok | pending counted run |
| `/spec` | opt-in | 487 B (~122 tok) | 57.6 KB (~14,442 tok); +22.8 KB preamble | ~144,420 tok | ~361,050 tok | pending counted run |
| `/design-html` | opt-in | 449 B (~113 tok) | 55.2 KB (~13,875 tok); +22.8 KB preamble | ~138,750 tok | ~346,875 tok | pending counted run |
| `/land-and-deploy` | opt-in | 403 B (~101 tok) | 54.7 KB (~13,741 tok); +22.8 KB preamble | ~137,410 tok | ~343,525 tok | pending counted run |
| `/eval-plan` | opt-in | 487 B (~122 tok) | 53.1 KB (~13,344 tok); +22.8 KB preamble | ~133,440 tok | ~333,600 tok | pending counted run |
| `/qa` | core | 432 B (~108 tok) | 52.7 KB (~13,264 tok); +22.8 KB preamble | ~132,640 tok | ~331,600 tok | pending counted run |
| `/canary` | opt-in | 368 B (~92 tok) | 52.1 KB (~13,120 tok); +22.8 KB preamble | ~131,200 tok | ~328,000 tok | pending counted run |
| `/captain` | opt-in | 589 B (~148 tok) | 51.9 KB (~13,061 tok); +22.8 KB preamble | ~130,610 tok | ~326,525 tok | pending counted run |
| `/context-restore` | opt-in | 458 B (~115 tok) | 46.7 KB (~11,801 tok); +22.8 KB preamble | ~118,010 tok | ~295,025 tok | pending counted run |
| `/document-generate` | opt-in | 554 B (~139 tok) | 45.7 KB (~11,550 tok); +22.8 KB preamble | ~115,500 tok | ~288,750 tok | pending counted run |
| `/qa-only` | opt-in | 395 B (~99 tok) | 45.3 KB (~11,456 tok); +22.8 KB preamble | ~114,560 tok | ~286,400 tok | pending counted run |
| `/ios-qa` | opt-in | 453 B (~114 tok) | 45.3 KB (~11,451 tok); +22.8 KB preamble | ~114,510 tok | ~286,275 tok | pending counted run |
| `/skillify` | opt-in | 435 B (~109 tok) | 45.0 KB (~11,397 tok); +22.8 KB preamble | ~113,970 tok | ~284,925 tok | pending counted run |
| `/setup-deploy` | opt-in | 395 B (~99 tok) | 44.8 KB (~11,347 tok); +22.8 KB preamble | ~113,470 tok | ~283,675 tok | pending counted run |
| `/health` | opt-in | 378 B (~95 tok) | 43.9 KB (~11,122 tok); +22.8 KB preamble | ~111,220 tok | ~278,050 tok | pending counted run |
| `/pair-agent` | opt-in | 359 B (~90 tok) | 43.2 KB (~10,953 tok); +22.8 KB preamble | ~109,530 tok | ~273,825 tok | pending counted run |
| `/context-save` | opt-in | 385 B (~96 tok) | 42.3 KB (~10,721 tok); +22.8 KB preamble | ~107,210 tok | ~268,025 tok | pending counted run |
| `/design-motion` | opt-in | 479 B (~120 tok) | 40.7 KB (~10,342 tok); +22.8 KB preamble | ~103,420 tok | ~258,550 tok | pending counted run |
| `/test-audit` | opt-in | 440 B (~110 tok) | 40.6 KB (~10,304 tok); +22.8 KB preamble | ~103,040 tok | ~257,600 tok | pending counted run |
| `/document-release` | opt-in | 402 B (~101 tok) | 39.9 KB (~10,135 tok); +22.8 KB preamble | ~101,350 tok | ~253,375 tok | pending counted run |
| `/ubicloud` | opt-in | 447 B (~112 tok) | 39.3 KB (~10,008 tok); +22.8 KB preamble | ~100,080 tok | ~250,200 tok | pending counted run |
| `/modernize` | opt-in | 481 B (~121 tok) | 37.7 KB (~9,606 tok); +22.8 KB preamble | ~96,060 tok | ~240,150 tok | pending counted run |
| `/review` | core | 1.0 KB (~259 tok) | 36.3 KB (~9,276 tok); +22.8 KB preamble | ~92,760 tok | ~231,900 tok | +22.6pp [+11.0, +33.7] blocking recall (26.2% vs 3.6%, 84 chances across 42 known bugs), 8.9x session cost ([gstack-evals#211](https://github.com/garrytan/gstack-evals/pull/211); [note 4](#measured-eval-notes)) |
| `/landing-report` | opt-in | 396 B (~99 tok) | 35.4 KB (~9,062 tok); +22.8 KB preamble | ~90,620 tok | ~226,550 tok | pending counted run |
| `/browse` | opt-in | 441 B (~111 tok) | 35.2 KB (~8,551 tok) | ~85,510 tok | ~213,775 tok | pending counted run |
| `/ios-design-review` | opt-in | 425 B (~107 tok) | 32.9 KB (~8,453 tok); +22.8 KB preamble | ~84,530 tok | ~211,325 tok | pending counted run |
| `/ios-sync` | opt-in | 482 B (~121 tok) | 32.4 KB (~8,323 tok); +22.8 KB preamble | ~83,230 tok | ~208,075 tok | pending counted run |
| `/ios-clean` | opt-in | 457 B (~115 tok) | 32.3 KB (~8,295 tok); +22.8 KB preamble | ~82,950 tok | ~207,375 tok | pending counted run |
| `/learn` | opt-in | 384 B (~96 tok) | 32.1 KB (~8,241 tok); +22.8 KB preamble | ~82,410 tok | ~206,025 tok | pending counted run |
| `/write-skill` | opt-in | 501 B (~126 tok) | 32.1 KB (~8,237 tok); +22.8 KB preamble | ~82,370 tok | ~205,925 tok | pending counted run |
| `/ios-fix` | opt-in | 384 B (~96 tok) | 31.8 KB (~8,168 tok); +22.8 KB preamble | ~81,680 tok | ~204,200 tok | pending counted run |
| `/benchmark` | opt-in | 402 B (~101 tok) | 31.9 KB (~7,753 tok) | ~77,530 tok | ~193,825 tok | pending counted run |
| `/scrape` | opt-in | 431 B (~108 tok) | 28.7 KB (~6,969 tok) | ~69,690 tok | ~174,225 tok | pending counted run |
| `/gstack-upgrade` | opt-in | 285 B (~71 tok) | 23.5 KB (~5,726 tok) | ~57,260 tok | ~143,150 tok | pending counted run |
| `/make-pdf` | opt-in | 461 B (~116 tok) | 21.5 KB (~5,238 tok) | ~52,380 tok | ~130,950 tok | pending counted run |
| `/open-gstack-browser` | opt-in | 404 B (~101 tok) | 19.4 KB (~4,714 tok) | ~47,140 tok | ~117,850 tok | pending counted run |
| `/runaway-stopper` | opt-in | 423 B (~106 tok) | 17.3 KB (~4,202 tok) | ~42,020 tok | ~105,050 tok | pending counted run |
| `/diagram` | opt-in | 546 B (~137 tok) | 17.2 KB (~4,177 tok) | ~41,770 tok | ~104,425 tok | pending counted run |
| `/benchmark-models` | opt-in | 427 B (~107 tok) | 16.9 KB (~4,112 tok) | ~41,120 tok | ~102,800 tok | pending counted run |
| `/setup-browser-cookies` | opt-in | 429 B (~108 tok) | 14.3 KB (~3,472 tok) | ~34,720 tok | ~86,800 tok | pending counted run |
| `/build-check` | opt-in | 472 B (~118 tok) | 13.4 KB (~3,248 tok) | ~32,480 tok | ~81,200 tok | pending counted run |
| `/deslop-shared-libs` | opt-in | 292 B (~73 tok) | 12.8 KB (~3,109 tok) | ~31,090 tok | ~77,725 tok | pending counted run |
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
