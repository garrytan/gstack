# Per-skill context bill

Per-skill entry-file token cost for every shipped top-level Claude-host gstack skill (non-Claude-host-only skills such as `/claude-code` have no top-level `SKILL.md` here): passive frontmatter loaded at session start, entry-file invoked body (`SKILL.md` plus forced `sections/preamble.md` and eager references; excludes deferred `sections/*.md` loaded after entry), entry-file cumulative cached re-read tokens over 10-turn and 25-turn sessions, and counted public head-to-head results against plain Claude Opus.

Generated deterministically by `bin/gstack-context-bill --write docs/context-bill.md` and verified in CI by `bin/gstack-context-bill --check docs/context-bill.md`.

**Token mode:** Offline estimate (calibrated bytes/token per content class; 7.4% mean per-file error, <0.5% bias, up to ±40% worst single file). Run `bin/gstack-context-bill --exact --markdown` for exact Anthropic `count_tokens` counts. Bytes are exact.

**Pack classification source:** `packs/skill-packs.json` · **Measured delta ledger:** [docs/context-bill-measured.json](context-bill-measured.json).

## Summary totals

| Pack | Skills | Passive frontmatter | Invoked body sum | Median invoked body | Heaviest invoked body |
|---|---:|---:|---:|---:|---:|
| **Core (`core`)** | 10 | 8.5 KB (~2,185 tok) | 161.8 KB (~39,528 tok) | ~2,744 tok | ~13,930 tok (`/gstack-ship` (`ship`)) |
| **Opt-in (`opt-in`)** | 51 | 24.8 KB (~6,377 tok) | 1.1 MB (~277,023 tok) | ~4,592 tok | ~18,834 tok (`/design-review`) |
| **Total shipped top-level catalog** | 61 | 33.3 KB (~8,562 tok) | 1.3 MB (~316,551 tok) | ~4,421 tok | ~18,834 tok (`/design-review`) |

Default `./setup` installs the Core pack (10 skills) plus always-enabled `/gstack-upgrade` (11 top-level skills; 50 opt-in skills omitted), cutting passive session-start frontmatter by ~6,306 tok (74%) vs all 61 shipped top-level skills (pack membership alone: 10 core vs 61 total is ~6,377 tok, 74%).

Root router `SKILL.md` (`/gstack`, installed as `_gstack-command`): 423 B (~106 tok) passive, 14.1 KB (~3,437 tok) body (tracked separately from the 61 top-level skills).

## Top 10 heaviest invoked bodies

| Rank | Skill | Pack | `SKILL.md` | Forced preamble & refs | Invoked body | 10-turn re-read | 25-turn re-read |
|---:|---|---|---:|---:|---:|---:|---:|
| 1 | `/design-review` | opt-in | 76.0 KB (~18,476 tok) | 1.4 KB (~358 tok) | 77.3 KB (~18,834 tok) | ~188,340 tok | ~470,850 tok |
| 2 | `/gstack-ship` (`ship`) | core | 55.8 KB (~13,572 tok) | 1.4 KB (~358 tok) | 57.2 KB (~13,930 tok) | ~139,300 tok | ~348,250 tok |
| 3 | `/devex-review` | opt-in | 52.6 KB (~12,801 tok) | 1.4 KB (~358 tok) | 54.0 KB (~13,158 tok) | ~131,580 tok | ~328,950 tok |
| 4 | `/plan-design-review` | opt-in | 47.4 KB (~11,540 tok) | 1.4 KB (~358 tok) | 48.8 KB (~11,898 tok) | ~118,980 tok | ~297,450 tok |
| 5 | `/retro` | opt-in | 46.9 KB (~11,412 tok) | 1.4 KB (~358 tok) | 48.3 KB (~11,769 tok) | ~117,690 tok | ~294,225 tok |
| 6 | `/plan-devex-review` | opt-in | 39.3 KB (~9,565 tok) | 1.4 KB (~358 tok) | 40.7 KB (~9,922 tok) | ~99,220 tok | ~248,050 tok |
| 7 | `/autoplan` | core | 36.4 KB (~8,852 tok) | 1.4 KB (~358 tok) | 37.8 KB (~9,210 tok) | ~92,100 tok | ~230,250 tok |
| 8 | `/sync-gbrain` | opt-in | 35.1 KB (~8,532 tok) | 1.4 KB (~358 tok) | 36.4 KB (~8,890 tok) | ~88,900 tok | ~222,250 tok |
| 9 | `/setup-gbrain` | opt-in | 34.4 KB (~8,357 tok) | 1.4 KB (~358 tok) | 35.7 KB (~8,714 tok) | ~87,140 tok | ~217,850 tok |
| 10 | `/design-consultation` | opt-in | 34.0 KB (~8,282 tok) | 1.4 KB (~358 tok) | 35.4 KB (~8,640 tok) | ~86,400 tok | ~216,000 tok |

