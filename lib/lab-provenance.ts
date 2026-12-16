/**
 * lab-provenance — two-way tool-vs-work runtime attribution and authority guards.
 *
 * Invariant: rolling back an experimental gstack ("lab") must NEVER roll back
 * user work or review history, and running a lab must NEVER silently overwrite
 * stable tool metadata, erase stable stop locks, demote stable CRITICALs, or
 * write unsupported schema versions into shared $HOME/.gstack ledgers.
 */
import * as fs from 'node:fs';

export const LAB_ACTIVE_ENV = 'GSTACK_LAB_ACTIVE';
export const LAB_HEAD_ENV = 'GSTACK_LAB_HEAD';
export const TOOL_SHA_ENV = 'GSTACK_TOOL_SHA';

export const LAB_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const GIT_SHA40_RE = /^[0-9a-f]{40}$/;

export const SUPPORTED_APPROVAL_SCHEMA_VERSION = 1 as const;
export const SUPPORTED_BRANCH_LEDGER_VERSION = 1 as const;

export const PROVENANCE_SPOOF_KEYS = [
  'tool_channel',
  'tool_sha',
  'lab_name',
  'tool_provenance',
] as const;

export type ToolChannel = 'stable' | 'lab';
export type ProvenanceEnv = Record<string, string | undefined>;

export interface ToolProvenance {
  channel: ToolChannel;
  tool_sha?: string;
  lab_name?: string;
}

export interface StampedProvenanceFields {
  tool_channel?: ToolChannel;
  tool_sha?: string;
  lab_name?: string;
}

export function isValidLabName(value: unknown): value is string {
  return typeof value === 'string' && LAB_NAME_RE.test(value);
}

export function normalizeToolSha(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const lower = value.trim().toLowerCase();
  return GIT_SHA40_RE.test(lower) ? lower : undefined;
}

/**
 * Resolve the active tool channel and commit SHA from environment variables.
 * Fail-closed: any non-empty GSTACK_LAB_ACTIVE marks channel="lab" (never
 * silently escalating a malformed lab env value to "stable" authority).
 */
export function resolveToolProvenance(env: ProvenanceEnv = process.env): ToolProvenance {
  const rawLab = typeof env[LAB_ACTIVE_ENV] === 'string' ? env[LAB_ACTIVE_ENV]!.trim() : '';
  const toolSha = normalizeToolSha(env[LAB_HEAD_ENV]) ?? normalizeToolSha(env[TOOL_SHA_ENV]);
  if (rawLab.length > 0) {
    return {
      channel: 'lab',
      lab_name: isValidLabName(rawLab) ? rawLab : 'invalid',
      ...(toolSha ? { tool_sha: toolSha } : {}),
    };
  }
  return {
    channel: 'stable',
    ...(toolSha ? { tool_sha: toolSha } : {}),
  };
}

export function isLabSession(env: ProvenanceEnv = process.env): boolean {
  return resolveToolProvenance(env).channel === 'lab';
}

/**
 * Return flat JSON-safe provenance fields to stamp onto a newly written record.
 * Ordinary stable sessions without GSTACK_TOOL_SHA emit {} so legacy stable
 * rows remain byte-compatible with existing fixtures.
 */
export function stampToolProvenance(env: ProvenanceEnv = process.env): StampedProvenanceFields {
  const prov = resolveToolProvenance(env);
  if (prov.channel === 'lab') {
    return {
      tool_channel: 'lab',
      ...(prov.lab_name ? { lab_name: prov.lab_name } : {}),
      ...(prov.tool_sha ? { tool_sha: prov.tool_sha } : {}),
    };
  }
  if (prov.tool_sha) {
    return {
      tool_channel: 'stable',
      tool_sha: prov.tool_sha,
    };
  }
  return {};
}

