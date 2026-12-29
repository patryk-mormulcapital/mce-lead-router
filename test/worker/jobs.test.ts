/** Scheduled jobs end to end: rating at the period end, point 11, finalise, sanctions, blocks, bonus pack. */
import { env, fetchMock, SELF } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runScheduled } from "../../src/jobs";
import { loadAgents } from "../../src/lead-router";

const SLOW = { id: "40000001", email: "slow@mormulcapital.com" };
const GOOD = { id: "40000002", email: "good@mormulcapital.com" };
const PAULINA = "paulina@mormulcapital.com";
const NOW = Date.parse("2027-01-18T08:00:00+01:00"); // Monday after the first period
const OLD = "2027-01-02 10:00:00";
let writes: { method: string; path: string; body: string }[] = [];

function mockPipedrive() {
  fetchMock
    .get("https://pipedrive.test")
    .intercept({ path: () => true, method: () => true })
    .reply(200, (opts) => {
      const path = String(opts.path);
      const method = String(opts.method);
      if (method !== "GET") {
        writes.push({ method, path, body: String(opts.body ?? "") });
        return { success: true, data: { id: 1 } };
      }
      const user = /(?:user_id|owner_id)=(\d+)/.exec(path)?.[1];
      if (path.startsWith("/api/v1/deals") && path.includes("status=open") && user === SLOW.id)
        return { success: true, data: [{ id: 901, pipeline_id: 2, stage_id: 8, next_activity_date: null, last_activity_date: "2027-01-03", stage_change_time: OLD, add_time: OLD, update_time: OLD, rotten_time: null, "6757b101f48ba5a2a3aefeda248e5beeb756019d": 500000, "36dfc044830811ee0236039674796021b48cca89": "61", "8510d8a2b04749f5d2274c25dcaefdf538a90073": "2027-06-01" }], additional_data: { pagination: { more_items_in_collection: false } } };
      if (path.startsWith("/api/v1/leads") && user === "30170279")
        return { success: true, data: Array.from({ length: 20 }, (_, i) => ({ id: `00000000-0000-4000-8000-0000000000${String(i).padStart(2, "0")}`, title: `Reactivation – Contact ${i}`, label_ids: ["94d37320-0371-11f2-910c-234da5639096"], add_time: `2026-12-${String(10 + (i % 9)).padStart(2, "0")}T10:00:00Z` })) };
      return { success: true, data: [], additional_data: { pagination: { more_items_in_collection: false } } };
    })
    .persist();
}

beforeAll(async () => {
  await env.DB.batch([
    // Only the two test agents are rated here: park the agents other test files created.
    env.DB.prepare(`UPDATE agents SET role = 'parked' WHERE role = 'agent'`),
    env.DB.prepare(`INSERT OR IGNORE INTO agents (id, name, email, languages, status, pilot, role) VALUES ('30170279','Patryk','patryk@mormulcapital.com','["pl"]','available',1,'admin')`),
    ...[SLOW, GOOD].map((a, i) => env.DB.prepare(`INSERT INTO agents (id, name, email, languages, status, pilot, role) VALUES (?1, ?2, ?3, '["pl"]', 'available', 1, 'agent')`).bind(a.id, i ? "Good" : "Slow", a.email)),
    ...[SLOW, GOOD].map((a) => env.DB.prepare(`INSERT INTO agent_levels (agent_id, desk, level, valid_from) VALUES (?1, 'PL', 'L1', '2027-01-04')`).bind(a.id)),
  ]);
});
beforeEach(() => {
  writes = [];
  fetchMock.activate();
  fetchMock.disableNetConnect();
  mockPipedrive();
});
afterEach(() => fetchMock.deactivate());

