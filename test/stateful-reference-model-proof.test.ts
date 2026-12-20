/**
 * Value: protects=rendered stateful-testing guidance across plan-eng-review, review, test-audit, and QM edition, plus executable red/green proof of the four fault classes; fails_when=a rendered consumer skill drops/weakens a clause or any named fault class fails to reproduce RED on broken and GREEN on fixed; why_new=first deterministic consumer-path and virtual-time reference-model proof suite; seam=none; no_claim=Part 2 exercises a self-contained keyless virtual-time lease model (no production library callers) as an executable worked proof of the four fault classes, trace minimization, and repeat-switch rule
 *
 * Executable keyless proof for shared stateful engineering/testing skill guidance:
 *   1. Rendered consumer-path verification scoped strictly to the stateful guidance
 *      section across Claude, Codex (.agents/skills), and QM edition outputs.
 *   2. Lightweight code-level independent reference model + deterministic virtual-time
 *      interleaving generator + trace minimizer proving minimized permanent regression
 *      traces reproduce the exact named observable failure (RED) on deliberately broken
 *      implementations and pass (GREEN) on the corrected implementation across:
 *        (a) conflict + expiry
 *        (b) cancellation + retries
 *        (c) starvation under continuous traffic
 *        (d) restart recovery
 *   3. Switch-on-first-repeat rule: switches from spot fixes to reference-model
 *      differential comparison on the first recurrence of any failure class.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';

const ROOT = path.resolve(import.meta.dir, '..');
const readText = (absPath: string) => fs.readFileSync(absPath, 'utf8').replace(/\r\n/g, '\n');

// ─── Part 1: Scoped rendered consumer-path verification ─────────────────────

const REQUIRED_CLAUSES: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: 'advisory with no new gate', pattern: /advisory — no new gate/i },
  { name: 'observable invariants', pattern: /externally observable invariants/i },
  { name: 'independent reference model', pattern: /small independent code-level reference model/i },
  { name: 'virtual-time interleavings', pattern: /deterministic virtual-time interleavings/i },
  { name: 'conflict + expiry', pattern: /\(a\) conflict \+ expiry/i },
  { name: 'cancellation + retries', pattern: /\(b\) cancellation \+ retries/i },
  { name: 'starvation under continuous traffic', pattern: /\(c\) starvation under continuous traffic/i },
  { name: 'restart recovery', pattern: /\(d\) restart recovery/i },
  { name: 'minimized permanent regression traces', pattern: /minimize failing traces into permanent regression tests/i },
  {
    name: 'red on broken, green on fix',
    pattern: /fail on broken behavior and pass on the fix|red on broken(?: behavior)?(?:,| and) green on (?:the )?fix/i,
  },
  {
    name: 'switch on first repeat failure class',
    pattern: /first repeat failure class \((?:the )?same invariant failing(?: again)? after a fix\)/i,
  },
  {
    name: 'reference-model comparison on switch',
    pattern: /switch (?:from spot fixes )?to (?:comparing against the reference model|reference-model comparison)/i,
  },
];

const INTERNAL_CODE_LEAK = /\b(?:GST|GSTA|FOUN|ENGFLOW|GEVA|GBRA)-\d+\b/;

function extractStatefulSection(content: string, startMarker: string): string {
  const start = content.indexOf(startMarker);
  expect(start, `missing stateful section marker "${startMarker}"`).toBeGreaterThan(-1);
  const rest = content.slice(start);
  const nextHeading = rest.indexOf('\n## ', startMarker.length);
  const nextPlaceholder = rest.indexOf('\n{{', startMarker.length);
  const nextBlankAfterPara = startMarker.startsWith('## ')
    ? rest.indexOf('\n\n## ', startMarker.length)
    : rest.indexOf('\n\n', startMarker.length);
  const candidates = [nextHeading, nextPlaceholder, nextBlankAfterPara].filter(i => i > 0);
  const end = candidates.length > 0 ? Math.min(...candidates) : rest.length;
  return rest.slice(0, end).replace(/\s+/g, ' ').trim();
}

describe('rendered consumer-path stateful testing guidance', () => {
  let renderedCodexDir = '';

  beforeAll(() => {
    renderedCodexDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-stateful-codex-'));
    const gen = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), 'run', 'scripts/gen-skill-docs.ts', '--host', 'codex', '--out-dir', renderedCodexDir],
      { cwd: ROOT, encoding: 'utf8', timeout: 120_000 },
    );
    if (gen.status !== 0) {
      throw new Error(`gen-skill-docs --host codex failed: ${gen.stderr || gen.stdout}`);
    }
  }, 60_000);

  afterAll(() => {
    if (renderedCodexDir) fs.rmSync(renderedCodexDir, { recursive: true, force: true });
  });

  test('plan-eng-review, review, test-audit, and QM edition render all clauses inside the stateful section itself', () => {
    const templateRefs: Array<{ label: string; file: string; placeholder: string }> = [
      {
        label: 'plan-eng-review template',
        file: path.join(ROOT, 'plan-eng-review/sections/review-sections.md.tmpl'),
        placeholder: '{{FLOW_AUDIT:plan}}',
      },
      {
        label: 'review template',
        file: path.join(ROOT, 'review/sections/full-workflow.md.tmpl'),
        placeholder: '{{FLOW_AUDIT:review-full}}',
      },
      {
        label: 'test-audit template',
        file: path.join(ROOT, 'test-audit/SKILL.md.tmpl'),
        placeholder: '{{FLOW_AUDIT:test-audit}}',
      },
    ];
    for (const { label, file, placeholder } of templateRefs) {
      expect(readText(file), `${label}: missing shared resolver placeholder ${placeholder}`).toContain(placeholder);
    }

    const consumerPaths: Array<{ label: string; file: string; marker: string }> = [
      {
        label: 'plan-eng-review Claude',
        file: path.join(ROOT, 'plan-eng-review/sections/review-sections.md'),
        marker: '**Stateful systems (advisory — no new gate):**',
      },
      {
        label: 'plan-eng-review Codex',
        file: path.join(renderedCodexDir, '.agents/skills/gstack-plan-eng-review/sections/review-sections.md'),
        marker: '**Stateful systems (advisory — no new gate):**',
      },
      {
        label: 'plan-eng-review QM',
        file: path.join(ROOT, 'qm/sandbox/skills/gstack-plan/SKILL.md'),
        marker: '**Stateful systems (advisory — no new gate):**',
      },
      {
        label: 'review Claude',
        file: path.join(ROOT, 'review/sections/full-workflow.md'),
        marker: '**Stateful changes (advisory — no new gate):**',
      },
      {
        label: 'review Codex',
        file: path.join(renderedCodexDir, '.agents/skills/gstack-review/sections/full-workflow.md'),
        marker: '**Stateful changes (advisory — no new gate):**',
      },
      {
        label: 'test-audit Claude',
        file: path.join(ROOT, 'test-audit/SKILL.md'),
        marker: '## Stateful test guidance (advisory — no new gate)',
      },
      {
        label: 'test-audit Codex',
        file: path.join(renderedCodexDir, '.agents/skills/gstack-test-audit/SKILL.md'),
        marker: '## Stateful test guidance (advisory — no new gate)',
      },
    ];

    for (const { label, file, marker } of consumerPaths) {
      expect(fs.existsSync(file), `missing rendered consumer file: ${label} (${file})`).toBe(true);
      const section = extractStatefulSection(readText(file), marker);
      for (const clause of REQUIRED_CLAUSES) {
        expect(section, `${label}: missing clause "${clause.name}" in stateful section`).toMatch(clause.pattern);
      }
      expect(section, `${label}: leaked internal tracking code`).not.toMatch(INTERNAL_CODE_LEAK);
    }
  });

  test('review keeps read-only posture in Step 4 and reinforces switch-on-first-repeat in Step 5d', () => {
    for (const file of [
      path.join(ROOT, 'review/sections/full-workflow.md'),
      path.join(renderedCodexDir, '.agents/skills/gstack-review/sections/full-workflow.md'),
    ]) {
      const content = readText(file);
      const step4Stateful = extractStatefulSection(content, '**Stateful changes (advisory — no new gate):**');
      expect(step4Stateful).toMatch(/Wait for Step 5d approval before writing tests/i);

      const step5d = content.slice(content.indexOf('### Step 5d: Apply user-approved fixes')).replace(/\s+/g, ' ');
      expect(step5d).toMatch(
        /first repeat failure class \(the same invariant failing again after a fix\), stop spot fixes and switch to comparing against a small independent reference model/i,
      );
    }
  });
});

// ─── Part 2: Virtual-time stateful harness & independent reference model ────

type Op =
  | { kind: 'submit'; jobId: string; resource: string }
  | { kind: 'acquire'; workerId: string; ttlMs: number }
  | { kind: 'complete'; jobId: string; fence: number | 'last_issued' }
  | { kind: 'cancel'; jobId: string }
  | { kind: 'tick'; deltaMs: number }
  | { kind: 'restart' };

type ConcreteOp = Exclude<Op, { kind: 'complete' }> | { kind: 'complete'; jobId: string; fence: number };

type AcquireResult =
  | { ok: true; jobId: string; resource: string; fence: number; expiresAt: number }
  | { ok: false; reason: 'empty' | 'all_locked' };

type OpResult =
  | { kind: 'submit'; status: 'queued' | 'duplicate' | 'rejected_cancelled' }
  | { kind: 'acquire'; result: AcquireResult }
  | { kind: 'complete'; status: 'completed' | 'stale_fence' | 'expired' | 'cancelled' | 'not_active' }
  | { kind: 'cancel'; status: 'cancelled' | 'already_terminal' | 'unknown' }
  | { kind: 'tick'; now: number }
  | { kind: 'restart'; status: 'restarted' };

interface LeaseEntry {
  jobId: string;
  resource: string;
  workerId: string;
  fence: number;
  expiresAt: number;
}

/**
 * Strictly externally observable surface (no internal tombstone sets or raw
 * queue internals): cancelled tombstones and queue fairness are observed solely
 * through operation return values and external invariants.
 */
