# Model policy

Use a frontier model to challenge a plan, then a smart model to build it.
These are curated recommendations, not a claim that one model wins every task.
User choices take precedence, and a recommendation never switches the running
session or edits the host's native configuration.

| Tier | Default job | Anthropic | OpenAI |
| --- | --- | --- | --- |
| `frontier` | Independent plan review | `claude-fable-5-2` | `gpt-6.3-astra` |
| `smart` | Implementation recommendation | `claude-opus-5-6` | `gpt-6.2-sol` |

Each entry is the newest model of its family, read from `lib/model-families.ts`,
so a new generation moves every default at once.

## Inspect and change your policy

This quickstart assumes gstack is installed. It uses no network, credentials or
paid model calls. Run it from the project's repository root in Bash, Git Bash or MSYS:
automated outside reviews use that directory. Inspection from a subdirectory
reflects that subdirectory's native settings and may differ. If your install is vendored
or elsewhere, set `GSTACK_ROOT` to that installed gstack runtime instead.

```bash
if [ -x "$HOME/.claude/skills/gstack/bin/gstack-models" ]; then
  GSTACK_ROOT="$HOME/.claude/skills/gstack"
elif [ -x "${CODEX_HOME:-$HOME/.codex}/skills/gstack/bin/gstack-models" ]; then
  GSTACK_ROOT="${CODEX_HOME:-$HOME/.codex}/skills/gstack"
else
  printf '%s\n' 'Upgrade the gstack install for your host, then rerun this quickstart.' >&2
  exit 1
fi
"$GSTACK_ROOT/bin/gstack-models" list
"$GSTACK_ROOT/bin/gstack-models" resolve --role plan-review --provider openai
```

The output explains the selected model and which setting won. It also shows
catalog verification metadata. Offline selection does **not** prove that a CLI
is installed, that your account can use the model, or that a vendor's current
catalog has been checked.

Choose the less expensive review tier, then inspect the effective result:

```bash
"$GSTACK_ROOT/bin/gstack-config" set plan_review_tier smart
"$GSTACK_ROOT/bin/gstack-models" resolve --role plan-review --provider openai
```

Pin a provider's model within a tier, or reset a pin to the shipped default:

```bash
"$GSTACK_ROOT/bin/gstack-config" set model_frontier_openai gpt-6.3-astra
"$GSTACK_ROOT/bin/gstack-config" set model_frontier_claude claude-fable-5-2
"$GSTACK_ROOT/bin/gstack-config" unset model_frontier_openai
"$GSTACK_ROOT/bin/gstack-config" unset plan_review_tier
```

To keep using native CLI model settings for plan reviews:

```bash
"$GSTACK_ROOT/bin/gstack-config" set plan_review_tier host
```

Settings apply to the next invocation without rerendering skills. An invocation
already being checked keeps its selected model through execution. Configuration
uses the existing [gstack state root](state-root.md), not a new per-repository
settings file. Invalid writes are rejected and leave the previous value intact;
use `unset`, not an empty value, to restore a default.

A malformed known setting (for example `plan_review_tier = smart`) stops
selection rather than acting as an absent key. Correct or remove the named line
in the reported config file; `unset` only removes correctly spelled `key:` records.

Codex plan-review readiness and dispatch share one deadline. Readiness is
budgeted half the remaining time, with the existing termination grace. A slow
preflight leaves less time for the review instead of extending the caller's
limit. An expired deadline starts no new command and means missing review
coverage, not a completed review.

## Settings and precedence

