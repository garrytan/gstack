# One Month of Multi-Agent Engineering Traces: What Worked, What Broke, and Why Simplicity Wins

**Audit window:** November 7 – December 8, 2026 (four full rolling weeks of production engineering across 14 active repositories — including public `garrytan/gstack`, `garrytan/gbrain`, `garrytan/gskills`, `garrytan/gstack-evals`, `garrytan/gbrain-evals`, and `garrytan/g-harness-evals`, plus several private production web, mobile, and assistant deployments).
**Published:** December 8, 2026

---

## Takeaways

- **We learned that plain prose, smaller scopes, and deleting losing machinery outperformed added agent ceremony across 4,552 merged pull requests.** Slimming `/review` under 2,000 tokens and calibrating its blocking bar (`garrytan/gstack#4994`, `#5069`, `#5088`) beat two-pass plain prompting by **+33.33 percentage points** on sealed pull requests (`$2.95` vs `$1.17/PR` against plain passes) while cutting paired API cost by **19.5%** and cost per matched blocker by **70.7%** compared with the prior `/review` redesign (`garrytan/gstack-evals#535`). Meanwhile, removing skills that lost to plain prompts (`/investigate`, `/cso`, and a bug-fix discipline hook), cutting self-plumbing merges from **38.4%** in Week 2 down to **24.2%** across full Week 3 (`37/153`) and **8.1%** (`7/86`) in the post-cap December 1–5 slice, folding shipping orchestration out of dedicated subagents (**-99.9%** subagent conductor spend), and replacing multi-phase plan chains on new apps with a one-page Day-1 vertical slice coincided with median open-to-merge dropping to **1.58 hours** (p90 down **61%** from Week 0 to Week 3) while hand-verified reverts remained at **0.11%** (`5` of `4,552`). **You should default to clear prose, one narrow vertical slice, and fewer moving parts until a controlled measurement proves extra structure earns its keep.**
- **We learned that cheap pre-build falsification and `$0` planted-bug self-tests prevent the largest agent research waste.** Cheap mechanical smoke checks (`<$25` each) stopped **13 of 20** proposed skill and benchmark tracks (`65.0%`) before full runs launched — including four consecutive pre-build kills on December 6–7 for **`$13.87` combined** instead of four full evaluation waves — while the latest 30 finished evaluations (`Nov 24–Dec 7`, alongside the rollout of keyless planted-bug `selftest` checks in `garrytan/g-harness-evals#41` and `garrytan/gbrain-evals#766` and preflight gates) saw observed cost per settled benchmark decision drop by roughly **half** compared with the earlier 32-eval cohort (`-43.7%` own-verdict, `-53.3%` after-action). **You should run a cheap ceiling check against a plain frontier prompt and a keyless planted-fault test on your grader before writing a long spec or booting a benchmark fleet.**
- **We learned that strict precision belongs in small deterministic code checks, not in bloated system prompts or sprawling multi-round review loops.** Our worst failures over the month came from letting complexity substitute for clear thinking: 27-choice plan approvals that buried the Day-1 user job, multi-subsystem mega-PRs that burned over 100 review subagents before being closed, overbuilt guard layers that broke routine work until rolled back, long-lived coding sessions re-reading hundreds of millions of historical tokens (`270:1` to `745:1` input-to-output ratios), and always-loaded instruction files growing past 25 KB until rules collided. **You should keep product intent, plans, and rules in short plain English, and enforce non-negotiable invariants (auth, permissions, billing math, data integrity, and benchmark graders) in targeted deterministic code.**

---

## 1. Scope & Measurement Method

Between November 7 and December 5, 2026 (four Saturday-to-Saturday 06:00 UTC weeks, plus December 5–8 operational traces), an internal multi-agent engineering workflow operated across 14 active repositories (both public and private). Rather than relying on impressions, we audited the full four-week operational scorecard, 53 finished post-November-19 controlled evaluations, manual PR-by-PR plumbing classifications, hand-read revert audits, and verbatim operator-to-agent traces.

