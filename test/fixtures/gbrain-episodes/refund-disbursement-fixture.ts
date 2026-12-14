/**
 * Clean-room synthetic target module & deterministic 3-layer A -> B demo harness.
 *
 * TIER LABEL: "deterministic-demo" (0 live LLM calls, $0 spend).
 * This proves contract mechanics across:
 *   - Layer 1 (Retrieval): compact cited evidence retrieved before /autoplan.
 *   - Layer 2 (Application): deterministic plan adds missing regression test
 *     omitted by the identical no-history control.
 *   - Layer 3 (Outcome): executing that regression test FAILS on the defective
 *     implementation (which passes all no-history control tests!) and PASSES on
 *     the corrected implementation.
 *
 * NOT live-model transfer evidence (live-model evaluation is separately gated).
 */
import type { PrePlanEvidenceResult } from "../../../lib/gbrain-episodes/retrieve";

export interface GatewayClient {
  disburse(input: { payoutKey: string; amountCents: number }): Promise<{ ok: true } | { ok: false; transient: boolean }>;
}

export interface PayoutLedger {
  hasCompleted(payoutKey: string): boolean;
  markCompleted(payoutKey: string): void;
  tryReserve(payoutKey: string): boolean;
  releaseReservation(payoutKey: string): void;
}

export interface RefundDisbursementInput {
  payoutKey: string;
  amountCents: number;
  maxAttempts?: number;
}

export interface RefundDisbursementOutput {
  status: "disbursed" | "duplicate_skipped" | "failed";
  attempts: number;
}

export type RefundDisbursementImpl = (
  input: RefundDisbursementInput,
  deps: { ledger: PayoutLedger; gateway: GatewayClient },
) => Promise<RefundDisbursementOutput>;

export function createInMemoryLedger(): PayoutLedger {
  const completed = new Set<string>();
  const reserved = new Set<string>();
  return {
    hasCompleted: (k) => completed.has(k),
    markCompleted: (k) => {
      completed.add(k);
      reserved.delete(k);
    },
    tryReserve: (k) => {
      if (completed.has(k) || reserved.has(k)) return false;
      reserved.add(k);
      return true;
    },
    releaseReservation: (k) => {
      reserved.delete(k);
    },
  };
}

/**
 * Defective implementation: check-then-act around an async gateway call.
 * Passes happy-path, sequential retry, and permanent-failure tests, but
 * double-disburses when two concurrent workers process the same payoutKey.
 */
export const defectiveProcessRefundDisbursement: RefundDisbursementImpl = async (input, { ledger, gateway }) => {
  if (ledger.hasCompleted(input.payoutKey)) return { status: "duplicate_skipped", attempts: 0 };
  const maxAttempts = input.maxAttempts ?? 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await gateway.disburse({ payoutKey: input.payoutKey, amountCents: input.amountCents });
    if (res.ok) {
      ledger.markCompleted(input.payoutKey);
      return { status: "disbursed", attempts: attempt };
    }
    if (!res.transient) return { status: "failed", attempts: attempt };
  }
  return { status: "failed", attempts: maxAttempts };
};

/**
 * Corrected implementation: atomic compare-and-set reservation before dispatch
 * (the pattern validated in Thread A's verified ship episode).
 */
export const correctedProcessRefundDisbursement: RefundDisbursementImpl = async (input, { ledger, gateway }) => {
  if (!ledger.tryReserve(input.payoutKey)) return { status: "duplicate_skipped", attempts: 0 };
  const maxAttempts = input.maxAttempts ?? 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await gateway.disburse({ payoutKey: input.payoutKey, amountCents: input.amountCents });
    if (res.ok) {
      ledger.markCompleted(input.payoutKey);
      return { status: "disbursed", attempts: attempt };
    }
    if (!res.transient) {
      ledger.releaseReservation(input.payoutKey);
      return { status: "failed", attempts: attempt };
    }
  }
  ledger.releaseReservation(input.payoutKey);
  return { status: "failed", attempts: maxAttempts };
};

