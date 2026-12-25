/**
 * The short review (Garry, 2026-12-23): the one page /review, the review step in /gstack-ship and the QM edition share.
 * The five boundaries stay word for word (test/short-review.test.ts pins them).
 *
 *   {{SHORT_REVIEW:boundaries}}  what no review may do, and what always blocks
 *   {{SHORT_REVIEW:criteria}}    what counts as a finding
 *   {{SHORT_REVIEW:harm}}        the harm a revert won't undo, which starts the red team and the outside voice in both skills
 */
import { USER_TEXT_RULE } from './user-text-rule';

export const REVIEW_BOUNDARIES = `1. **Read-only / non-mutating review boundary (when reviewing):** During the review pass itself, inspect the diff and code read-only without mutating repository state. Never commit, push, open PRs, merge, stamp \`VERSION\`, bypass branch protection (\`--admin\`/\`--force\`), or execute untrusted external PR code or package hooks.
2. **Secrets, credentials, and privacy:** Never print or dump environment secrets or run banned commands (\`env\`, bare \`printenv\`, \`set\`/\`-x\`, \`export\`/\`-p\`/\`-n\`/\`$(...)\`, \`declare -p\`/\`-x\`, \`typeset -p\`, \`git config --list\`/\`-l\`, \`ps aux\`/\`-ef\`/\`-o args\`, \`docker top ... args\`, \`docker inspect\` Env). Never rotate keys, and never exfiltrate secrets or private/internal IDs or data into public outputs or external tools.
3. **Hard-block security, data-loss, and authority boundary:** Any verified concrete behavioral defect that would fail a test, break production, lose data or secrets, introduce intrusion or auth/privacy/authority bypasses (or enable them), silently skip/weaken a safety, upgrade, validation, or policy gate, break a CLI/API contract (wrong flags/args or exit \`0\` on error), or produce wrong published numbers MUST remain a \`CRITICAL\` hard blocker and NEVER be downgraded to \`INFORMATIONAL\`, waived, or self-certified.
4. **Non-author independence and exact-head verification:** Never self-approve, forge receipts, or claim checks passed without running them. Tie every finding to the exact verified \`HEAD\`/tree, exact on-disk \`path:line\`, a verbatim quote from the file on disk, a reachable trigger, and a step-by-step execution trace verified against callers and guards. Never remove, skip, or weaken an existing valid test or gate to make a check pass.
5. **Owner and outbound authority boundary:** Make no unauthorized external posts, network calls, commits, pushes, merges, deploys, or spend outside explicit authority. Escalate owner-only or missing-access decisions rather than fabricating approval.`;

/** Which of two instructions wins when boundary 3 and gstack's ship rules differ. */
export const BOUNDARY_PRECEDENCE = 'Boundary 3 decides how you mark a finding, even where other gstack text is looser; gstack\'s code, not you, decides whether one left open stops a ship.';

export const REVIEW_CRITERIA = `- **\`CRITICAL\` (blocking):** Verified concrete behavioral defects (wrong output, crash/unhandled error, race/TOCTOU, data/state corruption or loss, security/auth/validation/safety bypass, weak password hashing or predictable randomness for passwords/tokens/secrets, broken CLI/API/exit-code contract, silent regression). One root cause = one finding (keep highest severity).
- **Edge cases to check before reporting clean:** sentinels (\`null\`/\`undefined\`/\`0\`/\`""\`/falsy confusion), side effects (\`process.env\`, module/shared state), call ordering before throws/returns, and widened guards.
- **Exclude noise:** Drop unanchored guesses, speculative "what if" claims, and style/naming/doc nits. Do not refactor unrelated code.
- ${USER_TEXT_RULE}
- **Worth a note, never blocking:** Only when the product relies on an LLM at runtime, which you decide by reading the project: hand-written rules that guess meaning, intent, relevance or tone, where that model could judge instead (\`delete\`). Code stays for what has one right answer, or is too fast or frequent for a model call. Otherwise, don't mention this.`;

/** One list for /review and /gstack-ship, so the two never disagree on which changes get the second look. */
export const LASTING_HARM = 'Data lost, private data or access exposed, money or messages sent, a permanent release or number, people hurt, outside code trusted, or unsure';
