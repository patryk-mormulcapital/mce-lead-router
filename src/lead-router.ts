/**
 * Durable Object: one instance per Pipedrive lead (id = idFromName(leadId)).
 * All requests for a lead are processed one at a time here, so the first valid
 * accept wins and duplicate webhooks land on the same state.
 */
import { DurableObject } from "cloudflare:workers";
import { accept, alarm, assignTo, callCheck, callStarted, decline, receive, release, type Channel, type Effect, type LeadState, type Result } from "./core";
import { candidates, isEligible, madridClock, madridTime, queueUntil, scheduledHours, type AgentSnapshot } from "./eligibility";
import { monthlyPool, PL_DESK, STICKY_BY_LANGUAGE, VIP_BUDGET_EUR, weeklyServiceHours, type Level } from "./levels";
import type { Env } from "./env";
import { pushToAgent } from "./push";

interface Meta {
  leadId: string;
  source: string | null;
  language: string;
}

interface PendingSideEffects {
  ownerAgentId?: string;
  greetingAgentId?: string;
  attempts: number;
}

const RETRY_MS = 60_000;

const ALERTS: Record<Extract<Effect, { type: "alert_oncall" }>["reason"], string> = {
  no_eligible_agent: "Lead to on-call – nobody available",
  queue_exhausted: "Lead to on-call – nobody took it",
  sticky_not_taken: "Lead not taken in time – stays with its agent",
  late_call: "No call within 5 min – lead stays with its agent",
  vip_lead: "Lead over 1 M EUR – for you, call within 15 min",
  vip_fallback: "Lead over 1 M EUR not called in 15 min – passed to the fallback agent",
  vip_no_call: "Lead over 1 M EUR not called in 15 min",
};

const ASSIGNED_TITLE: Record<Extract<Effect, { type: "notify_assigned" }>["reason"], string> = {
  vip: "Lead over 1 M EUR – call within 15 min",
  vip_fallback: "New lead assigned to you – call now",
  assigned: "New lead assigned to you – call now",
};

/** Budget max (EUR) on the Pipedrive lead (filled by the form Zap). */
const BUDGET_MAX_FIELD = "6757b101f48ba5a2a3aefeda248e5beeb756019d";
const DEFAULT_VIP_FALLBACK = "33817340"; // Dymitr (29.12.2026, checked monthly with Patryk)

async function agentName(db: D1Database, id?: string): Promise<string> {
  if (!id) return "Agent";
  return (await db.prepare(`SELECT name FROM agents WHERE id = ?1`).bind(id).first<{ name: string }>())?.name ?? "Agent";
}

export class LeadRouter extends DurableObject<Env> {
  private async load(): Promise<{ state: LeadState | null; meta: Meta | null; pending: PendingSideEffects | null }> {
    const [state, meta, pending] = await Promise.all([
      this.ctx.storage.get<LeadState>("state"),
      this.ctx.storage.get<Meta>("meta"),
      this.ctx.storage.get<PendingSideEffects>("pending"),
    ]);
    return { state: state ?? null, meta: meta ?? null, pending: pending ?? null };
  }

  private now(requested?: number): number {
    return this.env.ALLOW_TEST_CLOCK === "1" && typeof requested === "number" ? requested : Date.now();
  }

  async receiveLead(input: { leadId: string; source?: string; language?: string; budgetMax?: number; at?: number }): Promise<Result["reply"] | "offered" | "queued" | "oncall" | "vip"> {
    const at = this.now(input.at);
    const { state } = await this.load();
    const meta: Meta = { leadId: input.leadId, source: input.source ?? null, language: input.language ?? "pl" };
    if (!state) await this.ctx.storage.put("meta", meta);
    const pool = state ? { candidates: [], nextSlotAt: null } : await this.pool(meta.language, at);
    const budget = state ? null : (input.budgetMax ?? (await leadBudgetMax(this.env, input.leadId)));
    const vip = budget !== null && budget > VIP_BUDGET_EUR ? { fallbackId: this.env.VIP_FALLBACK_AGENT_ID || DEFAULT_VIP_FALLBACK } : undefined;
    const result = receive(state, { leadId: input.leadId, at, ...pool, oncallId: this.env.ONCALL_AGENT_ID, stickyAgentId: STICKY_BY_LANGUAGE[meta.language], vip });
    await this.commit(result, at, meta);
    if (result.reply) return result.reply;
    if (result.state.vip && result.state.status === "assigned") return "vip";
    return result.state.status === "oncall" ? "oncall" : result.state.status === "queued" ? "queued" : "offered";
  }

