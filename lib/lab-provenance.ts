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
  const rawInput = typeof env[LAB_ACTIVE_ENV] === 'string' ? env[LAB_ACTIVE_ENV]! : '';
  // Reject control characters (including CR/LF) BEFORE trimming so TS and bash parsers agree fail-closed.
  if (/[\x00-\x1f\x7f]/.test(rawInput)) {
    const toolSha = normalizeToolSha(env[LAB_HEAD_ENV]) ?? normalizeToolSha(env[TOOL_SHA_ENV]);
    return {
      channel: 'lab',
      lab_name: 'invalid',
      ...(toolSha ? { tool_sha: toolSha } : {}),
    };
  }
  // Trim ONLY ASCII space (0x20) to match bin/gstack-lab-env.sh byte-for-byte (rejecting Unicode spaces like U+00A0).
  const rawLab = rawInput.replace(/^ +| +$/g, '');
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
  const hasMalformedNested = rec.tool_provenance !== undefined
    && rec.tool_provenance !== null
    && (typeof rec.tool_provenance !== 'object' || Array.isArray(rec.tool_provenance));
  const nested = rec.tool_provenance && typeof rec.tool_provenance === 'object' && !Array.isArray(rec.tool_provenance)
    ? (rec.tool_provenance as Record<string, unknown>)
    : null;

  const channelCandidates = [rec.tool_channel, nested?.channel, nested?.tool_channel].filter(v => v !== undefined);
  const labCandidates = [rec.lab_name, nested?.lab_name].filter(v => v !== undefined);
  const rawSha = rec.tool_sha ?? nested?.tool_sha;

  if (!hasMalformedNested && channelCandidates.length === 0 && labCandidates.length === 0 && rawSha === undefined) return null;

  const hasNonStableChannel = hasMalformedNested || channelCandidates.some(v => v !== 'stable');
  const firstLabRaw = labCandidates.find(v => typeof v === 'string' && v.trim().length > 0) as string | undefined;
  const hasNonEmptyLab = hasMalformedNested || labCandidates.some(v => v !== null && v !== '' && (typeof v !== 'string' || v.trim().length > 0));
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
  return `${String(s.at ?? '')}|${String(s.head ?? '')}|${String(s.tree ?? '')}|${String(s.reason ?? '')}|${String(s.source ?? '')}|${String(s.run ?? '')}|${String(s.rounds ?? '')}|${String(s.cap ?? '')}`;
}

function stripAndStamp(target: Record<string, unknown>, prov: StampedProvenanceFields): void {
  for (const k of PROVENANCE_SPOOF_KEYS) delete target[k];
  Object.assign(target, prov);
}

function canonicalPayloadWithoutProvenance(rec: Record<string, unknown>): string {
  const clone: Record<string, unknown> = {};
  for (const k of Object.keys(rec).sort()) {
    if ((PROVENANCE_SPOOF_KEYS as readonly string[]).includes(k)) continue;
    clone[k] = rec[k];
  }
  return JSON.stringify(clone);
}

/**
 * Reconcile one ledger array (stops, rounds, or voice_slots) under a lab write:
 *  - Every existing stable entry is queued per key (preserving duplicate keys).
 *  - Every existing lab entry is also queued per key so unchanged prior lab
 *    records keep their historical lab_name and tool_sha when a later lab
 *    session appends to the shared ledger.
 *  - Incoming entries already marked lab NEVER consume a stable entry; if they
 *    match an unchanged existing lab entry, its normalized historical lab
 *    provenance is preserved, otherwise active lab provenance is stamped.
 *  - Incoming non-lab entries consume AT MOST ONE matching queued stable entry
 *    (restoring it verbatim); any surplus or unknown entry is stamped lab so a
 *    single stable entry can never be cloned or forged across multiple slots.
 *  - Any unconsumed stable entries are re-inserted verbatim (and sorted by
 *    timestamp when sortField is provided).
 */
