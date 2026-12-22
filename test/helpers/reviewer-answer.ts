/** The row a later review logs once its reader has checked that an earlier finding is fixed. */
export const answeredByReviewer = <T extends { fingerprint?: string; id?: string }>(finding: T) => ({
  ...finding, action: undefined, disposition: undefined, status: 'verified_closed',
  evidence: { reproducer_type: 'trace_or_diff_proof', reproducer_ref: finding.fingerprint ?? finding.id, verification_receipt: 'reviewer: read the fixed code' },
});
