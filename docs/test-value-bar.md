# Test value bar

gstack's test workflows share one rule: a test earns its place by protecting
behavior that a real regression would break. Test count is not a goal. The bar is
embedded in `/plan-eng-review`, `/qa` and `/qa-only`. `/test-audit`
applies the same bar to tests that already exist.

The source of truth is `scripts/resolvers/test-value.ts`. It was adapted from
OpenClaw's `test-audit` skill (openclaw/openclaw@a214e76,
`.agents/skills/test-audit/SKILL.md`), generalized to any test runner.

## Glossary

- **Authoring gate**: four questions every new or changed test must answer. What
  behavior, invariant or contract does it protect? What credible regression makes it
  fail? Why does existing coverage not already catch that? Does it need a production
  seam no production caller needs? A missing answer means extend an existing test or
  drop the proposal.
- **Value bar**: the authoring gate plus the rule that a test which breaks under a
  behavior-preserving refactor asserts implementation, unless its exact output is the
  declared contract (goldens, prompt bytes, wire formats). Post-hoc internal
  white-box mock choreography (asserting private helper call sequences or counts)
  fails the bar, while observable external-boundary assertions (such as
  "at-most-once Stripe debit" or "zero messages sent without consent") pass.
- **Prompt-byte contract**: the machine-read tokens inside a prompt, nothing wider.
  A token qualifies when software consumes its exact bytes: a marker or sentinel
  line a parser, hook or grader matches; a field name or JSON shape a script reads;
  a command line, flag or environment variable the agent runs; an enum value or
  status word a caller branches on; a file path or placeholder another step opens;
  or an exact string a security boundary emits into model input. An English
  sentence is not a prompt-byte contract because the model reads it: rewording it
  must not break a test. Pin a sentence only when a recorded eval shows that exact
  wording changes behavior, and cite that eval next to the pin.
- **Sentence pin**: a test that asserts an English sentence or clause (40 or more
  characters of prose, or a prose regex) against SKILL.md, a `.tmpl` template or a
  section file. Convert it to a structural check (the section or heading is
  present, steps keep their order, the machine-read token is present in the right
  section), or delete it when a behavioral eval already covers the behavior and
  name that eval in the commit. Check safety lines on meaning (a case-insensitive
  keyword in the right section), never on capitalization or emphasis.
- **Retention bar**: keep a test that independently enforces a public API, protocol,
  config, migration, storage, security, platform, default, prompt-byte (as defined
  above), generated-output (SKILL.md golden), package, release or architecture
  contract; fast behavior, invariant, and security unit tests (parsers,
  auth/privacy boundaries, concurrency/races, state machines, storage invariants);
  observable external-boundary call counts and order (e.g., at-most-once billing
  debit, zero messages sent without consent); and source inspection when it is the
  cheapest independent guard. Static or slow is not a reason to delete. Anything
  reachable from the package entrypoint is never retired.
- **Value card**: the gate's four answers as one line,
  `Value: protects=<...>; fails_when=<...>; why_new=<...>; seam=none`. Each field is
  at most 160 UTF-8 bytes in that line (clamped to 157 bytes plus `...`); JSON keeps
  full values and header comments wrap instead of truncating.
- **Retirement card**: the evidence a deletion needs, complete before any edit:
  `test`, `detects`, `non_test_callers`, `search_command`, `stronger_proof`,
  `history`, `unlocks`, `validation`.
- **Weak path**: a changed path whose only tests are weak: a ★ test (smoke,
  existence, trivial assertion), or a new test that fails the gate. Reasons:
  `star_one | gate_failed`.
- **X and Y**: X = paths with a ★★ or ★★★ test / total paths (value-weighted). Y = paths with any test / total paths. Total paths is the
  diff's codepath trace, capped at 30; zero paths skips the gate.
- **Base control**: running a new regression test against the base branch in a
  temporary worktree to prove the behavior existed and the test is valid.
- **Grep-only**: caller evidence from a text search. It cannot see re-exports,
  dynamic dispatch or generated code, so production code is never removed on grep
  evidence alone.

## Behavior-first rules, fast unit tests, and E2E routing

Test bootstrap and coverage audits follow the same behavior-first boundary across
all test layers:

- **Preserve fast behavior, invariant, and security unit tests.** Keep fast unit
  tests for parsers, auth and privacy boundaries, concurrency and race conditions,
  state machines, storage invariants, and observable external-boundary guarantees
  ("at-most-once Stripe debit", "zero messages sent without consent").
- **Ban post-hoc internal white-box mock choreography.** Do not write tests after
  the code that mock internal collaborators and assert private helper call counts
  or call sequences — they break on harmless refactors without protecting user
  behavior.
