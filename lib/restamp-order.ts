/**
 * correctedOrder — the --expect-order to run next for gstack-restamp: this PR first when the list left it out,
 * every PR merged into the local base dropped, the rest (open PRs and merges the local base does not carry
 * yet) in their order. Split from lib/restamp.ts by the module-size ratchet.
 */
export function correctedOrder(order: readonly string[], mine: string | null, actual: Record<string, string>): string[] {
  const rest = order.filter(pr => actual[pr] !== 'merged');
  return mine && !order.includes(mine) ? [mine, ...rest] : rest;
}
