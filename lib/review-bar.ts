import { USER_TEXT_RULE } from './user-text-rule';

/** The blocking floor in Garry's words (docs/review-policy.md, CREW rule 23); every reviewer prompt carries it verbatim. */
export const BLOCKING_FLOOR = 'would fail a test, break production, or lose data or secrets';

/** Concrete-harm bar for blocking claims and discretionary rechecks (docs/review-policy.md). */
export const CONCRETE_HARM_BAR = `Asking for a block or discretionary recheck requires explaining concretely (1) what can break for whom, (2) how this change causes it, and (3) evidence (test or code path) — or what specific unresolved risk the next check settles; speculation, duplicates, and preferences do not block or trigger automatic restarts. ${USER_TEXT_RULE}`;