  async acceptOffer(input: { agentId: string; channel: Channel; at?: number }): Promise<NonNullable<Result["reply"]>> {
    const at = this.now(input.at);
    const { state, meta } = await this.load();
    if (!state || !meta) return "no_offer";
    const result = accept(state, { agentId: input.agentId, at, channel: input.channel });
    await this.commit(result, at, meta);
    return result.reply ?? "no_offer";
  }

  /** The owner tapped "Call" in the app. */
  async startCall(input: { agentId: string; at?: number }): Promise<NonNullable<Result["reply"]>> {
    const at = this.now(input.at);
    const { state, meta } = await this.load();
    if (!state || !meta) return "no_offer";
    const result = callStarted(state, { agentId: input.agentId, at });
    await this.commit(result, at, meta);
    return result.reply ?? "ignored";
  }

  async declineOffer(input: { agentId: string; at?: number }): Promise<NonNullable<Result["reply"]>> {
    const at = this.now(input.at);
    const { state, meta } = await this.load();
    if (!state || !meta) return "no_offer";
    const { candidates: c } = await this.pool(meta.language, at);
    const result = decline(state, { agentId: input.agentId, at, candidates: c, oncallId: this.env.ONCALL_AGENT_ID });
    await this.commit(result, at, meta);
    return result.reply ?? "no_offer";
  }

  /** Patryk hands a lead he holds back to the queue. */
  async releaseLead(input: { at?: number }): Promise<NonNullable<Result["reply"]>> {
    const at = this.now(input.at);
    const { state, meta } = await this.load();
    if (!state || !meta) return "no_offer";
    const { candidates: c } = await this.pool(meta.language, at);
    const result = release(state, { at, candidates: c, oncallId: this.env.ONCALL_AGENT_ID });
    await this.commit(result, at, meta);
    return result.reply ?? "ignored";
  }

  /** Patryk gives a lead he holds to a chosen agent. */
  async assignLead(input: { agentId: string; at?: number }): Promise<NonNullable<Result["reply"]>> {
    const at = this.now(input.at);
    const { state, meta } = await this.load();
    if (!state || !meta) return "no_offer";
    const result = assignTo(state, { at, agentId: input.agentId, oncallId: this.env.ONCALL_AGENT_ID });
    await this.commit(result, at, meta);
    return result.reply ?? "ignored";
  }

  /** Test-only: run the alarm logic as if it fired at `at` (ALLOW_TEST_CLOCK=1). */
  async advanceTo(at: number): Promise<void> {
    if (this.env.ALLOW_TEST_CLOCK !== "1") throw new Error("test clock disabled");
    await this.runAlarm(at);
  }

  async getState(): Promise<LeadState | null> {
    return (await this.load()).state;
  }

  override async alarm(): Promise<void> {
    await this.runAlarm(Date.now());
  }

  private async runAlarm(at: number): Promise<void> {
    const { state, meta, pending } = await this.load();
    if (pending) await this.flushPending(pending, at, meta?.leadId ?? "");
    if (!state || !meta) return;
    if (state.status === "assigned" && state.callDeadline !== undefined && !state.callConfirmed && state.ownerId) {
      const callFound = await hasCallSince(this.env, state.leadId, state.ownerId, state.assignedAt ?? state.receivedAt);
      const { candidates: c } = await this.pool(meta.language, at);
      await this.commit(callCheck(state, { at, callFound, candidates: c, oncallId: this.env.ONCALL_AGENT_ID }), at, meta);
      return;
    }
    const result = alarm(state, { at, ...(await this.pool(meta.language, at)), oncallId: this.env.ONCALL_AGENT_ID });
    await this.commit(result, at, meta);
  }