interface ObservableSnapshot {
  now: number;
  activeLeases: Array<{ jobId: string; resource: string; fence: number; expiresAt: number }>;
  completedIds: string[];
}

interface LeaseQueueSubject {
  apply(op: ConcreteOp): OpResult;
  observe(): ObservableSnapshot;
}

interface PersistedState {
  now: number;
  nextFence: number;
  queue: Array<{ jobId: string; resource: string }>;
  active: LeaseEntry[];
  expiredJobs: string[];
  completed: string[];
  cancelled: string[];
}

type FaultMode = 'none' | 'conflict_expiry' | 'cancellation_retries' | 'starvation' | 'restart';

type NamedFailureKind =
  | 'stale_complete_after_expiry'
  | 'cancelled_job_resurrected_on_retry'
  | 'starvation_unbounded_wait'
  | 'post_restart_state_loss'
  | 'other_divergence';

/**
 * Small independent reference model (~65 lines): pure specification of a
 * virtual-time leased job queue with monotonic fencing, FIFO fairness,
 * terminal cancellation tombstones, and crash/restart durability.
 */
class ReferenceLeaseModel implements LeaseQueueSubject {
  private now = 0;
  private nextFence = 1;
  private queue: Array<{ jobId: string; resource: string }> = [];
  private active = new Map<string, LeaseEntry>();
  private expiredJobs = new Set<string>();
  private completed = new Set<string>();
  private cancelled = new Set<string>();

