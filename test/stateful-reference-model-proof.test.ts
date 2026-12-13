/**
 * Executable keyless proof for shared stateful engineering/testing skill guidance:
 *   1. Rendered consumer-path verification across Claude, Codex (.agents/skills),
 *      and QM edition outputs (ensuring all executable clauses render cleanly and
 *      pinned specialist briefs remain untouched).
 *   2. Lightweight code-level independent reference model + deterministic virtual-time
 *      interleaving generator + trace minimizer proving minimized permanent regression
 *      traces fail (RED) on deliberately broken implementations and pass (GREEN) on
 *      the corrected implementation across all four fault classes:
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

// ─── Part 1: Rendered consumer-path verification ────────────────────────────

const REQUIRED_CLAUSES: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: 'observable invariants', pattern: /externally observable invariants/i },
  { name: 'independent reference model', pattern: /small independent code-level reference model/i },
  { name: 'virtual-time interleavings', pattern: /deterministic virtual-time interleavings/i },
  { name: 'conflict + expiry', pattern: /\(a\) conflict \+ expiry/i },
  { name: 'cancellation + retries', pattern: /\(b\) cancellation \+ retries/i },
  { name: 'starvation under continuous traffic', pattern: /\(c\) starvation under continuous traffic/i },
  { name: 'restart recovery', pattern: /\(d\) restart recovery/i },
  { name: 'minimized permanent regression traces', pattern: /minimize failing traces into permanent regression tests/i },
  { name: 'red on broken, green on fix', pattern: /fail on the broken behavior and pass on the fix|red on broken behavior(?:,| and) green on (?:the )?fix/i },
  { name: 'switch on first repeat failure class', pattern: /first repeat failure class, stop spot fixes and switch to/i },
  { name: 'advisory framing', pattern: /advisory/i },
];

const INTERNAL_CODE_LEAK = /\b(?:GST|GSTA|FOUN|ENGFLOW|GEVA|GBRA)-\d+\b/;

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
  });

  afterAll(() => {
    if (renderedCodexDir) fs.rmSync(renderedCodexDir, { recursive: true, force: true });
  });

  test('plan-eng-review, review, test-audit, and QM edition render all executable clauses across Claude and Codex', () => {
    const consumerPaths = [
      { label: 'plan-eng-review template', file: path.join(ROOT, 'plan-eng-review/sections/review-sections.md.tmpl') },
      { label: 'plan-eng-review Claude', file: path.join(ROOT, 'plan-eng-review/sections/review-sections.md') },
      { label: 'plan-eng-review Codex', file: path.join(renderedCodexDir, '.agents/skills/gstack-plan-eng-review/sections/review-sections.md') },
      { label: 'plan-eng-review QM', file: path.join(ROOT, 'qm/sandbox/skills/gstack-plan/SKILL.md') },
      { label: 'review template', file: path.join(ROOT, 'review/sections/full-workflow.md.tmpl') },
      { label: 'review Claude', file: path.join(ROOT, 'review/sections/full-workflow.md') },
      { label: 'review Codex', file: path.join(renderedCodexDir, '.agents/skills/gstack-review/sections/full-workflow.md') },
      { label: 'test-audit template', file: path.join(ROOT, 'test-audit/SKILL.md.tmpl') },
      { label: 'test-audit Claude', file: path.join(ROOT, 'test-audit/SKILL.md') },
      { label: 'test-audit Codex', file: path.join(renderedCodexDir, '.agents/skills/gstack-test-audit/SKILL.md') },
    ];

    for (const { label, file } of consumerPaths) {
      expect(fs.existsSync(file), `missing rendered consumer file: ${label} (${file})`).toBe(true);
      const flat = readText(file).replace(/\s+/g, ' ');
      for (const clause of REQUIRED_CLAUSES) {
        expect(flat, `${label}: missing clause "${clause.name}"`).toMatch(clause.pattern);
      }
      expect(flat, `${label}: leaked internal tracking code`).not.toMatch(INTERNAL_CODE_LEAK);
    }
  });

  test('review/sections/full-workflow.md reinforces switch-on-first-repeat during Step 5d fix cycles', () => {
    for (const file of [
      path.join(ROOT, 'review/sections/full-workflow.md'),
      path.join(renderedCodexDir, '.agents/skills/gstack-review/sections/full-workflow.md'),
    ]) {
      const content = readText(file);
      const step5d = content.slice(content.indexOf('### Step 5d: Apply user-approved fixes'));
      expect(step5d.replace(/\s+/g, ' ')).toMatch(
        /first repeat failure class stop spot fixes and switch to comparing against a small independent reference model/i,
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

interface ObservableSnapshot {
  now: number;
  queuedIds: string[];
  activeLeases: Array<{ jobId: string; resource: string; fence: number; expiresAt: number }>;
  completedIds: string[];
  cancelledIds: string[];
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
      queuedIds: this.queue.map(q => q.jobId),
      activeLeases: [...this.active.values()]
        .map(({ jobId, resource, fence, expiresAt }) => ({ jobId, resource, fence, expiresAt }))
        .sort((a, b) => a.jobId.localeCompare(b.jobId)),
      completedIds: [...this.completed].sort(),
      cancelledIds: [...this.cancelled].sort(),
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
      // Deliberate restart bug: omits durable fence counter and cancelled tombstones.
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
      queuedIds: this.queue.map(q => q.jobId),
      activeLeases: [...this.active.values()]
        .filter(l => this.now < l.expiresAt)
        .map(({ jobId, resource, fence, expiresAt }) => ({ jobId, resource, fence, expiresAt }))
        .sort((a, b) => a.jobId.localeCompare(b.jobId)),
      completedIds: [...this.completed].sort(),
      cancelledIds: [...this.cancelled].sort(),
    };
  }
}

interface DifferentialFailure {
  step: number;
  op: Op;
  reason: string;
}

/**
 * Checks externally observable invariants AND step-by-step equivalence between
 * the implementation under test and the small independent reference model.
 */
