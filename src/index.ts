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
import { STICKY_BY_LANGUAGE, PL_DESK, LEVEL_ORDER, reviewQuarter, GO_LIVE, type Level } from "./levels";
import { madridClock, nextDate } from "./eligibility";
import { finalizeRating, nextWeekStart, ratedAgents, runScheduled, type RatingRow } from "./jobs";
import { periodOf, score, type Point } from "./rating";

export { LeadRouter } from "./lead-router";

const app = new Hono<{ Bindings: Env; Variables: { agentId: string; role: string } }>();

const stub = (env: Env, leadId: string) => env.LEAD_ROUTER.get(env.LEAD_ROUTER.idFromName(leadId));
const testAt = (env: Env, body: { at?: unknown }) => (env.ALLOW_TEST_CLOCK === "1" && typeof body.at === "number" ? body.at : undefined);

app.get("/health", (c) => c.json({ ok: true }));

app.post("/webhooks/lead", async (c) => {
  if (!c.env.ROUTER_SECRET || c.req.header("x-router-secret") !== c.env.ROUTER_SECRET) return c.json({ error: "unauthorized" }, 401);
  const body = await c.req.json<{ leadId?: unknown; source?: unknown; language?: unknown; budgetMax?: unknown; at?: unknown }>().catch(() => ({}) as Record<string, unknown>);
  if (typeof body.leadId !== "string" || !/^[0-9a-f-]{36}$/i.test(body.leadId)) return c.json({ error: "leadId must be a Pipedrive lead UUID" }, 400);
  const result = await stub(c.env, body.leadId).receiveLead({
    leadId: body.leadId,
    source: typeof body.source === "string" ? body.source : undefined,
    language: typeof body.language === "string" ? body.language.toLowerCase() : "pl",
    // Optional: the Zap may send the form budget; otherwise the router reads Budget max from the Pipedrive lead.
    budgetMax: typeof body.budgetMax === "number" ? body.budgetMax : typeof body.budgetMax === "string" && /^\d+(\.\d+)?$/.test(body.budgetMax) ? Number(body.budgetMax) : undefined,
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
  const t = madridClock(now).date;
  const week = nextWeekStart(t);
  const [agent, schedule, absences, check, sanctions, rating, bonus, confirmed] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT id, name, email, languages, status, pause_until FROM agents WHERE id = ?1`).bind(id),
    db.prepare(`SELECT weekday, start_min, end_min, valid_from, valid_to FROM schedules WHERE agent_id = ?1 AND (valid_to IS NULL OR valid_to >= ?2) ORDER BY valid_from, weekday, start_min`).bind(id, t),
    db.prepare(`SELECT rowid AS id, from_date, to_date, reason FROM absences WHERE agent_id = ?1 AND to_date >= ?2 ORDER BY from_date`).bind(id, t),
    db.prepare(`SELECT checked_at, no_step_deals, missing_res_fields, details, live FROM agent_checks WHERE agent_id = ?1`).bind(id),
    db.prepare(`SELECT kind, from_date, to_date, note FROM sanctions WHERE agent_id = ?1 AND to_date >= ?2 AND kind IN ('pool_cut','no_leads') ORDER BY from_date`).bind(id, t),
    db.prepare(`SELECT period_start, period_end, color, score, status FROM ratings WHERE agent_id = ?1 AND status = 'final' ORDER BY period_start DESC LIMIT 1`).bind(id),
    db.prepare(`SELECT lead_id, assigned_at, first_attempt_at, status FROM bonus_contacts WHERE agent_id = ?1 AND status IN ('open','attempted') ORDER BY assigned_at`).bind(id),
    db.prepare(`SELECT at FROM schedule_confirmations WHERE agent_id = ?1 AND week_start = ?2`).bind(id, week),
  ]);
  const snap = (await loadAgents(db, now)).find((a) => a.id === id);
  const a = agent?.results[0] ?? {};
  const rows = (schedule?.results ?? []) as { weekday: number; start_min: number; end_min: number; valid_from: string; valid_to: string | null }[];
  const current = rows.filter((r) => r.valid_from <= t);
  const upcoming = rows.filter((r) => r.valid_from > t);
  const ck = check?.results[0] as { checked_at: number; no_step_deals: number; missing_res_fields: number; details: string | null; live: string | null } | undefined;
  const parse = <T>(v: string | null | undefined, d: T): T => {
    try {
      return v ? (JSON.parse(v) as T) : d;
    } catch {
      return d;
    }
  };
  return c.json({
    agent: { id, name: a.name, role: c.get("role"), languages: JSON.parse(String(a.languages ?? "[]")), status: a.status, pauseUntil: a.pause_until ?? null },
    pool: { used: snap?.poolUsed ?? 0, limit: snap?.poolLimit ?? 0, hoursElapsed: snap?.hoursElapsed ?? 0, hoursMonth: snap?.hoursMonth ?? 0, sticky: snap?.sticky ?? false },
    blocked: snap?.blocked ?? [],
    blockDetails: ck ? parse<{ noStepDeals?: number[]; reservationFieldsMissing?: number[] }>(ck.details, {}) : {},
    live: ck ? { checkedAt: ck.checked_at, ...parse<{ period?: { start: string; end: string }; points?: Point[]; score?: unknown }>(ck.live, {}) } : null,
    lastRating: rating?.results[0] ?? null,
    sanctions: sanctions?.results ?? [],
    bonus: bonus?.results ?? [],
    schedule: (upcoming.length ? upcoming : current).map(({ weekday, start_min, end_min }) => ({ weekday, start_min, end_min })),
    scheduleFrom: upcoming.length ? upcoming[0]!.valid_from : null,
    scheduleChangeFrom: current.length ? nextDate(t, 2) : t,
    nextWeek: { start: week, confirmed: (confirmed?.results.length ?? 0) > 0 },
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
  const now = Date.now();
  const t = madridClock(now).date;
  // Changes at least 24 h ahead (29.12.2026): they apply from the day after tomorrow.
  // A first schedule (nothing set yet) applies from today.
  const has = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM schedules WHERE agent_id = ?1 AND (valid_to IS NULL OR valid_to >= ?2)`).bind(id, t).first<{ n: number }>();
  const from = (has?.n ?? 0) > 0 ? nextDate(t, 2) : t;
  await c.env.DB.batch([
    c.env.DB.prepare(`DELETE FROM schedules WHERE agent_id = ?1 AND valid_from >= ?2`).bind(id, from),
    c.env.DB.prepare(`UPDATE schedules SET valid_to = ?2 WHERE agent_id = ?1 AND (valid_to IS NULL OR valid_to >= ?3)`).bind(id, nextDate(from, -1), from),
    ...slots.map((s) => c.env.DB.prepare(`INSERT INTO schedules (agent_id, weekday, start_min, end_min, valid_from) VALUES (?1, ?2, ?3, ?4, ?5)`).bind(id, s.weekday, s.startMin, s.endMin, from)),
    // Saving the schedule also confirms next week.
    c.env.DB.prepare(`INSERT OR IGNORE INTO schedule_confirmations (agent_id, week_start, at) VALUES (?1, ?2, ?3)`).bind(id, nextWeekStart(t), now),
  ]);
  return c.json({ ok: true, from });
});

/** "My schedule for next week is right" – due by Friday 18:00. */
app.post("/api/me/schedule/confirm", async (c) => {
  const now = Date.now();
  await c.env.DB.prepare(`INSERT OR IGNORE INTO schedule_confirmations (agent_id, week_start, at) VALUES (?1, ?2, ?3)`).bind(c.get("agentId"), nextWeekStart(madridClock(now).date), now).run();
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
          companyNeeded: rule.minCompanyReservations,
          leadsPerMonth: lv.desk === "NL" ? "All NL" : `${rule.leadsMin}–${rule.leadsMax}`,
          minQualifiedRate: 0.15,
          noReservation: lv.level === "L1" && today >= PL_DESK.noReservationCountFrom
            ? { days: daysWithoutReservation(list, today, PL_DESK.noReservationCountFrom), limit: PL_DESK.noReservationDaysLimit }
            : null,
        }
      : null,
    // Own estimated share only; never other agents' commission.
    showCommission: true,
    ratings: (await c.env.DB.prepare(`SELECT period_start, period_end, color, score, status FROM ratings WHERE agent_id = ?1 ORDER BY period_start DESC LIMIT 8`).bind(id).all()).results,
    // Yellow or red in the quarter = no contest prizes.
    prizeEligible: await prizeEligible(c.env.DB, id, ...p.quarter),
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

async function prizeEligible(db: D1Database, agentId: string, from: string, to: string): Promise<boolean> {
  const r = await db.prepare(`SELECT COUNT(*) AS n FROM ratings WHERE agent_id = ?1 AND status = 'final' AND color != 'green' AND period_end >= ?2 AND period_end <= ?3`).bind(agentId, from, to).first<{ n: number }>();
  return (r?.n ?? 0) === 0;
}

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

// ---- Ratings, sanctions, quarterly review --------------------------------------

/** Ratings of one period (default: the latest computed). Paulina sees and edits them; no amounts. */
app.get("/api/admin/ratings", async (c) => {
  const db = c.env.DB;
  const latest = await db.prepare(`SELECT MAX(period_start) AS p FROM ratings`).first<{ p: string | null }>();
  const period = c.req.query("period") ?? latest?.p ?? null;
  const { results: periods } = await db.prepare(`SELECT DISTINCT period_start, period_end FROM ratings ORDER BY period_start DESC LIMIT 12`).all();
  const rows = period ? (await db.prepare(`SELECT r.*, a.name FROM ratings r JOIN agents a ON a.id = r.agent_id WHERE r.period_start = ?1 ORDER BY a.name`).bind(period).all<RatingRow & { name: string }>()).results : [];
  const { results: live } = await db.prepare(`SELECT c.agent_id, a.name, c.checked_at, c.live FROM agent_checks c JOIN agents a ON a.id = c.agent_id ORDER BY a.name`).all<{ agent_id: string; name: string; checked_at: number; live: string | null }>();
  const { results: sanctions } = await db.prepare(`SELECT s.*, a.name FROM sanctions s JOIN agents a ON a.id = s.agent_id WHERE s.to_date >= ?1 ORDER BY s.from_date DESC LIMIT 50`).bind(nextDate(madridClock(Date.now()).date, -30)).all();
  const { results: bonus } = await db.prepare(`SELECT b.agent_id, a.name, b.status, COUNT(*) AS n FROM bonus_contacts b JOIN agents a ON a.id = b.agent_id GROUP BY b.agent_id, b.status`).all();
  return c.json({
    period,
    periods,
    current: periodOf(madridClock(Date.now()).date),
    ratings: rows.map((r) => ({ ...r, points: JSON.parse(r.points) as Point[] })),
    live: live.map((l) => ({ agentId: l.agent_id, name: l.name, checkedAt: l.checked_at, ...(l.live ? (JSON.parse(l.live) as object) : {}) })),
    sanctions,
    bonus,
  });
});

/** Point 11 (Paulina): 3 random lost / archived cases – all with a real reason? */
app.put("/api/admin/ratings/:id", async (c) => {
  const b = await c.req.json<{ manualOk?: boolean | null; note?: string }>().catch(() => ({}) as { manualOk?: boolean | null; note?: string });
  const id = Number(c.req.param("id"));
  const r = await c.env.DB.prepare(`SELECT * FROM ratings WHERE id = ?1`).bind(id).first<RatingRow>();
  if (!r) return c.json({ error: "not found" }, 404);
  if (r.status === "final") return c.json({ error: "already final" }, 409);
  const manual = b.manualOk === true ? 1 : b.manualOk === false ? 0 : null;
  const s = score(JSON.parse(r.points) as Point[], manual === null ? null : manual === 1);
  await c.env.DB.prepare(`UPDATE ratings SET manual_ok = ?2, manual_note = ?3, score = ?4, color = ?5 WHERE id = ?1`).bind(id, manual, (b.note ?? "").slice(0, 300), s.score, s.color).run();
  return c.json({ ok: true, ...s });
});

app.post("/api/admin/ratings/:id/finalize", async (c) => {
  const r = await finalizeRating(c.env, Number(c.req.param("id")), c.get("agentId"));
  return r ? c.json({ ok: true, color: r.color, score: r.score }) : c.json({ error: "not found" }, 404);
});

/** Patryk can lift a sanction early (e.g. after a talk). */
app.delete("/api/admin/sanctions/:id", async (c) => {
  if (c.get("role") !== "admin") return c.json({ error: "admin only" }, 403);
  await c.env.DB.prepare(`UPDATE sanctions SET to_date = ?2, note = COALESCE(note, '') || ' (lifted)' WHERE id = ?1`).bind(Number(c.req.param("id")), nextDate(madridClock(Date.now()).date, -1)).run();
  return c.json({ ok: true });
});

const quarterOf = (date: string) => {
  const y = Number(date.slice(0, 4));
  const q = Math.floor((Number(date.slice(5, 7)) - 1) / 3);
  const start = `${y}-${String(q * 3 + 1).padStart(2, "0")}-01`;
  const end = nextDate(q === 3 ? `${y + 1}-01-01` : `${y}-${String(q * 3 + 4).padStart(2, "0")}-01`, -1);
  return { label: `Q${q + 1} ${y}`, start, end, next: nextDate(end) };
};

/**
 * Quarterly review: proposals per agent (promotion, stay, drop, end of cooperation, 90-day flag).
 * During the first 20 days of a quarter it shows the quarter that just ended; otherwise the current one so far.
 */
app.get("/api/admin/review", async (c) => {
  const db = c.env.DB;
  const t = madridClock(Date.now()).date;
  const cur = quarterOf(t);
  const q = c.req.query("quarter") === "current" ? cur : Number(t.slice(8, 10)) <= 20 && t.slice(5, 7) === cur.start.slice(5, 7) ? quarterOf(nextDate(cur.start, -1)) : cur;
  const prev = quarterOf(nextDate(q.start, -1));
  const agents = await ratedAgents(c.env);
  const levelAt = async (agentId: string, date: string) =>
    (await db.prepare(`SELECT level FROM agent_levels WHERE agent_id = ?1 AND valid_from <= ?2 ORDER BY valid_from DESC LIMIT 1`).bind(agentId, date).first<{ level: Level }>())?.level ??
    (await db.prepare(`SELECT level FROM agent_levels WHERE agent_id = ?1 ORDER BY valid_from LIMIT 1`).bind(agentId).first<{ level: Level }>())?.level ??
    null;
  const rows = [];
  for (const a of agents) {
    const level = await levelAt(a.id, q.end);
    if (!level) continue;
    const before = q.start > GO_LIVE ? await levelAt(a.id, prev.end) : null;
    const list = await cachedReservations(c.env, a.id);
    const tot = totals(list, q.start, q.end);
    const { results: rs } = await db.prepare(`SELECT color FROM ratings WHERE agent_id = ?1 AND status = 'final' AND period_end >= ?2 AND period_end <= ?3`).bind(a.id, q.start, q.end).all<{ color: string }>();
    const review = reviewQuarter(PL_DESK, {
      level,
      reservations: tot.reservations,
      companyReservations: tot.companyReservations,
      allGreen: rs.length > 0 && rs.every((r) => r.color === "green"),
      demotedLastReview: before !== null && LEVEL_ORDER.indexOf(before) > LEVEL_ORDER.indexOf(level),
      daysSinceLastReservation: daysWithoutReservation(list, t, PL_DESK.noReservationCountFrom),
    });
    rows.push({ agentId: a.id, name: a.name, reservations: tot.reservations, companyReservations: tot.companyReservations, ratings: rs.map((r) => r.color), ...review });
  }
  return c.json({ quarter: q.label, start: q.start, end: q.end, appliesFrom: q.next, final: q.end < t, rows });
});

/** Patryk applies a level change from the review (new level valid from the next quarter). */
app.post("/api/admin/review/apply", async (c) => {
  if (c.get("role") !== "admin") return c.json({ error: "admin only" }, 403);
  const b = await c.req.json<{ agentId?: string; level?: string; validFrom?: string }>().catch(() => ({}) as Record<string, string>);
  if (!b.agentId || !LEVEL_ORDER.includes(b.level as Level) || !/^\d{4}-\d{2}-\d{2}$/.test(b.validFrom ?? "")) return c.json({ error: "agentId, level, validFrom" }, 400);
  const desk = (await c.env.DB.prepare(`SELECT desk FROM agent_levels WHERE agent_id = ?1 ORDER BY valid_from DESC LIMIT 1`).bind(b.agentId).first<{ desk: string }>())?.desk ?? "PL";
  await c.env.DB.prepare(`INSERT OR REPLACE INTO agent_levels (agent_id, desk, level, valid_from) VALUES (?1, ?2, ?3, ?4)`).bind(b.agentId, desk, b.level, b.validFrom).run();
  return c.json({ ok: true });
});

/** Patryk (on-call) hands a lead he holds back to the queue, or gives it to an agent. */
app.post("/api/admin/leads/:leadId/release", async (c) => {
  if (c.get("role") !== "admin") return c.json({ error: "admin only" }, 403);
  const reply = await stub(c.env, c.req.param("leadId")).releaseLead({});
  return c.json({ result: reply }, reply === "released" ? 200 : 409);
});

app.post("/api/admin/leads/:leadId/assign", async (c) => {
  if (c.get("role") !== "admin") return c.json({ error: "admin only" }, 403);
  const b = await c.req.json<{ agentId?: string }>().catch(() => ({}) as { agentId?: string });
  if (!b.agentId) return c.json({ error: "agentId" }, 400);
  const ok = await c.env.DB.prepare(`SELECT id FROM agents WHERE id = ?1 AND pilot = 1 AND role = 'agent'`).bind(b.agentId).first();
  if (!ok) return c.json({ error: "not an agent" }, 400);
  const reply = await stub(c.env, c.req.param("leadId")).assignLead({ agentId: b.agentId });
  return c.json({ result: reply }, reply === "assigned" ? 200 : 409);
});

/** Test only (ALLOW_TEST_CLOCK=1): run one scheduled job at a given time. */
app.post("/api/test/cron", async (c) => {
  if (c.env.ALLOW_TEST_CLOCK !== "1" || c.get("role") !== "admin") return c.json({ error: "disabled" }, 403);
  const b = await c.req.json<{ at?: number }>().catch(() => ({}) as { at?: number });
  return c.json({ result: await runScheduled(c.env, typeof b.at === "number" ? b.at : Date.now()) });
});

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(
      runScheduled(env).catch(async (e: unknown) => {
        await env.DB.prepare(`INSERT OR IGNORE INTO events (type, payload, at, idempotency_key) VALUES ('cron.failed', ?1, ?2, ?3)`)
          .bind(JSON.stringify({ error: String(e).slice(0, 300) }), Date.now(), `cronfail:${Date.now()}`)
          .run();
      }),
    );
  },
};