  private reapExpired(): void {
    for (const [jobId, lease] of this.active) {
      if (this.now >= lease.expiresAt) {
        this.active.delete(jobId);
        this.expiredJobs.add(jobId);
      }
    }
  }

  private lockedResources(): Set<string> {
    this.reapExpired();
    return new Set([...this.active.values()].map(l => l.resource));
  }

  apply(op: ConcreteOp): OpResult {
    switch (op.kind) {
      case 'tick':
        this.now += op.deltaMs;
        this.reapExpired();
        return { kind: 'tick', now: this.now };

      case 'submit':
        if (this.cancelled.has(op.jobId)) return { kind: 'submit', status: 'rejected_cancelled' };
        if (
          this.completed.has(op.jobId) ||
          this.active.has(op.jobId) ||
          this.expiredJobs.has(op.jobId) ||
          this.queue.some(q => q.jobId === op.jobId)
        ) {
          return { kind: 'submit', status: 'duplicate' };
        }
        this.queue.push({ jobId: op.jobId, resource: op.resource });
        return { kind: 'submit', status: 'queued' };

      case 'acquire': {
        const locked = this.lockedResources();
        if (this.queue.length === 0) return { kind: 'acquire', result: { ok: false, reason: 'empty' } };
        const idx = this.queue.findIndex(q => !locked.has(q.resource));
        if (idx === -1) return { kind: 'acquire', result: { ok: false, reason: 'all_locked' } };
        const [item] = this.queue.splice(idx, 1);
        const fence = this.nextFence++;
        const expiresAt = this.now + op.ttlMs;
        this.active.set(item!.jobId, {
          jobId: item!.jobId,
          resource: item!.resource,
          workerId: op.workerId,
          fence,
          expiresAt,
        });
        return {
          kind: 'acquire',
          result: { ok: true, jobId: item!.jobId, resource: item!.resource, fence, expiresAt },
        };
      }

      case 'complete': {
        this.reapExpired();
        if (this.cancelled.has(op.jobId)) return { kind: 'complete', status: 'cancelled' };
        if (this.expiredJobs.has(op.jobId)) return { kind: 'complete', status: 'expired' };
        const lease = this.active.get(op.jobId);
        if (!lease) return { kind: 'complete', status: 'not_active' };
        if (lease.fence !== op.fence) return { kind: 'complete', status: 'stale_fence' };
        this.active.delete(op.jobId);
        this.completed.add(op.jobId);
        return { kind: 'complete', status: 'completed' };
      }

      case 'cancel': {
        this.reapExpired();
        if (this.completed.has(op.jobId) || this.cancelled.has(op.jobId)) {
          return { kind: 'cancel', status: 'already_terminal' };
        }
        const qIdx = this.queue.findIndex(q => q.jobId === op.jobId);
        const wasActive = this.active.delete(op.jobId);
        const wasExpired = this.expiredJobs.delete(op.jobId);
        if (qIdx !== -1) this.queue.splice(qIdx, 1);
        if (qIdx === -1 && !wasActive && !wasExpired) return { kind: 'cancel', status: 'unknown' };
        this.cancelled.add(op.jobId);
        return { kind: 'cancel', status: 'cancelled' };
      }

      case 'restart':
        this.reapExpired();
        return { kind: 'restart', status: 'restarted' };
    }
  }