function guardLedgerCollection(
  existingList: unknown[] | undefined,
  nextList: unknown[] | undefined,
  keyOf: (rec: Record<string, unknown>) => string | null,
  prov: StampedProvenanceFields,
  sortField?: 'at' | 'started_at',
): unknown[] | undefined {
  const preservedStable: Array<Record<string, unknown>> = [];
  const stableQuota = new Map<string, number>();
  const unkeyedStableQuota = new Map<string, number>();
  const labQueues = new Map<string, Array<{ payload: string; prov: StampedProvenanceFields }>>();
  if (Array.isArray(existingList)) {
    for (const item of existingList) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const key = keyOf(rec);
      if (isLabOriginatedRecord(rec)) {
        if (key === null) continue;
        const entry = { payload: canonicalPayloadWithoutProvenance(rec), prov: extractRoundProvenance(rec) };
        const q = labQueues.get(key);
        if (q) q.push(entry);
        else labQueues.set(key, [entry]);
        continue;
      }
      preservedStable.push(structuredClone(rec));
      if (key !== null) {
        stableQuota.set(key, (stableQuota.get(key) ?? 0) + 1);
      } else {
        const pKey = canonicalPayloadWithoutProvenance(rec);
        unkeyedStableQuota.set(pKey, (unkeyedStableQuota.get(pKey) ?? 0) + 1);
      }
    }
  }

  if (nextList === undefined && preservedStable.length === 0) return undefined;
  const incoming = Array.isArray(nextList) ? nextList : [];
  const labEntries: unknown[] = [];
  for (const item of incoming) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      labEntries.push(item);
      continue;
    }
    const rec = item as Record<string, unknown>;
    const key = keyOf(rec);
    if (!isLabOriginatedRecord(rec)) {
      if (key !== null) {
        const rem = stableQuota.get(key) ?? 0;
        if (rem > 0) {
          stableQuota.set(key, rem - 1);
          continue;
        }
      } else {
        const pKey = canonicalPayloadWithoutProvenance(rec);
        const rem = unkeyedStableQuota.get(pKey) ?? 0;
        if (rem > 0) {
          unkeyedStableQuota.set(pKey, rem - 1);
          continue;
        }
      }
    } else if (key !== null) {
      const lq = labQueues.get(key);
      if (lq && lq.length > 0) {
        const payload = canonicalPayloadWithoutProvenance(rec);
        const matchIdx = lq.findIndex(e => e.payload === payload);
        if (matchIdx >= 0) {
          const matched = lq.splice(matchIdx, 1)[0]!;
          stripAndStamp(rec, matched.prov);
          labEntries.push(rec);
          continue;
        }
      }
    }
    stripAndStamp(rec, prov);
    labEntries.push(rec);
  }

  if (!sortField || preservedStable.length === 0 || labEntries.length === 0) {
    return [...preservedStable, ...labEntries];
  }
  // Two-pointer merge: preservedStable keeps its exact original index order
  // unconditionally (immune to lab reordering, tied timestamps, and NaN dates),
  // while labEntries interleave only where both timestamps are finite and lab < stable.
  const merged: unknown[] = [];
  let si = 0;
  let li = 0;
  const tsOf = (v: unknown) =>
    v && typeof v === 'object' ? Date.parse(String((v as Record<string, unknown>)[sortField] ?? '')) : NaN;
  while (si < preservedStable.length && li < labEntries.length) {
    const sTs = tsOf(preservedStable[si]);
    const lTs = tsOf(labEntries[li]);
    if (Number.isFinite(sTs) && Number.isFinite(lTs) && lTs < sTs) {
      merged.push(labEntries[li++]!);
    } else {
      merged.push(preservedStable[si++]!);
    }
  }
  while (si < preservedStable.length) merged.push(preservedStable[si++]!);
  while (li < labEntries.length) merged.push(labEntries[li++]!);
  return merged;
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

  // Keep shared external_prior_* fields strictly immutable from lab writes so lab runs
  // can neither clear existing stable PR priors/locks nor poison stable with lab PR priors/locks.
  for (const k of ['external_prior_stop_locked', 'external_prior_hard_stop_locked', 'external_prior_rounds', 'external_prior_full'] as const) {
    if (existing && existing[k] !== undefined) {
      (nextLedger as Record<string, unknown>)[k] = structuredClone(existing[k]);
    } else {
      delete (nextLedger as Record<string, unknown>)[k];
    }
  }

  if (nextLedger.stops !== undefined && !Array.isArray(nextLedger.stops)) {
    throw new Error(`LAB_LEDGER_INVALID: refusing to write non-array stops to ${file}`);
  }
  if (nextLedger.rounds !== undefined && !Array.isArray(nextLedger.rounds)) {
    throw new Error(`LAB_LEDGER_INVALID: refusing to write non-array rounds to ${file}`);
  }
  if (nextLedger.voice_slots !== undefined && !Array.isArray(nextLedger.voice_slots)) {
    throw new Error(`LAB_LEDGER_INVALID: refusing to write non-array voice_slots to ${file}`);
  }

  const stops = guardLedgerCollection(
    existing?.stops,
    nextLedger.stops,
    (rec) => stopIdentityKey(rec),
    prov,
    'at',
  );
  if (stops !== undefined) nextLedger.stops = stops;

  const rounds = guardLedgerCollection(
    existing?.rounds,
    nextLedger.rounds,
    (rec) => (typeof rec.id === 'string' && rec.id.length > 0 ? rec.id : null),
    prov,
    'started_at',
  );
  if (rounds !== undefined) nextLedger.rounds = rounds;

  const voiceSlotKey = (v: Record<string, unknown>) =>
    `${String(v.head ?? '')}|${String(v.tree ?? '')}|${String(v.out ?? '')}|${String(v.started_at ?? '')}|${String(v.pass_id ?? '')}`;
  const voices = guardLedgerCollection(
    existing?.voice_slots,
    nextLedger.voice_slots,
    voiceSlotKey,
    prov,
  );
  if (voices !== undefined) nextLedger.voice_slots = voices;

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
