/**
 * Stage 2 – the first scenario end to end through the Worker, Durable Object and D1,
 * with Pipedrive and Zapier hooks mocked (no network).
 */
import { env, fetchMock, SELF } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BROADCAST_MS, EXCLUSIVE_MS } from "../../src/core";
import { loadAgents } from "../../src/lead-router";

const MARIUSZ = { id: "35093978", email: "mariusz@mormulcapital.com" };
const DYMITR = { id: "33817340", email: "dymitr@mormulcapital.com" };
// Monday 4.01.2027 10:15 Madrid (UTC+1)
const T0 = Date.parse("2027-01-04T10:15:00+01:00");

let calls: { url: string; body: string }[] = [];
/** Calls "logged in Pipedrive" per lead, returned by the mocked activities endpoint. */
let loggedCalls: Record<string, { type: string; owner_id: number; marked_as_done_time: string }[]> = {};

function mockOutbound() {
  for (const origin of ["https://pipedrive.test", "https://hooks.test"]) {
    fetchMock
      .get(origin)
      .intercept({ path: () => true, method: () => true })
      .reply(200, (opts) => {
        calls.push({ url: origin + opts.path, body: String(opts.body ?? "") });
        const m = /\/v2\/activities\?lead_id=([^&]+)/.exec(String(opts.path));
        if (m) return { success: true, data: loggedCalls[decodeURIComponent(m[1]!)] ?? [] };
        return { success: true };
      })
      .persist();
  }
}

const newLeadId = () => crypto.randomUUID();
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  SELF.fetch(`https://agent.test${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const sendLead = (leadId: string, at = T0) => post("/webhooks/lead", { leadId, source: "Poradnik", language: "pl", at }, { "x-router-secret": "test-secret" });
const asAgent = (agent: { email: string }, path: string, body: unknown) => post(path, body, { "cf-access-authenticated-user-email": agent.email });
const advance = (leadId: string, at: number) => env.LEAD_ROUTER.get(env.LEAD_ROUTER.idFromName(leadId)).advanceTo(at);
const ownerCalls = (leadId: string) => calls.filter((c) => c.url.includes(`/leads/${leadId}`) && c.body.includes("owner_id"));
const greetingCalls = (leadId: string) => calls.filter((c) => c.url.endsWith("/greeting") && c.body.includes(leadId));

beforeAll(async () => {
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO agents (id, name, email, languages, status, pilot) VALUES (?1, 'Mariusz', ?2, '["pl"]', 'available', 1)`).bind(MARIUSZ.id, MARIUSZ.email),
    env.DB.prepare(`INSERT INTO agents (id, name, email, languages, status, pilot) VALUES (?1, 'Dymitr', ?2, '["pl"]', 'available', 1)`).bind(DYMITR.id, DYMITR.email),
    env.DB.prepare(`INSERT OR IGNORE INTO agents (id, name, email, languages, status, pilot, role) VALUES ('30170279', 'Patryk', 'patryk@mormulcapital.com', '["pl"]', 'available', 1, 'admin')`),
    ...[MARIUSZ.id, DYMITR.id].flatMap((id) =>
      [1, 2, 3, 4, 5].map((d) => env.DB.prepare(`INSERT INTO schedules (agent_id, weekday, start_min, end_min, valid_from) VALUES (?1, ?2, 600, 1140, '2027-01-01')`).bind(id, d)),
    ),
    // Big pools so ordering is driven by lastOfferAt; Mariusz is listed first.
    env.DB.prepare(`INSERT INTO pools (agent_id, month, base_limit, computed_limit) VALUES (?1, '2027-01', 1000, 1000)`).bind(MARIUSZ.id),
    env.DB.prepare(`INSERT INTO pools (agent_id, month, base_limit, computed_limit) VALUES (?1, '2027-01', 1000, 1000)`).bind(DYMITR.id),
  ]);
});

beforeEach(() => {
  calls = [];
  loggedCalls = {};
  fetchMock.activate();
  fetchMock.disableNetConnect();
  mockOutbound();
});
afterEach(() => fetchMock.deactivate());

async function offeredTo(leadId: string): Promise<{ agent_id: string; phase: string; status: string }[]> {
  const { results } = await env.DB.prepare(`SELECT agent_id, phase, status FROM offers WHERE lead_id = ?1 ORDER BY created_at, agent_id`).bind(leadId).all();
  return results as { agent_id: string; phase: string; status: string }[];
}

