// lib/design-md-contract.ts: every line prefix the DESIGN.md tool
// (bin/gstack-design-md.ts) prints and the design skills read. The resolvers
// import these strings into SKILL.md prose and the tool imports them at runtime,
// so the two cannot drift. Pure module: no I/O, no imports.

export const SENTINEL = {
  DESIGN_MD_FORMAT: 'DESIGN_MD_FORMAT',
  DESIGN_MD_CONVERT_REFUSED: 'DESIGN_MD_CONVERT_REFUSED',
  DESIGN_MD_INTERNAL_ERROR: 'DESIGN_MD_INTERNAL_ERROR',
  DESIGN_MD_TOKEN_REF_INVALID: 'DESIGN_MD_TOKEN_REF_INVALID',
  /** printed by gstack-design-md check / convert */
  DESIGN_MD_MARKER: 'DESIGN_MD_MARKER',
  DESIGN_MD_REASON: 'DESIGN_MD_REASON',
  DESIGN_MD_WRITTEN: 'DESIGN_MD_WRITTEN',
  DESIGN_MD_BACKUP: 'DESIGN_MD_BACKUP',
  DESIGN_MD_EDIT_REFUSED: 'DESIGN_MD_EDIT_REFUSED',
} as const;

/**
 * Sentinels whose line explains itself after the colon (a path or a reason).
 * Prose need not teach them; the contract test requires every OTHER sentinel to
 * be taught somewhere the agent reads.
 */
export const SELF_DESCRIBING_SENTINELS: readonly string[] = [
  SENTINEL.DESIGN_MD_TOKEN_REF_INVALID, SENTINEL.DESIGN_MD_WRITTEN, SENTINEL.DESIGN_MD_BACKUP, SENTINEL.DESIGN_MD_EDIT_REFUSED,
];