| Key | Default | Accepted value |
| --- | --- | --- |
| `plan_review_tier` | `frontier` | `frontier`, `smart`, `host` |
| `implementation_tier` | `smart` | `frontier`, `smart` |
| `model_frontier_claude` | Catalog's Anthropic frontier model | Explicit Anthropic model identifier |
| `model_frontier_openai` | Catalog's OpenAI frontier model | Explicit OpenAI model identifier |
| `model_smart_claude` | Catalog's Anthropic smart model | Explicit Anthropic model identifier |
| `model_smart_openai` | Catalog's OpenAI smart model | Explicit OpenAI model identifier |
| `agent_model` | unset (`host`) | `host`, a family or `<provider>/<model>`; see [your model preference](#your-model-preference) |
| `ux_design_model` | unset (falls back to `agent_model`, then `host`) | `host`, a family or `<provider>/<model>`; see [optional UX/design model preference](#optional-uxdesign-model-preference) |

For plan reviews, a model named for that invocation wins over
`GSTACK_CLAUDE_MODEL` or `GSTACK_CODEX_MODEL`. That environment override wins over
the selected tier's configured model, which wins over the shipped catalog.
Generic coding-model settings do not silently select a cheaper plan reviewer;
choose `host` mode when that is the behavior you want.

In `host` mode, Codex keeps its existing native-config resolution, including
`CODEX_HOME`, active profiles and the `exec` versus native `review` distinction.
Claude can delegate model selection to its CLI without forcing `--model`; the
inspector reports that delegation rather than inventing an exact model ID.
Actual returned model usage remains separate from the requested model.

Implementation recommendations use a model explicitly requested for that job,
then the configured implementation tier and its provider override, then the
catalog. Outside-review environment overrides do not change implementation
recommendations. Known Claude Code and Codex hosts recommend their own provider;
an unknown or multi-provider host can show both choices.

Custom endpoints and partner platforms need an explicitly compatible model or
`host` mode. Gstack does not guess that public API IDs work with Bedrock, Vertex,
Foundry or a custom Codex provider. One case counts as explicit: when a custom
Codex provider's own `config.toml` sets `model` to exactly the selected tier's
catalog ID (the catalog's OpenAI frontier model, by default), plan reviews use it,
because you already route that ID to your endpoint. Any other name there, such
as a smart-tier model or a deployment alias, is refused
(`custom_provider_model_not_tier`): it could be any model, so name it with the
tier setting or the environment override if you want it as your plan reviewer.
`gstack-codex-probe role-ready`, `gstack-outside-voice run --runner codex-cli`
(for the `autoplan` and `spec` gates), and `gstack-models resolve` and `list`
share this selection, so the readiness check, the review and the listing never
pick different models. A model identifier passing syntax validation
is not proof of account availability. See [provider recovery](troubleshooting.md#model-policy-provider).

Detection is conservative, not a replacement for the CLI's settings engine.
Claude checks environment, user settings, project/shared/local settings, local
settings at the repository and worktree's main checkout, and local managed files.
Codex checks environment, user/active-profile settings and system configuration;
project-local Codex config is not inspected.
Any detected local custom-route signal requires an explicit model, even if
native trust or precedence rules might suppress it. Server-managed or MDM
policy and extra native CLI flags are not visible to this check; `--help` and
JSON output list these limits. Use an explicit compatible model for those cases,
or `host` mode for plan reviews. Implementation recommendations require an
explicit implementation model rather than delegating to a hidden native choice.

## Your model preference

gstack takes no position for or against any model. If you prefer one, gstack
remembers it and uses it whenever it picks a model for a working agent: a lane,
a subagent or a reviewer. When it is unset, every agent keeps its own model.

```bash
"$GSTACK_ROOT/bin/gstack-config" set agent_model opus
"$GSTACK_ROOT/bin/gstack-models" resolve --role agent
```

| Value | Meaning |
| --- | --- |
| `host` (the default) | keep the running agent's own model and leave the model field out |
| a family: `opus`, `fable`, `sonnet`, `haiku`, `astra`, `sol`, `luna`, `terra`, `neon`, `particle` | today's model in that family (`opus` is `anthropic/claude-opus-5-6`); it moves when gstack's family table moves (`carbon` is read-only audit only and refused here) |
| `<provider>/<model>` | that exact model, for example `anthropic/claude-opus-5-6` |

The first match wins: a request for one job (`resolve --role agent --request sol`,
never saved), then `agent_model` in this machine's config.yaml, then
`agent_model` in the file `GSTACK_PREFERENCES_FILE` names, then `host`. The
output names the winner and shows both stored values; `--json` prints the
provider, model, provider-qualified `id` and source.

Two cases ignore the preference on purpose: a cross-family outside voice (the
`plan-review` role picks the other provider) and a model under test in an eval
(`eval-arms` and `/eval-plan` arms).

/gstack-ship's audit readers (Steps 7, 8 and the Step 14.5 docs audit) run on the
preference at low effort when their extras name no model; unset or unusable,
they run on `anthropic/claude-sonnet-5-5` at low effort, and `host` runs them on
the lane's own model. The pass prints the pick as `AUDIT_MODEL:`.

A value gstack can't use stops only the agent role, naming the file and the fix.
`plan-review`, `implementation` and `eval-arms` keep resolving, and
`gstack-models list` shows the problem in its agent block.

### Optional UX/design model preference

To route UX, UI, and design views/components to a dedicated design-strong model
while keeping all non-UI engineering on `agent_model`, set `ux_design_model`
and resolve it with `--role ux_design` (alias `--role design`):

```bash
"$GSTACK_ROOT/bin/gstack-config" set ux_design_model fable
"$GSTACK_ROOT/bin/gstack-models" resolve --role ux_design
"$GSTACK_ROOT/bin/gstack-models" resolve --role design --json
```

`ux_design_model` accepts the same values as `agent_model` (`host`, a coding
family, or `<provider>/<model>`; read-only audit-only models such as `carbon`
and `google/gemini-4-carbon` are refused). Precedence is `--request <model>`
(one job, never saved), then `ux_design_model` in this machine's `config.yaml`,
then `ux_design_model` in `GSTACK_PREFERENCES_FILE` (`preferences.yaml`), then
graceful fallback to `agent_model` (or `host` when both are unset). Existing
installs with no `ux_design_model` line continue resolving unchanged through
`agent_model` or `host`. An explicit `ux_design_model: host` keeps the running
agent's own model rather than falling back to `agent_model`.

**Strict UI-only vs backend model split.** `ux_design_model` (for example
`anthropic/claude-fable-5-2`) is **strictly for UX, UI, and design
views/components** — design specs, visual mockups, SwiftUI/React/HTML views,
layout/styling, and design polish — plus bounded hard/security escalation legs
triggered under `gstack-models classify`. Backend services, infrastructure,
OAuth and auth flows, stream proxies, VPNs, computer vision and data pipelines,
push notifications, test suites, and general plumbing **must stay on the default
builder model** (`agent_model`, for example `google/gemini-4-neon` at
`xhigh` reasoning). Do not route non-UI implementation slices onto
`ux_design_model`.

**Cross-family review invariant.** Cross-family reviewers must always belong to
a different provider family than the model that authored the work — never the
same family reviewing itself. When an Anthropic model authors UX/UI work (for
example `ux_design_model: fable` resolving to `anthropic/claude-fable-5-2`),
cross-family reviewers must resolve to a non-Anthropic family (OpenAI or Google,
such as `openai/gpt-6.3-astra` or `google/gemini-4-neon`), never Anthropic.
Likewise, a Google authoring model pairs with Anthropic or OpenAI reviewers, and
an OpenAI authoring model pairs with Anthropic or Google reviewers.
`gstack-models resolve --role ux_design` (and `--role design`) prints both
this cross-family constraint and the UI-only vs backend `scope` alongside its
`crossFamilyReview` JSON block (`excludedFamily`, `allowedFamilies`,
`primary`, and `recommended`). For pre-handoff UI visual checks
(`gstack-first-use visual-gate`), Anthropic-authored UI requires at least two
distinct recognized non-Anthropic visual judge families — recommended
`google/gemini-4-carbon` + `openai/gpt-6.3-astra` — with every judge bound to
`build_fingerprint` and captured `screenshot_sha256s`, failing closed if any
judge shares the UI builder's provider family or uses an unrecognized model
family.

**On Capy.** Each cloud machine starts fresh, so config.yaml does not carry
over. Keep your preferences in `preferences.yaml` next to the gstack skill's
SKILL.md in your Drive: one `agent_model: <value>` line and an optional
`ux_design_model: <value>` line, with `#` comments allowed. The file may also
hold `telemetry_capy: anonymous`, which opts gstack's own Capy sessions in to
anonymous telemetry, and `telemetry_capy_source: gt`, which labels those rows
`gt` ([privacy](privacy.md)); any other key is ignored with a warning. The
session start puts the file's path in the launch file as `GSTACK_PREFERENCES_FILE`
and gstack reads it where it is: nothing is copied, and `--check` never writes
the skill folder. Agents write that file only when you ask them to remember a
preference. To change or clear a preference for good, edit or delete its line;
`gstack-config unset agent_model` and `gstack-config unset ux_design_model` clear
this machine only. Copying a newer `capy/skill/gstack/` over the skill folder
leaves `preferences.yaml` alone, because the shipped folder has no such file.

A Capy session with no gstack checkout (a Captain or coordinator that runs
`install.sh --check --for none`) can't run the resolver, so the skill tells it
to read the `agent_model` (and optional `ux_design_model`) lines itself. There a
family means the newest model of that family the host lists, while the resolver
maps each family to the id in its table (today they agree: `opus` is
`anthropic/claude-opus-5-6` and `fable` is `anthropic/claude-fable-5-2`).
Anything it can't use means the session keeps its own model (or falls back to
`agent_model` for UX/design) and says so.

### Task-class routing defaults

Outside explicit user pins, eval subjects, and UX/UI specialist work, route
engineering work by task class and actual execution host without adding a second
router or extra gates:

| Task class | Default route | Host & execution rule |
| --- | --- | --- |
| Routine Capy work, bounded bugs, and production reviews | `google/gemini-4-neon` (`xhigh` reasoning) via `agent_model` | Default for Capy engineering threads, bounded bug fixes, and production reviews (`specialist`, `red-team`, `adversarial-native`, `targeted`, `docs`, Step 14.5). Do not automatically select GPT-6.3 Astra and never silently fall back to Astra or Sol. |
| Mechanical Step 11 cross-family `outside-voice` (`COLLECT_SAME_FAMILY`) and `cyber_policy` retry fallback | `anthropic/claude-opus-5-6` | Used solely when Step 11 requires a non-Google second family (`COLLECT_SAME_FAMILY`) or after a `cyber_policy` refusal (never silent Astra or Sol fallback). |
| Explicit local Codex execution host (`gstack-crew --harness codex`) | Explicitly requested model (e.g. `openai/gpt-6.3-astra` at `high` reasoning effort) in **Codex** | **Codex is the actual execution host, not just a model label** (only when explicitly requested on an installed, authenticated `codex` CLI; unattended Codex workers pin `model_reasoning_effort="high"`). When the Codex host is unavailable, keep the applicable existing route and note the host gap in the run report instead of silently swapping. |
| Hard problem (complementary parallel split) | Complementary parallel split: **implementer vs. independent breaker** | Assign parallel voices to **different jobs** — one writes the fix while the other independently tries to break it (adversarial reproduction, verification, or review). Never pay for two duplicate implementations of the same change, and never auto-select Astra on Capy. |

**Boundaries that stay unchanged:**

- **No mid-run model flips:** pick the route for the task at start; do not swap
  models mid-run on an in-flight lane (escalations follow the existing bounded
  handoff path below).
- **Existing escalation, specialist, review, eval, and budget rules stay
  intact:** hard-task preflight, file ownership, and deterministic
  auto-escalation (`gstack-models classify`), UX/UI specialist routing
  (`ux_design_model`, such as `anthropic/claude-fable-5-2`), family-independent
  `/gstack-ship` cross-family review, eval-subject immunity, frozen work and
  benchmarks, and existing spend ceilings are all preserved unchanged.

### When to pay for the frontier tier

Coordinators and builders run the `smart` tier, as the table at the top recommends; the
`frontier` tier's default job is independent plan review. A model that costs 2x or more per
solved task earns a building job only when one extra solved task is worth at least what it
costs to buy:

```text
cost of one extra solve = (frontier cost per task - smart cost per task)
                          / (frontier solve rate - smart solve rate)
```

The formula needs a positive solve-rate gain: when the frontier tier solves the same share of
tasks or fewer, stay on the smart tier. Otherwise pay for the frontier tier when that figure is
at or below what one more solved task is worth to you. A worked example with made-up numbers and a $25 bar: the smart model costs
$2.00 a task and solves 60%; the frontier model costs $5.00 a task and solves 68%. The
extra $3.00 a task buys 0.08 extra solves, so each extra solve costs $3.00 / 0.08 = $37.50.
That is above the $25 bar, so these tasks stay on the smart tier, and the frontier tier is
kept for tasks where one more solve is worth $37.50 or more, such as a release blocker or a
task the smart tier has already failed. Measure both rates on your own task set, count
retries in the cost per task, and price at list rates, never a billed figure.

## Auto-escalation

Opt-in auto-escalation routes hard, mission-critical, or stuck tasks using a zero-LLM-token
deterministic classifier, `bin/gstack-models classify`. It reads no network, makes no
model calls, writes nothing to disk, and prints deterministic JSON on stdout.

### Configuration and opt-in

Auto-escalation defaults to `off` until paid solve-rate and cost-per-extra-solve
measurements verify that escalated runs earn their extra spend under the formula above.
Enable it permanently or for one shell run:

```bash
gstack-config set auto_escalate on
GSTACK_AUTO_ESCALATE=on "$GSTACK_ROOT/bin/gstack-models" classify --git-diff --base main
```

Disable it again with `gstack-config set auto_escalate off`, `gstack-config unset auto_escalate`,
or `GSTACK_AUTO_ESCALATE=off`.

Invalid values for `auto_escalate` or `GSTACK_AUTO_ESCALATE` fail closed and preserve the
stored setting.

### Triggers

- **Tier 1 (preflight — `tier1_preflight`):** changes to auth/security paths (including
  containment, contamination, and crypto modules), storage/migrations/WAL/OCC/sync/merge
  gates (including leases, S3/archive modules, `ship-preflight`, and tracked
  `.gstack/ship-policy.json` / `.gstack/pregate.json`), money/billing/spend/budget/pricing
  paths, production/P0/red-`main` surfaces, `>10`-file cross-system refactors across two or
  more subsystems, or explicit `hard` / `p0` / `mission-critical` / `security` / `auth` /
  `billing` / `money` / `storage` / `migration` / `critical` tags. Pure human documentation
  and test-only diffs do not trigger Tier 1 risk surfaces; agent-loaded skill, driver, and
  prompt Markdown (`SKILL.md`, `DRIVER.md`, `AGENTS.md`, `CREW.md`, `captain/templates/*.md`,
  `capy/skill/**/*.md`, `prompts/*.md`, `sections/*.md`) counts as code.
- **Tier 2 (mid-flight — `tier2_midflight`):** `>=2` consecutive CI/test fix failures,
  `>=2` blocking `/review` bounces, `>=2` failed `gstack-first-use` checks, or a stall at
  `>=150M` own session tokens or `>2h` working without a green reproduction.

### Provider-aware fallback

Google families `neon` (`gemini-4-neon`) and `carbon` (`gemini-4-carbon`) live alongside
Anthropic (`opus`, `fable`) and OpenAI (`astra`, `sol`) in `lib/model-families.ts`.
`gstack-models classify` adapts to available providers (`--providers` or environment
detection) and keeps `gemini-4-carbon` strictly in read-only audits, never in
`build_model` or coding loops:

| Available providers | Blind read-only audit (`<$5`) | Core build / coding | Parallel slices | Review |
| --- | --- | --- | --- | --- |
| Multi-provider (Anthropic + OpenAI + Google) | `claude-fable-5-2`, `gpt-6.3-astra`, `gemini-4-carbon` | `claude-fable-5-2` | `gemini-4-neon` (`xhigh`) | `gpt-6.3-astra` |
| Claude + Codex (Anthropic + OpenAI) | `claude-fable-5-2`, `gpt-6.3-astra` | `claude-fable-5-2` | none | `gpt-6.3-astra` |
| Claude-only (Anthropic) | `claude-fable-5-2` | `claude-fable-5-2` (from `claude-opus-5-6`, strict scope cap) | none | `claude-fable-5-2` |
| Codex-only (OpenAI) | `gpt-6.3-astra` | `gpt-6.3-astra` (from `gpt-6.2-sol`) | none | `gpt-6.3-astra` |

### CLI and JSON output

```bash
"$GSTACK_ROOT/bin/gstack-models" classify --model particle/particle-1
"$GSTACK_ROOT/bin/gstack-models" classify --git-diff --base main
"$GSTACK_ROOT/bin/gstack-models" classify --paths src/auth/jwt.ts --providers anthropic,openai,google
"$GSTACK_ROOT/bin/gstack-models" classify --model particle/particle-1 --tag review
"$GSTACK_ROOT/bin/gstack-models" classify --ci-failures 2 --hops 1
"$GSTACK_ROOT/bin/gstack-models" resolve --role escalation --json
```

Pass `--model <id>` alone (such as `--model particle-1` or
`--model particle/particle-1`) to inspect a model's deterministic family, overlay
(`model-overlays/particle.md`), loadout rung (`light`), and split-routing
profile: `particle-1` stays on bounded bug fixes with local repro/tests,
structural refactors, and structured spec/RFC ambiguity checks, while deep
multi-file code reviews (`/review`) route to frontier models (when combined
with `--tag review` / `--tag code-review` and `auto_escalate: on`, `classify`
triggers `split_routing:multi_file_code_review`).

`classify` emits deterministic JSON containing `tier` (`none | tier1_preflight | tier2_midflight`),
`trigger`, `escalate`, `audit_models`, `audit_model_ids`, `build_model`, `build_model_id`,
`review_model`, `review_model_id`, `review_cross_family`, `cap_usd`, `max_hops`, `next_hops`,
`tag` (`null | "escalated:hard" | "escalated:broken" | "escalated:mission-critical"`), and `reason`
(`auto_escalate_disabled` when `auto_escalate` is `off` (the default); `no_inputs` when invoked with no paths, tags, or mid-flight signals; `custom_provider_endpoint`
when only a custom Anthropic Bedrock/Vertex/Foundry/base-URL or OpenAI `OPENAI_BASE_URL` /
custom Codex `model_provider` endpoint is detected without `--providers`).
Pass `--builder-provider <anthropic|openai|google|particle|deepseek>` when classifying an already-built diff so
`review_model_id` is selected from a provider family different from both `build_model_id` and,
when a third provider is available, the original builder (e.g. `google/gemini-4-carbon` in
multi-provider mode for an OpenAI builder). Google never reviews a Google builder: in
2-provider `anthropic,google` or `openai,google` mode with `--builder-provider google`,
review routes to the non-Google frontier model (`claude-fable-5-2` or `gpt-6.3-astra`) with
`review_cross_family: false`.

### Guardrails

- **Per-leg budget cap and outside opt-out:** `cap_usd` stays strictly in `[$25, $100]` per escalated leg (never rounded up; `<$5` for the read-only preflight audit). Callers bind escalated legs against `autoplan`'s `spend_cap_usd` or `gstack-ship-budget`, and preflight audits skip outside providers when `--no-outside` or `codex_reviews: disabled` is active.
- **Maximum hops:** `classify` is stateless and writes nothing to disk; callers pass incremented `--hops <n>` (using `next_hops`) on repeat invocations. `max_hops` is `2`, and `--hops >= 2` refuses escalation with `escalate: false` and `reason: "max_hops_reached"`.
- **Eval-subject immunity:** When `--eval-subject`, `GSTACK_EVAL_SUBJECT=1`, `EVALS_RUN_ID`, or `GSTACK_EVAL_DIR` is set, `classify` always returns `escalate: false` with `reason: "eval_subject_immune"` so models under test are never swapped.

## Cross-modal evaluation judges

Cross-modal evaluations of plans, specs, designs, docs, and writing keep all
three frontier provider families seated together on the judge panel:

- **Anthropic:** `anthropic/claude-opus-5-6` (or `anthropic/claude-fable-5-2`)
- **OpenAI:** `openai/gpt-6.3-astra`
- **Google (read-only judge):** `google/gemini-4-carbon`

Keep `google/gemini-4-carbon` seated alongside the Anthropic and OpenAI frontier
judges for plan, spec, design, doc, and writing evaluations — do **not** drop
the Google judge or swap it out for a weaker fallback (such as
`deepseek/deepseek-v4-pro`), even when the draft being evaluated was authored on
`google/gemini-4-neon`. `google/gemini-4-carbon` remains strictly read-only /
judge-only and never runs inside coding or authoring loops.

Restrict the strict provider-off-own-rows judge firewall to **publishable
model-vs-model benchmarks** where that provider's model is a scored subject
under test (for example, keeping Google judges off Google's own scored rows when
benchmarking `gemini-4-neon` or `gemini-4-carbon` as subjects). When excluding a
scored provider's family leaves fewer than three independent judge families on
those benchmark rows, prefer a strong independent fourth provider family such as
`xai/grok-4.7` or `meta/muse-spark-1.3` over `deepseek/deepseek-v4-pro`.

## Reasoning effort

Codex calls carry a `model_reasoning_effort`. It follows the same shape as the
model: a per-request flag on `/codex`, a per-run environment override, then a
stored setting, then the default each gate ships with.

| Order | Source | Set it with |
| --- | --- | --- |
| 0 | `/codex ... --effort <level>` (this request only; `/codex` alone) | `/codex review --effort medium` |
| 1 | `GSTACK_CODEX_EFFORT` (this shell, this run) | `export GSTACK_CODEX_EFFORT=max` |
| 2 | `codex_effort` in config.yaml | `gstack-config set codex_effort low` (`unset` restores the defaults) |
| 3 | the gate's default | nothing: `high` for reviews, plan reviews and `/codex` review and challenge; `medium` for `/codex` consult and design direction |

Levels: `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`. Support is
model-dependent, so an unsupported level for your model fails at request time
through the usual model error. `persistent` is intentionally excluded from
`codex_effort` because `codex_effort` governs read-only outside reviews where
Persistent mode is unsupported. An invalid value never reaches Codex:
`gstack-config set` rejects it, and `gstack-codex-probe run-with-timeout --effort
<default>` (which resolves the order above and appends the flag) stops the call
before anything is sent, naming the source to fix. `gstack-codex-probe
check-effort <default>` prints the same resolution without a call.

### Persistent mode guardrail

Codex Persistent mode (`model_reasoning_effort = "persistent"` on `gpt-6.3-astra`)
uses an auto-renewing 24-hour deadline with no USD cap and can keep iterating past
green tests on routine edits, ports, or reviews. gstack therefore does not
proactively prompt users to enable Persistent mode on standard skills, and applies
two safety guards instead:

- **Unattended worker effort pin:** `gstack-crew` Codex workers always pass
  `-c model_reasoning_effort="high"` (replacing any inherited effort in
  `~/.codex/config.toml`) and reject `persistent`, so unattended runs never
  silently inherit `model_reasoning_effort = "persistent"`. Codex host test
  runners default to `high`, accept validated non-`persistent` caller overrides,
  and refuse `persistent` unless explicitly opted in via
  `GSTACK_CODEX_ALLOW_PERSISTENT=1`.
- **Interactive session safety notice (`persistent_guard`):** When an interactive
  Codex session (`>=0.177.3`) is actively running `gpt-6.3-astra` with
  `effort: "persistent"` in its rollout `turn_context`, `bin/gstack-skill-start`
  emits a concise one-line notice once per thread and safety class (`general` for
  standard skills; `deploy-safety` for `/gstack-ship`, `/land-and-deploy`, and
  `/canary`) with zero static bytes added to generated `SKILL.md` files. To switch
  back for the current session without modifying `~/.codex/config.toml`, run
  `/model --reasoning=high` in the Codex TUI (do not press Enter inside the
  `/model` picker, which saves globally). To disable the notice:

```bash
gstack-config set persistent_guard off
```

Restore it with `gstack-config set persistent_guard on` or
`gstack-config unset persistent_guard`.

For one request, `/codex review --effort medium` (or `--effort=<level>`; `--xhigh` is
shorthand for `--effort xhigh`) outranks the other three, including an exported
`GSTACK_CODEX_EFFORT`, and changes nothing that persists. The flag counts only
directly after `/codex` or its mode word, among the leading flags (`-m`/`--model`,
`--role`, in any order) and before the prompt text; a later `--effort` is part of the
prompt, and `/codex` says so. A Consult follow-up resolves its effort afresh. `/codex` passes the level to the probe as `--request-effort`,
so an unknown level stops before any Codex call, naming the flag.

`/spec`'s quality gate keeps `medium` inside its 120-second budget whatever you
set, because a higher effort would spend the time the gate is sized for.
`gstack-models list` prints the effective effort and where it came from
(`--json`: `codexEffort`). The Claude Code runner takes no effort setting.

### Review effort tiers

The core checklist, the Red Team, the native adversarial pass and the
fix-check run at `full` effort, the lane's reasoning. Specialists run at
`medium`, reasoning medium on the same model (verified in no-loss evaluation
controls), including a zero-runtime light batched reader (tests or
registered-output-only code); on positive-runtime light code (`runtime > 0`),
light's batched specialist carries `reliability.md` on zero-risk light code
(`brief=light-reliability`, or the Red Team prompt otherwise;
[`lib/review-depth.ts`](../lib/review-depth.ts)) and stays `full`. `gstack-review-plan` names each dispatch's effort, and `host` for the outside voice (its provider and
`codex_effort` above). Only work that cannot block runs `light`, the same
model at a medium or low setting and never a cheaper model family: the coverage,
plan-completion and docs audits, decision-trail reviewers and watchers
(`AUDIT_EFFORT:` in the plan's output). A paid replay showed why the fix-check stays
at full: a medium-effort fix-check missed a fail-open in gate code that the same
check at full effort caught. A host that cannot set a subagent's effort runs it
at its default. `gstack-config set review_effort_tiers off` (default `on`)
runs the specialists, audits and watchers at the host default too
([review-policy.md](review-policy.md#review-depth)).

## Which workflows use the tiers?

The plan-review role applies to the CEO, design, DX and engineering
outside voices of an `/autoplan` run a person asked to have reviewed (`--full`); standalone CEO, engineering, developer-experience and design
plan reviews; and the spec quality gate. Existing reasoning effort, access
restrictions, timeouts, review gates and `codex_reviews` consent remain in force.

The host selects the opposing provider independently from the tier. Claude Code
uses the Codex wrapper; Codex uses the Claude Code wrapper. A model's name does
not establish which harness is running.

Manual opposing-model wrappers can opt into `--role plan-review`. Ordinary
code reviews, live design reviews, design consultation, office-hours second
opinions and documentation reviews retain their existing model-selection
behavior. Historical no-role defaults, eval actors/judges, cheap helper models
and setup-time behavioral overlays do not follow this catalog.

Before the first affected paid plan review after upgrade, gstack explains the
independent frontier default and the winning source, with `smart` and `host`
alternatives. Inspection does not mark that notice as seen. Disabled outside
reviews stay disabled; an unavailable model is reported, never silently replaced.

### Setup-time behavioral overlays

The prompt overlays in `model-overlays/` are intentionally separate from the
recommended tier catalog above (enforced by `test/model-catalog-isolation.test.ts`).
The catalog decides which model gstack recommends for roles; `model-overlays/`
holds optional setup-time behavioral nudges matched to whichever model a user
already runs (through `./setup --claude-model` or `~/.codex/config.toml`).

Five overlays for models no longer in the recommended tier table stay in
`model-overlays/` for backwards compatibility and active contracts:

- **`model-overlays/opus-4-7.md`** — kept for existing installs with
  `claude_overlay_model` pinned to Opus 4.7 and for the retained overlay
  behavior benchmark contract (`docs/OVERLAY_BENCHMARK_CONTRACT.md`).
- **`model-overlays/opus-4-8.md`** — kept for existing installs with
  `claude_overlay_model` pinned to Opus 4.8 and module-loadout compatibility.
- **`model-overlays/sonnet-5.md`** — kept for existing installs with
  `claude_overlay_model` pinned to `claude-sonnet-5` (`CLAUDE_OVERLAY_MODELS`
  in `scripts/models.ts`).
- **`model-overlays/gpt-5.4.md`** — kept for Codex users whose `config.toml`
  sets `gpt-5.4`, `gpt-5.4-mini`, or `gpt-5.4-turbo`, and as the
  `{{INHERIT:gpt}}` overlay inheritance fixture.
- **`model-overlays/gpt-5.6-sol.md`** — kept for exact-match Codex installs on
  `gpt-5.6-sol`, which carry a dedicated bounded-scope patch in
  `scripts/resolvers/model-overlay.ts` and
  `scripts/resolvers/preamble/generate-completeness-section.ts` measured on 5.6
  Sol (see [hosts.md](hosts.md#codex-the-behavioral-profile-and-model-selection)).

Current catalog models without a dedicated model-pinned overlay — including
`claude-opus-5-6`, `claude-sonnet-5-6`, and `gpt-6.2-sol` — deliberately resolve
to the generic `claude` or `gpt` overlay so newer generations never inherit
behavioral nudges written for an older release. `gpt-6.3-astra` maps to
`gpt-6-astra` and `claude-fable-5-2` maps to `fable-5`.

## First completed outside review

Policy setup and a completed review are different milestones. Install and
authenticate the opposing CLI using the [host setup instructions](hosts.md#install-on-another-agent)
before invoking a paid review. From Claude Code, use `/codex consult --role
plan-review`. From Codex, use `/claude-code consult --role plan-review` (or its
installed namespaced name). Ask it to challenge the plan and supply the full plan
text. Consult is prompt-driven and works before there is a repository diff;
Challenge mode is for reviewing code changes.

Confirm the announced selection, the provider's actual result and the coverage
status. A resolved model, a successful availability probe or a native fallback
is not a completed outside review. An unusable explicit choice needs a repair
at the source named in the error; changing a lower-priority tier cannot override
an environment pin. See [selection recovery](troubleshooting.md#model-policy-selection).

## Machine-readable inspection

`gstack-models` with no arguments is `list`. Both `list` and `resolve` accept
`--json`. Plan-review resolution requires `--provider anthropic|openai`;
implementation resolution can omit the provider to return both recommendations.
Agent resolution (`--role agent`) and UX/design resolution (`--role ux_design`,
alias `--role design`) take no `--provider` and accept `--request <model>`;
their JSON carries a top-level `agent` or `ux_design` object (including
`crossFamilyReview` for `ux_design`) instead of `selections`, and `list --json`
adds both top-level `agent` and `ux_design` keys.

```bash
"$GSTACK_ROOT/bin/gstack-models" resolve --role plan-review --provider anthropic --json
"$GSTACK_ROOT/bin/gstack-models" resolve --role implementation --json
```

JSON output is one document with `schemaVersion: 1`, a `selections` array and
structured errors on failure. Human diagnostics go to stderr. Exit `0` means
valid resolution, including host delegation; `1` means configuration or
selection failure; `2` means invalid usage. Neither inspection nor resolution
writes notice markers, probes a model or fetches vendor sources.

## Keeping shipped recommendations current

The **Model-policy freshness** workflow runs daily on `main` and supports manual
dispatch there. It never runs on a pull request. Only its read-only discovery
job uses provider keys. It lists models from Anthropic, OpenAI and Google, without
starting a model, and proposes newer exact family IDs in
[`lib/eval-frontier.json`](../lib/eval-frontier.json). Missing providers keep
their last pins with a warning. A new OpenAI family needs a human choice.
`checked` is the date of the last roster update, not a daily heartbeat.

The separate publication job opens a pull request, never merges or changes
user defaults. Before landing a proposal check rates and replacements in
`lib/pricing.ts`, refresh harness pins and run CI. A token-opened pull request
may require approval to start checks. A new reader or judge starts a new
series: run the candidate, previous release and simple control on the same
models. Don't compare a new score to one obtained with the previous models.
The reusable `sync-eval-frontier.yml` workflow lets other repositories copy
the shared seats from gstack's `main` without provider keys.

For a read-only local check, run `bun scripts/eval-frontier.ts`. The independent
weekly and manual user catalog advisory still checks public recommendation and
retirement documents (`bun scripts/model-policy-freshness.ts`). Its `--publish`
path owns the tracking issue. Document or API outages don't gate merges.

The report's primary status distinguishes `current`, `update-candidate` and
`unknown/source-unavailable`. Its separate `evidenceStatus` marks retained
successful evidence `stale` after thirty days; a failed fetch remains unknown
in the headline even when that retained evidence is stale.
Newer or newly recommended models are candidates,
not automatic replacements. A support promise such as “not sooner than” is not
a scheduled retirement, and an incidental model mention is not a new default.
This evidence covers public API recommendations, not partner-platform entitlement.

One Actions-bot-owned tracking issue preserves the successful check's catalog/source/
parser identity and any unresolved lifecycle findings. Healthy state remains
readable when the issue is closed. A failed or partial check cannot erase a known
retirement, borrow a success from an older catalog, or pretend its evidence is
fresh. A catalog rollback reopens historical findings for a model put back in
use. Only current default-branch runs may update that issue; copied markers in
user-owned issues are not trusted state.

A documented retain decision preserves the current default, but does not make a
vendor mismatch `current`: the advisory issue stays open, or reopens, while that
candidate remains. Record retain rationales in issue comments, which the workflow
never edits, rather than racing a scheduled update to the issue body.

Thirty-day staleness means an absence of trustworthy freshness evidence, not
that a model was released thirty days ago. An unchanged recommendation does not
require a date-only catalog commit or a monthly paid benchmark. The recorded
next-check due date helps maintenance, but a workflow that never runs cannot
alert on its own absence.

### Maintainer update checklist

1. Check the latest freshness run and its due date. Resolve missing, corrupt or
   source-unavailable evidence before declaring the catalog current.
2. Verify the official recommendation and lifecycle evidence. Triage announced
   retirement/removal within one working day, stale/unavailable evidence within
   seven days and discretionary update candidates within thirty days.
3. Open a catalog change with the source URLs, exact model IDs and qualification
   evidence, or record why the current default should remain. Never edit users'
   personal pins or silently substitute another provider.
4. Confirm CLI model/profile support and tool/reasoning compatibility. Keep the
   pinned test runtimes and benchmark rulers stable. A required CLI upgrade is a
   separate reviewed change, not an automatic side effect of discovery.
5. Predeclare any budgeted baseline/candidate comparison using existing eval
   machinery, fixed prompts/panels and unchanged thresholds. Keep every attempt,
   measure useful and unsupported findings, latency and available usage, and do
   not treat vendor marketing or a creation timestamp as quality evidence.
6. Pass the affected free checks and selected workflow evaluations, review the
   change, and ship it through the normal release process. Only unpinned
   role-bearing defaults follow the new shipped catalog.

The workflow does not open an automatic model-upgrade PR, merge changes, switch
active sessions, alter benchmark models or schedule paid evaluations.