## All shipped top-level skills

Sorted by invoked body tokens descending (tie-broken by invoked bytes descending, then skill folder name). Cumulative re-read columns apply `invoked_tokens × 10` and `invoked_tokens × 25` to the entry-file invoked body only (excluding subsequent `sections/*.md` files loaded after skill entry, whether conditional or required once a workflow starts).

| Skill | Pack | Passive frontmatter | Invoked body | 10-turn re-read | 25-turn re-read | Measured delta vs plain Opus |
|---|---|---:|---:|---:|---:|---|
| `/design-review` | opt-in | 570 B (~143 tok) | 77.3 KB (~18,834 tok); +1.4 KB preamble | ~188,340 tok | ~470,850 tok | pending counted run |
| `/gstack-ship` (`ship`) | core | 457 B (~115 tok) | 57.2 KB (~13,930 tok); +1.4 KB preamble | ~139,300 tok | ~348,250 tok | pending counted run |
| `/devex-review` | opt-in | 405 B (~102 tok) | 54.0 KB (~13,158 tok); +1.4 KB preamble | ~131,580 tok | ~328,950 tok | pending counted run |
| `/plan-design-review` | opt-in | 420 B (~105 tok) | 48.8 KB (~11,898 tok); +1.4 KB preamble | ~118,980 tok | ~297,450 tok | pending counted run |
| `/retro` | opt-in | 1.0 KB (~259 tok) | 48.3 KB (~11,769 tok); +1.4 KB preamble | ~117,690 tok | ~294,225 tok | pending counted run |
| `/plan-devex-review` | opt-in | 432 B (~108 tok) | 40.7 KB (~9,922 tok); +1.4 KB preamble | ~99,220 tok | ~248,050 tok | pending counted run |
| `/autoplan` | core | 1.6 KB (~410 tok) | 37.8 KB (~9,210 tok); +1.4 KB preamble | ~92,100 tok | ~230,250 tok | pending counted run ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364); [note 1](#measured-eval-notes)) |
| `/sync-gbrain` | opt-in | 466 B (~117 tok) | 36.4 KB (~8,890 tok); +1.4 KB preamble | ~88,900 tok | ~222,250 tok | pending counted run |
| `/setup-gbrain` | opt-in | 535 B (~134 tok) | 35.7 KB (~8,714 tok); +1.4 KB preamble | ~87,140 tok | ~217,850 tok | pending counted run |
| `/design-consultation` | opt-in | 1.2 KB (~297 tok) | 35.4 KB (~8,640 tok); +1.4 KB preamble | ~86,400 tok | ~216,000 tok | pending counted run |
| `/design-shotgun` | opt-in | 1.1 KB (~284 tok) | 33.6 KB (~8,204 tok); +1.4 KB preamble | ~82,040 tok | ~205,100 tok | pending counted run |
| `/plan-tune` | opt-in | 529 B (~133 tok) | 32.8 KB (~7,993 tok); +1.4 KB preamble | ~79,930 tok | ~199,825 tok | pending counted run |
| `/codex` | opt-in | 395 B (~99 tok) | 32.0 KB (~7,801 tok); +1.4 KB preamble | ~78,010 tok | ~195,025 tok | pending counted run |
| `/spec` | opt-in | 487 B (~122 tok) | 30.5 KB (~7,455 tok); +1.4 KB preamble | ~74,550 tok | ~186,375 tok | pending counted run |
| `/design-html` | opt-in | 449 B (~113 tok) | 30.1 KB (~7,342 tok); +1.4 KB preamble | ~73,420 tok | ~183,550 tok | pending counted run |
| `/browse` | opt-in | 441 B (~111 tok) | 28.8 KB (~7,017 tok) | ~70,170 tok | ~175,425 tok | pending counted run |
| `/eval-plan` | opt-in | 487 B (~122 tok) | 27.9 KB (~6,812 tok); +1.4 KB preamble | ~68,120 tok | ~170,300 tok | pending counted run |
| `/land-and-deploy` | opt-in | 403 B (~101 tok) | 27.6 KB (~6,749 tok); +1.4 KB preamble | ~67,490 tok | ~168,725 tok | pending counted run |
| `/canary` | opt-in | 368 B (~92 tok) | 27.0 KB (~6,590 tok); +1.4 KB preamble | ~65,900 tok | ~164,750 tok | pending counted run |
| `/captain` | opt-in | 589 B (~148 tok) | 26.7 KB (~6,530 tok); +1.4 KB preamble | ~65,300 tok | ~163,250 tok | pending counted run |
| `/benchmark` | opt-in | 402 B (~101 tok) | 25.6 KB (~6,218 tok) | ~62,180 tok | ~155,450 tok | pending counted run |
| `/gstack-upgrade` | opt-in | 285 B (~71 tok) | 23.5 KB (~5,726 tok) | ~57,260 tok | ~143,150 tok | pending counted run |
| `/scrape` | opt-in | 431 B (~108 tok) | 22.3 KB (~5,435 tok) | ~54,350 tok | ~135,875 tok | pending counted run |
| `/context-restore` | opt-in | 458 B (~115 tok) | 21.5 KB (~5,266 tok); +1.4 KB preamble | ~52,660 tok | ~131,650 tok | pending counted run |
| `/document-generate` | opt-in | 554 B (~139 tok) | 20.5 KB (~5,014 tok); +1.4 KB preamble | ~50,140 tok | ~125,350 tok | pending counted run |
| `/skillify` | opt-in | 435 B (~109 tok) | 19.9 KB (~4,866 tok); +1.4 KB preamble | ~48,660 tok | ~121,650 tok | pending counted run |
| `/setup-deploy` | opt-in | 395 B (~99 tok) | 19.7 KB (~4,813 tok); +1.4 KB preamble | ~48,130 tok | ~120,325 tok | pending counted run |
| `/health` | opt-in | 378 B (~95 tok) | 18.8 KB (~4,592 tok); +1.4 KB preamble | ~45,920 tok | ~114,800 tok | pending counted run |
| `/qa-only` | opt-in | 395 B (~99 tok) | 18.3 KB (~4,468 tok); +1.4 KB preamble | ~44,680 tok | ~111,700 tok | pending counted run |
| `/ios-qa` | opt-in | 453 B (~114 tok) | 18.2 KB (~4,464 tok); +1.4 KB preamble | ~44,640 tok | ~111,600 tok | pending counted run |
| `/pair-agent` | opt-in | 359 B (~90 tok) | 18.1 KB (~4,421 tok); +1.4 KB preamble | ~44,210 tok | ~110,525 tok | pending counted run |
| `/context-save` | opt-in | 385 B (~96 tok) | 17.1 KB (~4,188 tok); +1.4 KB preamble | ~41,880 tok | ~104,700 tok | pending counted run |
| `/design-motion` | opt-in | 479 B (~120 tok) | 15.5 KB (~3,808 tok); +1.4 KB preamble | ~38,080 tok | ~95,200 tok | pending counted run |
| `/test-audit` | opt-in | 440 B (~110 tok) | 15.4 KB (~3,772 tok); +1.4 KB preamble | ~37,720 tok | ~94,300 tok | pending counted run |
| `/make-pdf` | opt-in | 461 B (~116 tok) | 15.2 KB (~3,704 tok) | ~37,040 tok | ~92,600 tok | pending counted run |
| `/document-release` | opt-in | 402 B (~101 tok) | 14.7 KB (~3,599 tok); +1.4 KB preamble | ~35,990 tok | ~89,975 tok | pending counted run |
| `/ubicloud` | opt-in | 447 B (~112 tok) | 14.2 KB (~3,477 tok); +1.4 KB preamble | ~34,770 tok | ~86,925 tok | pending counted run |
| `/open-gstack-browser` | opt-in | 404 B (~101 tok) | 13.1 KB (~3,177 tok) | ~31,770 tok | ~79,425 tok | pending counted run |
| `/deslop-shared-libs` | opt-in | 292 B (~73 tok) | 12.8 KB (~3,109 tok) | ~31,090 tok | ~77,725 tok | pending counted run |
| `/modernize` | opt-in | 481 B (~121 tok) | 12.5 KB (~3,074 tok); +1.4 KB preamble | ~30,740 tok | ~76,850 tok | pending counted run |
| `/office-hours` | core | 1.2 KB (~308 tok) | 11.2 KB (~2,748 tok); +1.4 KB preamble | ~27,480 tok | ~68,700 tok | pending counted run |
| `/qa` | core | 432 B (~108 tok) | 11.2 KB (~2,747 tok); +1.4 KB preamble | ~27,470 tok | ~68,675 tok | pending counted run |
| `/plan-eng-review` | core | 527 B (~132 tok) | 11.2 KB (~2,746 tok); +1.4 KB preamble | ~27,460 tok | ~68,650 tok | pending counted run ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364); [note 2](#measured-eval-notes)) |
| `/review` | core | 1.0 KB (~259 tok) | 11.2 KB (~2,741 tok); +1.4 KB preamble | ~27,410 tok | ~68,525 tok | +22.6pp [+11.0, +33.7] blocking recall (26.2% vs 3.6%, 84 chances across 42 known bugs), 8.9x session cost ([gstack-evals#211](https://github.com/garrytan/gstack-evals/pull/211); [note 3](#measured-eval-notes)) |
| `/plan-ceo-review` | core | 1.3 KB (~341 tok) | 11.1 KB (~2,716 tok); +1.4 KB preamble | ~27,160 tok | ~67,900 tok | +0.0pp [-7.3, +7.2] (34.3% vs 34.3%); GPT-6.1 Sol +0.0pp [-6.0, +6.0] ([gstack-evals#402](https://github.com/garrytan/gstack-evals/pull/402); [note 4](#measured-eval-notes)) |
| `/runaway-stopper` | opt-in | 423 B (~106 tok) | 11.0 KB (~2,666 tok) | ~26,660 tok | ~66,650 tok | pending counted run |
| `/diagram` | opt-in | 546 B (~137 tok) | 10.9 KB (~2,643 tok) | ~26,430 tok | ~66,075 tok | pending counted run |
| `/benchmark-models` | opt-in | 427 B (~107 tok) | 10.6 KB (~2,576 tok) | ~25,760 tok | ~64,400 tok | pending counted run |
| `/landing-report` | opt-in | 396 B (~99 tok) | 10.3 KB (~2,528 tok); +1.4 KB preamble | ~25,280 tok | ~63,200 tok | pending counted run |
| `/setup-browser-cookies` | opt-in | 429 B (~108 tok) | 8.0 KB (~1,934 tok) | ~19,340 tok | ~48,350 tok | pending counted run |
| `/ios-design-review` | opt-in | 425 B (~107 tok) | 7.8 KB (~1,918 tok); +1.4 KB preamble | ~19,180 tok | ~47,950 tok | pending counted run |
| `/ios-sync` | opt-in | 482 B (~121 tok) | 7.3 KB (~1,791 tok); +1.4 KB preamble | ~17,910 tok | ~44,775 tok | pending counted run |
| `/ios-clean` | opt-in | 457 B (~115 tok) | 7.1 KB (~1,763 tok); +1.4 KB preamble | ~17,630 tok | ~44,075 tok | pending counted run |
| `/build-check` | opt-in | 472 B (~118 tok) | 7.0 KB (~1,713 tok) | ~17,130 tok | ~42,825 tok | pending counted run |
| `/learn` | opt-in | 384 B (~96 tok) | 6.9 KB (~1,711 tok); +1.4 KB preamble | ~17,110 tok | ~42,775 tok | pending counted run |
| `/write-skill` | opt-in | 501 B (~126 tok) | 6.9 KB (~1,704 tok); +1.4 KB preamble | ~17,040 tok | ~42,600 tok | pending counted run |
| `/ios-fix` | opt-in | 384 B (~96 tok) | 6.6 KB (~1,637 tok); +1.4 KB preamble | ~16,370 tok | ~40,925 tok | pending counted run |
| `/careful` | core | 743 B (~186 tok) | 5.1 KB (~1,249 tok) | ~12,490 tok | ~31,225 tok | pending counted run |
| `/freeze` | core | 991 B (~248 tok) | 4.3 KB (~1,057 tok) | ~10,570 tok | ~26,425 tok | pending counted run |
| `/guard` | opt-in | 1.4 KB (~361 tok) | 3.8 KB (~930 tok) | ~9,300 tok | ~23,250 tok | pending counted run |
| `/unfreeze` | core | 312 B (~78 tok) | 1.6 KB (~384 tok) | ~3,840 tok | ~9,600 tok | pending counted run |

## Measured eval notes

1. **`/autoplan`** ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364)): pending counted run — plain Opus hit 100% ceiling on gstack-evals#364 (FIX-METHOD).
2. **`/plan-eng-review`** ([gstack-evals#364](https://github.com/garrytan/gstack-evals/pull/364)): pending counted run — plain Opus hit 100% ceiling on gstack-evals#364 (FIX-METHOD).
3. **`/review`** ([gstack-evals#211](https://github.com/garrytan/gstack-evals/pull/211), baseline `claude-opus-5-5`, full procedure, R2 home-field (stacks-r1; 42 known bugs, 2 passes)): +22.6pp [+11.0, +33.7] blocking recall (26.2% vs 3.6%, 84 chances across 42 known bugs), 8.9x session cost. Caveats: 41/42 bugs are home-field (stacks-r1 development suite, so no release claim and +22.6pp may run high); 42/66 sessions ran readers only after the contract Stop hook blocked them; new/false-blocker rows withdrawn in gstack-evals#458; judge checked against Gemini 4 Neon, not people.
4. **`/plan-ceo-review`** ([gstack-evals#402](https://github.com/garrytan/gstack-evals/pull/402), baseline `claude-opus-5-5`, CEO plan review counted head-to-head): +0.0pp [-7.3, +7.2] (34.3% vs 34.3%). Secondary model arm: GPT-6.1 Sol +0.0pp [-6.0, +6.0]. Caveats: Checked against model labels only (not human labels).

### Pack-level and historical context (not attributed to individual active skills)

- **Skill-pack head-to-head (pack-level only)** ([gstack-evals#352](https://github.com/garrytan/gstack-evals/pull/352)): 58/100 vs 61/99 fixes, with 0/150 bug/security skill invocations — pack-level result only; not attributed to any individual active skill.
- **Removed /cso** ([gstack-evals#462](https://github.com/garrytan/gstack-evals/pull/462)): Claude Opus 5.5 -7.8pp [-19.6, +2.0] against a plain security audit prompt; skill removed in gstack#4833 (see [cut-skills.md](cut-skills.md)).
- **Removed test-first B2** ([gstack-evals#426](https://github.com/garrytan/gstack-evals/pull/426)): -1.5pp [-3.8, +0.9] pass-rate delta; removed in gstack#4707. Earlier retired/renamed names (/investigate removed; /verify renamed to /build-check) are excluded from the active-skill rows above.

## Methodology

- **Passive frontmatter:** exact UTF-8 byte length of each skill's YAML `--- ... ---` frontmatter block loaded into the host skill scanner at session start. Excludes each host's own per-skill XML/JSON wrapper, which varies by client.
- **Invoked body:** exact UTF-8 bytes of `SKILL.md` plus any forced `sections/preamble.md` (when `SKILL.md` invokes `gstack-skill-load preamble` or instructs reading `sections/preamble.md`) plus any eager `references/*.md` marked `for every invocation`. Measures the entry-file payload only: subsequent `sections/*.md` and `references/*.md` files loaded during execution — whether conditional (such as mode/surface branches in `/office-hours` and `/qa`) or required once a workflow begins (such as `plan-ceo-review/sections/review-sections.md`, `plan-eng-review/sections/review-sections.md`, and `review/sections/full-workflow.md`) — are excluded from this column and its multi-turn projections.
- **Token estimation & error band:** offline estimates divide exact bytes by calibrated per-content-class divisors (`frontmatter` /3.99, `skillmd` /4.21, `reference` /4.15, `artifact` /3.67, `legacy` /3.47, fallback /3.9; binary units `1 KB = 1,024 B`). Across the 219-file calibration corpus, offline estimates have 7.4% mean per-file error, <0.5% systematic bias, and up to ±40% worst-case single-file error (dense path/table files). Token sub-components sum before rounding, so displayed sub-columns may differ from their total by ±1 tok under offline estimates. Passing `--exact` replaces estimates with live Anthropic `count_tokens` counts and drops the `~` prefix.
- **Cumulative multi-turn re-read cost:** `10-turn re-read = invoked_tokens × 10` and `25-turn re-read = invoked_tokens × 25` (computed from each row's rounded entry-file invoked token count). Once a skill loads into conversation context, every later turn re-sends that entry body as cached input tokens until compaction or session end — so a ~15,000-token invoked skill becomes ~150,000 cached input tokens across 10 follow-up turns and ~375,000 across 25 turns. These projections cover the entry-file invoked body only, not full-conversation cost after workflow sections load; real session spend also includes any `sections/*.md` and `references/*.md` read during execution (conditional or required once a workflow begins) and varies with cache hit rates and compaction timing.
- **Pack classification:** reads `packs/skill-packs.json` when present; otherwise falls back to the Core-10 list (`/office-hours`, `/autoplan`, `/plan-ceo-review`, `/plan-eng-review`, `/review`, `/qa`, `/gstack-ship` (`ship`), `/careful`, `/freeze`, `/unfreeze`). All other shipped top-level skills are labeled `opt-in`. Directory symlink aliases pointing to another shipped skill are deduplicated to their canonical folder.
- **Measured delta vs plain Opus:** sourced exclusively from [docs/context-bill-measured.json](context-bill-measured.json), which records only counted public head-to-head runs against plain Claude Opus with public links and full suite caveats (exploratory quick-looks and uncounted runs are excluded). Every unmeasured active skill defaults to `pending counted run`. Safety guardrails (`/careful`, `/freeze`, `/unfreeze`, `/guard`) are kept as safety guards per [inventory.md](inventory.md) and have no counted head-to-head Opus delta.

### Regenerating and checking

```bash
bun bin/gstack-context-bill --markdown                     # print table to stdout
bun bin/gstack-context-bill --write docs/context-bill.md   # regenerate docs/context-bill.md
bun bin/gstack-context-bill --check docs/context-bill.md   # exit 1 if docs/context-bill.md drifted
bun bin/gstack-context-bill --exact --markdown             # opt-in live Anthropic count_tokens
```
