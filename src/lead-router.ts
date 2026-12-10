/**
 * Durable Object: one instance per Pipedrive lead (id = idFromName(leadId)).
 * All requests for a lead are processed one at a time here, so the first valid
 * accept wins and duplicate webhooks land on the same state.
 */
import { DurableObject } from "cloudflare:workers";
import { accept, alarm, callCheck, callStarted, decline, receive, type Channel, type Effect, type LeadState, type Result } from "./core";
import { candidates, isEligible, nextSlotStart, type AgentSnapshot } from "./eligibility";
import { monthlyPool, PL_DESK, STICKY_BY_LANGUAGE, weeklyServiceHours, type Level } from "./levels";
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
};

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

  async receiveLead(input: { leadId: string; source?: string; language?: string; at?: number }): Promise<Result["reply"] | "offered" | "queued" | "oncall"> {
    const at = this.now(input.at);
    const { state } = await this.load();
    const meta: Meta = { leadId: input.leadId, source: input.source ?? null, language: input.language ?? "pl" };
    if (!state) await this.ctx.storage.put("meta", meta);
    const pool = state ? { candidates: [], nextSlotAt: null } : await this.pool(meta.language, at);
    const result = receive(state, { leadId: input.leadId, at, ...pool, oncallId: this.env.ONCALL_AGENT_ID, stickyAgentId: STICKY_BY_LANGUAGE[meta.language] });
    await this.commit(result, at, meta);
    if (result.reply) return result.reply;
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
      const own = agents.filter((a) => a.id === sticky);
      return { candidates: own.filter((a) => isEligible(a, language, at)).map((a) => a.id), nextSlotAt: nextSlotStart(own, language, at) };
    }
    return { candidates: candidates(agents, language, at), nextSlotAt: nextSlotStart(agents, language, at) };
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

export async function loadAgents(db: D1Database, at: number): Promise<AgentSnapshot[]> {
  const month = new Date(at).toISOString().slice(0, 7);
  const monthStart = Date.parse(`${month}-01T00:00:00Z`);
  const monthEnd = `${month}-31`;
  const [agents, schedules, absences, pools, used, pendingExclusive, lastOffers, levels, lastPools] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT * FROM agents WHERE pilot = 1`),
    db.prepare(`SELECT * FROM schedules`),
    db.prepare(`SELECT * FROM absences`),
    db.prepare(`SELECT agent_id, computed_limit FROM pools WHERE month = ?1`).bind(month),
    db
      .prepare(`SELECT owner_agent_id AS agent_id, COUNT(*) AS n FROM leads WHERE assigned_at >= ?1 AND is_spam = 0 AND owner_agent_id IS NOT NULL GROUP BY owner_agent_id`)
      .bind(monthStart),
    // Leads waiting in someone's exclusive window count as theirs, so two leads arriving together go to different agents.
    db
      .prepare(`SELECT agent_id, COUNT(*) AS n FROM offers WHERE phase = 'exclusive' AND status = 'pending' AND expires_at > ?1 GROUP BY agent_id`)
      .bind(at),
    db.prepare(`SELECT agent_id, MAX(created_at) AS last FROM offers WHERE phase = 'exclusive' GROUP BY agent_id`),
    // Level valid in this month (latest valid_from up to the month end).
    db.prepare(`SELECT agent_id, level, MAX(valid_from) AS vf FROM agent_levels WHERE valid_from <= ?1 GROUP BY agent_id`).bind(monthEnd),
    // Agents without a level (Patryk): keep the last pool set by hand.
    db.prepare(`SELECT p.agent_id, p.computed_limit FROM pools p JOIN (SELECT agent_id, MAX(month) AS m FROM pools WHERE month <= ?1 GROUP BY agent_id) x ON x.agent_id = p.agent_id AND x.m = p.month`).bind(month),
  ]);
  const by = <T>(rows: Record<string, unknown>[] | undefined, id: string) => (rows ?? []).filter((r) => r.agent_id === id) as T[];
  return (agents?.results ?? []).map((a) => {
    const id = String(a.id);
    const schedule = by<{ weekday: number; start_min: number; end_min: number; valid_from: string; valid_to: string | null }>(schedules?.results, id).map((s) => ({
      weekday: s.weekday,
      startMin: s.start_min,
      endMin: s.end_min,
      validFrom: s.valid_from,
      validTo: s.valid_to,
    }));
    // Pool: a row set by hand for this month wins; otherwise level range scaled by the hours in the schedule;
    // no level -> the last pool set by hand.
    const manual = by<{ computed_limit: number }>(pools?.results, id)[0]?.computed_limit;
    const level = by<{ level: Level }>(levels?.results, id)[0]?.level;
    const date = new Date(at).toISOString().slice(0, 10);
    const poolLimit =
      manual ??
      (level ? monthlyPool(PL_DESK.levels[level], weeklyServiceHours(schedule, date)) : by<{ computed_limit: number }>(lastPools?.results, id)[0]?.computed_limit ?? 0);
    return {
      id,
      languages: JSON.parse(String(a.languages)) as string[],
      status: a.status as AgentSnapshot["status"],
      pauseUntil: (a.pause_until as number | null) ?? null,
      pilot: a.pilot === 1,
      overdueLimit: (a.overdue_limit as number | null) ?? null,
      overdueCount: Number(a.overdue_count ?? 0),
      schedule,
      absences: by<{ from_date: string; to_date: string }>(absences?.results, id).map((x) => ({ fromDate: x.from_date, toDate: x.to_date })),
      poolUsed: Number(by<{ n: number }>(used?.results, id)[0]?.n ?? 0) + Number(by<{ n: number }>(pendingExclusive?.results, id)[0]?.n ?? 0),
      poolLimit,
      lastOfferAt: by<{ last: number }>(lastOffers?.results, id)[0]?.last ?? undefined,
    };
  });
}