In keeping with `ETHOS.md` Principle 8 (*Explain the Number*), every number below names what was counted, the sample size, the mechanism behind the movement, and the limits of the measurement:

| Rolling Week (Sat 06:00 UTC) | Active Repos | Merged PRs | Open-to-Merge Median / p90 | Shipping Subagent vs In-Thread Runs | Hand-Verified Real Reverts |
|---|---:|---:|---:|---:|---:|
| **Week 0** (`Nov 7–14`) | 11 | 1,364 | `2.4h / 25.9h` | `954` subagent / `190` in-thread | **0** (`0.00%`; 1 planted rollback drill excluded) |
| **Week 1** (`Nov 14–21`) | 10 | 952 | `1.5h / 15.1h` | `747` subagent / `129` in-thread | **2** (`0.21%`) |
| **Week 2** (`Nov 21–28`) | 11 | 1,160 | `1.8h / 18.5h` | `314` subagent / `479` in-thread | **2** (`0.17%`; incl. `garrytan/gbrain#9974`) |
| **Week 3** (`Nov 28–Dec 5`) | 14 | 1,076 | **`1.58h / 10.1h`** | **`5` subagent / `979` in-thread** | **1** (`0.09%`; 1 re-land + 1 planted drill excluded) |
| **4-Week Total** | **14** | **4,552** | p90 **-61%** (`W0 -> W3`) | Subagent shipping **-99.5%** | **5 real reverts (`0.11%`)** |

**What these counts cannot prove on their own:** Low revert rates on an automated merge lane reflect both review quality and the fact that many PRs are small, well-scoped incremental fixes or eval artifacts. To separate real capability gains from workflow noise, we pair operational metrics with paired, sealed, public evaluations in `garrytan/gstack-evals`, `garrytan/gbrain-evals`, and `garrytan/g-harness-evals`.

---

## 2. What Worked: Seven Verified Patterns for Agent Builders

### 2.1 Slimming and Calibrating `/review` Beat Both Bloated Checklists and Plain Prompting

Early in the month, code review suffered from two opposite failure modes: verbose review procedures added noise and token cost, while plain prompting missed subtle blocking bugs or drowned authors in uncalibrated warnings. Rather than cutting `/review` after early mixed signals, we slimmed `review/SKILL.md` under 2,000 tokens (`garrytan/gstack#4994`, `02c2f7ac`), calibrated severity criteria and precision gates (`garrytan/gstack#5069`, `1f3a245b`), and loosened brittle JSONL field parsing (`garrytan/gstack#5088`, `679b8829`).

- **Controlled proof (`garrytan/gstack-evals#535`, `fe84a7ba`, Dec 5, 30 fresh sealed `garrytan/gstack` PRs, Claude Opus 5.5):** Calibrated `/review` beat two-pass plain Opus (`none-2x`) on primary `Recall@minP>=0.5` by **+33.33 percentage points** (`33.33%` [`10/30`] vs `0.00%` [`0/30`], 95% CI `[+16.67, +50.00]`, `p = 0.00199`) and F1 by **+31.33 points** (`p = 0.00097`). Compared to the earlier redesign, it cut paired API cost per PR by **19.5%** (`$2.92` vs `$3.63/PR`, `p = 0.00178`) and cut cost per grader-matched blocker by **70.7%** (`$7.70` vs `$26.30`).
- **Cross-repo replication (`garrytan/g-harness-evals#23`, `5abe47f8`, Dec 5, 141 real test-proven bug PRs):** Explicit `/review` beat plain prompting on Claude Opus 5.5 by **+13.5 points** (`35.5%` vs `22.0%`, 95% CI `[+8.6, +18.5]`, `p = 0.00030`) and even beat 4x pooled plain passes by **+6.4 points** (`[+2.2, +10.7]`), while lifting `particle-1` by **+11.3 points** (`[+5.3, +17.9]`, `p = 0.0020`). Caveat: the same run's planned false-alarm check was inconclusive because 25 of 48 merged open-source control PRs turned out to hold real test-proven bugs; Codex/GPT-6.2 Sol showed no statistically significant lift (`+3.5 [-1.4, +8.7]`), and passive installed-but-unprompted `/review` stayed flat (`+3.5` Claude Code, `+0.7` Codex).
- **Mechanism and tradeoff:** Cutting verbosity under 2,000 tokens and calibrating the blocking floor (*would fail a test, break production, or lose data or secrets*) lifted precision-gated recall (`Recall@minP>=0.5`) and cut cost per matched blocker (`-70.7%`), though with a real precision tradeoff against the prior `#5002` redesign: grader-matched micro precision moved from `40.0%` (`6/10` unmatched, `0.20/PR`) to `36.7%` (`19/30` unmatched, `0.63/PR`; all `30/30` pointed to real files/lines, and deterministic `+/-25L` grading did not semantically verify whether unmatched findings were false positives; full breakdown in `docs/context-bill.md`).

