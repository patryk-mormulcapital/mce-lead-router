/**
 * HTTP API of the MCE Lead Router.
 *  POST /webhooks/lead              – from Zapier (header x-router-secret)
 *  GET  /api/me/offers              – pending offers of the signed-in agent
 *  POST /api/offers/:leadId/accept  – body { channel?: "app" | "whatsapp" | "phone" }
 *  POST /api/offers/:leadId/decline
 * Agent identity = Cloudflare Access e-mail header (JWT verification comes with stage 3).
 */
import { Hono } from "hono";
import { createRemoteJWKSet, jwtVerify } from "jose";
import type { Channel } from "./core";
import type { Env } from "./env";
import { loadAgents } from "./lead-router";
import { pushToAgent, vapid } from "./push";
import { adminResults, overview } from "./admin";
import { cachedReservations, periods, totals, daysWithoutReservation } from "./results";
import { STICKY_BY_LANGUAGE, PL_DESK, type Level } from "./levels";

export { LeadRouter } from "./lead-router";

const app = new Hono<{ Bindings: Env; Variables: { agentId: string; role: string } }>();

const stub = (env: Env, leadId: string) => env.LEAD_ROUTER.get(env.LEAD_ROUTER.idFromName(leadId));
const testAt = (env: Env, body: { at?: unknown }) => (env.ALLOW_TEST_CLOCK === "1" && typeof body.at === "number" ? body.at : undefined);

app.get("/health", (c) => c.json({ ok: true }));

app.post("/webhooks/lead", async (c) => {
  if (!c.env.ROUTER_SECRET || c.req.header("x-router-secret") !== c.env.ROUTER_SECRET) return c.json({ error: "unauthorized" }, 401);
  const body = await c.req.json<{ leadId?: unknown; source?: unknown; language?: unknown; at?: unknown }>().catch(() => ({}) as Record<string, unknown>);
  if (typeof body.leadId !== "string" || !/^[0-9a-f-]{36}$/i.test(body.leadId)) return c.json({ error: "leadId must be a Pipedrive lead UUID" }, 400);
  const result = await stub(c.env, body.leadId).receiveLead({
    leadId: body.leadId,
    source: typeof body.source === "string" ? body.source : undefined,
    language: typeof body.language === "string" ? body.language.toLowerCase() : "pl",
    at: testAt(c.env, body),
  });
  return c.json({ result });
});

let jwks: ReturnType<typeof createRemoteJWKSet> | null = null;

/**
 * Agent identity. In production every /api request must carry a valid Cloudflare Access
 * JWT for this application (ACCESS_TEAM_DOMAIN + ACCESS_AUD); the e-mail comes from the
 * verified token, never from a plain header.
 */
async function agentEmail(c: { env: Env; req: { header: (n: string) => string | undefined } }): Promise<string | undefined> {
  if (c.env.ACCESS_AUD && c.env.ACCESS_TEAM_DOMAIN) {
    const token = c.req.header("cf-access-jwt-assertion");
    if (!token) return undefined;
    jwks ??= createRemoteJWKSet(new URL(`https://${c.env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`));
    try {
      const { payload } = await jwtVerify(token, jwks, { issuer: `https://${c.env.ACCESS_TEAM_DOMAIN}`, audience: c.env.ACCESS_AUD });
      return typeof payload.email === "string" ? payload.email.toLowerCase() : undefined;
    } catch {
      return undefined;
    }
  }
  // Local development and tests only: trust the plain header. Production without ACCESS_AUD refuses everyone.
  if (c.env.DEV_TRUST_EMAIL_HEADER === "1") return c.req.header("cf-access-authenticated-user-email")?.toLowerCase();
  return undefined;
}