  /** Push to the on-call person and to every admin / coordinator (Paulina). No amounts in the text. */
  private async alertStaff(title: string, s: LeadState, meta: Meta): Promise<void> {
    const { results } = await this.env.DB.prepare(`SELECT id FROM agents WHERE role IN ('admin','coordinator') OR id = ?1`).bind(this.env.ONCALL_AGENT_ID).all<{ id: string }>();
    const owner = s.ownerId ? await agentName(this.env.DB, s.ownerId) : "nobody";
    for (const { id } of results) {
      await pushToAgent(this.env.DB, id, {
        title,
        body: `${meta.source ?? "Form"} · ${meta.language.toUpperCase()} · owner: ${owner}`,
        url: "/?tab=admin",
        tag: `alert:${s.leadId}`,
        ttlSeconds: 3600,
      }).catch(() => 0);
    }
  }

  private async pool(language: string, at: number): Promise<{ candidates: string[]; nextSlotAt: number | null }> {
    const agents = await loadAgents(this.env.DB, at);
    const sticky = STICKY_BY_LANGUAGE[language];
    if (sticky) {
      // Single-agent desk: only that agent, schedule and pauses respected, no pool limit.
      // Blocks (deals without a next step, sanctions) do not apply: these leads always go to their agent.
      const own = agents.filter((a) => a.id === sticky).map((a) => ({ ...a, blocked: [] }));
      return { candidates: own.filter((a) => isEligible(a, language, at)).map((a) => a.id), nextSlotAt: queueUntil(own, language, at) };
    }
    const rotation = agents.filter((a) => a.id !== this.env.ONCALL_AGENT_ID);
    return { candidates: candidates(rotation, language, at), nextSlotAt: queueUntil(rotation, language, at) };
  }

  /** Persist state first, then mirror to D1, then run external side effects. */
  private async commit(result: Result, at: number, meta: Meta): Promise<void> {
    await this.ctx.storage.put("state", result.state);
    const db = this.env.DB;
    const s = result.state;
    const stmts: D1PreparedStatement[] = [
      db
        .prepare(
          `INSERT INTO leads (pipedrive_lead_id, received_at, source, language, state, owner_agent_id, assigned_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
           ON CONFLICT(pipedrive_lead_id) DO UPDATE SET state = ?5, owner_agent_id = ?6, assigned_at = ?7`,
        )
        .bind(s.leadId, s.receivedAt, meta.source, meta.language, s.status, s.ownerId ?? null, s.assignedAt ?? null),
      ...s.offers.map((o) =>
        db
          .prepare(
            `INSERT INTO offers (id, lead_id, agent_id, phase, created_at, expires_at, status, responded_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(id) DO UPDATE SET status = ?7, responded_at = ?8`,
          )
          .bind(o.id, s.leadId, o.agentId, o.phase, o.createdAt, o.expiresAt, o.status, o.respondedAt ?? null),
      ),
      ...result.effects
        .filter((e): e is Extract<Effect, { type: "event" }> => e.type === "event")
        .map((e) =>
          db
            .prepare(`INSERT OR IGNORE INTO events (lead_id, agent_id, type, payload, at, idempotency_key) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`)
            .bind(s.leadId, e.agentId ?? null, e.name, e.data ? JSON.stringify(e.data) : null, at, e.key),
        ),
    ];
    await db.batch(stmts);

    const pending: PendingSideEffects = (await this.ctx.storage.get<PendingSideEffects>("pending")) ?? { attempts: 0 };
    for (const e of result.effects) {
      switch (e.type) {
        case "set_alarm":
          await this.ctx.storage.setAlarm(e.at);
          break;
        case "clear_alarm":
          await this.ctx.storage.deleteAlarm();
          break;
        case "notify_offer": {
          const minutes = Math.max(1, Math.round((e.expiresAt - at) / 60_000));
          const delivered = await pushToAgent(this.env.DB, e.agentId, {
            title: e.phase === "exclusive" ? "New lead for you" : "Open lead – first to take it",
            body: `${meta.source ?? "Form"} · ${meta.language.toUpperCase()} · ${minutes} min to take it`,
            url: "/",
            tag: s.leadId,
            ttlSeconds: Math.round((e.expiresAt - at) / 1000),
          }).catch(() => 0);
          await postHook(this.env.OFFER_WEBHOOK_URL, { leadId: s.leadId, agentId: e.agentId, offerId: e.offerId, phase: e.phase, expiresAt: e.expiresAt, pushDelivered: delivered });
          break;
        }
        case "notify_assigned":
          await pushToAgent(this.env.DB, e.agentId, {
            title: ASSIGNED_TITLE[e.reason],
            body: `${meta.source ?? "Form"} · ${meta.language.toUpperCase()}`,
            url: `/?lead=${s.leadId}`,
            tag: s.leadId,
            ttlSeconds: 1800,
          }).catch(() => 0);
          break;
        case "cancel_offer":
          break; // the app polls offers; push "withdrawn" comes with stage 3
        case "alert_oncall":
          await postHook(this.env.ONCALL_WEBHOOK_URL, { leadId: s.leadId, reason: e.reason });
          await this.alertStaff(ALERTS[e.reason], s, meta);
          break;
        case "event":
          if (e.name === "lead.reclaimed_no_call") await this.alertStaff(`${await agentName(this.env.DB, e.agentId)} did not call in time – lead offered to the others`, s, meta);
          break;
        case "set_owner":
          pending.ownerAgentId = e.agentId; // latest owner wins if the lead was taken back
          break;
        case "client_ack":
          await postHook(this.env.CLIENT_ACK_WEBHOOK_URL, { leadId: s.leadId, nextContactAt: e.nextContactAt });
          break;
        case "check_call":
          break;
        case "trigger_greeting":
          pending.greetingAgentId = e.agentId;
          break;
      }
    }
    if (pending.ownerAgentId || pending.greetingAgentId) await this.flushPending(pending, at, s.leadId);
  }

