/**
 * Who gets the exclusive offer (29.12.2026): the eligible agent who is furthest behind
 * relative to the hours they have worked so far this month, not to the whole monthly pool.
 *
 *   expected = limit × (scheduled hours elapsed this month / scheduled hours in the whole month)
 *   score    = used / expected   (lowest first)
 *
 * So an agent working 4 days a week, or at weekends, gets as many leads per working day as
 * the others, and agents with a bigger pool (higher level) get proportionally more.
 * Ties: the agent whose last exclusive offer is oldest (never offered = first).
 * Agents at or over their pool are not eligible.
 */
export interface PoolSnapshot {
  agentId: string;
  used: number; // leads counted to the pool this month
  limit: number; // monthly pool
  /** Scheduled service hours from the start of the month until now, and in the whole month. */
  hoursElapsed?: number;
  hoursMonth?: number;
  lastOfferAt?: number; // ms; last exclusive offer received
}

/** Expected share of the month's pool by now (at least a sliver, so the first lead of the month is fair). */
function share(a: PoolSnapshot): number {
  if (a.hoursMonth === undefined || a.hoursElapsed === undefined || a.hoursMonth <= 0) return 1;
  return Math.max(a.hoursElapsed / a.hoursMonth, 1 / (a.hoursMonth * 4));
}

export function paceScore(a: PoolSnapshot): number {
  return a.used / (a.limit * share(a));
}

export function rankByPool(agents: PoolSnapshot[]): string[] {
  return agents
    .filter((a) => a.limit > 0 && a.used < a.limit)
    .sort((a, b) => {
      const fa = paceScore(a);
      const fb = paceScore(b);
      if (Math.abs(fa - fb) > 1e-9) return fa - fb;
      return (a.lastOfferAt ?? -Infinity) - (b.lastOfferAt ?? -Infinity);
    })
    .map((a) => a.agentId);
}