app.use("/api/*", async (c, next) => {
  const email = await agentEmail(c);
  if (!email) return c.json({ error: "not signed in" }, 401);
  const row = await c.env.DB.prepare(`SELECT id, role FROM agents WHERE lower(email) = ?1`).bind(email).first<{ id: string; role: string }>();
  if (!row) return c.json({ error: "not an agent" }, 403);
  c.set("agentId", row.id);
  c.set("role", row.role ?? "agent");
  await next();
});

app.get("/api/me/offers", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT o.id, o.lead_id, o.phase, o.expires_at, l.source, l.language
       FROM offers o JOIN leads l ON l.pipedrive_lead_id = o.lead_id
      WHERE o.agent_id = ?1 AND o.status = 'pending' AND o.expires_at > ?2
      ORDER BY o.created_at`,
  )
    .bind(c.get("agentId"), Date.now())
    .all();
  return c.json({ offers: results });
});

const STATUS: Record<string, 200 | 404 | 409 | 410> = { accepted: 200, declined: 200, already_taken: 409, offer_expired: 410, no_offer: 404 };

app.post("/api/offers/:leadId/accept", async (c) => {
  const body = await c.req.json<{ channel?: Channel; at?: unknown }>().catch(() => ({}) as { channel?: Channel; at?: unknown });
  const channel: Channel = body.channel === "phone" || body.channel === "whatsapp" ? body.channel : "app";
  const reply = await stub(c.env, c.req.param("leadId")).acceptOffer({ agentId: c.get("agentId"), channel, at: testAt(c.env, body) });
  return c.json({ result: reply }, STATUS[reply] ?? 409);
});

app.post("/api/offers/:leadId/decline", async (c) => {
  const body = await c.req.json<{ at?: unknown }>().catch(() => ({}) as { at?: unknown });
  const reply = await stub(c.env, c.req.param("leadId")).declineOffer({ agentId: c.get("agentId"), at: testAt(c.env, body) });
  return c.json({ result: reply }, STATUS[reply] ?? 409);
});

// ---- Agent app ---------------------------------------------------------------

const today = () => new Date().toISOString().slice(0, 10);

app.get("/api/me", async (c) => {
  const id = c.get("agentId");
  const db = c.env.DB;
  const now = Date.now();
  const [agent, schedule, absences] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT id, name, email, languages, status, pause_until FROM agents WHERE id = ?1`).bind(id),
    db.prepare(`SELECT weekday, start_min, end_min FROM schedules WHERE agent_id = ?1 AND (valid_to IS NULL OR valid_to >= ?2) ORDER BY weekday, start_min`).bind(id, today()),
    db.prepare(`SELECT rowid AS id, from_date, to_date, reason FROM absences WHERE agent_id = ?1 AND to_date >= ?2 ORDER BY from_date`).bind(id, today()),
  ]);
  const snap = (await loadAgents(db, now)).find((a) => a.id === id);
  const a = agent?.results[0] ?? {};
  return c.json({
    agent: { id, name: a.name, role: c.get("role"), languages: JSON.parse(String(a.languages ?? "[]")), status: a.status, pauseUntil: a.pause_until ?? null },
    pool: { used: snap?.poolUsed ?? 0, limit: snap?.poolLimit ?? 0 },
    schedule: schedule?.results ?? [],
    absences: absences?.results ?? [],
  });
});

