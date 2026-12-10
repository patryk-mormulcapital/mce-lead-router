/**
 * Who gets the exclusive offer: the eligible agent who is furthest behind
 * their own monthly pool (used / limit), so agents with bigger pools get
 * proportionally more leads. Ties: the agent whose last exclusive offer is
 * oldest (never offered = first). Agents at or over their pool are not eligible.
 *
 * Pool limits and targets are still being designed (Patryk, 10.12.2026);
 * this function only needs used, limit and lastOfferAt per agent.
 */
export interface PoolSnapshot {
  agentId: string;
  used: number; // valid leads accepted this month
  limit: number; // computed monthly pool for this agent
  lastOfferAt?: number; // ms; last exclusive offer received
}

export function rankByPool(agents: PoolSnapshot[]): string[] {
  return agents
    .filter((a) => a.limit > 0 && a.used < a.limit)
    .sort((a, b) => {
      const fa = a.used / a.limit;
      const fb = b.used / b.limit;
      if (fa !== fb) return fa - fb;
      return (a.lastOfferAt ?? -Infinity) - (b.lastOfferAt ?? -Infinity);
    })
    .map((a) => a.agentId);
}
