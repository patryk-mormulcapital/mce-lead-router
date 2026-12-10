import { describe, expect, it } from "vitest";
import { rankByPool } from "../src/rotation";

describe("rotation by pool", () => {
  it("offers first to the agent furthest behind their own pool", () => {
    // Mariusz 10/40 = 25%, Dymitr 30/80 = 37.5% -> Mariusz first.
    expect(rankByPool([
      { agentId: "dymitr", used: 30, limit: 80 },
      { agentId: "mariusz", used: 10, limit: 40 },
    ])).toEqual(["mariusz", "dymitr"]);
  });

  it("splits leads in proportion to pool size over a month", () => {
    const pools = { big: { used: 0, limit: 80 }, small: { used: 0, limit: 40 } } as Record<string, { used: number; limit: number }>;
    const last: Record<string, number> = {};
    for (let i = 0; i < 60; i++) {
      const first = rankByPool(Object.entries(pools).map(([agentId, p]) => ({ agentId, ...p, lastOfferAt: last[agentId] })))[0]!;
      pools[first]!.used += 1;
      last[first] = i;
    }
    expect(pools.big!.used).toBe(40);
    expect(pools.small!.used).toBe(20);
  });

  it("breaks ties by the oldest last offer and skips agents with a full pool", () => {
    expect(rankByPool([
      { agentId: "a", used: 5, limit: 10, lastOfferAt: 200 },
      { agentId: "b", used: 5, limit: 10, lastOfferAt: 100 },
      { agentId: "c", used: 10, limit: 10 },
    ])).toEqual(["b", "a"]);
  });
});
