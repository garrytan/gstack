/**
 * lab-provenance — two-way tool-vs-work runtime attribution and authority guards.
 *
 * Invariant: rolling back an experimental gstack ("lab") must NEVER roll back
 * user work or review history, and running a lab must NEVER silently overwrite
 * stable tool metadata, erase or mutate stable stop locks/rounds, demote stable
 * CRITICALs, exhaust stable round caps, or write unsupported schema versions
 * into shared $HOME/.gstack ledgers.
 */
import * as fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

export const LAB_ACTIVE_ENV = 'GSTACK_LAB_ACTIVE';
export const LAB_HEAD_ENV = 'GSTACK_LAB_HEAD';
export const TOOL_SHA_ENV = 'GSTACK_TOOL_SHA';

export const LAB_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const GIT_SHA40_RE = /^[0-9a-f]{40}$/;

const FALSY_LAB_VALUES = new Set(['0', 'false', 'off', 'no']);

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
 * Explicit falsy values ("0", "false", "off", "no") stay stable; any other
 * non-empty GSTACK_LAB_ACTIVE fails closed as channel="lab" (malformed names
 * become lab_name="invalid", never escalating to stable). GSTACK_LAB_HEAD is
 * read ONLY when a lab session is active so stale env vars never leak into
 * stable stamps after rollback.
 */
