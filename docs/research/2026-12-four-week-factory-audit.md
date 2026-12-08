# Audited 4-Week Software Factory Scorecard (Public Extract: Nov 7 – Dec 5, 2026)

*Prepared 2026-12-08 from the audited 4-week rolling software factory dataset (4 Saturday 06:00 UTC to Saturday 06:00 UTC weeks, 2026-11-07 06:00Z through 2026-12-05 06:00Z). Private repositories, internal contributor handles, and internal tracker codes are omitted or aggregated below.*

## Takeaways

- **Across four weeks and 10 to 14 active repositories, our org merged 4,552 pull requests with 5 genuine production reverts (0.11%) after hand-reading all 8 revert commits.** Separating who wrote the PRs matters: **3,703 PRs (81.3%)** were Capy-linked agent PRs (2,629 with a recorded gstack `/gstack-ship` run), accounting for **1 real revert (0.03%)** and a latest-week median open-to-merge time of **1.42 hours** (1.58 hours across all org PRs; p90 10.1 hours).
- **Mid-flight model escalation resolved 19 of 20 stalled issues (95.0%; 1 still open) at $94.97 all-in per solve ($86.82 across the 19 Done issues), compared with $45.04 average per non-escalated Neon PR thread since Dec 1 (different workloads).** Up-front frontier escalation on harder tasks ran $214.74 all-in per solve ($103.27 mean across the 20 Done issues; 1 canceled issue cost $491.86 and 6 of 27 remained open).
- **Four weeks of 3,703 Capy-linked PRs totaled $147,832 at list price ($30.68 median, $39.92 mean), excluding Captain coordination threads and standalone eval runs.** Reverts measure rolled-back merges on the base branch, not every bug fixed forward.

## 1. Four-Week Rolling Output & Hand-Read Reverts

| Week (UTC, Sat 06:00) | Active repos | All merged PRs | All-org med open-to-merge | All-org real reverts | Capy-linked PRs | Capy med open-to-merge | Capy-linked real reverts | Capy median / mean list cost per PR | Capy total attributed spend |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Nov 7 – Nov 14 | 11 | 1,364 | 2.36h | 0 (0.00%) | 1,122 | 2.33h | 0 (0.00%) | $36.87 / $44.51 | $49,940 |
| Nov 14 – Nov 21 | 10 | 952 | 1.52h | 2 (0.21%) | 836 | 1.42h | 1 (0.12%) | $27.23 / $39.57 | $33,078 |
| Nov 21 – Nov 28 | 11 | 1,160 | 1.83h | 2 (0.17%) | 884 | 1.55h | 0 (0.00%) | $25.70 / $31.15 | $27,535 |
| Nov 28 – Dec 5 | 14 | 1,076 | 1.58h (p90 10.1h) | 1 (0.09%) | 861 | 1.42h | 0 (0.00%) | $33.41 / $43.30 | $37,280 |
| **4-Week Total** | **10–14** | **4,552** | **1.88h** | **5 (0.11%)** | **3,703 (81.3%)** | **1.71h** | **1 (0.03%)** | **$30.68 / $39.92** | **$147,832** |

*Notes on scope and cost:*
- The remaining **849 unlinked PRs (18.7%)** were authored by humans or a separate coding agent and accounted for **4 of the 5 genuine reverts**.
- Across the **2,629 Capy-linked PRs** with a recorded `/gstack-ship` run, **1 was reverted (0.04%)**; that single reverted Capy-linked PR had 0 recorded review passes.
- Week 3's mean cost ($43.30) reflects a temporary 3-day prompt-caching regression during a default model switch (Dec 1–3) that was subsequently fixed.
- Per-PR attributed cost splits each Capy thread's lifetime list-price spend across its merged and open PRs; Captain coordination threads and standalone eval suites sit outside this denominator.

## 2. Revert Hand-Read Audit (All 8 Revert Candidates Across 4 Weeks)

Every base-branch commit matching a revert SHA, PR number, or quoted PR title was read individually:

- **5 genuine production reverts (counted):**
  - 1 Capy-linked PR (Week 1, reverted 5.76h after merge; 0 review passes recorded).
  - 4 unlinked PRs (Week 1: +53.79h; Week 2: +0.46h on `garrytan/gbrain` and +4.64h on a private repo; Week 3: +0.50h on a private repo).
- **3 non-reverts excluded from genuine production revert rate:**
  - 2 planted rollback-verification drills (Week 0: `garrytan/gbrain#9257`, +0.01h; Week 3: private repo rollback check, +0.19h).
  - 1 re-land revert-of-revert restoring the fixed Week 3 PR (+13.76h).

## 3. Model Escalation Cohort Summary (As of Dec 7, 2026)

| Escalation Cohort | Issues | Done | Canceled | Still Open | Solve Rate (All / Closed) | Mean / Median per Issue | All-In Cost / Solve | Done-Only Cost / Solve |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Mid-flight stuck recovery (`escalated:broken`) | 20 | 19 | 0 | 1 | 95.0% / 100.0% | $90.22 / $88.99 | $94.97 | $86.82 |
| Up-front hard tasks (`escalated:hard`) | 27 | 20 | 1 | 6 | 74.1% / 95.2% | $159.07 / $104.70 | $214.74 | $103.27 |
| *Reference: non-escalated standard PR threads (>= Dec 1)* | *554* | — | — | — | — | *$45.04 / $36.57* | — | — |

*Observational cohorts on different task sets (not an A/B split on identical tasks).*

## 4. Clean-Room `capy/bootstrap.sh` Install Verification (`v1.109.1.0`, Dec 8, 2026)

1. **README-verbatim `main` command (`b538c2425b14`, 2-CPU Capy cloud box):**
```bash
git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git /tmp/gstack-bootstrap && bash /tmp/gstack-bootstrap/capy/bootstrap.sh
```
   - **2-CPU Capy cloud box:** `29.1 seconds` end-to-end (`exit 0`), printing `gstack: ok 1.109.1.0 require=claude,codex,patch` and `CAPY_BOOTSTRAP: ok ... scope=user merge_on_green=no`.

2. **Pinned `stable` command (`f4fd7b362d6916762c56b7d687a7d3680f6a3876`, `--branch stable`):**
```bash
git clone --single-branch --depth 1 --branch stable https://github.com/garrytan/gstack.git /tmp/gstack-bootstrap && bash /tmp/gstack-bootstrap/capy/bootstrap.sh
```
   - **2-CPU Capy cloud box:** `59.6 seconds` end-to-end (`exit 0`), printing `gstack: ok 1.109.1.0` and `CAPY_BOOTSTRAP: ok ... scope=user merge_on_green=no`.
   - **1-CPU small Capy cloud box:** `99.8 seconds` (`exit 0`), preserving custom `AGENTS.md` prose and `preferences.yaml` across 5 repeated idempotency runs.
   - Shell installer itself incurs `$0` extra LLM tokens (the full multi-scenario automated verification thread settled at `$0.59` total list spend).

## Disclosures

gstack is Garry Tan's own project.
