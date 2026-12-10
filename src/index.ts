/**
 * HTTP API of the MCE Lead Router.
 *  POST /webhooks/lead              – from Zapier (header x-router-secret)
 *  GET  /api/me/offers              – pending offers of the signed-in agent
 *  POST /api/offers/:leadId/accept  – body { channel?: "app" | "whatsapp" | "phone" }
 *  POST /api/offers/:leadId/decline
 * Agent identity = Cloudflare Access e-mail header (JWT verification comes with stage 3).
 */
import { Hono } from "hono";
import type { Channel } from "./core";
import type { Env } from "./env";

export { LeadRouter } from "./lead-router";

const app = new Hono<{ Bindings: Env; Variables: { agentId: string } }>();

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

app.use("/api/*", async (c, next) => {
  const email = c.req.header("cf-access-authenticated-user-email")?.toLowerCase();
  if (!email) return c.json({ error: "not signed in" }, 401);
  const row = await c.env.DB.prepare(`SELECT id FROM agents WHERE lower(email) = ?1`).bind(email).first<{ id: string }>();
  if (!row) return c.json({ error: "not an agent" }, 403);
  c.set("agentId", row.id);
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

export default app;
