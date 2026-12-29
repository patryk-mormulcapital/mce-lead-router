import { env, fetchMock, SELF } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

const MARIUSZ = "mariusz@mormulcapital.com";
const deals: Record<string, unknown[]> = {
  "35093978": [
    // company lead, reservation this quarter, net commission 30 000 -> 40% = 12 000
    { id: 501, value: 25_000, custom_fields: { a445f642a1cf410f59ff4f77fa1c452d81c0f129: "2026-11-20", c2aa22a0bffac462585a9edccb17f4cbe9c24e4b: { value: 600_000, currency: "EUR" }, "309b88f98172851f468760ceb8a3d545237f4395": 146, "084a92709299f20a0e14cf59995811f0a9bf8793": { value: 30_000, currency: "EUR" } } },
    // own client, exact agent commission entered after the reservation: 9 000 replaces the 60% estimate
    { id: 503, value: 20_000, custom_fields: { a445f642a1cf410f59ff4f77fa1c452d81c0f129: "2026-10-15", "309b88f98172851f468760ceb8a3d545237f4395": 147, agentcommission0: { value: 9_000, currency: "EUR" } } },
    // no reservation date: not counted
    { id: 502, value: 10_000, custom_fields: {} },
  ],
  "33817340": [{ id: 601, value: 20_000, custom_fields: { a445f642a1cf410f59ff4f77fa1c452d81c0f129: "2026-12-01", "309b88f98172851f468760ceb8a3d545237f4395": 147 } }],
  "30170279": [{ id: 701, value: 50_000, custom_fields: { a445f642a1cf410f59ff4f77fa1c452d81c0f129: "2026-10-10" } }],
};

beforeAll(async () => {
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO agents (id, name, email, languages, status, pilot) VALUES ('35093978','Mariusz',?1,'["pl"]','available',1)`).bind(MARIUSZ),
    env.DB.prepare(`INSERT OR IGNORE INTO agents (id, name, email, languages, status, pilot) VALUES ('33817340','Dymitr','dymitr@mormulcapital.com','["pl"]','available',1)`),
    env.DB.prepare(`INSERT OR IGNORE INTO agents (id, name, email, languages, status, pilot) VALUES ('30170279','Patryk','patryk@mormulcapital.com','["pl"]','available',1)`),
    env.DB.prepare(`INSERT OR IGNORE INTO agent_levels (agent_id, desk, level, valid_from) VALUES ('35093978','PL','L2','2027-01-04')`),
    env.DB.prepare(`DELETE FROM stats_cache`),
  ]);
});
beforeEach(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
  fetchMock
    .get("https://pipedrive.test")
    .intercept({ path: (p) => p.startsWith("/api/v2/deals"), method: "GET" })
    .reply(200, (o) => {
      const owner = /owner_id=(\d+)/.exec(String(o.path))?.[1] ?? "";
      return { success: true, data: deals[owner] ?? [], additional_data: { next_cursor: null } };
    })
    .persist();
});
afterEach(() => fetchMock.deactivate());

const get = (path: string) => SELF.fetch(`https://agent.test${path}`, { headers: { "cf-access-authenticated-user-email": MARIUSZ } });

describe("results and team", () => {
  it("my results: reservations, volume and my estimated share", async () => {
    const r = (await (await get("/api/me/results")).json()) as Record<string, any>;
    if (r.today < "2026-10-01" || r.today > "2026-12-31") return; // figures below are for Q4 2026
    expect(r.quarter).toMatchObject({ reservations: 2, companyReservations: 1, volume: 600_000, volumeMissing: 1, estCommission: 21_000, exactCount: 1 });
    expect(r.level).toMatchObject({ level: "L1", minReservations: 1, companyNeeded: 1 }); // equal start on L1 (29.12.2026)
  });

  it("team ranking has no on-call owner and no commission", async () => {
    const t = (await (await get("/api/team")).json()) as Record<string, any>;
    const names = t.ranking.map((x: { name: string }) => x.name);
    expect(names).not.toContain("Patryk");
    expect(JSON.stringify(t)).not.toContain("estCommission");
  });
});