app.post("/api/me/status", async (c) => {
  const body = await c.req.json<{ status?: string; pauseMinutes?: number }>().catch(() => ({}) as { status?: string; pauseMinutes?: number });
  const id = c.get("agentId");
  let status = body.status;
  let pauseUntil: number | null = null;
  if (typeof body.pauseMinutes === "number" && [15, 30, 60].includes(body.pauseMinutes)) {
    status = "paused";
    pauseUntil = Date.now() + body.pauseMinutes * 60_000;
  }
  if (status !== "available" && status !== "offline" && status !== "paused") return c.json({ error: "status" }, 400);
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE agents SET status = ?2, pause_until = ?3 WHERE id = ?1`).bind(id, status === "paused" ? "available" : status, pauseUntil),
    c.env.DB.prepare(`INSERT OR IGNORE INTO events (agent_id, type, payload, at, idempotency_key) VALUES (?1, 'agent.status_changed', ?2, ?3, ?4)`)
      .bind(id, JSON.stringify({ status, pauseUntil }), Date.now(), `status:${id}:${Date.now()}`),
  ]);
  return c.json({ ok: true });
});

app.put("/api/me/schedule", async (c) => {
  const body = await c.req.json<{ slots?: { weekday: number; startMin: number; endMin: number }[] }>().catch(() => ({}) as { slots?: never[] });
  const slots = body.slots ?? [];
  const valid = slots.every((s) => Number.isInteger(s.weekday) && s.weekday >= 1 && s.weekday <= 7 && Number.isInteger(s.startMin) && Number.isInteger(s.endMin) && 0 <= s.startMin && s.startMin < s.endMin && s.endMin <= 1440);
  if (!valid || slots.length > 50) return c.json({ error: "invalid slots" }, 400);
  const id = c.get("agentId");
  const t = today();
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  await c.env.DB.batch([
    c.env.DB.prepare(`DELETE FROM schedules WHERE agent_id = ?1 AND valid_from >= ?2`).bind(id, t),
    c.env.DB.prepare(`UPDATE schedules SET valid_to = ?2 WHERE agent_id = ?1 AND valid_to IS NULL`).bind(id, yesterday),
    ...slots.map((s) => c.env.DB.prepare(`INSERT INTO schedules (agent_id, weekday, start_min, end_min, valid_from) VALUES (?1, ?2, ?3, ?4, ?5)`).bind(id, s.weekday, s.startMin, s.endMin, t)),
  ]);
  return c.json({ ok: true });
});

app.post("/api/me/absences", async (c) => {
  const b = await c.req.json<{ fromDate?: string; toDate?: string; reason?: string }>().catch(() => ({}) as Record<string, string>);
  const re = /^\d{4}-\d{2}-\d{2}$/;
  if (!b.fromDate || !b.toDate || !re.test(b.fromDate) || !re.test(b.toDate) || b.toDate < b.fromDate) return c.json({ error: "dates" }, 400);
  await c.env.DB.prepare(`INSERT INTO absences (agent_id, from_date, to_date, reason) VALUES (?1, ?2, ?3, ?4)`).bind(c.get("agentId"), b.fromDate, b.toDate, (b.reason ?? "").slice(0, 100)).run();
  return c.json({ ok: true });
});

app.delete("/api/me/absences/:id", async (c) => {
  await c.env.DB.prepare(`DELETE FROM absences WHERE rowid = ?1 AND agent_id = ?2`).bind(Number(c.req.param("id")), c.get("agentId")).run();
  return c.json({ ok: true });
});

app.get("/api/me/leads", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT pipedrive_lead_id AS id, source, language, assigned_at FROM leads WHERE owner_agent_id = ?1 AND assigned_at >= ?2 ORDER BY assigned_at DESC LIMIT 30`,
  )
    .bind(c.get("agentId"), Date.now() - 14 * 86_400_000)
    .all();
  return c.json({ leads: results });
});

const madridToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Madrid" }).format(new Date());