- **Route multi-service flows to headless programmatic E2E (`[→E2E] (headless)`).**
  For API, webhook, CLI, RPC, and worker integrations where mocking hides real
  failures, drive the app programmatically against contract-backed local twins
  (official local simulators like `stripe-mock`, spec-backed stubs like
  Prism/WireMock/Pact, or ephemeral-port `127.0.0.1:0` twins; keep remote sandbox
  tools like Stripe CLI for separate, explicitly authorized integration checks).
  If the optional `/digital-twin` skill is installed in your gstack setup, use it
  (Core-only installs can opt in with `--add-include digital-twin` when supported
  by gstack's installer); otherwise stand up the local twin directly.
- **Reserve browser E2E (`[→E2E] (browser)`) for UI behavior.** Use Playwright,
  Cypress, or Capybara when browser rendering, DOM interaction, or navigation is
  the contract being verified — not as the default for non-UI backend flows.

## Worked X/Y example

A diff touches 10 paths. Four have ★★ or ★★★ tests, three have only a ★ smoke test,
and three have no test.

- X = 4 / 10 = 40% value-weighted. The gate uses this number.
- Y = 7 / 10 = 70% including weakly covered paths.
- `gaps` = 3 (no test); `weak_gaps` = the 3 ★-only paths with reason `star_one`.

The PR body shows `Coverage: 40% value-weighted (70% including 3 weakly covered paths)`.

## Cards

A good value card:

```text
Value: protects=refundPayment rejects an empty reason; fails_when=the reason guard is removed or inverted; why_new=billing.test.ts covers processPayment only; seam=none
```

A rejected proposal:

```text
Rejected (covered_elsewhere): "checkout renders"; checkout.e2e.ts:15 covers it, so extend that test.
```

Rejection codes: `duplicate_protects`, `needs_seam`, `incomplete_card`,
`no_credible_regression`, `covered_elsewhere`, `implementation_coupled`.

## Sample PR body block

```markdown
## Test Coverage
<coverage diagram>
Tests: 41 → 44 (+3 new)
Coverage: 58% value-weighted (81% including 4 weakly covered paths)
Test value: 3 tests written, 2 rejected by the authoring gate, 1 existing test extended, 4 paths weakly covered (weak = ★, gate-failing or unrated).
Regression proof — fails at HEAD: yes · passes at base: yes · passes after fix: yes
```

## Sample `/test-audit` report section

```markdown
### Owner: src/billing/refund.ts (1 candidate, production -12 LOC, test -40 LOC)

- test: test/refund-exports.test.ts "exports the refund helpers"
- detects: a renamed export, not a behavior change
- non_test_callers: 0 for `normalizeRefundReason` (grep-only)
- search_command: git grep -n -F -w -e 'normalizeRefundReason' -- . ':!test/' ...
- stronger_proof: test/refund.test.ts covers refund reasons through refundPayment
- history: added in a1b2c3d to keep the helper exported during a refactor
- unlocks: delete the test-only export `normalizeRefundReason`
- validation: bun test test/refund.test.ts; bunx tsc --noEmit
- verdict: retire

Retained: test/fixtures/golden/ship-SKILL.md check (generated-output contract).
Suppressed: test/legacy-api.test.ts (reason="public API snapshot for v1 clients").
```

## Keeping a deliberate test

A per-test pragma, in the file's comment syntax, makes `/review` and `/test-audit`
skip a deliberate test and report the reason:

```ts
// gstack:test-value keep reason="pins the v1 wire format for external clients"
```

## Messages

Each degraded-mode message names the problem, its consequence and the fix.

### base-control-unavailable

The regression test could not run at the base branch: `ecosystem` (not a Node/Bun
project), `no base remote`, `base not fetched`, `worktree add failed`, `budget`, or
`collection error` (the test could not load at base). The fails-at-HEAD result still
stands. To check by hand:

```bash
git worktree add --detach /tmp/base-check origin/<base>
cp <test> /tmp/base-check/<test>          # plus any new test-only fixtures
(cd /tmp/base-check && <test command for that file>)
git worktree remove --force /tmp/base-check
```

Then report `passes at base: manual`.

### caller-check-unavailable

The non-test caller search failed, or the symbol is not a plain identifier
(`unsupported symbol`). The finding stays INFORMATIONAL and nothing is proposed for
deletion. Run the search by hand to complete the evidence.

### unknown-test-value-bar-mode

A template used `{{TEST_VALUE_BAR:<mode>}}` with a mode other than
`plan|qa|audit`. Fix the placeholder or add the mode in
`scripts/resolvers/test-value.ts`.
