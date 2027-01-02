/**
 * land-blocked — when GitHub calls a green pull request BLOCKED. GitHub works that state out for the sign-in that asks:
 * on gstack#5807 and gstack#6072, which change workflow files, an app read `blocked` in the same second in which the
 * owner read `clean`, and the normal merge went through. So land asks GitHub for the normal merge, which GitHub refuses
 * itself while a branch rule is unmet, but only where that refusal is certain: every required check passed at the pin,
 * no review is missing, and this sign-in can't bypass a rule. An owner's sign-in can, and its merge would go past the
 * rules without anyone meaning it. What can't be read is a reason to stop.
 */
import type { QueueContext } from './ship-queue';
import type { LandMessage } from './squash-message';

const QUERY = 'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){viewerCanMergeAsAdmin reviewDecision}}}';

/** Null when the normal merge may be tried on a BLOCKED pull request, otherwise why not. */
export function blockedMergeRefusal(ctx: QueueContext, o: { pr: string; base: string; passed: ReadonlySet<string> }): string | null {
  const read = (what: string, args: string[]): any => {
    const r = ctx.gh(['api', ...args]);
    if (!r.ok) throw new Error(`land could not read ${what}: ${(r.err || r.out || '').trim().slice(0, 160)}`);
    try { return JSON.parse(r.out); } catch { throw new Error(`land could not read ${what}: GitHub's answer is not JSON`); }
  };
  try {
    const pr = read('whether this sign-in can bypass the branch rules', ['graphql', '-f', `query=${QUERY}`, '-F', 'owner={owner}', '-F', 'name={repo}', '-F', `number=${o.pr}`])?.data?.repository?.pullRequest;
    if (typeof pr?.viewerCanMergeAsAdmin !== 'boolean' || pr.reviewDecision === undefined) return 'land could not read whether this sign-in can bypass the branch rules';
    if (pr.viewerCanMergeAsAdmin) return 'this sign-in can merge past the branch rules, so land leaves the merge to a person';
    if (pr.reviewDecision !== null && pr.reviewDecision !== 'APPROVED') return `a review is missing (${pr.reviewDecision})`;
    const branch = encodeURIComponent(o.base);
    const rules = read('the branch rules', [`repos/{owner}/{repo}/rules/branches/${branch}?per_page=100`]);
    if (!Array.isArray(rules) || rules.length >= 100) return 'land could not read all branch rules';
    for (const id of new Set(rules.map((r: any) => r?.ruleset_id))) {
      if (!Number.isInteger(id)) return 'land could not read which ruleset a branch rule belongs to';
      const bypass = read(`ruleset ${id}`, [`repos/{owner}/{repo}/rulesets/${id}`])?.current_user_can_bypass;
      if (bypass === undefined) return `land could not read whether this sign-in can bypass ruleset ${id}`;
      if (bypass !== 'never') return `this sign-in can bypass ruleset ${id} (${bypass}), so land leaves the merge to a person`;
    }
    const classic = read('the branch protection', [`repos/{owner}/{repo}/branches/${branch}`])?.protection;
    if (typeof classic?.enabled !== 'boolean') return 'land could not read the branch protection';
    const required: unknown[] = [
      ...rules.filter((r: any) => r.type === 'required_status_checks').flatMap((r: any) => (r.parameters?.required_status_checks ?? []).map((c: any) => c?.context)),
      ...(classic.enabled ? classic.required_status_checks?.contexts ?? [] : []),
    ];
    const open = required.filter(name => typeof name !== 'string' || !o.passed.has(name));
    return open.length ? `required check(s) ${open.join(', ')} did not pass at the pin` : null;
  } catch (e: any) { return String(e?.message ?? e); }
}

/** The normal merge over REST: `gh pr merge` stops on BLOCKED by itself, GitHub's own merge checks the rules. */
export const blockedMergeArgs = (pr: string, head: string, m: LandMessage): string[] => ['api', '-X', 'PUT', `repos/{owner}/{repo}/pulls/${pr}/merge`, '-f', `sha=${head}`, '-f', `merge_method=${m.method}`, '-f', `commit_title=${m.subject}`, '-f', `commit_message=${m.body}`];