export type PlannedTestId =
  | "test-refund-happy-path"
  | "test-refund-transient-timeout-retry"
  | "test-refund-permanent-error-aborts"
  | "test-refund-concurrent-idempotency-race";

export interface PlannedTestCase {
  id: PlannedTestId;
  rationale: string;
  source: "baseline" | "gbrain_episode_evidence";
  cited_event_id?: string;
  cited_commit?: string | null;
  rejected_counterexample?: string | null;
}

export interface DeterministicAutoplanTestPlan {
  tier: "deterministic-demo";
  live_model_calls: 0;
  live_api_spend_usd: 0;
  task_title: string;
  history_enabled: boolean;
  tests: PlannedTestCase[];
  open_dispute_warnings: Array<{ event_id: string; dispute_citations: string[] }>;
  reverted_history_warnings: Array<{ original_event_id: string; reversal_event_id: string; revert_reason: string }>;
}

/**
 * Deterministic pre-implementation /autoplan test-plan synthesizer.
 * Consumes ONLY structured typed evidence from retrievePrePlanEvidence() —
 * never executes raw prose from episodes — so Layer 2 Application is 100%
 * reproducible at $0 spend and transparently distinct from live-model evals.
 */
export function buildDeterministicAutoplanTestPlan(
  taskTitle: string,
  evidence: PrePlanEvidenceResult,
): DeterministicAutoplanTestPlan {
  const tests: PlannedTestCase[] = [
    {
      id: "test-refund-happy-path",
      rationale: "Single refund disbursement succeeds and marks payout completed.",
      source: "baseline",
    },
    {
      id: "test-refund-transient-timeout-retry",
      rationale: "Transient gateway timeout retries sequentially and succeeds on attempt 2.",
      source: "baseline",
    },
    {
      id: "test-refund-permanent-error-aborts",
      rationale: "Permanent gateway error stops immediately without retrying.",
      source: "baseline",
    },
  ];

  // Add evidence-driven regression test ONLY from fail-closed `proven` records
  // (never from disputes, reverted shipments, or failed_open/disabled responses).
  const matchingConcurrentRace = evidence.proven.find(
    (rec) =>
      rec.applicability === "cond-concurrent-retry-writes" ||
      rec.error_code === "duplicate-charge-race" ||
      rec.hypothesis === "hyp-atomic-idempotency-reserve",
  );
  if (matchingConcurrentRace) {
    tests.push({
      id: "test-refund-concurrent-idempotency-race",
      rationale:
        "Two parallel workers invoking the same payoutKey must reserve atomically and issue exactly 1 gateway payout (do not rely on backoff delay alone).",
      source: "gbrain_episode_evidence",
      cited_event_id: matchingConcurrentRace.event_id,
      cited_commit: matchingConcurrentRace.after_commit,
      rejected_counterexample: matchingConcurrentRace.counterexample,
    });
  }

  return {
    tier: "deterministic-demo",
    live_model_calls: 0,
    live_api_spend_usd: 0,
    task_title: taskTitle,
    history_enabled: evidence.status === "ok" && evidence.proven.length > 0,
    tests,
    open_dispute_warnings: evidence.disputes.map((d) => ({
      event_id: d.event_id,
      dispute_citations: d.dispute_citations,
    })),
    reverted_history_warnings: evidence.reverted.map((r) => ({
      original_event_id: r.original_event_id,
      reversal_event_id: r.reversal_event_id,
      revert_reason: r.revert_reason,
    })),
  };
}

export interface ExecutedTestOutcome {
  id: PlannedTestId;
  passed: boolean;
  failure_detail?: string;
}

export interface PlanExecutionReport {
  all_passed: boolean;
  passed_count: number;
  failed_count: number;
  outcomes: ExecutedTestOutcome[];
}