/** Parse flat or nested provenance fields from any persisted JSON record. */
export function parseRecordProvenance(row: unknown): ToolProvenance | null {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const rec = row as Record<string, unknown>;
  const nested = rec.tool_provenance && typeof rec.tool_provenance === 'object' && !Array.isArray(rec.tool_provenance)
    ? (rec.tool_provenance as Record<string, unknown>)
    : null;
  const rawChannel = rec.tool_channel ?? nested?.channel ?? nested?.tool_channel;
  const rawLab = rec.lab_name ?? nested?.lab_name;
  const rawSha = rec.tool_sha ?? nested?.tool_sha;

  if (rawChannel === undefined && rawLab === undefined && rawSha === undefined) return null;
  const channel: ToolChannel = rawChannel === 'lab' || (typeof rawLab === 'string' && rawLab.trim().length > 0)
    ? 'lab'
    : 'stable';
  const labName = typeof rawLab === 'string' && rawLab.trim().length > 0
    ? (isValidLabName(rawLab.trim()) ? rawLab.trim() : 'invalid')
    : undefined;
  const toolSha = normalizeToolSha(rawSha);
  return {
    channel,
    ...(labName ? { lab_name: labName } : {}),
    ...(toolSha ? { tool_sha: toolSha } : {}),
  };
}

/**
 * True iff a persisted record was produced by an experimental lab session.
 * Legacy rows carrying no provenance fields are treated as stable.
 */
export function isLabOriginatedRecord(row: unknown): boolean {
  return parseRecordProvenance(row)?.channel === 'lab';
}

/** Return flat provenance fields extracted from an existing record when lab-originated. */
export function extractRoundProvenance(row: unknown): StampedProvenanceFields {
  const prov = parseRecordProvenance(row);
  if (!prov || prov.channel !== 'lab') return {};
  return {
    tool_channel: 'lab',
    ...(prov.lab_name ? { lab_name: prov.lab_name } : {}),
    ...(prov.tool_sha ? { tool_sha: prov.tool_sha } : {}),
  };
}

/**
 * Stable readers treat lab-originated clearances, demotions, and approvals as
 * non-authoritative; lab readers can observe both lab and stable rows.
 */
export function isAuthoritativeForChannel(row: unknown, readerEnv: ProvenanceEnv = process.env): boolean {
  if (!isLabOriginatedRecord(row)) return true;
  return isLabSession(readerEnv);
}

/** Explicit schema-version guard for shared approval ledger rows (expected v1). */
export function validateApprovalSchemaVersion(
  obj: Record<string, unknown>,
  filePath?: string,
): { ok: true } | { ok: false; error: string } {
  if (obj.schema_version === SUPPORTED_APPROVAL_SCHEMA_VERSION) return { ok: true };
  const loc = filePath ? ` in ${filePath}` : '';
  return {
    ok: false,
    error: `unsupported approval schema_version=${String(obj.schema_version)} (expected ${SUPPORTED_APPROVAL_SCHEMA_VERSION}; possible experimental lab write)${loc}`,
  };
}

export interface GuardedLedgerShape {
  v?: unknown;
  rounds?: unknown[];
  stops?: unknown[];
  external_prior_stop_locked?: unknown;
}

function stopIdentityKey(stop: unknown): string {
  if (!stop || typeof stop !== 'object') return '';
  const s = stop as Record<string, unknown>;
  return `${String(s.at ?? '')}|${String(s.head ?? '')}|${String(s.tree ?? '')}|${String(s.reason ?? '')}`;
}

/**
 * Enforce two-way ledger safety before persisting a shared branch round ledger:
 *  1. Reject unsupported ledger schema versions (v !== 1) fail-closed.
 *  2. Under a lab session, never erase an existing stable external_prior_stop_locked
 *     latch or delete existing stable-originated stop records, and stamp newly
 *     added unattributed round/stop entries with lab provenance.
 */