### 2.2 Deleting Skills That Lose to Plain Prompts Under *Earn Its Place*

Frontier models improve every quarter, which means rigid procedural prompts that helped older models can actively drag down newer ones. Under `ETHOS.md` Principle 9 (*Earn Its Place*), we tested core skills against plain frontier prompts and deleted the losers publicly (`docs/cut-skills.md`):

- **`/investigate` (deleted Nov 7; `garrytan/gstack-evals#259`, `c90ab277`):** On 18 real bugs where plain Claude Opus 5.5 passes roughly half the time (20 trials each), `/investigate` scored `50.0%` vs `47.2%` plain (`+2.8 [-5.8, +11.4]`, minimum detectable difference `10` points) while costing **43% more** per passing fix (`$1.24` vs `$0.86`).
- **`/cso` security audit (deleted Nov 25 in `garrytan/gstack#4833`, `2fae1d78`; `garrytan/gstack-evals#462`, `a01c2507`):** Across three successive attempts on 52 real published security advisories, a plain *"audit this repo for security problems"* prompt named more real flaws than `/cso`'s OWASP/STRIDE procedure. On the final long-list run, Claude Opus 5.5 named `8/51` with `/cso` vs `12/51` plain (`-7.8 [-19.6, +2.0]`) and `particle-1` named `7/52` vs `13/52` plain (`-11.5 [-21.6, -3.6]`, Holm `p = 0.027`).
- **Bug-fix discipline hook `core10-h124` (dropped Dec 3; `garrytan/gstack-evals#519`, `072f8f40`):** Across 120 held-out multi-language and Python bugs (85 repos, Opus 5.5), a default-on discipline hook shrunk non-test diff size by 23% and pushed test additions to `98.3%`, yet trailed bare `core10-main` (`64.2%` vs `68.3%`, **`-4.17 [-8.94, +0.79]`**) and plain `none` (`69.2%`, **`-5.00`**). Bare Core-10 (`garrytan/gstack#4995`, `b304bc8c`) matched plain `none` (`-0.83` points) with zero clean-fix penalty.
- **Typed test-first steps (cut Nov 22; `garrytan/gstack-evals#426`, `74c8f4f9`):** Across 183 SWE-rebench bug fixes on three models, following test-first steps (`80%` adherence vs `3%`) yielded **`-1.5 [-3.8, +0.9]`** bugs fixed.

**Builder takeaway:** Treat every skill and hook as guilty until proven innocent against a plain frontier prompt, and delete losers rather than leaving them installed as cognitive clutter.

### 2.3 Plain-Text Notes, Plain SQL, and Compact Indexes Repeatedly Beat Heavy Frameworks

Four independent controlled evaluations in early December reinforced the same lesson: clear plain text and simple storage beat elaborate frameworks whenever frontier models can read them directly.