function checkAgainstReferenceModel(
  makeSubject: () => LeaseQueueSubject,
  trace: readonly Op[],
): DifferentialFailure | null {
  const model = new ReferenceLeaseModel();
  const subject = makeSubject();
  let highestFence = 0;
  const lastIssuedFence = new Map<string, number>();

  for (let i = 0; i < trace.length; i++) {
    const rawOp = trace[i]!;
    const op: ConcreteOp =
      rawOp.kind === 'complete' && rawOp.fence === 'last_issued'
        ? { kind: 'complete', jobId: rawOp.jobId, fence: lastIssuedFence.get(rawOp.jobId) ?? 1 }
        : (rawOp as ConcreteOp);
    const expected = model.apply(op);
    const actual = subject.apply(op);
    if (expected.kind === 'acquire' && expected.result.ok) {
      lastIssuedFence.set(expected.result.jobId, expected.result.fence);
    }

    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      return {
        step: i,
        op,
        reason: `result mismatch: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
      };
    }

    if (actual.kind === 'acquire' && actual.result.ok) {
      if (actual.result.fence <= highestFence) {
        return {
          step: i,
          op,
          reason: `fence monotonicity violated: ${actual.result.fence} <= ${highestFence}`,
        };
      }
      highestFence = actual.result.fence;
    }

    const expectedObs = model.observe();
    const actualObs = subject.observe();

    // External mutual-exclusion invariant: at most one active lease per resource.
    const seenResources = new Set<string>();
    for (const lease of actualObs.activeLeases) {
      if (seenResources.has(lease.resource)) {
        return { step: i, op, reason: `mutual exclusion violated on resource ${lease.resource}` };
      }
      seenResources.add(lease.resource);
    }

    if (JSON.stringify(actualObs) !== JSON.stringify(expectedObs)) {
      return {
        step: i,
        op,
        reason: `observable state diverged: expected ${JSON.stringify(expectedObs)}, got ${JSON.stringify(actualObs)}`,
      };
    }
  }
  return null;
}

/**
 * 1-minimal trace minimizer: strips irrelevant steps until removing any single
 * remaining operation stops reproducing the reference-model divergence.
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
    { kind: 'acquire', workerId: 'w1', ttlMs: 50 },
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
    { kind: 'acquire', workerId: 'w1', ttlMs: 50 },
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
    test(`minimized permanent regression trace for ${faultClass}: RED on broken, GREEN on corrected`, () => {
      const trace = MINIMIZED_REGRESSION_TRACES[faultClass];

      // Prove RED on deliberately broken implementation
      const brokenFailure = checkAgainstReferenceModel(() => new DurableLeaseQueue(faultClass), trace);
      expect(brokenFailure, `expected ${faultClass} trace to fail on broken impl`).not.toBeNull();

      // Prove GREEN on corrected implementation
      const fixedFailure = checkAgainstReferenceModel(() => new DurableLeaseQueue('none'), trace);
      expect(fixedFailure, `expected ${faultClass} trace to pass on corrected impl`).toBeNull();
    });
  }

  test('trace minimizer shrinks noisy virtual-time interleavings into 1-minimal reproducers across all 4 fault classes', () => {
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
      const failsOnBroken = (candidate: readonly Op[]) =>
        checkAgainstReferenceModel(() => new DurableLeaseQueue(faultClass), candidate) !== null;

      expect(failsOnBroken(noisy)).toBe(true);
      const shrunk = minimizeTrace(noisy, failsOnBroken);

      // Strictly smaller than the noisy trace, still reproduces RED on broken, passes GREEN on fixed.
      expect(shrunk.length).toBeLessThan(noisy.length);
      expect(shrunk.length).toBeLessThanOrEqual(core.length);
      expect(failsOnBroken(shrunk)).toBe(true);
      expect(checkAgainstReferenceModel(() => new DurableLeaseQueue('none'), shrunk)).toBeNull();

      // Verify 1-minimality: dropping any single step no longer reproduces the failure.
      for (let i = 0; i < shrunk.length; i++) {
        const oneLess = [...shrunk.slice(0, i), ...shrunk.slice(i + 1)];
        expect(oneLess.length === 0 || !failsOnBroken(oneLess)).toBe(true);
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
