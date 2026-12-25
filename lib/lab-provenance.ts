/**
 * lab-provenance — two-way tool-vs-work runtime attribution and authority guards.
 *
 * Invariant: rolling back an experimental gstack ("lab") must NEVER roll back
 * user work or review history, and running a lab must NEVER silently overwrite
 * stable tool metadata, erase or mutate stable stop locks/rounds, demote stable
 * CRITICALs, or write unsupported schema versions
 * into shared $HOME/.gstack ledgers.
 */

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