- **7-day project return (`garrytan/g-harness-evals#13`, `ab4aed90`, Dec 3):** Simply instructing agents to keep plain notes (`CLAUDE.md`/`AGENTS.md` + `notes/`) lifted 7-day return accuracy by **+43.5 points** in Codex (`41.2% -> 84.7%`, `[+33.3, +53.7]`) and **+41.2 points** in Claude Code (`37.5% -> 78.7%`, `[+28.2, +53.2]`). Adding a dedicated context-save skill tied plain notes (`+0.9`) at **2.27x** the cost, and `gbrain` session import tied plain notes in Claude Code (`+0.9`) while trailing by `-26.9` points in Codex.
- **Short Owner Card (`garrytan/g-harness-evals#38`, `b8295c17`, Dec 6, 48 sealed tasks):** A 10-line plain-text owner identity card lifted owner recall by **+9.9 points** (`[+6.0, +13.7]`) across Opus setups and **+27.3 points** in Claude Code (`49.6% -> 77.0%`).
- **Plain SQL vs Auto-Ontology (`garrytan/gbrain-evals#704`, `e6021f9c`, Dec 1, 686 paired questions):** A plain schema-aware SQL agent beat an automated ontology generator by **+5.4 points** on Opus 5.5 (`78.9%` vs `73.5%`, Auto-Ontology `-5.4 [-8.0, -2.9]` Holm; `-4.8` on GPT-6.2 Sol). `gbrain` matched plain SQL and beat the ontology layer (`+6.7 [+3.8, +9.6]`).
- **Searchable raw logs + compact index (`garrytan/gbrain-evals#737`, `e76d6801`, Dec 5):** Keeping searchable raw logs recovered **+63.0 points** on unanticipated details compared to lossy summaries, while adding a minimal write-time entity/claim index lifted renamed-entity recall by **+12.0 points** (`[+7.0, +17.0]`, Holm `p < 0.001`).

**Where dedicated memory infrastructure *did* earn its place (and where it still loses):** Dedicated retrieval earned its place where plain files genuinely fail — multi-user permission isolation (`0/120` output leaks and `0/120` context exposures at `100.0%` solve in `garrytan/gbrain-evals#745`, `6542a831`, vs prompt-only `particle-1` leaking `4–5/30`), LongMemEval-S retrieval (`+4.2` to `+4.6` points across all four tested frontier readers in `garrytan/gbrain-evals#744`, `2d9a1c94`), and interactive BEAM-10M parity (`+1.35 [-3.27, +5.98]` vs file agent in `garrytan/gbrain-evals#735`, `df109790`). Conversely, when the entire conversation fits comfortably in context (`LoCoMo10`, 200 questions in `garrytan/gbrain-evals#745`), pasting the whole conversation still beat single-shot `gbrain` by `15.0` to `18.0` points across all four readers (pooled `70.9%` vs `86.8%`, `-15.9`).

### 2.4 Cheap `<$25` Stage-0 Smokes Killed 65% of Doomed Ideas Before Full Runs

Before November 30, teams frequently wrote multi-page preregistrations and launched multi-thousand-dollar evaluation waves only to discover that plain frontier models already solved the benchmark or that the skill never activated. Adding a mandatory `<$25` Stage-0 mechanical smoke check (`garrytan/gstack#4959`, `faee8bd0`, requiring `>=50%` unforced activation and `<75%` baseline ceiling before full preregistration) transformed research throughput:

- Across December 2–7, **13 of 20 tested tracks (`65.0%`)** stopped, failed precision gates, or hit baseline ceiling saturation at `<$25` (`$66.58` combined across all killed/held tracks), while **7 of 20 (`35.0%`)** cleared headroom and moved forward.
- On December 6–7 alone, four explicit pre-build kills cost **`$13.87` combined** (avoiding four full evaluation waves):
  1. Mobile static SwiftUI design lint (`$5.69` list / `$0` API): blind cross-family labeling across 30 open-source SwiftUI screens failed 2 of 3 pre-registered gates (`83.93% < 90%` pooled precision; `4` unanimous false alarms on a reference HIG screen) -> kept design linting web-only.
  2. Reference-anchored `/skillify` distillation (`$1.49` API): plain Opus 5.5 with a compact static checklist passed `4/4` recurring workflows and `2/2` negative controls (`170/170` hidden contract checks) -> stopped at ceiling.
  3. Prompt-cache volatile-prefix CLI census (`$4.10` list / `$0` API): offline scan of 60 OSS repositories (139 files) proved the target pattern too rare to justify a product CLI -> killed before writing code.
  4. Useless-test screening skill (`$2.59` API): even after stripping accidental cue comments and filenames from freshly seeded fixtures and re-running, a plain one-paragraph prompt saturated the ceiling on both Opus 5.5 (`8/8`) and Gemini 4 Neon (`7/8` strict / `8/8` code+mutant) -> killed the planned new skill.

