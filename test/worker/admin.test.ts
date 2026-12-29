import { env, fetchMock, SELF } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadAgents } from "../../src/lead-router";

const PATRYK = "patryk@mormulcapital.com";
const PAULINA = "paulina@mormulcapital.com";
const KAROL = "karol@mormulcapital.com";

beforeAll(async () => {
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO agents (id, name, email, languages, status, pilot, role) VALUES ('30170279','Patryk',?1,'["pl"]','available',1,'admin')`).bind(PATRYK),
    env.DB.prepare(`INSERT OR IGNORE INTO agents (id, name, email, languages, status, pilot) VALUES ('31328920','Renata','renata@mormulcapital.com','["pl"]','available',1)`),
    env.DB.prepare(`INSERT OR IGNORE INTO agent_levels (agent_id, desk, level, valid_from) VALUES ('31328920','PL','L1','2027-01-04')`),
    env.DB.prepare(`INSERT OR IGNORE INTO pools (agent_id, month, base_limit, computed_limit) VALUES ('30170279','2027-01',25,25)`),
    // Renata: Mon–Fri 10:00–14:00 = 20 h a week
    ...[1, 2, 3, 4, 5].map((d) => env.DB.prepare(`INSERT INTO schedules (agent_id, weekday, start_min, end_min, valid_from) VALUES ('31328920', ?1, 600, 840, '2027-01-01')`).bind(d)),
  ]);
});
beforeEach(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});
afterEach(() => fetchMock.deactivate());

const get = (email: string, path: string) => SELF.fetch(`https://agent.test${path}`, { headers: { "cf-access-authenticated-user-email": email } });
const put = (email: string, path: string, body: unknown) =>
  SELF.fetch(`https://agent.test${path}`, { method: "PUT", headers: { "cf-access-authenticated-user-email": email, "content-type": "application/json" }, body: JSON.stringify(body) });

describe("pools", () => {
  const jan = Date.parse("2027-01-11T10:30:00+01:00");
  it("automatic: L1 30–50 scaled by weekly hours (20 h -> 40); Patryk only with a pool set by hand for that month", async () => {
    const agents = await loadAgents(env.DB, jan);
    expect(agents.find((a) => a.id === "31328920")?.poolLimit).toBe(40);
    expect(agents.find((a) => a.id === "30170279")?.poolLimit).toBe(25);
    const feb = await loadAgents(env.DB, Date.parse("2027-02-10T10:30:00+01:00"));
    expect(feb.find((a) => a.id === "30170279")?.poolLimit).toBe(0);
  });

  it("admin can set a pool by hand and go back to automatic", async () => {
    expect((await put(PATRYK, "/api/admin/pools", { agentId: "31328920", month: "2027-01", limit: 33 })).status).toBe(200);
    expect((await loadAgents(env.DB, jan)).find((a) => a.id === "31328920")?.poolLimit).toBe(33);
    expect((await put(PATRYK, "/api/admin/pools", { agentId: "31328920", month: "2027-01", limit: null })).status).toBe(200);
    expect((await loadAgents(env.DB, jan)).find((a) => a.id === "31328920")?.poolLimit).toBe(40);
    expect((await put(PAULINA, "/api/admin/pools", { agentId: "31328920", month: "2027-01", limit: 10 })).status).toBe(403);
  });
});

describe("admin and coordinator panel", () => {
  it("roles: Patryk admin, Paulina coordinator, agents no access", async () => {
    expect(((await (await get(PAULINA, "/api/me")).json()) as { agent: { role: string } }).agent.role).toBe("coordinator");
    expect((await get(PATRYK, "/api/admin/overview")).status).toBe(200);
    expect((await get(PAULINA, "/api/admin/overview")).status).toBe(200);
    expect((await get(KAROL, "/api/admin/overview")).status).toBe(403);
  });

  it("amounts only for the admin", async () => {
    expect(await (await get(PATRYK, "/api/admin/results")).text()).toMatch(/estCommission/);
    const pau = await get(PAULINA, "/api/admin/results");
    expect(pau.status).toBe(200);
    expect(await pau.text()).not.toMatch(/estCommission|volume/);
    const o = await (await get(PAULINA, "/api/admin/overview")).text();
    expect(o).not.toMatch(/estCommission|volume/);
  });

  it("overview lists pilot agents (Paulina is not one), coverage per language", async () => {
    const o = (await (await get(PATRYK, "/api/admin/overview")).json()) as { agents: { name: string; sticky: boolean }[]; coverage: { language: string; days: { hours: number[] }[] }[] };
    const names = o.agents.map((a) => a.name);
    expect(names).toContain("Karol");
    expect(names).not.toContain("Paulina");
    expect(o.agents.find((a) => a.name === "Karol")?.sticky).toBe(true);
    expect(o.coverage.map((c) => c.language)).toEqual(["pl", "nl", "ru", "uk"]);
    expect(o.coverage[0]!.days).toHaveLength(7);
    expect(o.coverage[0]!.days[0]!.hours).toHaveLength(11);
  });
});