describe("first scenario through the Worker", () => {
  it("agent 1 lets it expire, agent 2 accepts, Pipedrive owner set once, one greeting", async () => {
    const lead = newLeadId();
    expect(await (await sendLead(lead)).json()).toEqual({ result: "offered" });
    const first = (await offeredTo(lead))[0]!;
    const other = first.agent_id === MARIUSZ.id ? DYMITR : MARIUSZ;

    await advance(lead, T0 + EXCLUSIVE_MS);
    expect((await offeredTo(lead)).map((o) => [o.agent_id, o.phase, o.status])).toEqual([
      [first.agent_id, "exclusive", "expired"],
      [other.id, "broadcast", "pending"],
    ]);

    const r = await asAgent(other, `/api/offers/${lead}/accept`, { at: T0 + EXCLUSIVE_MS + 30_000 });
    expect(r.status).toBe(200);

    expect(ownerCalls(lead)).toHaveLength(1);
    expect(JSON.parse(ownerCalls(lead)[0]!.body)).toEqual({ owner_id: Number(other.id) });
    expect(greetingCalls(lead)).toHaveLength(0); // introduced only when the call starts
    expect((await asAgent(other, `/api/leads/${lead}/call`, { at: T0 + EXCLUSIVE_MS + 45_000 })).status).toBe(200);
    expect(greetingCalls(lead)).toHaveLength(1);

    const row = await env.DB.prepare(`SELECT state, owner_agent_id FROM leads WHERE pipedrive_lead_id = ?1`).bind(lead).first();
    expect(row).toEqual({ state: "assigned", owner_agent_id: other.id });

    // Leftover broadcast alarm later changes nothing.
    await advance(lead, T0 + EXCLUSIVE_MS + BROADCAST_MS);
    expect(ownerCalls(lead)).toHaveLength(1);
  });

  it("late accept from agent 1 is rejected with 409", async () => {
    const lead = newLeadId();
    await sendLead(lead);
    const first = (await offeredTo(lead))[0]!;
    const firstAgent = first.agent_id === MARIUSZ.id ? MARIUSZ : DYMITR;
    const other = firstAgent === MARIUSZ ? DYMITR : MARIUSZ;
    await advance(lead, T0 + EXCLUSIVE_MS);
    await asAgent(other, `/api/offers/${lead}/accept`, { at: T0 + EXCLUSIVE_MS + 1_000 });
    const late = await asAgent(firstAgent, `/api/offers/${lead}/accept`, { at: T0 + EXCLUSIVE_MS + 2_000 });
    expect(late.status).toBe(409);
    expect(ownerCalls(lead)).toHaveLength(1);
  });

  it("repeated webhook does not create a second offer", async () => {
    const lead = newLeadId();
    await sendLead(lead);
    const again = await sendLead(lead, T0 + 3_000);
    expect(await again.json()).toEqual({ result: "ignored" });
    expect(await offeredTo(lead)).toHaveLength(1);
    const { n } = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM events WHERE lead_id = ?1 AND type = 'lead.duplicate_ignored'`).bind(lead).first<{ n: number }>())!;
    expect(n).toBe(1);
  });

  it("app tap and 'press 1' sent at the same moment: one 200, one 409, one owner, one greeting", async () => {
    const lead = newLeadId();
    await sendLead(lead);
    const first = (await offeredTo(lead))[0]!;
    const agent = first.agent_id === MARIUSZ.id ? MARIUSZ : DYMITR;
    const [a, b] = await Promise.all([
      asAgent(agent, `/api/offers/${lead}/accept`, { channel: "app", at: T0 + 10_000 }),
      asAgent(agent, `/api/offers/${lead}/accept`, { channel: "phone", at: T0 + 10_000 }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    await Promise.all([
      asAgent(agent, `/api/leads/${lead}/call`, { at: T0 + 20_000 }),
      asAgent(agent, `/api/leads/${lead}/call`, { at: T0 + 20_000 }),
    ]);
    expect(ownerCalls(lead)).toHaveLength(1);
    expect(greetingCalls(lead)).toHaveLength(1);
  });

  it("rotation: two leads arriving together go to different agents", async () => {
    await env.DB.batch([env.DB.prepare(`DELETE FROM offers`), env.DB.prepare(`DELETE FROM leads`)]); // equal pools, clean month
    const a = newLeadId();
    await sendLead(a, T0 + 60_000);
    const firstA = (await offeredTo(a))[0]!.agent_id;
    const b = newLeadId();
    await sendLead(b, T0 + 120_000);
    const firstB = (await offeredTo(b))[0]!.agent_id;
    expect(firstB).not.toBe(firstA);
  });

  it("rejects a webhook without the shared secret and an unknown e-mail", async () => {
    expect((await post("/webhooks/lead", { leadId: newLeadId() })).status).toBe(401);
    expect((await asAgent({ email: "someone@example.com" }, `/api/offers/${newLeadId()}/accept`, {})).status).toBe(403);
  });

  it("Saturday daytime lead with no agent working goes to on-call (Patryk) at once", async () => {
    const lead = newLeadId();
    const saturday = Date.parse("2027-01-09T11:00:00+01:00");
    expect(await (await sendLead(lead, saturday)).json()).toEqual({ result: "oncall" });
    expect(ownerCalls(lead).map((c) => JSON.parse(c.body).owner_id)).toEqual([30170279]);
    expect(await offeredTo(lead)).toHaveLength(0);
  });

  it("Saturday night lead, nobody working on Sunday: waits until 9:00 Sunday, then on-call", async () => {
    const lead = newLeadId();
    expect(await (await sendLead(lead, Date.parse("2027-01-09T22:00:00+01:00"))).json()).toEqual({ result: "queued" });
    expect(calls.filter((c) => c.url.endsWith("/ack") && c.body.includes(lead))).toHaveLength(1);
    await advance(lead, Date.parse("2027-01-10T09:00:00+01:00"));
    expect(ownerCalls(lead).map((c) => JSON.parse(c.body).owner_id)).toEqual([30170279]);
  });

  it("nobody scheduled for more than 72 h: on-call (Patryk) gets the lead at once", async () => {
    await env.DB.prepare(`INSERT INTO absences (agent_id, from_date, to_date, reason) VALUES (?1, '2027-02-01', '2027-02-28', 'test'), (?2, '2027-02-01', '2027-02-28', 'test')`)
      .bind(MARIUSZ.id, DYMITR.id)
      .run();
    const lead = newLeadId();
    expect(await (await sendLead(lead, Date.parse("2027-02-02T11:00:00+01:00"))).json()).toEqual({ result: "oncall" });
    expect(JSON.parse(ownerCalls(lead)[0]!.body)).toEqual({ owner_id: 30170279 });
    expect(calls.filter((c) => c.url.endsWith("/oncall"))).toHaveLength(1);
  });

  it("night lead: neutral ack at once, 30 min at 9:00, agent introduced after the call is in Pipedrive", async () => {
    await env.DB.prepare(`DELETE FROM absences`).run();
    const lead = newLeadId();
    const night = Date.parse("2027-01-12T23:10:00+01:00");
    const nine = Date.parse("2027-01-13T10:00:00+01:00"); // test schedules start at 10:00
    expect(await (await sendLead(lead, night)).json()).toEqual({ result: "queued" });
    expect(calls.filter((c) => c.url.endsWith("/ack"))).toHaveLength(1);

    await advance(lead, nine);
    const first = (await offeredTo(lead))[0]!;
    const agent = first.agent_id === MARIUSZ.id ? MARIUSZ : DYMITR;
    expect((await asAgent(agent, `/api/offers/${lead}/accept`, { at: nine + 2 * 60_000 })).status).toBe(200);
    expect(ownerCalls(lead).map((c) => JSON.parse(c.body).owner_id)).toEqual([Number(agent.id)]);
    expect(greetingCalls(lead)).toHaveLength(0);

    loggedCalls[lead] = [{ type: "call", owner_id: Number(agent.id), marked_as_done_time: new Date(nine + 5 * 60_000).toISOString() }];
    await advance(lead, nine + 7 * 60_000);
    expect(greetingCalls(lead)).toHaveLength(1);
  });

  it("night lead taken but not called by the deadline goes to the other agent", async () => {
    const lead = newLeadId();
    const night = Date.parse("2027-01-13T22:00:00+01:00");
    const open = Date.parse("2027-01-14T10:00:00+01:00");
    await sendLead(lead, night);
    await advance(lead, open);
    const first = (await offeredTo(lead))[0]!;
    const agent = first.agent_id === MARIUSZ.id ? MARIUSZ : DYMITR;
    const other = agent === MARIUSZ ? DYMITR : MARIUSZ;
    await asAgent(agent, `/api/offers/${lead}/accept`, { at: open + 60_000 });
    await advance(lead, open + 30 * 60_000);
    expect(ownerCalls(lead).map((c) => JSON.parse(c.body).owner_id)).toEqual([Number(agent.id), 30170279]);
    expect((await asAgent(other, `/api/offers/${lead}/accept`, { at: open + 31 * 60_000 })).status).toBe(200);
    expect(ownerCalls(lead).map((c) => JSON.parse(c.body).owner_id)).toEqual([Number(agent.id), 30170279, Number(other.id)]);
    await asAgent(other, `/api/leads/${lead}/call`, { at: open + 32 * 60_000 });
    expect(greetingCalls(lead)).toHaveLength(1);
  });

  it("daytime: taken but Call not tapped in 5 min -> lead goes to the other agent; late tap refused", async () => {
    const lead = newLeadId();
    await sendLead(lead);
    const first = (await offeredTo(lead))[0]!;
    const agent = first.agent_id === MARIUSZ.id ? MARIUSZ : DYMITR;
    const other = agent === MARIUSZ ? DYMITR : MARIUSZ;
    await asAgent(agent, `/api/offers/${lead}/accept`, { at: T0 + 30_000 });
    await advance(lead, T0 + 30_000 + 5 * 60_000);
    expect(ownerCalls(lead).map((c) => JSON.parse(c.body).owner_id)).toEqual([Number(agent.id), 30170279]);
    expect((await asAgent(agent, `/api/leads/${lead}/call`, { at: T0 + 30_000 + 5 * 60_000 + 1_000 })).status).toBe(403);
    expect((await asAgent(other, `/api/offers/${lead}/accept`, { at: T0 + 6 * 60_000 })).status).toBe(200);
    expect((await asAgent(other, `/api/leads/${lead}/call`, { at: T0 + 7 * 60_000 })).status).toBe(200);
    // later check changes nothing
    await advance(lead, T0 + 6 * 60_000 + 5 * 60_000);
    expect(ownerCalls(lead).map((c) => JSON.parse(c.body).owner_id)).toEqual([Number(agent.id), 30170279, Number(other.id)]);
    expect(greetingCalls(lead)).toHaveLength(1);
  });

  it("call outcome: done call activity in Pipedrive; no answer adds a second attempt in 2 h; others refused", async () => {
    const lead = newLeadId();
    await sendLead(lead);
    const first = (await offeredTo(lead))[0]!;
    const agent = first.agent_id === MARIUSZ.id ? MARIUSZ : DYMITR;
    const other = agent === MARIUSZ ? DYMITR : MARIUSZ;
    await asAgent(agent, `/api/offers/${lead}/accept`, { at: T0 + 30_000 });
    expect((await asAgent(other, `/api/leads/${lead}/outcome`, { outcome: "answered" })).status).toBe(403);
    expect((await asAgent(agent, `/api/leads/${lead}/outcome`, { outcome: "no_answer" })).status).toBe(200);
    await asAgent(agent, `/api/leads/${lead}/outcome`, { outcome: "no_answer" }); // double tap
    const acts = calls.filter((c) => c.url.endsWith("/api/v1/activities")).map((c) => JSON.parse(c.body));
    expect(acts).toHaveLength(2);
    expect(acts[0]).toMatchObject({ subject: "Call – no answer", type: "call", done: 1, lead_id: lead, user_id: Number(agent.id) });
    expect(acts[1]).toMatchObject({ subject: "Second call attempt", type: "call", done: 0, lead_id: lead });
  });

  it("NL lead: offered only to Karol; not taken -> stays with Karol, on-call alerted", async () => {
    const lead = newLeadId();
    await post("/webhooks/lead", { leadId: lead, source: "Meta NL", language: "nl", at: T0 }, { "x-router-secret": "test-secret" });
    expect((await offeredTo(lead)).map((o) => o.agent_id)).toEqual(["34256295"]);
    await advance(lead, T0 + EXCLUSIVE_MS);
    expect(ownerCalls(lead).map((c) => JSON.parse(c.body).owner_id)).toEqual([34256295]);
    expect(calls.filter((c) => c.url.endsWith("/oncall") && c.body.includes(lead))).toHaveLength(1);
    expect(greetingCalls(lead)).toHaveLength(0);
  });
});

describe("rules from 29.12.2026", () => {
  const T1 = Date.parse("2027-01-05T11:00:00+01:00"); // Tuesday

  it("budget over 1 M EUR: straight to Patryk with 15 min to call, then Dymitr", async () => {
    const lead = newLeadId();
    const r = await post("/webhooks/lead", { leadId: lead, source: "Poradnik", language: "pl", budgetMax: 1_500_000, at: T1 }, { "x-router-secret": "test-secret" });
    expect(await r.json()).toEqual({ result: "vip" });
    expect(await offeredTo(lead)).toHaveLength(0);
    expect(ownerCalls(lead).map((c) => JSON.parse(c.body).owner_id)).toEqual([30170279]);
    await advance(lead, T1 + 10 * 60_000);
    expect(ownerCalls(lead)).toHaveLength(1); // still Patryk
    await advance(lead, T1 + 15 * 60_000);
    expect(ownerCalls(lead).map((c) => JSON.parse(c.body).owner_id)).toEqual([30170279, Number(DYMITR.id)]);
    // Dymitr late: alert only, the lead stays with him.
    await advance(lead, T1 + 21 * 60_000);
    expect(ownerCalls(lead)).toHaveLength(2);
  });

  it("budget over 1 M EUR: Patryk calls in time and keeps the lead", async () => {
    const lead = newLeadId();
    await post("/webhooks/lead", { leadId: lead, language: "pl", budgetMax: 2_000_000, at: T1 }, { "x-router-secret": "test-secret" });
    expect((await asAgent({ email: "patryk@mormulcapital.com" }, `/api/leads/${lead}/call`, { at: T1 + 3 * 60_000 })).status).toBe(200);
    await advance(lead, T1 + 16 * 60_000);
    expect(ownerCalls(lead).map((c) => JSON.parse(c.body).owner_id)).toEqual([30170279]);
    expect(greetingCalls(lead)).toHaveLength(1);
  });

  it("budget exactly 1 M EUR goes through the normal rotation", async () => {
    const lead = newLeadId();
    const r = await post("/webhooks/lead", { leadId: lead, language: "pl", budgetMax: 1_000_000, at: T1 }, { "x-router-secret": "test-secret" });
    expect(await r.json()).toEqual({ result: "offered" });
  });

  it("a lead taken back for no call counts to the pool of the agent who did not call", async () => {
    const at = T1 + 60 * 60_000;
    const used = async (id: string, t: number) => (await loadAgents(env.DB, t)).find((a) => a.id === id)!.poolUsed;
    const before = { m: await used(MARIUSZ.id, at), d: await used(DYMITR.id, at) };
    const lead = newLeadId();
    await sendLead(lead, at);
    const first = (await offeredTo(lead))[0]!;
    const agent = first.agent_id === MARIUSZ.id ? MARIUSZ : DYMITR;
    const other = agent === MARIUSZ ? DYMITR : MARIUSZ;
    await asAgent(agent, `/api/offers/${lead}/accept`, { at: at + 60_000 });
    await advance(lead, at + 6 * 60_000); // no Call in 5 min -> taken back, offered to the other agent
    await asAgent(other, `/api/offers/${lead}/accept`, { at: at + 7 * 60_000 });
    const t = at + 8 * 60_000;
    expect(await used(agent.id, t)).toBe((agent === MARIUSZ ? before.m : before.d) + 1);
    expect(await used(other.id, t)).toBe((other === MARIUSZ ? before.m : before.d) + 1);
  });

  it("agent blocked by a fresh Pipedrive check gets no offers", async () => {
    const at = T1 + 3 * 3_600_000;
    await env.DB.prepare(`INSERT INTO agent_checks (agent_id, checked_at, no_step_deals, missing_res_fields) VALUES (?1, ?2, 1, 0)
      ON CONFLICT(agent_id) DO UPDATE SET checked_at = ?2, no_step_deals = 1`).bind(MARIUSZ.id, at - 1000).run();
    for (let i = 0; i < 3; i++) {
      const lead = newLeadId();
      await sendLead(lead, at + i * 1000);
      expect((await offeredTo(lead)).map((o) => o.agent_id)).toEqual([DYMITR.id]);
    }
    await env.DB.prepare(`DELETE FROM agent_checks`).run();
  });
});