### 2.5 Eval Cost-Per-Decision Halved Between Cohorts Alongside Keyless Planted-Bug `selftest` & Preflight

Comparing our November 19 cost-per-decision cohort (`N = 32` evals) against the latest 30 finished evaluations (`Nov 24–Dec 7`, identical settled-verdict rule; observational cohort comparison across different task mixes rather than a matched workload):

- **Observed cost per settled ship/kill decision** dropped from **`$1,922` own-verdict / `$2,218` after-action** down to **`$1,082` own (`-43.7%`) / `$1,035` after-action (`-53.3%`)**.
- Adding keyless planted-bug `selftest` scripts (`garrytan/g-harness-evals#41`, `f3996c3f`) caught grader and runner bugs at `$0` before booting cloud sandboxes — for example, `garrytan/gbrain-evals#766` (`21e08fb2`) verified `7/7` planted faults caught prior to running 270 live fixed-card synthesis trials (where Gemini 4 Neon achieved `97.8%` strict 3-gate `pass@1` and `97.8%` `pass^3` with `100.0%` factual grounding vs Opus 5.5's `31.9%` strict `pass@1` / `20.0%` `pass^3`).

### 2.6 Folding Shipping Orchestration In-Thread & Scaling Review Depth to Risk

In Week 0, running the `/ship` workflow inside a dedicated conductor subagent accounted for **954 subagent runs** where **69%** of subagent spend went to conductor re-reading and keep-alive turns rather than actual code review. Two structural simplifications removed the waste:

1. **Run `/ship` in the PR's own thread (`garrytan/gstack#4582`, `1a95eae3`):** Dedicated `/ship` subagent invocations fell from `954` in Week 0 to **`5`** in Week 3 (vs `979` in-thread runs), cutting conductor subagent invocations by **99.5%** and conductor subagent spend by **99.9%**.
2. **Scale review depth and CI to risk (`garrytan/gstack#3820`, `#4544`):** Docs-only PRs skip test suites (while agent-loaded Markdown such as `SKILL.md` and `AGENTS.md` stays classified as code and keeps full CI); non-code preregistrations, tests, and write-ups take 1 reviewer and 1 round instead of a multi-voice panel; and PRs cap strictly at 2 review rounds. Open-to-merge p90 dropped **61%** (`25.9h -> 10.1h`) while hand-verified real reverts stayed near zero (`0/1,364` [`0.00%`] in Week 0 vs `1/1,076` [`0.09%`] in Week 3; `5/4,552` [`0.11%`] across all four weeks).

### 2.7 Reactive Mid-Flight Model Escalation Beat Blanket Premium Provisioning

Running a fast, lower-cost coding default (Gemini 4 Neon) and escalating *deterministically on observed failure* (2 failed fixes, 2 review bounces, or prolonged token spin without a green repro) to a bounded frontier-plus pair (Claude Fable 5.2 + GPT-6.2 Astra carrying the failure history; opt-in via `gstack-config set auto_escalate on`, `garrytan/gstack#5028`, `3d435525`) proved far more efficient than speculative up-front escalation:

- **Mid-flight failure escalation (`N = 20` labeled issues):** **95.0% overall solve rate** (`19/20` resolved; **100.0%** of closed issues solved) at a modest `+$49.93` all-in delta over a normal non-escalated PR (`n = 554`).
- **Up-front hard-task escalation (`N = 27`):** Solved `95.2%` of closed issues (`20/21`), but carried 6 still-open high-spend threads pushing all-in cost per solve to more than **2.2x** the reactive mid-flight tier.
- **Model-routing telemetry:** After a 3-day prompt-cache drop on Gemini 4 Neon (`79.0%–81.6%` cache-read on Dec 1–3), cache reads stabilized at **`96.7%`** on Dec 5–7 (`n = 376` threads), cutting per-turn cost by **56.5%** (`$0.082/turn` vs `$0.190/turn` in W3, and `23.5%` lower per turn than Week 3 Opus 5.5). Similarly, context folding (`garrytan/g-harness-evals#22`, `298f356d`) held task pass rate (`+0.7 [-3.0, +4.5]`) while cutting spend to **`0.73x [0.66, 0.80]`** (and compaction lifted GPT-6.2 Sol by `+7.9 [+0.7, +15.8]` at `0.48x` cost/solve).

---

## 3. What Broke: Seven Recurring Failure Modes in Real Agent Traces

Every failure mode below came directly from real production and evaluation traces during the 30-day window (with private deployments anonymized).

### 3.1 Self-Plumbing Creep — and a Measurement Script That Lied

Across Weeks 0–2 and early Week 3 (Nov 28–30), **`garrytan/gstack` spent 38.4% to 44.8% of its merged PRs modifying its own shipping, receipt, release-gate, and hook plumbing** (`46/116`, `64/147`, `71/185`, `30/67`). Once made visible on the weekly scorecard and bounded by a `<=20%` weekly self-plumbing cap, December 1–5 plumbing fell sharply to **`8.1%` (`7/86`)** while user-facing PRs crossed **50.3%** (`77/153` in Week 3).

**The subtle trap:** When an automated path-glob counter (`--plumbing-paths`) was shipped to track self-plumbing, its strict `all()` rule required *every* changed file in a PR to match a plumbing glob. Because nearly every real plumbing PR also edits a changelog fragment or doc file, the automated counter reported **`0.7%`** (`1/153`) and **`0.0%`** (`0/67`) while manual inspection proved real plumbing was `24.2%`. **Lesson:** Never trust an automated governance metric until you test it against hand-labeled ground truth.

### 3.2 Multi-Phase Planning Ceremony Shipping a Broken First Version

On a private mobile app built through a full multi-phase planning review chain, the approval page presented **27 lettered choices** — nearly all about safety edge cases, notification senders, isolation details, and button labels — while burying the core product limitation (*1-on-1 meetings only*) in a single closing sentence outside the list. The owner replied with a one-word approval, installed the first build, and immediately rejected it as useless.

A follow-up audit of six first-version handover complaints (seven recorded touchpoints across six cases, including one macOS sync fault unrelated to our code) found that in **at least 4 of the 6 cases**, the missing core behavior or defect was already known in writing before handover — often sitting in the handover's own *"won't do yet"* fine print. Separately, a record audit of 22 lean `/autoplan` runs found mean lens coverage of only **`0.358`** (vs `0.80` target), `0/22` with an outside-model voice, and 3 violations where an agent cleared a user-challenge item using its own words rather than the owner's. Meanwhile, an evaluation on 15 small web-app briefs (`garrytan/gstack-evals#383`, `3da0866d`, descriptive — browser checker failed blind validation) found plain Opus plans already covered **92%** of Day-1 user tasks.

**Contrast with the fix (`garrytan/gstack#4935`, `edd56e5e`):** Replacing the multi-phase planning chain on new apps with a **1-page Day-1 vertical slice** (first five Day-1 tasks, any dropped prompt requirement surfaced explicitly as a choice, and a cross-family first-use test on the exact delivered build/install path) allowed a private multiplayer party web app to go from brief to playable in **38 minutes**, absorb blunt table feedback same night, iterate live in 30 minutes, and win genuine repeat weekly pull.

### 3.3 Overbuilt Security & Privacy Theater Forced Repeated Rollbacks

Without a strict concrete-harm bar, review and security prompts systematically reward adding more restrictions — because recommending *"add another sandbox / privacy hold / confirmation tap"* looks prudent locally even when it breaks working automation. Over the month, our operator had to step in four separate times to roll back over-careful guards:

1. Reversing a newly invented confirmation-tap rule that created *"approval theater"* on already-authorized owner actions.
2. Cutting back aggressive privacy-scanner false positives that held PRs over commit SHAs, version strings, and timestamps.
3. Stripping down an overbuilt runtime guard layer on a personal assistant deployment back to **P0 obvious mistakes and real breaches plus audit logging** after remote sandboxes threatened to break scheduled jobs.
4. Codifying an anti-security-theater rule (`garrytan/gstack#4988`, `727223c4`): never invent restrictions or default to narrower options without naming a concrete harm (public exposure, irreversible change, spend, credential/account risk) and stating what the restriction costs in coverage.

### 3.4 Bundled Mega-PRs and Unbounded Multi-Lens Review Churn

On a private production web app, a single thread running on a frontier-plus model tried to bundle four coupled subsystems (standing bot chat, live read authorization, priority ranking, and an immutable file drive) into one pull request. After mid-flight architectural surgery to rip out one subsystem, repeated base-branch merges, **12 review/QA rounds**, **108 subagents**, **4,584 total turns**, and **777.9 million total tokens**, four of five fresh review lenses still requested changes — and the entire PR was closed and its issue canceled.

**Lesson:** Multi-lens review cannot rescue an over-scoped PR. Decomposing work into small, independent PRs *before* writing code prevents compounding merge conflicts and review churn.

### 3.5 Un-Gated Eval Runs Failing on Harness, Lease, and Decoy Bugs

Even after cost-per-decision dropped by half, almost all remaining evaluation waste concentrated in three large harness runs that launched without keyless planted-bug `selftest` coverage:

- `garrytan/g-harness-evals#21` (`8723d781`): stopped mid-run (`FIX-METHOD`) after proxy budget over-reservation and runner bugs cut off **104 of 150** simulated week-runs.
- `garrytan/g-harness-evals#23` (`5abe47f8`): forced an `INCONCLUSIVE` planned verdict because **25 of 48** merged open-source "clean control" PRs actually held real test-proven bugs, leaving fewer than the required 40 clean decoys.
- `garrytan/g-harness-evals#22` (`298f356d`): strict preregistration halted on **16 of 1,440** shard cap-stops (requiring worst-case bounds and a disclosed 16-trial top-up to confirm the ship decision).

### 3.6 Unrotated Long-Context Sessions & Blanket Premium-Model Routing

Two classic token-burn traps showed up repeatedly in traces:

- **Context re-read drag:** Long-lived coding trunks that never rotated into fresh sessions after merging a PR accumulated **500M to 3.57B input tokens**, pushing input-to-output ratios to **`274:1`–`367:1`** (and up to **`745.6:1`** on a fresh un-rotated session). Waking a stale long-context session after its 5-minute prompt-cache TTL expired cost roughly **19x** a warm turn. Writing a 1-page handoff at each PR merge boundary and rotating cleanly avoids quadratic context re-reading.
- **Over-applying a domain model preference:** When the operator asked to use Claude Fable 5.2 strictly for UX, UI, and design work (where visual taste justifies its premium), one mobile-app crew misapplied it across six pure backend/infrastructure threads (OAuth, push notifications, stream proxy, DNS VPN, computer-vision tracking, and an unsplit 7-feature mega-thread), driving **68.6%** of that crew's spend onto Fable until an automated spend-split audit moved backend threads back to the standard coding model. Earlier controlled testing confirmed Fable costs **2.42x** Opus per solved GitHub issue (`+7.9 [+1.9, +14.0]` points, `$25.81` per extra solve; correction merged Nov 23) — worth it for bounded hard slices and UI craft, wasteful for routine backend plumbing.

### 3.7 Bloated Rulebooks, Mechanical Rule Collisions & Secondary-Summary Drift

- **Prompt-size tax and literal misapplication:** By December 6, an always-loaded org rules file had grown to **25,891 characters (~6,500 tokens)** injected into *every* thread and subagent turn — loading ~8,000 characters of eval, blog, and ops rules into unrelated bugfixes. In one incident, an agent literally misapplied a *"never let a model family judge its own benchmark rows"* rule (meant for publishable model-vs-model benchmarks) to an internal plan review, silently swapping Gemini 4 Carbon out for DeepSeek v4 Pro until caught. Controlled harness testing also confirmed Codex truncates `AGENTS.md` at 32 KB, dropping rule compliance by **-50.6 percentage points** (`[-57.6, -43.4]`).
- **Secondary-summary drift:** Independent claim checks repeatedly caught errors introduced by quoting summaries instead of primary artifacts: shipping placeholder image brackets without opening the rendered screenshot; claiming `"14x false alarms"` when unrounded raw counts were `15x` (`1.00` vs `0.067`); pairing two spend snapshots taken 6 hours apart as if they were one moment; and reporting a passing 20/20 test run on Build 4 five minutes before the owner opened broken Build 3.

---

## 4. Eight Operational Principles: Where Simplicity Wins and Where Precision Is Non-Negotiable

Synthesizing all 20 audited episodes clarifies an apparent tension in AI-assisted engineering: **how to champion clarity, simplicity, and fewer moving parts without degrading correctness.** The traces show the boundary is sharp and practical:

### A. Where Prose-First Thinking & Fewer Moving Parts Win

1. **Test the plain-prose baseline first.** Before building a new skill, hook, or ontology layer, check what a clear one-paragraph prompt or plain text file (`CLAUDE.md` + `notes/`, a 10-line Owner Card, plain SQL) already achieves.
2. **Replace multi-choice planning bureaucracy with a 1-page Day-1 contract.** Lead every plan with the 3–5 tasks a real person will run on Day 1, list any dropped requirements explicitly, and verify the exact delivered build before asking a human to try it.
3. **Keep always-loaded rules short and domain-scoped.** Slim root instruction files (`<16K` chars org-wide; `<3K` tokens per repo), state the *why* and *boundary* of each rule in one sentence, and load specialist checklists only when invoked.
4. **Count every orchestration hop and context-window lifetime as a real cost.** Run shipping in-thread instead of spawning a conductor subagent; split multi-subsystem changes into small independent PRs; write a 1-page handoff and rotate long sessions at clean merge boundaries (`<250:1` input:output ratio).
5. **Falsify at `<$25` before spending `$2,000`.** Require a cheap ceiling/activation smoke check before writing a full preregistration or launching a benchmark wave, and keep self-plumbing merges under `20%` of weekly output.
6. **Anchor every guard and review block to a named concrete harm.** Block only on test failure, production breakage, data/secret loss, or unsupported published claims. Reject speculative restrictions that name no real harm.

### B. Where Strict Precision Remains Non-Negotiable — and Belongs in Code, Not Prose

7. **Auth, permissions, billing, and data integrity require exact deterministic tests.** Simplicity means *one clean architectural boundary* (not five overlapping guard layers), enforced by exact mechanical checks: `0/120` cross-user permission leaks (`garrytan/gbrain-evals#745`), `0/1,492,098` isolation probes, `100.0%` person-dedupe precision (`0/488` false merges, `garrytan/gbrain-evals#712`), and live API billing verification catching hidden overage traps before a card is attached.
8. **Evaluation methodology and published claims require primary-source exactness.** Simplify the *takeaways* into 2–3 plain bullets, but enforce zero-compromise exactness underneath: keyless planted-bug `selftest` on every grader (`garrytan/g-harness-evals#41`), immutable grader-hash locks, raw-file claim recounting before publishing any number, and reading kernel/runtime evidence directly rather than trusting surface alert labels.

**Bottom line for `ETHOS.md`:** Existing principles cover completeness (*Boil the Ocean*), anti-ceremony (*Honest Work*), transparent measurement (*Explain the Number*), and empirical survival (*Earn Its Place*). What a month of real agent traces proves we still need explicitly at the front of the decision loop is **Writing Is Thinking, Fewer Moving Parts Win**: use short, plain prose to expose the simplest true design before writing code, subtract anything that fails to beat a plain prompt, and reserve strict mechanical precision for deterministic code gates on invariants that truly cannot fail.

---

## Disclosures

- `gbrain` is Garry Tan's own project.
- Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes `particle-1`.
- Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