  observe(): ObservableSnapshot {
    this.reapExpired();
    return {
      now: this.now,
      activeLeases: [...this.active.values()]
        .map(({ jobId, resource, fence, expiresAt }) => ({ jobId, resource, fence, expiresAt }))
        .sort((a, b) => a.jobId.localeCompare(b.jobId)),
      completedIds: [...this.completed].sort(),
    };
  }
}

/**
 * Production-shaped implementation with durable JSON snapshot persistence and
 * injectable fault modes used strictly to prove red-on-broken vs green-on-fixed.
 */
class DurableLeaseQueue implements LeaseQueueSubject {
  private now = 0;
  private nextFence = 1;
  private queue: Array<{ jobId: string; resource: string }> = [];
  private active = new Map<string, LeaseEntry>();
  private expiredJobs = new Set<string>();
  private completed = new Set<string>();
  private cancelled = new Set<string>();
  private durableBlob = '';

  constructor(private readonly fault: FaultMode = 'none') {
    this.persist();
  }

  private persist(): void {
    const payload: PersistedState = {
      now: this.now,
      // Deliberate restart bug: omits durable fence counter and cancelled/expired tombstones.
      nextFence: this.fault === 'restart' ? 1 : this.nextFence,
      queue: this.queue.map(q => ({ ...q })),
      active: [...this.active.values()].map(l => ({ ...l })),
      expiredJobs: this.fault === 'restart' ? [] : [...this.expiredJobs],
      completed: [...this.completed],
      cancelled: this.fault === 'restart' ? [] : [...this.cancelled],
    };
    this.durableBlob = JSON.stringify(payload);
  }

  private reload(): void {
    const parsed = JSON.parse(this.durableBlob) as PersistedState;
    this.now = parsed.now;
    this.nextFence = parsed.nextFence;
    this.queue = parsed.queue.map(q => ({ ...q }));
    this.active = new Map(parsed.active.map(l => [l.jobId, { ...l }]));
    this.expiredJobs = new Set(parsed.expiredJobs);
    this.completed = new Set(parsed.completed);
    this.cancelled = new Set(parsed.cancelled);
    this.reapExpired();
  }

  private reapExpired(): void {
    for (const [jobId, lease] of this.active) {
      if (this.now >= lease.expiresAt) {
        this.active.delete(jobId);
        this.expiredJobs.add(jobId);
      }
    }
  }