  /** Pipedrive owner first, then the client greeting; failures are retried by the alarm every 60 s. */
  private async flushPending(pending: PendingSideEffects, at: number, leadId: string): Promise<void> {
    if (pending.ownerAgentId) {
      const ok = await setPipedriveOwner(this.env, leadId, pending.ownerAgentId);
      await logEvent(this.env.DB, leadId, pending.ownerAgentId, ok ? "pipedrive.owner_set" : "pipedrive.owner_set_failed", at, ok ? `owner:${leadId}` : `ownerfail:${leadId}:${pending.attempts}`);
      if (ok) delete pending.ownerAgentId;
    }
    if (!pending.ownerAgentId && pending.greetingAgentId) {
      const ok = await postHook(this.env.GREETING_WEBHOOK_URL, { leadId, agentId: pending.greetingAgentId });
      if (ok) delete pending.greetingAgentId;
    }
    if (pending.ownerAgentId || pending.greetingAgentId) {
      pending.attempts += 1;
      await this.ctx.storage.put("pending", pending);
      await this.ctx.storage.setAlarm(at + RETRY_MS);
    } else {
      await this.ctx.storage.delete("pending");
    }
  }
}

async function postHook(url: string | undefined, body: unknown): Promise<boolean> {
  if (!url) return true; // not configured (local dev): nothing to do
  try {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return r.ok;
  } catch {
    return false;
  }
}