app.get("/api/me/results", async (c) => {
  const id = c.get("agentId");
  const today = madridToday();
  const p = periods(today);
  const list = await cachedReservations(c.env, id);
  const lv = await c.env.DB.prepare(
    `SELECT level, valid_from, desk FROM agent_levels WHERE agent_id = ?1
     ORDER BY CASE WHEN valid_from <= ?2 THEN 0 ELSE 1 END, valid_from DESC LIMIT 1`,
  )
    .bind(id, today)
    .first<{ level: Level; valid_from: string; desk: string }>();
  const rule = lv ? PL_DESK.levels[lv.level] : null;
  return c.json({
    today,
    year: { label: today.slice(0, 4), ...totals(list, ...p.year) },
    quarter: { label: p.quarterLabel, ...totals(list, ...p.quarter) },
    level: lv && rule
      ? {
          level: lv.level,
          validFrom: lv.valid_from,
          minReservations: rule.minReservationsPerQuarter,
          companyNeeded: Math.ceil(rule.minReservationsPerQuarter * rule.minCompanyShare),
          leadsPerMonth: Object.values(STICKY_BY_LANGUAGE).includes(id) ? "All NL" : `${rule.leadsMin}–${rule.leadsMax}`,
          minQualifiedRate: PL_DESK.minQualifiedRate,
          noReservation: lv.level === "L1" && today >= PL_DESK.noReservationCountFrom
            ? { days: daysWithoutReservation(list, today, PL_DESK.noReservationCountFrom), limit: PL_DESK.noReservationDaysLimit }
            : null,
        }
      : null,
    // Own estimated share only; never other agents' commission.
    showCommission: true,
  });
});

app.get("/api/team", async (c) => {
  const me = c.get("agentId");
  const today = madridToday();
  const p = periods(today);
  const { results: agents } = await c.env.DB.prepare(`SELECT id, name FROM agents WHERE pilot = 1 AND id != ?1`).bind(c.env.ONCALL_AGENT_ID).all<{ id: string; name: string }>();
  const lists = await Promise.all(agents.map(async (a) => ({ a, list: await cachedReservations(c.env, a.id) })));
  const ranking = lists
    .map(({ a, list }) => {
      const q = totals(list, ...p.quarter);
      const y = totals(list, ...p.year);
      return { name: a.name, me: a.id === me, reservationsQuarter: q.reservations, volumeQuarter: q.volume, reservationsYear: y.reservations };
    })
    .sort((x, y) => y.reservationsQuarter - x.reservationsQuarter || y.volumeQuarter - x.volumeQuarter);

  const contest = await c.env.DB.prepare(`SELECT * FROM contests WHERE active = 1 AND starts <= ?1 AND ends >= ?1 ORDER BY ends LIMIT 1`).bind(today).first<{
    name: string; starts: string; ends: string; team_min_reservations: number | null; team_min_volume: number | null; rules: string | null;
  }>();
  let contestOut = null;
  if (contest) {
    const standings = lists
      .map(({ a, list }) => {
        const t = totals(list, contest.starts, contest.ends);
        return { name: a.name, me: a.id === me, reservations: t.reservations, volume: t.volume };
      })
      .sort((x, y) => y.reservations - x.reservations || y.volume - x.volume);
    contestOut = {
      name: contest.name,
      ends: contest.ends,
      rules: contest.rules,
      team: {
        reservations: standings.reduce((s, r) => s + r.reservations, 0),
        volume: standings.reduce((s, r) => s + r.volume, 0),
        minReservations: contest.team_min_reservations,
        minVolume: contest.team_min_volume,
      },
      standings,
    };
  }
  return c.json({ quarterLabel: p.quarterLabel, ranking, contest: contestOut });
});

app.get("/api/push/key", async (c) => c.json({ publicKey: (await vapid(c.env.DB)).publicKey }));

app.post("/api/push/subscribe", async (c) => {
  const b = await c.req.json<{ endpoint?: string; keys?: { p256dh?: string; auth?: string } }>().catch(() => ({}) as { endpoint?: string; keys?: { p256dh?: string; auth?: string } });
  if (!b.endpoint?.startsWith("https://") || !b.keys?.p256dh || !b.keys?.auth) return c.json({ error: "subscription" }, 400);
  await c.env.DB.prepare(
    `INSERT INTO push_subscriptions (agent_id, endpoint, keys, created_at) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(endpoint) DO UPDATE SET agent_id = ?1, keys = ?3, created_at = ?4`,
  )
    .bind(c.get("agentId"), b.endpoint, JSON.stringify({ p256dh: b.keys.p256dh, auth: b.keys.auth }), Date.now())
    .run();
  return c.json({ ok: true });
});