  apply(op: ConcreteOp): OpResult {
    switch (op.kind) {
      case 'tick': {
        this.now += op.deltaMs;
        if (this.fault !== 'conflict_expiry') this.reapExpired();
        this.persist();
        return { kind: 'tick', now: this.now };
      }

      case 'submit': {
        if (this.cancelled.has(op.jobId)) return { kind: 'submit', status: 'rejected_cancelled' };
        if (
          this.completed.has(op.jobId) ||
          this.active.has(op.jobId) ||
          this.expiredJobs.has(op.jobId) ||
          this.queue.some(q => q.jobId === op.jobId)
        ) {
          return { kind: 'submit', status: 'duplicate' };
        }
        this.queue.push({ jobId: op.jobId, resource: op.resource });
        this.persist();
        return { kind: 'submit', status: 'queued' };
      }

      case 'acquire': {
        const locked = new Set(
          [...this.active.values()].filter(l => this.now < l.expiresAt).map(l => l.resource),
        );
        if (this.fault !== 'conflict_expiry') this.reapExpired();
        if (this.queue.length === 0) return { kind: 'acquire', result: { ok: false, reason: 'empty' } };

        // Deliberate starvation bug: scans LIFO from newest arrival, starving older queued work.
        let idx = -1;
        if (this.fault === 'starvation') {
          for (let i = this.queue.length - 1; i >= 0; i--) {
            if (!locked.has(this.queue[i]!.resource)) {
              idx = i;
              break;
            }
          }
        } else {
          idx = this.queue.findIndex(q => !locked.has(q.resource));
        }

        if (idx === -1) return { kind: 'acquire', result: { ok: false, reason: 'all_locked' } };
        const [item] = this.queue.splice(idx, 1);
        const fence = this.nextFence++;
        const expiresAt = this.now + op.ttlMs;
        this.active.set(item!.jobId, {
          jobId: item!.jobId,
          resource: item!.resource,
          workerId: op.workerId,
          fence,
          expiresAt,
        });
        this.persist();
        return {
          kind: 'acquire',
          result: { ok: true, jobId: item!.jobId, resource: item!.resource, fence, expiresAt },
        };
      }

      case 'complete': {
        if (this.fault === 'conflict_expiry') {
          // Deliberate conflict+expiry bug: after expiry and takeover on the same resource,
          // still lets the stale prior holder complete with its old fence token.
          const staleLease = this.active.get(op.jobId);
          const hasConflictingSuccessor =
            staleLease !== undefined &&
            this.now >= staleLease.expiresAt &&
            [...this.active.values()].some(
              l => l.jobId !== staleLease.jobId && l.resource === staleLease.resource && this.now < l.expiresAt,
            );
          if (staleLease && staleLease.fence === op.fence && hasConflictingSuccessor) {
            this.active.delete(op.jobId);
            this.completed.add(op.jobId);
            this.persist();
            return { kind: 'complete', status: 'completed' };
          }
        }
        this.reapExpired();
        if (this.cancelled.has(op.jobId)) return { kind: 'complete', status: 'cancelled' };
        if (this.expiredJobs.has(op.jobId)) return { kind: 'complete', status: 'expired' };
        const lease = this.active.get(op.jobId);
        if (!lease) return { kind: 'complete', status: 'not_active' };
        if (lease.fence !== op.fence) return { kind: 'complete', status: 'stale_fence' };
        this.active.delete(op.jobId);
        this.completed.add(op.jobId);
        this.persist();
        return { kind: 'complete', status: 'completed' };
      }

      case 'cancel': {
        this.reapExpired();
        if (this.completed.has(op.jobId) || this.cancelled.has(op.jobId)) {
          return { kind: 'cancel', status: 'already_terminal' };
        }
        const qIdx = this.queue.findIndex(q => q.jobId === op.jobId);
        const wasActive = this.active.delete(op.jobId);
        const wasExpired = this.expiredJobs.delete(op.jobId);
        if (qIdx !== -1) this.queue.splice(qIdx, 1);
        if (qIdx === -1 && !wasActive && !wasExpired) return { kind: 'cancel', status: 'unknown' };
        // Deliberate cancellation+retry bug: forgets to record cancelled tombstone.
        if (this.fault !== 'cancellation_retries') this.cancelled.add(op.jobId);
        this.persist();
        return { kind: 'cancel', status: 'cancelled' };
      }

      case 'restart': {
        this.reload();
        return { kind: 'restart', status: 'restarted' };
      }
    }
  }

  observe(): ObservableSnapshot {
    if (this.fault !== 'conflict_expiry') this.reapExpired();
    return {
      now: this.now,
      activeLeases: [...this.active.values()]
        .filter(l => this.now < l.expiresAt)
        .map(({ jobId, resource, fence, expiresAt }) => ({ jobId, resource, fence, expiresAt }))
        .sort((a, b) => a.jobId.localeCompare(b.jobId)),
      completedIds: [...this.completed].sort(),
    };
  }
}

interface DifferentialFailure {
  step: number;
  op: ConcreteOp;
  faultKind: NamedFailureKind;
  reason: string;
}

/**
 * Checks externally observable invariants AND step-by-step equivalence between
 * the implementation under test and the small independent reference model.
 *
 * For starvation detection under continuous traffic, tracks how many newer
 * arrivals overtake an already-queued unlocked job (bypassCount >= 2 triggers
 * `starvation_unbounded_wait`).
 */