async function setPipedriveOwner(env: Env, leadId: string, agentId: string): Promise<boolean> {
  if (!env.PIPEDRIVE_TOKEN) return true; // local dev without token
  try {
    const r = await fetch(`${env.PIPEDRIVE_API_BASE}/leads/${encodeURIComponent(leadId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-api-token": env.PIPEDRIVE_TOKEN },
      body: JSON.stringify({ owner_id: Number(agentId) }),
    });
    return r.ok;
  } catch {
    return false;
  }
}

/** Did the agent log a call (done) on this lead in Pipedrive since `since`? */
async function hasCallSince(env: Env, leadId: string, agentId: string, since: number): Promise<boolean> {
  if (!env.PIPEDRIVE_TOKEN) return false;
  try {
    const base = env.PIPEDRIVE_API_BASE.replace(/\/v1$/, "/v2");
    const r = await fetch(`${base}/activities?lead_id=${encodeURIComponent(leadId)}&done=true&limit=100`, {
      headers: { "x-api-token": env.PIPEDRIVE_TOKEN },
    });
    if (!r.ok) return false;
    const body = (await r.json()) as { data?: { type?: string; owner_id?: number; marked_as_done_time?: string | null; add_time?: string }[] };
    return (body.data ?? []).some((a) => {
      const t = Date.parse(((a.marked_as_done_time ?? a.add_time ?? "") as string).replace(" ", "T") + (/[zZ+]/.test(a.marked_as_done_time ?? a.add_time ?? "") ? "" : "Z"));
      return a.type === "call" && String(a.owner_id) === agentId && t >= since - 60_000;
    });
  } catch {
    return false;
  }
}

async function logEvent(db: D1Database, leadId: string, agentId: string, type: string, at: number, key: string): Promise<void> {
  await db
    .prepare(`INSERT OR IGNORE INTO events (lead_id, agent_id, type, payload, at, idempotency_key) VALUES (?1, ?2, ?3, NULL, ?4, ?5)`)
    .bind(leadId, agentId, type, at, key)
    .run();
}

/** Budget max (EUR) of a Pipedrive lead, or null when unknown. Never throws. */
async function leadBudgetMax(env: Env, leadId: string): Promise<number | null> {
  if (!env.PIPEDRIVE_TOKEN) return null;
  try {
    const r = await fetch(`${env.PIPEDRIVE_API_BASE}/leads/${encodeURIComponent(leadId)}`, { headers: { "x-api-token": env.PIPEDRIVE_TOKEN } });
    if (!r.ok) return null;
    const body = (await r.json()) as { data?: Record<string, unknown> };
    return moneyValue(body.data?.[BUDGET_MAX_FIELD]);
  } catch {
    return null;
  }
}

export function moneyValue(v: unknown): number | null {
  if (typeof v === "number") return v;
  if (typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v))) return Number(v);
  if (v && typeof v === "object") {
    const o = v as { value?: unknown; amount?: unknown };
    if (typeof o.value === "number") return o.value;
    if (typeof o.amount === "number") return o.amount;
  }
  return null;
}

/** Checks older than this do not block anyone (Pipedrive down, cron stopped). */
const CHECK_FRESH_MS = 6 * 3_600_000;

export async function loadAgents(db: D1Database, at: number): Promise<AgentSnapshot[]> {
  const today = madridClock(at).date;
  const month = today.slice(0, 7);
  const monthStart = madridTime(`${month}-01`, 0);
  const nextMonth = month.endsWith("-12") ? `${Number(month.slice(0, 4)) + 1}-01` : `${month.slice(0, 5)}${String(Number(month.slice(5)) + 1).padStart(2, "0")}`;
  const monthEnd = madridTime(`${nextMonth}-01`, 0);
  const [agents, schedules, absences, pools, used, reclaimed, pendingExclusive, lastOffers, levels, checks, sanctions] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT * FROM agents WHERE pilot = 1`),
    db.prepare(`SELECT * FROM schedules`),
    db.prepare(`SELECT * FROM absences`),
    db.prepare(`SELECT agent_id, computed_limit FROM pools WHERE month = ?1`).bind(month),
    // PL desk pool: Polish leads owned this month (spam included until marked).
    db
      .prepare(`SELECT owner_agent_id AS agent_id, COUNT(*) AS n FROM leads WHERE assigned_at >= ?1 AND is_spam = 0 AND language = 'pl' AND owner_agent_id IS NOT NULL GROUP BY owner_agent_id`)
      .bind(monthStart),
    // A lead taken back for no call also counts to the pool of the agent who did not call (29.12.2026).
    db
      .prepare(
        `SELECT e.agent_id, COUNT(DISTINCT e.lead_id) AS n FROM events e JOIN leads l ON l.pipedrive_lead_id = e.lead_id
          WHERE e.type = 'lead.reclaimed_no_call' AND e.at >= ?1 AND l.language = 'pl' AND l.is_spam = 0
            AND (l.owner_agent_id IS NULL OR l.owner_agent_id != e.agent_id) GROUP BY e.agent_id`,
      )
      .bind(monthStart),
    // Leads waiting in someone's exclusive window count as theirs, so two leads arriving together go to different agents.
    db
      .prepare(`SELECT agent_id, COUNT(*) AS n FROM offers WHERE phase = 'exclusive' AND status = 'pending' AND expires_at > ?1 GROUP BY agent_id`)
      .bind(at),
    db.prepare(`SELECT agent_id, MAX(created_at) AS last FROM offers WHERE phase = 'exclusive' GROUP BY agent_id`),
    // Level valid today (latest valid_from up to today; before go-live the go-live level).
    db.prepare(
      `SELECT a.agent_id, a.level FROM agent_levels a
        WHERE a.desk = 'PL' AND a.valid_from = COALESCE(
          (SELECT MAX(valid_from) FROM agent_levels b WHERE b.agent_id = a.agent_id AND b.desk = 'PL' AND b.valid_from <= ?1),
          (SELECT MIN(valid_from) FROM agent_levels b WHERE b.agent_id = a.agent_id AND b.desk = 'PL'))`,
    ).bind(today),
    db.prepare(`SELECT agent_id, checked_at, no_step_deals, missing_res_fields FROM agent_checks`),
    db.prepare(`SELECT agent_id, kind FROM sanctions WHERE from_date <= ?1 AND to_date >= ?1 AND kind IN ('pool_cut','no_leads')`).bind(today),
  ]);
  const by = <T>(rows: Record<string, unknown>[] | undefined, id: string) => (rows ?? []).filter((r) => r.agent_id === id) as T[];
  const sticky = new Set(Object.values(STICKY_BY_LANGUAGE));
  return (agents?.results ?? []).map((a) => {
    const id = String(a.id);
    const schedule = by<{ weekday: number; start_min: number; end_min: number; valid_from: string; valid_to: string | null }>(schedules?.results, id).map((s) => ({
      weekday: s.weekday,
      startMin: s.start_min,
      endMin: s.end_min,
      validFrom: s.valid_from,
      validTo: s.valid_to,
    }));
    const abs = by<{ from_date: string; to_date: string }>(absences?.results, id).map((x) => ({ fromDate: x.from_date, toDate: x.to_date }));
    // Pool: a row set by hand for this month wins; otherwise the level range scaled by the weekly hours
    // in the schedule (under 20 h = no pool), minus 20% during a pool-cut sanction. No level = no pool.
    const manual = by<{ computed_limit: number }>(pools?.results, id)[0]?.computed_limit;
    const level = by<{ level: Level }>(levels?.results, id)[0]?.level;
    const mySanctions = by<{ kind: string }>(sanctions?.results, id).map((x) => x.kind);
    let poolLimit = manual ?? (level ? monthlyPool(PL_DESK.levels[level], weeklyServiceHours(schedule, today)) : 0);
    if (manual === undefined && mySanctions.includes("pool_cut")) poolLimit = Math.round(poolLimit * (1 - PL_DESK.poolCutShare));
    const check = by<{ checked_at: number; no_step_deals: number; missing_res_fields: number }>(checks?.results, id)[0];
    const blocked: string[] = [];
    if (check && at - check.checked_at < CHECK_FRESH_MS) {
      if (check.no_step_deals > 0) blocked.push("deals_without_next_step");
      if (check.missing_res_fields > 0) blocked.push("reservation_fields");
    }
    if (mySanctions.includes("no_leads")) blocked.push("sanction_week");
    const snap = { schedule, absences: abs };
    return {
      id,
      languages: JSON.parse(String(a.languages)) as string[],
      status: a.status as AgentSnapshot["status"],
      pauseUntil: (a.pause_until as number | null) ?? null,
      pilot: a.pilot === 1,
      overdueLimit: (a.overdue_limit as number | null) ?? null,
      overdueCount: Number(a.overdue_count ?? 0),
      schedule,
      absences: abs,
      poolUsed:
        Number(by<{ n: number }>(used?.results, id)[0]?.n ?? 0) +
        Number(by<{ n: number }>(reclaimed?.results, id)[0]?.n ?? 0) +
        Number(by<{ n: number }>(pendingExclusive?.results, id)[0]?.n ?? 0),
      poolLimit,
      lastOfferAt: by<{ last: number }>(lastOffers?.results, id)[0]?.last ?? undefined,
      sticky: sticky.has(id),
      hoursElapsed: scheduledHours(snap, monthStart, at),
      hoursMonth: scheduledHours(snap, monthStart, monthEnd),
      blocked,
    };
  });
}
