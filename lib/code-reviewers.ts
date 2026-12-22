/**
 * Code review runs two readers of gstack's own: the red team and the outside voice. The roles below ran before that and are
 * kept only so older records still read. gstack never dispatches them, never waits for one, and keeps every finding they raised.
 */
const RETIRED_ROLES = new Set(['specialist', 'specialist-batched', 'adversarial-native', 'fix-check', 'targeted']);
export const isRetiredRole = (role: unknown): boolean => RETIRED_ROLES.has(String(role));
/** Whether `reader`, a ledger or manifest key such as `specialist/security#1/2`, is one gstack no longer waits for. */
export const isRetiredReader = (reader: string, role?: string): boolean => isRetiredRole(role ?? reader.split(/[/#@]/)[0]);
export const RETIRED_SKIP = 'specialists, checklists, adversarial-native, targeted and fix-check (code review runs only the red team and the outside voice)';