function checkAgainstReferenceModel(
  makeSubject: () => LeaseQueueSubject,
  trace: readonly Op[],
  opts: { allowOrderBypassUntilStarvation?: boolean } = {},
): DifferentialFailure | null {
  const model = new ReferenceLeaseModel();
  const subject = makeSubject();
  let highestFence = 0;
  let restarted = false;
  const lastIssuedFence = new Map<string, number>();

  // Track queued jobs' arrival index and how many newer jobs overtake them while unlocked.
  let arrivalSeq = 0;
  const waitingArrival = new Map<string, { seq: number; resource: string; bypassedByNewer: number }>();

  for (let i = 0; i < trace.length; i++) {
    const rawOp = trace[i]!;
    const op: ConcreteOp =
      rawOp.kind === 'complete' && rawOp.fence === 'last_issued'
        ? { kind: 'complete', jobId: rawOp.jobId, fence: lastIssuedFence.get(rawOp.jobId) ?? 1 }
        : (rawOp as ConcreteOp);

    if (op.kind === 'restart') restarted = true;

    const expected = model.apply(op);
    const actual = subject.apply(op);

    if (expected.kind === 'acquire' && expected.result.ok) {
      lastIssuedFence.set(expected.result.jobId, expected.result.fence);
    }

    // Track external continuous-traffic starvation: an unlocked waiting job overtaken >= 2 times by newer arrivals.
    if (actual.kind === 'submit' && actual.status === 'queued' && op.kind === 'submit') {
      waitingArrival.set(op.jobId, { seq: arrivalSeq++, resource: op.resource, bypassedByNewer: 0 });
    } else if (actual.kind === 'cancel' && actual.status === 'cancelled' && op.kind === 'cancel') {
      waitingArrival.delete(op.jobId);
    } else if (actual.kind === 'acquire' && actual.result.ok) {
      const picked = waitingArrival.get(actual.result.jobId);
      waitingArrival.delete(actual.result.jobId);
      const lockedAfter = new Set(subject.observe().activeLeases.map(l => l.resource));
      if (picked) {
        for (const [waitingId, info] of waitingArrival) {
          if (info.seq < picked.seq && !lockedAfter.has(info.resource)) {
            info.bypassedByNewer += 1;
            if (info.bypassedByNewer >= 2) {
              return {
                step: i,
                op,
                faultKind: 'starvation_unbounded_wait',
                reason: `job ${waitingId} starved under continuous traffic (overtaken by ${info.bypassedByNewer} newer arrivals)`,
              };
            }
          }
        }
      }
    }

    if (actual.kind === 'acquire' && actual.result.ok) {
      if (actual.result.fence <= highestFence) {
        return {
          step: i,
          op,
          faultKind: restarted ? 'post_restart_state_loss' : 'other_divergence',
          reason: `fence monotonicity violated: ${actual.result.fence} <= ${highestFence}`,
        };
      }
      highestFence = actual.result.fence;
    }

    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      if (
        opts.allowOrderBypassUntilStarvation &&
        actual.kind === 'acquire' &&
        expected.kind === 'acquire' &&
        actual.result.ok &&
        expected.result.ok
      ) {
        // Defer pure pick-order difference until continuous arrivals prove starvation (bypass >= 2).
        continue;
      }

      let faultKind: NamedFailureKind = 'other_divergence';
      if (op.kind === 'complete' && expected.kind === 'complete' && expected.status === 'expired' && actual.kind === 'complete' && actual.status === 'completed') {
        faultKind = 'stale_complete_after_expiry';
      } else if (op.kind === 'submit' && expected.kind === 'submit' && expected.status === 'rejected_cancelled' && actual.kind === 'submit' && actual.status === 'queued') {
        faultKind = restarted ? 'post_restart_state_loss' : 'cancelled_job_resurrected_on_retry';
      }

      return {
        step: i,
        op,
        faultKind,
        reason: `result mismatch: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
      };
    }

    const expectedObs = model.observe();
    const actualObs = subject.observe();

    // External mutual-exclusion invariant: at most one active lease per resource.
    const seenResources = new Set<string>();
    for (const lease of actualObs.activeLeases) {
      if (seenResources.has(lease.resource)) {
        return {
          step: i,
          op,
          faultKind: 'other_divergence',
          reason: `mutual exclusion violated on resource ${lease.resource}`,
        };
      }
      seenResources.add(lease.resource);
    }

    if (!opts.allowOrderBypassUntilStarvation && JSON.stringify(actualObs) !== JSON.stringify(expectedObs)) {
      return {
        step: i,
        op,
        faultKind: 'other_divergence',
        reason: `observable state diverged: expected ${JSON.stringify(expectedObs)}, got ${JSON.stringify(actualObs)}`,
      };
    }
  }
  return null;
}

const EXPECTED_FAULT_KIND: Record<Exclude<FaultMode, 'none'>, NamedFailureKind> = {
  conflict_expiry: 'stale_complete_after_expiry',
  cancellation_retries: 'cancelled_job_resurrected_on_retry',
  starvation: 'starvation_unbounded_wait',
  restart: 'post_restart_state_loss',
};

function runNamedFaultCheck(faultClass: Exclude<FaultMode, 'none'>, trace: readonly Op[]): DifferentialFailure | null {
  return checkAgainstReferenceModel(() => new DurableLeaseQueue(faultClass), trace, {
    allowOrderBypassUntilStarvation: faultClass === 'starvation',
  });
}

/**
 * 1-minimal trace minimizer: strips irrelevant steps while strictly preserving
 * the exact named observable failure predicate.
 */
function minimizeTrace(trace: readonly Op[], fails: (candidate: readonly Op[]) => boolean): Op[] {
  let current = [...trace];
  if (!fails(current)) return current;

  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < current.length; i++) {
      const candidate = [...current.slice(0, i), ...current.slice(i + 1)];
      if (candidate.length > 0 && fails(candidate)) {
        current = candidate;
        changed = true;
        break;
      }
    }
  }
  return current;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generateDeterministicInterleaving(seed: number, length: number): Op[] {
  const rand = mulberry32(seed);
  const resources = ['rA', 'rB', 'rC'];
  const jobs = ['j1', 'j2', 'j3', 'j4', 'j5'];
  const ops: Op[] = [];
  for (let i = 0; i < length; i++) {
    const r = rand();
    const jobId = jobs[Math.floor(rand() * jobs.length)]!;
    const resource = resources[Math.floor(rand() * resources.length)]!;
    if (r < 0.28) {
      ops.push({ kind: 'submit', jobId, resource });
    } else if (r < 0.50) {
      ops.push({ kind: 'acquire', workerId: `w${Math.floor(rand() * 3) + 1}`, ttlMs: 50 });
    } else if (r < 0.66) {
      ops.push({ kind: 'tick', deltaMs: 25 * (Math.floor(rand() * 3) + 1) });
    } else if (r < 0.80) {
      ops.push({ kind: 'complete', jobId, fence: Math.floor(rand() * 5) + 1 });
    } else if (r < 0.91) {
      ops.push({ kind: 'cancel', jobId });
    } else {
      ops.push({ kind: 'restart' });
    }
  }
  return ops;
}

/**
 * Switch-on-first-repeat repair policy controller:
 *   - First occurrence of a failure class -> spot-fix
 *   - First repeat of any previously seen failure class -> reference-model-diff
 */
type RepairStrategy = 'spot-fix' | 'reference-model-diff';

function nextRepairStrategy(
  priorFailureClasses: readonly string[],
  currentFailureClass: string,
): { strategy: RepairStrategy; repeatCount: number } {
  const priorOccurrences = priorFailureClasses.filter(c => c === currentFailureClass).length;
  return {
    strategy: priorOccurrences >= 1 ? 'reference-model-diff' : 'spot-fix',
    repeatCount: priorOccurrences + 1,
  };
}

// Permanent minimized regression traces (one per fault class).
const MINIMIZED_REGRESSION_TRACES: Record<Exclude<FaultMode, 'none'>, readonly Op[]> = {
  conflict_expiry: [
    { kind: 'submit', jobId: 'j1', resource: 'rA' },
    { kind: 'submit', jobId: 'j2', resource: 'rA' },
    { kind: 'acquire', workerId: 'w1', ttlMs: 50 },
    { kind: 'tick', deltaMs: 50 },
    { kind: 'acquire', workerId: 'w2', ttlMs: 50 },
    { kind: 'complete', jobId: 'j1', fence: 'last_issued' },
  ],
  cancellation_retries: [
    { kind: 'submit', jobId: 'j1', resource: 'rA' },
    { kind: 'cancel', jobId: 'j1' },
    { kind: 'submit', jobId: 'j1', resource: 'rA' },
  ],
  starvation: [
    { kind: 'submit', jobId: 'older', resource: 'rA' },
    { kind: 'submit', jobId: 'newer-1', resource: 'rB' },
    { kind: 'acquire', workerId: 'w1', ttlMs: 50 },
    { kind: 'submit', jobId: 'newer-2', resource: 'rC' },
    { kind: 'acquire', workerId: 'w1', ttlMs: 50 },
  ],
  restart: [
    { kind: 'submit', jobId: 'j1', resource: 'rA' },
    { kind: 'cancel', jobId: 'j1' },
    { kind: 'restart' },
    { kind: 'submit', jobId: 'j1', resource: 'rA' },
  ],
};

describe('stateful reference-model red/green regression proof (keyless, virtual-time)', () => {
  const faultClasses: Array<Exclude<FaultMode, 'none'>> = [
    'conflict_expiry',
    'cancellation_retries',
    'starvation',
    'restart',
  ];

  for (const faultClass of faultClasses) {
    test(`minimized permanent regression trace for ${faultClass}: RED with named fault on broken, GREEN on corrected`, () => {
      const trace = MINIMIZED_REGRESSION_TRACES[faultClass];

      // Prove RED on deliberately broken implementation with the exact named observable failure
      const brokenFailure = runNamedFaultCheck(faultClass, trace);
      expect(brokenFailure, `expected ${faultClass} trace to fail on broken impl`).not.toBeNull();
      expect(brokenFailure!.faultKind).toBe(EXPECTED_FAULT_KIND[faultClass]);
      expect(brokenFailure!.step).toBe(trace.length - 1);

      // Prove GREEN on corrected implementation (strict mode: zero mismatches, zero starvation)
      const fixedFailure = checkAgainstReferenceModel(() => new DurableLeaseQueue('none'), trace);
      expect(fixedFailure, `expected ${faultClass} trace to pass on corrected impl`).toBeNull();
    });
  }

  test('trace minimizer shrinks noisy virtual-time interleavings into 1-minimal reproducers preserving each named fault', () => {
    const noisyPrefix: Op[] = [
      { kind: 'submit', jobId: 'bg1', resource: 'rBg1' },
      { kind: 'tick', deltaMs: 10 },
      { kind: 'acquire', workerId: 'wBg', ttlMs: 100 },
      { kind: 'complete', jobId: 'bg1', fence: 'last_issued' },
      { kind: 'tick', deltaMs: 15 },
      { kind: 'submit', jobId: 'bg2', resource: 'rBg2' },
      { kind: 'cancel', jobId: 'bg2' },
      { kind: 'tick', deltaMs: 5 },
    ];
    const noisySuffix: Op[] = [
      { kind: 'tick', deltaMs: 10 },
      { kind: 'submit', jobId: 'bg3', resource: 'rBg3' },
      { kind: 'tick', deltaMs: 10 },
    ];

    for (const faultClass of faultClasses) {
      const core = MINIMIZED_REGRESSION_TRACES[faultClass];
      const noisy: Op[] = [...noisyPrefix, ...core, ...noisySuffix];
      const reproducesNamedFault = (candidate: readonly Op[]) =>
        runNamedFaultCheck(faultClass, candidate)?.faultKind === EXPECTED_FAULT_KIND[faultClass];

      expect(reproducesNamedFault(noisy)).toBe(true);
      const shrunk = minimizeTrace(noisy, reproducesNamedFault);

      // Strictly smaller than noisy trace, matches exact minimal length, preserves named fault on broken, GREEN on fixed.
      expect(shrunk.length).toBeLessThan(noisy.length);
      expect(shrunk.length).toBe(core.length);
      expect(reproducesNamedFault(shrunk)).toBe(true);
      expect(checkAgainstReferenceModel(() => new DurableLeaseQueue('none'), shrunk)).toBeNull();

      // Verify 1-minimality: dropping any single step stops reproducing the named fault.
      for (let i = 0; i < shrunk.length; i++) {
        const oneLess = [...shrunk.slice(0, i), ...shrunk.slice(i + 1)];
        expect(oneLess.length === 0 || !reproducesNamedFault(oneLess)).toBe(true);
      }
    }
  });

  test('200 seeded deterministic virtual-time interleavings (5,000 steps) match the independent reference model', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const trace = generateDeterministicInterleaving(seed, 25);
      const failure = checkAgainstReferenceModel(() => new DurableLeaseQueue('none'), trace);
      expect(failure, `seed ${seed} diverged from reference model`).toBeNull();
    }
  });

  test('switch-on-first-repeat rule transitions from spot-fix to reference-model-diff on first recurrence', () => {
    const history: string[] = [];

    const firstConflict = nextRepairStrategy(history, 'conflict_expiry');
    expect(firstConflict).toEqual({ strategy: 'spot-fix', repeatCount: 1 });
    history.push('conflict_expiry');

    // A distinct failure class still starts with a targeted spot fix.
    const firstRestart = nextRepairStrategy(history, 'restart');
    expect(firstRestart).toEqual({ strategy: 'spot-fix', repeatCount: 1 });
    history.push('restart');

    // First repeat of conflict_expiry immediately switches to reference-model comparison.
    const repeatConflict = nextRepairStrategy(history, 'conflict_expiry');
    expect(repeatConflict).toEqual({ strategy: 'reference-model-diff', repeatCount: 2 });
    history.push('conflict_expiry');

    // First repeat of restart also switches immediately.
    const repeatRestart = nextRepairStrategy(history, 'restart');
    expect(repeatRestart).toEqual({ strategy: 'reference-model-diff', repeatCount: 2 });
  });
});