export function resolveToolProvenance(env: ProvenanceEnv = process.env): ToolProvenance {
  const rawLab = typeof env[LAB_ACTIVE_ENV] === 'string' ? env[LAB_ACTIVE_ENV]!.trim() : '';
  const activeLab = rawLab.length > 0 && !FALSY_LAB_VALUES.has(rawLab.toLowerCase());
  if (activeLab) {
    const toolSha = normalizeToolSha(env[LAB_HEAD_ENV]) ?? normalizeToolSha(env[TOOL_SHA_ENV]);
    return {
      channel: 'lab',
      lab_name: isValidLabName(rawLab) ? rawLab : 'invalid',
      ...(toolSha ? { tool_sha: toolSha } : {}),
    };
  }
  const toolSha = normalizeToolSha(env[TOOL_SHA_ENV]);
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

/**
 * Parse flat or nested provenance fields from any persisted JSON record.
 * Fails closed: any present channel field (top-level or nested) other than exact
 * lowercase "stable", or any non-empty lab_name, classifies as channel="lab" so
 * unknown channels or shadowed nested fields never gain stable authority.
 */
export function parseRecordProvenance(row: unknown): ToolProvenance | null {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const rec = row as Record<string, unknown>;
  const nested = rec.tool_provenance && typeof rec.tool_provenance === 'object' && !Array.isArray(rec.tool_provenance)
    ? (rec.tool_provenance as Record<string, unknown>)
    : null;

  const channelCandidates = [rec.tool_channel, nested?.channel, nested?.tool_channel].filter(v => v !== undefined);
  const labCandidates = [rec.lab_name, nested?.lab_name].filter(v => v !== undefined);
  const rawSha = rec.tool_sha ?? nested?.tool_sha;

  if (channelCandidates.length === 0 && labCandidates.length === 0 && rawSha === undefined) return null;

  const hasNonStableChannel = channelCandidates.some(v => v !== 'stable');
  const firstLabRaw = labCandidates.find(v => typeof v === 'string' && v.trim().length > 0) as string | undefined;
  const hasNonEmptyLab = labCandidates.some(v => v !== null && v !== '' && (typeof v !== 'string' || v.trim().length > 0));
  const channel: ToolChannel = hasNonStableChannel || hasNonEmptyLab ? 'lab' : 'stable';
  const labName = firstLabRaw !== undefined
    ? (isValidLabName(firstLabRaw.trim()) ? firstLabRaw.trim() : 'invalid')
    : (hasNonEmptyLab ? 'invalid' : undefined);
  const toolSha = normalizeToolSha(rawSha);
  return {
    channel,
    ...(labName ? { lab_name: labName } : {}),
    ...(toolSha ? { tool_sha: toolSha } : {}),
  };
}

/**
 * True iff a persisted record was produced by an experimental lab session (or
 * carries an unrecognized non-stable channel). Legacy rows carrying no
 * provenance fields are treated as stable.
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
  voice_slots?: unknown[];
  external_prior_rounds?: unknown;
  external_prior_full?: unknown;
  external_prior_stop_locked?: unknown;
  external_prior_hard_stop_locked?: unknown;
}

function stopIdentityKey(stop: unknown): string {
  if (!stop || typeof stop !== 'object') return '';
  const s = stop as Record<string, unknown>;
  return `${String(s.at ?? '')}|${String(s.head ?? '')}|${String(s.tree ?? '')}|${String(s.reason ?? '')}`;
}

function stripAndStamp(target: Record<string, unknown>, prov: StampedProvenanceFields): void {
  for (const k of PROVENANCE_SPOOF_KEYS) delete target[k];
  Object.assign(target, prov);
}

function sameRetryIdentity(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return a.out === b.out && a.pass_id === b.pass_id && a.started_at === b.started_at;
}

/**
 * Enforce two-way ledger safety before persisting a shared branch round ledger:
 *  1. Reject unsupported ledger schema versions (v !== 1) fail-closed.
 *  2. Under a lab session:
 *     - Fail closed if an existing ledger file is unreadable or corrupt (never overwrite).
 *     - Preserve existing stable external_prior_stop_locked and max external prior counts.
 *     - Deep-restore existing stable stops and completed/stopped stable rounds verbatim
 *       in exact original chronological order (preventing deletion AND in-place mutation).
 *     - Unconditionally stamp newly added stops/rounds and retried in-progress rounds
 *       with lab provenance (preventing spoofed tool_channel='stable' under lab sessions).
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
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf8').trim();
    } catch (err) {
      throw new Error(`LAB_LEDGER_UNREADABLE: refusing to overwrite unreadable ledger ${file}: ${(err as Error)?.message ?? String(err)}`);
    }
    if (raw) {
      try {
        existing = JSON.parse(raw) as GuardedLedgerShape;
      } catch (err) {
        throw new Error(`LAB_LEDGER_UNREADABLE: refusing to overwrite malformed ledger ${file}: ${(err as Error)?.message ?? String(err)}`);
      }
      if (!existing || typeof existing !== 'object' || Array.isArray(existing) || existing.v !== SUPPORTED_BRANCH_LEDGER_VERSION) {
        throw new Error(`LAB_LEDGER_UNREADABLE: refusing to overwrite ledger ${file} with unsupported version v=${String((existing as GuardedLedgerShape | null)?.v)}`);
      }
    }
  }

  if (existing) {
    if (existing.external_prior_stop_locked === true) {
      nextLedger.external_prior_stop_locked = true;
    }
    if (existing.external_prior_hard_stop_locked === true) {
      nextLedger.external_prior_hard_stop_locked = true;
    }
    if (typeof existing.external_prior_rounds === 'number' && existing.external_prior_rounds > 0) {
      const nextR = typeof nextLedger.external_prior_rounds === 'number' ? nextLedger.external_prior_rounds : 0;
      nextLedger.external_prior_rounds = Math.max(nextR, existing.external_prior_rounds);
    }
    if (typeof existing.external_prior_full === 'number' && existing.external_prior_full > 0) {
      const nextF = typeof nextLedger.external_prior_full === 'number' ? nextLedger.external_prior_full : 0;
      nextLedger.external_prior_full = Math.max(nextF, existing.external_prior_full);
    }
  }

  if (nextLedger.stops !== undefined && !Array.isArray(nextLedger.stops)) {
    throw new Error(`LAB_LEDGER_INVALID: refusing to write non-array stops to ${file}`);
  }
  if (nextLedger.rounds !== undefined && !Array.isArray(nextLedger.rounds)) {
    throw new Error(`LAB_LEDGER_INVALID: refusing to write non-array rounds to ${file}`);
  }

  const preservedStableStops: Array<{ key: string; entry: Record<string, unknown> }> = [];
  if (existing && Array.isArray(existing.stops)) {
    for (const s of existing.stops) {
      if (!s || typeof s !== 'object' || Array.isArray(s)) continue;
      const rec = s as Record<string, unknown>;
      const key = stopIdentityKey(rec);
      if (!isLabOriginatedRecord(rec)) preservedStableStops.push({ key, entry: structuredClone(rec) });
    }
  }

  if (nextLedger.stops === undefined && preservedStableStops.length > 0) {
    nextLedger.stops = [];
  }
  if (Array.isArray(nextLedger.stops)) {
    const stableStopByKey = new Map(preservedStableStops.map(x => [x.key, x.entry]));
    const nextKeys = new Set<string>();
    for (let i = 0; i < nextLedger.stops.length; i += 1) {
      const stop = nextLedger.stops[i];
      if (!stop || typeof stop !== 'object' || Array.isArray(stop)) continue;
      const key = stopIdentityKey(stop);
      if (key) nextKeys.add(key);
      const stableOriginal = stableStopByKey.get(key);
      if (stableOriginal) {
        nextLedger.stops[i] = structuredClone(stableOriginal);
      } else {
        // Unconditionally enforce lab provenance on every non-stable stop (new or updated)
        // so existing lab stops cannot be laundered to stable authority.
        stripAndStamp(stop as Record<string, unknown>, prov);
      }
    }
    const missingStops: Array<Record<string, unknown>> = [];
    for (const { key, entry } of preservedStableStops) {
      if (!nextKeys.has(key)) {
        missingStops.push(structuredClone(entry));
        nextKeys.add(key);
      }
    }
    if (missingStops.length > 0) {
      nextLedger.stops.unshift(...missingStops);
      nextLedger.stops.sort((a, b) => {
        const atA = a && typeof a === 'object' ? Date.parse(String((a as Record<string, unknown>).at ?? '')) : NaN;
        const atB = b && typeof b === 'object' ? Date.parse(String((b as Record<string, unknown>).at ?? '')) : NaN;
        if (Number.isFinite(atA) && Number.isFinite(atB) && atA !== atB) return atA - atB;
        return 0;
      });
    }
  }

  const existingRoundsById = new Map<string, Record<string, unknown>>();
  const preservedStableRounds: Array<{ id: string; entry: Record<string, unknown> }> = [];
  if (existing && Array.isArray(existing.rounds)) {
    for (const r of existing.rounds) {
      if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
      const rec = r as Record<string, unknown>;
      if (typeof rec.id !== 'string') continue;
      existingRoundsById.set(rec.id, rec);
      if (!isLabOriginatedRecord(rec)) {
        preservedStableRounds.push({ id: rec.id, entry: structuredClone(rec) });
      }
    }
  }

  if (nextLedger.rounds === undefined && preservedStableRounds.length > 0) {
    nextLedger.rounds = [];
  }
  if (Array.isArray(nextLedger.rounds)) {
    const stableRoundById = new Map(preservedStableRounds.map(x => [x.id, x.entry]));
    const nextRoundIds = new Set<string>();
    for (let i = 0; i < nextLedger.rounds.length; i += 1) {
      const round = nextLedger.rounds[i];
      if (!round || typeof round !== 'object' || Array.isArray(round)) continue;
      const rec = round as Record<string, unknown>;
      if (typeof rec.id !== 'string') continue;
      nextRoundIds.add(rec.id);
      const stableOriginal = stableRoundById.get(rec.id);
      if (stableOriginal && stableOriginal.status !== 'in_progress') {
        nextLedger.rounds[i] = structuredClone(stableOriginal);
        continue;
      }
      const prev = existingRoundsById.get(rec.id);
      if (
        prev &&
        !isLabOriginatedRecord(prev) &&
        prev.status === 'in_progress' &&
        rec.status === 'in_progress' &&
        sameRetryIdentity(prev, rec) &&
        isDeepStrictEqual(prev, rec)
      ) {
        nextLedger.rounds[i] = structuredClone(prev);
        continue;
      }
      // Every new, updated, mutated-in-progress, or existing lab round is unconditionally stamped lab.
      stripAndStamp(rec, prov);
    }
    const missingRounds: Array<Record<string, unknown>> = [];
    for (const { id, entry } of preservedStableRounds) {
      if (!nextRoundIds.has(id)) {
        missingRounds.push(structuredClone(entry));
        nextRoundIds.add(id);
      }
    }
    if (missingRounds.length > 0) {
      nextLedger.rounds.unshift(...missingRounds);
      nextLedger.rounds.sort((a, b) => {
        const atA = a && typeof a === 'object' ? Date.parse(String((a as Record<string, unknown>).started_at ?? '')) : NaN;
        const atB = b && typeof b === 'object' ? Date.parse(String((b as Record<string, unknown>).started_at ?? '')) : NaN;
        if (Number.isFinite(atA) && Number.isFinite(atB) && atA !== atB) return atA - atB;
        return 0;
      });
    }
  }

  // Preserve existing stable voice_slots verbatim and stamp any lab voice_slots.
  const voiceSlotKey = (v: Record<string, unknown>) => `${String(v.head ?? '')}|${String(v.tree ?? '')}|${String(v.out ?? '')}|${String(v.started_at ?? '')}`;
  const preservedStableVoices: Array<{ key: string; entry: Record<string, unknown> }> = [];
  if (existing && Array.isArray(existing.voice_slots)) {
    for (const v of existing.voice_slots) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      const rec = v as Record<string, unknown>;
      if (!isLabOriginatedRecord(rec)) preservedStableVoices.push({ key: voiceSlotKey(rec), entry: structuredClone(rec) });
    }
  }
  if (Array.isArray(nextLedger.voice_slots)) {
    const stableVoiceByKey = new Map(preservedStableVoices.map(x => [x.key, x.entry]));
    const nextVoiceKeys = new Set<string>();
    for (let i = 0; i < nextLedger.voice_slots.length; i += 1) {
      const slot = nextLedger.voice_slots[i];
      if (!slot || typeof slot !== 'object' || Array.isArray(slot)) continue;
      const key = voiceSlotKey(slot as Record<string, unknown>);
      nextVoiceKeys.add(key);
      const stableOriginal = stableVoiceByKey.get(key);
      if (stableOriginal) {
        nextLedger.voice_slots[i] = structuredClone(stableOriginal);
      } else {
        stripAndStamp(slot as Record<string, unknown>, prov);
      }
    }
    const missingVoices: unknown[] = [];
    for (const { key, entry } of preservedStableVoices) {
      if (!nextVoiceKeys.has(key)) {
        missingVoices.push(structuredClone(entry));
        nextVoiceKeys.add(key);
      }
    }
    if (missingVoices.length > 0) nextLedger.voice_slots.unshift(...missingVoices);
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
 * lab session, retain open blockers and unlocated_blocking flags from both:
 *  - the latest stable substantive round (clean/issues_found), AND
 *  - any stable 'stopped' rounds after it (or from index 0 if no stable
 *    substantive round exists),
 * so a later lab round never silently clears stable open CRITICALs/blockers.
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
  const lastStableSubIdx = completed.findLastIndex(
    r => (r.status === 'clean' || r.status === 'issues_found') && !isLabOriginatedRecord(r),
  );
  let hasStableUnlocatedOpen = false;
  if (lastStableSubIdx >= 0) {
    const lastStableSubstantive = completed[lastStableSubIdx]!;
    if (lastStableSubstantive.status !== 'clean' || lastStableSubstantive.blocking_open.length > 0) {
      for (const b of lastStableSubstantive.blocking_open) {
        if (b && b !== '?::') blockerCandidates.add(b);
      }
    }
    if (lastStableSubstantive.unlocated_blocking && lastStableSubstantive.head === targetHead && lastStableSubstantive.tree === targetTree) {
      hasStableUnlocatedOpen = true;
    }
  }
  for (let i = lastStableSubIdx + 1; i < completed.length; i += 1) {
    const r = completed[i]!;
    if (isLabOriginatedRecord(r)) continue;
    for (const b of r.blocking_open) {
      if (b && b !== '?::') blockerCandidates.add(b);
    }
    if (r.unlocated_blocking && r.head === targetHead && r.tree === targetTree) {
      hasStableUnlocatedOpen = true;
    }
  }
  return { hasStableUnlocatedOpen };
}