app.post("/api/push/test", async (c) => {
  const n = await pushToAgent(c.env.DB, c.get("agentId"), { title: "MCE Agent", body: "Test: notifications work on this phone.", url: "/", tag: "test", ttlSeconds: 120 });
  return c.json({ delivered: n });
});

app.get("/api/push/status", async (c) => {
  const row = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM push_subscriptions WHERE agent_id = ?1`).bind(c.get("agentId")).first<{ n: number }>();
  return c.json({ devices: row?.n ?? 0 });
});

/** Client name and phone, read live from Pipedrive and only for the lead's owner (nothing stored). */
/** Agent tapped "Call": confirms the call start (5-min rule) before the phone dialer opens. */
app.post("/api/leads/:leadId/call", async (c) => {
  const body = await c.req.json<{ at?: unknown }>().catch(() => ({}) as { at?: unknown });
  const reply = await stub(c.env, c.req.param("leadId")).startCall({ agentId: c.get("agentId"), at: testAt(c.env, body) });
  return c.json({ result: reply }, reply === "accepted" ? 200 : 403);
});

const OUTCOMES = { answered: "Call – client answered", no_answer: "Call – no answer", wrong_number: "Call – wrong number" } as const;
const SECOND_TRY_MS = 2 * 3_600_000;

/**
 * Call outcome from the app. Logs a done call activity on the lead in Pipedrive (owner = agent);
 * no answer -> also a call task for a second attempt in 2 h.
 */
app.post("/api/leads/:leadId/outcome", async (c) => {
  const leadId = c.req.param("leadId");
  const agentId = c.get("agentId");
  const { outcome } = await c.req.json<{ outcome?: string }>().catch(() => ({}) as { outcome?: string });
  if (!outcome || !(outcome in OUTCOMES)) return c.json({ error: "bad outcome" }, 400);
  const row = await c.env.DB.prepare(`SELECT owner_agent_id FROM leads WHERE pipedrive_lead_id = ?1`).bind(leadId).first<{ owner_agent_id: string | null }>();
  if (!row || row.owner_agent_id !== agentId) return c.json({ error: "not your lead" }, 403);
  const now = Date.now();
  const key = `outcome:${leadId}:${agentId}:${outcome}:${Math.floor(now / 60_000)}`; // one per outcome per minute (double taps)
  const fresh = await c.env.DB.prepare(`INSERT OR IGNORE INTO events (lead_id, agent_id, type, payload, at, idempotency_key) VALUES (?1, ?2, 'call.outcome', ?3, ?4, ?5)`)
    .bind(leadId, agentId, JSON.stringify({ outcome }), now, key)
    .run();
  if (!fresh.meta.changes) return c.json({ ok: true, duplicate: true });
  if (!c.env.PIPEDRIVE_TOKEN) return c.json({ ok: true, pipedrive: false });
  const post = (body: Record<string, unknown>) =>
    fetch(`${c.env.PIPEDRIVE_API_BASE}/activities`, { method: "POST", headers: { "x-api-token": c.env.PIPEDRIVE_TOKEN!, "content-type": "application/json" }, body: JSON.stringify(body) });
  const ymd = (t: number) => new Date(t).toISOString().slice(0, 10);
  const hm = (t: number) => new Date(t).toISOString().slice(11, 16); // Pipedrive API times are UTC
  await post({ subject: OUTCOMES[outcome as keyof typeof OUTCOMES], type: "call", done: 1, lead_id: leadId, user_id: Number(agentId), due_date: ymd(now), due_time: hm(now), note: "Logged from MCE Agent app" });
  if (outcome === "no_answer") {
    const t = now + SECOND_TRY_MS;
    await post({ subject: "Second call attempt", type: "call", done: 0, lead_id: leadId, user_id: Number(agentId), due_date: ymd(t), due_time: hm(t) });
  }
  return c.json({ ok: true, pipedrive: true });
});

app.get("/api/leads/:leadId/contact", async (c) => {
  const leadId = c.req.param("leadId");
  const row = await c.env.DB.prepare(`SELECT owner_agent_id FROM leads WHERE pipedrive_lead_id = ?1`).bind(leadId).first<{ owner_agent_id: string | null }>();
  if (!row || row.owner_agent_id !== c.get("agentId")) return c.json({ error: "not your lead" }, 403);
  if (!c.env.PIPEDRIVE_TOKEN) return c.json({ name: null, phone: null });
  const h = { "x-api-token": c.env.PIPEDRIVE_TOKEN };
  const lead = (await (await fetch(`${c.env.PIPEDRIVE_API_BASE}/leads/${encodeURIComponent(leadId)}`, { headers: h })).json()) as { data?: { title?: string; person_id?: number } };
  const pid = lead.data?.person_id;
  let phone: string | null = null;
  if (pid) {
    const person = (await (await fetch(`${c.env.PIPEDRIVE_API_BASE}/persons/${pid}`, { headers: h })).json()) as { data?: { phone?: { value?: string; primary?: boolean }[] } };
    const phones = person.data?.phone ?? [];
    phone = (phones.find((p) => p.primary) ?? phones[0])?.value ?? null;
  }
  return c.json({ name: lead.data?.title ?? null, phone });
});

// ---- Admin (Patryk) and coordinator (Paulina) ---------------------------------

app.use("/api/admin/*", async (c, next) => {
  if (c.get("role") !== "admin" && c.get("role") !== "coordinator") return c.json({ error: "admin or coordinator only" }, 403);
  await next();
});

app.get("/api/admin/overview", async (c) => c.json(await overview(c.env)));

/** Sales per agent. Amounts (volume, commission) only for the admin; Paulina gets counts only. */
app.get("/api/admin/results", async (c) => {
  const r = await adminResults(c.env, madridToday());
  if (c.get("role") === "admin") return c.json({ ...r, amounts: true });
  const count = (t: { reservations: number; companyReservations?: number }) => ({ reservations: t.reservations, companyReservations: t.companyReservations ?? 0 });
  return c.json({
    quarterLabel: r.quarterLabel,
    year: r.year,
    amounts: false,
    rows: r.rows.map((x) => ({ name: x.name, quarter: count(x.quarter), year: count(x.year) })),
    total: { quarter: { reservations: r.total.quarter.reservations }, year: { reservations: r.total.year.reservations } },
  });
});

/** Set a pool by hand for one agent and month (overrides the automatic pool). limit null = back to automatic. */
app.put("/api/admin/pools", async (c) => {
  if (c.get("role") !== "admin") return c.json({ error: "admin only" }, 403);
  const b = await c.req.json<{ agentId?: string; month?: string; limit?: number | null }>().catch(() => ({}) as Record<string, unknown>);
  if (typeof b.agentId !== "string" || typeof b.month !== "string" || !/^\d{4}-\d{2}$/.test(b.month)) return c.json({ error: "agentId and month (YYYY-MM) required" }, 400);
  if (b.limit === null) {
    await c.env.DB.prepare(`DELETE FROM pools WHERE agent_id = ?1 AND month = ?2`).bind(b.agentId, b.month).run();
    return c.json({ ok: true, automatic: true });
  }
  if (typeof b.limit !== "number" || b.limit < 0 || b.limit > 500) return c.json({ error: "limit 0–500" }, 400);
  await c.env.DB.prepare(
    `INSERT INTO pools (agent_id, month, base_limit, computed_limit) VALUES (?1, ?2, ?3, ?3)
     ON CONFLICT(agent_id, month) DO UPDATE SET base_limit = ?3, computed_limit = ?3`,
  )
    .bind(b.agentId, b.month, Math.round(b.limit))
    .run();
  return c.json({ ok: true });
});

export default app;