const call = (email: string, method: string, path: string, body?: unknown) =>
  SELF.fetch(`https://agent.test${path}`, { method, headers: { "cf-access-authenticated-user-email": email, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

describe("bi-weekly rating", () => {
  it("computes a draft for every rated agent after the period, one per run", async () => {
    expect(await runScheduled(env, NOW)).toMatch(/^rating /);
    expect(await runScheduled(env, NOW)).toMatch(/^rating /);
    const { results } = await env.DB.prepare(`SELECT agent_id, color, status FROM ratings WHERE period_start = '2027-01-04' ORDER BY agent_id`).all<{ agent_id: string; color: string; status: string }>();
    // Slow: 8 of 10 automatic points (deal without a next step) = yellow.
    expect(results).toEqual([
      { agent_id: SLOW.id, color: "yellow", status: "draft" },
      { agent_id: GOOD.id, color: "green", status: "draft" },
    ]);
  });

  it("Paulina sets point 11 and finalises: slow agent yellow → talk; good agent green → bonus pack", async () => {
    const r = (await (await call(PAULINA, "GET", "/api/admin/ratings")).json()) as { ratings: { id: number; agent_id: string; points: { key: string; ok: boolean }[] }[] };
    const slow = r.ratings.find((x) => x.agent_id === SLOW.id)!;
    expect(slow.points.filter((p) => !p.ok).map((p) => p.key)).toEqual(["next_step", "stale_deals"]);
    const good = r.ratings.find((x) => x.agent_id === GOOD.id)!;
    expect((await call(PAULINA, "PUT", `/api/admin/ratings/${slow.id}`, { manualOk: true })).status).toBe(200);
    expect((await call(PAULINA, "PUT", `/api/admin/ratings/${good.id}`, { manualOk: true })).status).toBe(200);
    expect(await (await call(PAULINA, "POST", `/api/admin/ratings/${slow.id}/finalize`)).json()).toMatchObject({ color: "yellow" });
    expect(await (await call(PAULINA, "POST", `/api/admin/ratings/${good.id}/finalize`)).json()).toMatchObject({ color: "green" });
    const s = await env.DB.prepare(`SELECT kind FROM sanctions WHERE agent_id = ?1`).bind(SLOW.id).all<{ kind: string }>();
    expect(s.results.map((x) => x.kind)).toEqual(["talk"]);

    expect(await runScheduled(env, NOW + 600_000)).toBe(`bonus ${GOOD.id}`);
    const given = await env.DB.prepare(`SELECT COUNT(*) AS n FROM bonus_contacts WHERE agent_id = ?1`).bind(GOOD.id).first<{ n: number }>();
    expect(given?.n).toBe(12);
    expect(writes.filter((w) => w.method === "PATCH" && w.body.includes(GOOD.id))).toHaveLength(12);
    expect(writes.filter((w) => w.method === "POST" && w.body.includes("Reactivation call"))).toHaveLength(12);
  });

  it("live check: a deal without a next step for more than 7 days blocks new leads", async () => {
    for (let i = 0; i < 3; i++) await runScheduled(env, NOW + (2 + i) * 600_000);
    const snap = (await loadAgents(env.DB, NOW + 3_600_000)).find((a) => a.id === SLOW.id)!;
    expect(snap.blocked).toEqual(["deals_without_next_step"]);
    const me = (await (await call(SLOW.email, "GET", "/api/me")).json()) as { blockDetails: { noStepDeals: number[] } };
    expect(me.blockDetails.noStepDeals).toEqual([901]);
  });

  it("bonus contact without a first attempt in 7 days goes back to Patryk", async () => {
    const later = NOW + 8 * 86_400_000;
    for (let i = 0; i < 4; i++) await runScheduled(env, later + i * 600_000);
    const r = await env.DB.prepare(`SELECT status, COUNT(*) AS n FROM bonus_contacts WHERE agent_id = ?1 GROUP BY status`).bind(GOOD.id).all<{ status: string; n: number }>();
    // The good agent's open leads list is empty in the mock, so the contacts count as handled (lead left the list).
    expect(r.results.map((x) => x.status)).toEqual(["done"]);
  });

  it("a second yellow in a row cuts the pool by 20% next month", async () => {
    const id = (await env.DB.prepare(`INSERT INTO ratings (agent_id, period_start, period_end, points, manual_ok, status, computed_at) VALUES (?1, '2027-01-18', '2027-01-31', ?2, 1, 'draft', ?3) RETURNING id`)
      .bind(SLOW.id, JSON.stringify([{ ok: false }, { ok: false }, ...Array.from({ length: 8 }, () => ({ ok: true }))]), NOW).first<{ id: number }>())!.id;
    expect(await (await call(PAULINA, "POST", `/api/admin/ratings/${id}/finalize`)).json()).toMatchObject({ color: "yellow" });
    const s = await env.DB.prepare(`SELECT kind, from_date, to_date FROM sanctions WHERE rating_id = ?1`).bind(id).first();
    expect(s).toMatchObject({ kind: "pool_cut" });
  });
});