export function guardBranchLedgerWrite<T extends GuardedLedgerShape>(
  file: string,
  nextLedger: T,
  env: ProvenanceEnv = process.env,
): T {
  if (nextLedger.v !== SUPPORTED_BRANCH_LEDGER_VERSION) {
    throw new Error(
      `LAB_SCHEMA_VERSION_UNSUPPORTED: refusing to write branch review ledger v=${String(nextLedger.v)} (expected ${SUPPORTED_BRANCH_LEDGER_VERSION}) to ${file}`,
    );
  }
  const prov = stampToolProvenance(env);
  if (prov.tool_channel !== 'lab') return nextLedger;

  let existing: GuardedLedgerShape | null = null;
  if (fs.existsSync(file)) {
    try {
      const raw = fs.readFileSync(file, 'utf8').trim();
      if (raw) existing = JSON.parse(raw) as GuardedLedgerShape;
    } catch {
      // Unreadable pre-existing file is handled by the caller's read path; do not mask here.
      existing = null;
    }
  }

  if (existing && existing.external_prior_stop_locked === true) {
    nextLedger.external_prior_stop_locked = true;
  }

  const existingStopKeys = new Set<string>();
  const preservedStableStops: unknown[] = [];
  if (existing && Array.isArray(existing.stops)) {
    for (const s of existing.stops) {
      const key = stopIdentityKey(s);
      if (key) existingStopKeys.add(key);
      if (!isLabOriginatedRecord(s)) preservedStableStops.push(s);
    }
  }

  if (Array.isArray(nextLedger.stops)) {
    const nextKeys = new Set(nextLedger.stops.map(stopIdentityKey));
    for (const stop of nextLedger.stops) {
      if (stop && typeof stop === 'object' && !Array.isArray(stop)) {
        const key = stopIdentityKey(stop);
        if (!existingStopKeys.has(key) && parseRecordProvenance(stop) === null) {
          Object.assign(stop, prov);
        }
      }
    }
    for (const stableStop of preservedStableStops) {
      const key = stopIdentityKey(stableStop);
      if (!nextKeys.has(key)) {
        nextLedger.stops.unshift(stableStop);
        nextKeys.add(key);
      }
    }
  }

  const existingRoundIds = new Set<string>();
  const preservedStableRounds: unknown[] = [];
  if (existing && Array.isArray(existing.rounds)) {
    for (const r of existing.rounds) {
      if (r && typeof r === 'object' && typeof (r as Record<string, unknown>).id === 'string') {
        existingRoundIds.add((r as Record<string, unknown>).id as string);
        if (!isLabOriginatedRecord(r) && (r as Record<string, unknown>).status !== 'in_progress') {
          preservedStableRounds.push(r);
        }
      }
    }
  }
  if (Array.isArray(nextLedger.rounds)) {
    const nextRoundIds = new Set<string>();
    for (const round of nextLedger.rounds) {
      if (round && typeof round === 'object' && !Array.isArray(round)) {
        const id = (round as Record<string, unknown>).id;
        if (typeof id === 'string') {
          nextRoundIds.add(id);
          if (!existingRoundIds.has(id) && parseRecordProvenance(round) === null) {
            Object.assign(round, prov);
          }
        }
      }
    }
    for (const stableRound of preservedStableRounds) {
      const id = (stableRound as Record<string, unknown>).id as string;
      if (!nextRoundIds.has(id)) {
        nextLedger.rounds.unshift(stableRound);
        nextRoundIds.add(id);
      }
    }
  }

  return nextLedger;
}

export interface BlockerRoundLike {
  status: string;
  blocking_open: readonly string[];
  unlocated_blocking?: boolean;
  head: string;
  tree: string;
  tool_channel?: ToolChannel;
  lab_name?: string;
  tool_sha?: string;
}

/**
 * When a stable reader evaluates unresolved blockers after rolling back from a
 * lab session, retain open blockers from the latest stable substantive round if
 * only lab-originated rounds have run since (so a lab "clean" or demotion row
 * never silently clears a stable open CRITICAL/blocker), while still retaining
 * any newly discovered open blockers from lab rounds.
 */
export function retainStableOpenBlockers(
  completed: readonly BlockerRoundLike[],
  latestSubstantive: BlockerRoundLike | undefined,
  blockerCandidates: Set<string>,
  targetHead: string,
  targetTree: string,
  readerEnv: ProvenanceEnv = process.env,
): { hasStableUnlocatedOpen: boolean } {
  if (isLabSession(readerEnv)) return { hasStableUnlocatedOpen: false };
  if (!latestSubstantive || !isLabOriginatedRecord(latestSubstantive)) {
    return { hasStableUnlocatedOpen: false };
  }
  const lastStableSubstantive = completed.findLast(
    r => (r.status === 'clean' || r.status === 'issues_found') && !isLabOriginatedRecord(r),
  );
  if (!lastStableSubstantive) return { hasStableUnlocatedOpen: false };
  if (lastStableSubstantive.status !== 'clean' || lastStableSubstantive.blocking_open.length > 0) {
    for (const b of lastStableSubstantive.blocking_open) {
      if (b && b !== '?::') blockerCandidates.add(b);
    }
  }
  const hasStableUnlocatedOpen = Boolean(
    lastStableSubstantive.unlocated_blocking
    && lastStableSubstantive.head === targetHead
    && lastStableSubstantive.tree === targetTree,
  );
  return { hasStableUnlocatedOpen };
}