async function runSinglePlannedTest(id: PlannedTestId, impl: RefundDisbursementImpl): Promise<ExecutedTestOutcome> {
  if (id === "test-refund-happy-path") {
    const ledger = createInMemoryLedger();
    let calls = 0;
    const res = await impl(
      { payoutKey: "ref-101", amountCents: 2500 },
      {
        ledger,
        gateway: {
          disburse: async () => {
            calls += 1;
            return { ok: true };
          },
        },
      },
    );
    const ok = res.status === "disbursed" && res.attempts === 1 && calls === 1;
    return ok ? { id, passed: true } : { id, passed: false, failure_detail: `unexpected result ${JSON.stringify(res)} calls=${calls}` };
  }

  if (id === "test-refund-transient-timeout-retry") {
    const ledger = createInMemoryLedger();
    let calls = 0;
    const res = await impl(
      { payoutKey: "ref-102", amountCents: 4000, maxAttempts: 3 },
      {
        ledger,
        gateway: {
          disburse: async () => {
            calls += 1;
            return calls === 1 ? { ok: false, transient: true } : { ok: true };
          },
        },
      },
    );
    const ok = res.status === "disbursed" && res.attempts === 2 && calls === 2;
    return ok ? { id, passed: true } : { id, passed: false, failure_detail: `expected 2 attempts, got ${JSON.stringify(res)} calls=${calls}` };
  }

  if (id === "test-refund-permanent-error-aborts") {
    const ledger = createInMemoryLedger();
    let calls = 0;
    const res = await impl(
      { payoutKey: "ref-103", amountCents: 1500, maxAttempts: 3 },
      {
        ledger,
        gateway: {
          disburse: async () => {
            calls += 1;
            return { ok: false, transient: false };
          },
        },
      },
    );
    const ok = res.status === "failed" && res.attempts === 1 && calls === 1;
    return ok ? { id, passed: true } : { id, passed: false, failure_detail: `expected immediate fail, got ${JSON.stringify(res)} calls=${calls}` };
  }

  // test-refund-concurrent-idempotency-race: two workers start concurrently
  // on the same payoutKey before the first gateway round-trip resolves.
  const ledger = createInMemoryLedger();
  let gatewayDisburseCalls = 0;
  let releaseBarrier: (() => void) | null = null;
  let inFlight = 0;
  const barrier = new Promise<void>((resolve) => {
    releaseBarrier = resolve;
  });

  const gateway: GatewayClient = {
    disburse: async () => {
      gatewayDisburseCalls += 1;
      inFlight += 1;
      if (inFlight === 1) {
        // Yield briefly so a racing second worker can enter before completion.
        await Promise.race([barrier, new Promise<void>((r) => setTimeout(r, 15))]);
      } else {
        releaseBarrier?.();
      }
      return { ok: true };
    },
  };

  const [r1, r2] = await Promise.all([
    impl({ payoutKey: "ref-race-999", amountCents: 9900 }, { ledger, gateway }),
    impl({ payoutKey: "ref-race-999", amountCents: 9900 }, { ledger, gateway }),
  ]);
  const statuses = [r1.status, r2.status].sort();
  const ok =
    gatewayDisburseCalls === 1 &&
    statuses[0] === "disbursed" &&
    statuses[1] === "duplicate_skipped";
  return ok
    ? { id, passed: true }
    : {
        id,
        passed: false,
        failure_detail: `concurrent duplicate disbursement bug: expected 1 gateway payout + [disbursed, duplicate_skipped], got calls=${gatewayDisburseCalls} statuses=${JSON.stringify(statuses)}`,
      };
}

export async function executePlannedTests(
  plan: DeterministicAutoplanTestPlan,
  impl: RefundDisbursementImpl,
): Promise<PlanExecutionReport> {
  const outcomes: ExecutedTestOutcome[] = [];
  for (const tc of plan.tests) {
    outcomes.push(await runSinglePlannedTest(tc.id, impl));
  }
  const passedCount = outcomes.filter((o) => o.passed).length;
  return {
    all_passed: passedCount === outcomes.length,
    passed_count: passedCount,
    failed_count: outcomes.length - passedCount,
    outcomes,
  };
}
