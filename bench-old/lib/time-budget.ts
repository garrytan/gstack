/**
 * Explicit deterministic time-budget guard shared across standalone /review,
 * /learn, and standalone outside-voice launchers (GSTACK_DEADLINE_EPOCH +
 * GSTACK_TIME_BUDGET=off). Inactive when GSTACK_DEADLINE_EPOCH is unset.
 */

export const DEADLINE_EPOCH_RE = /^[1-9][0-9]{8,10}$/;
export const TIME_BUDGET_SKIP_THRESHOLD_S = 120;
export const TIME_BUDGET_LOW_THRESHOLD_S = 300;
export const OUTSIDE_VOICE_RESERVE_S = 180;
export const OUTSIDE_VOICE_MIN_CALL_S = 60;

export const INVALID_DEADLINE_LINE =
  'TIME_BUDGET: off reason=invalid source=GSTACK_DEADLINE_EPOCH (expected Unix epoch seconds); fix: export GSTACK_DEADLINE_EPOCH=$(( $(date +%s) + 1200 ))';

export type TimeBudgetState = 'inactive' | 'off' | 'invalid' | 'skip' | 'low' | 'normal';

export interface TimeBudgetEvaluation {
  state: TimeBudgetState;
  remainingS?: number;
  source?: 'GSTACK_DEADLINE_EPOCH';
  statusLine?: string;
}

export interface OutsideDeadlineClamp {
  skip: boolean;
  clampedTimeoutMs: number;
  remainingS?: number;
  reason?: 'time_budget';
}

export function evaluateTimeBudget(
  env: NodeJS.ProcessEnv = process.env,
  nowEpochS = Math.floor(Date.now() / 1000),
): TimeBudgetEvaluation {
  if ((env.GSTACK_TIME_BUDGET ?? '').trim().toLowerCase() === 'off') {
    return { state: 'off' };
  }
  const raw = env.GSTACK_DEADLINE_EPOCH;
  if (raw === undefined || raw === '') {
    return { state: 'inactive' };
  }
  if (!DEADLINE_EPOCH_RE.test(raw)) {
    return {
      state: 'invalid',
      source: 'GSTACK_DEADLINE_EPOCH',
      statusLine: INVALID_DEADLINE_LINE,
    };
  }
  const remainingS = Math.max(0, Number(raw) - nowEpochS);
  const state: 'skip' | 'low' | 'normal' =
    remainingS <= TIME_BUDGET_SKIP_THRESHOLD_S
      ? 'skip'
      : remainingS <= TIME_BUDGET_LOW_THRESHOLD_S
        ? 'low'
        : 'normal';
  return {
    state,
    remainingS,
    source: 'GSTACK_DEADLINE_EPOCH',
    statusLine: `TIME_BUDGET: ${state} remaining=${remainingS}s source=GSTACK_DEADLINE_EPOCH`,
  };
}

export function clampOutsideTimeoutMs(
  requestedTimeoutMs: number,
  env: NodeJS.ProcessEnv = process.env,
  nowEpochS = Math.floor(Date.now() / 1000),
): OutsideDeadlineClamp {
  const budget = evaluateTimeBudget(env, nowEpochS);
  if (budget.state === 'inactive' || budget.state === 'off' || budget.state === 'invalid') {
    return { skip: false, clampedTimeoutMs: requestedTimeoutMs };
  }
  const remainingS = budget.remainingS ?? 0;
  const availableS = remainingS - OUTSIDE_VOICE_RESERVE_S;
  if (availableS < OUTSIDE_VOICE_MIN_CALL_S) {
    return { skip: true, clampedTimeoutMs: 0, remainingS, reason: 'time_budget' };
  }
  return {
    skip: false,
    clampedTimeoutMs: Math.min(requestedTimeoutMs, availableS * 1000),
    remainingS,
  };
}
