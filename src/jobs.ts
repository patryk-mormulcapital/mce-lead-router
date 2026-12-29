/**
 * Scheduled jobs (cron every 10 min). Each run does ONE unit of work, so a run stays far below the
 * Workers sub-request limit:
 *   1. auto-finalise ratings Paulina has not finalised within 3 days (D1 only);
 *   2. compute the rating of one agent for the period that just ended;
 *   3. hand one green-rated agent their bonus pack of company-database contacts;
 *   4. Friday reminders about next week's schedule (12:00 agents, 18:00 Paulina and Patryk);
 *   5. otherwise refresh the Pipedrive checks of the agent checked longest ago (blocks, live points,
 *      bonus deadlines, budgets over 1 M EUR revealed later).
 * Nothing here stores client names or phone numbers: only Pipedrive ids.
 */
import type { Env } from "./env";
import { madridClock, madridTime, nextDate } from "./eligibility";
import { moneyValue } from "./lead-router";
import { VIP_BUDGET_EUR } from "./levels";
import { pushToAgent } from "./push";
import { lastEndedPeriod, periodOf, sanctionFor, score, scorePoints, type Facts, type Period, type Point } from "./rating";

const DAY = 86_400_000;
const F = {
  budgetMax: "6757b101f48ba5a2a3aefeda248e5beeb756019d",
  purpose: "36dfc044830811ee0236039674796021b48cca89",
  targetUseDate: "8510d8a2b04749f5d2274c25dcaefdf538a90073",
  reservationDate: "a445f642a1cf410f59ff4f77fa1c452d81c0f129",
  purchasePrice: "c2aa22a0bffac462585a9edccb17f4cbe9c24e4b",
  developer: "9defd49c2dd85e47d3c2fc4cc824dc91e2aa6b14",
  leadSourceType: "309b88f98172851f468760ceb8a3d545237f4395",
};
const REACTIVATION_LABEL = "94d37320-0371-11f2-910c-234da5639096";
const STAGE_VERIFICATION = 6;
const STAGES_TRIP = [11, 13]; // Trip planned, Viewings done
const STAGES_RESERVATION = [15, 16, 36, 19]; // Reservation, Legal process, PPC / Arras, Signing
const AUTO_FINALIZE_MS = 3 * DAY;
const APP_NOTE = "Logged from MCE Agent app";

// ---- Pipedrive helpers ---------------------------------------------------------

type Row = Record<string, unknown>;

async function pd(env: Env, path: string, v2 = false): Promise<{ data: Row[]; more: boolean; next?: string }> {
  const base = v2 ? env.PIPEDRIVE_API_BASE.replace(/\/v1$/, "/v2") : env.PIPEDRIVE_API_BASE;
  const r = await fetch(`${base}${path}`, { headers: { "x-api-token": env.PIPEDRIVE_TOKEN! } });
  if (!r.ok) throw new Error(`pipedrive ${r.status} ${path.split("?")[0]}`);
  const body = (await r.json()) as { data?: Row[] | null; additional_data?: { next_cursor?: string | null; pagination?: { more_items_in_collection?: boolean } } };
  return { data: body.data ?? [], more: body.additional_data?.pagination?.more_items_in_collection === true, next: body.additional_data?.next_cursor ?? undefined };
}

/** v1 list with start/limit paging (max 4 pages). */
async function v1All(env: Env, path: string): Promise<Row[]> {
  const out: Row[] = [];
  for (let start = 0, page = 0; page < 4; page++, start += 500) {
    const r = await pd(env, `${path}${path.includes("?") ? "&" : "?"}limit=500&start=${start}`);
    out.push(...r.data);
    if (!r.more && r.data.length < 500) break;
  }
  return out;
}

/** v2 list with cursor paging (max 4 pages). */
async function v2All(env: Env, path: string): Promise<Row[]> {
  const out: Row[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 4; page++) {
    const r = await pd(env, `${path}${path.includes("?") ? "&" : "?"}limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, true);
    out.push(...r.data);
    cursor = r.next;
    if (!cursor) break;
  }
  return out;
}

function filled(v: unknown): boolean {
  if (v === null || v === undefined || v === "") return false;
  if (typeof v === "object" && !Array.isArray(v)) return moneyValue(v) !== null || Object.values(v as object).some((x) => x !== null && x !== undefined && x !== "");
  return true;
}
const ts = (v: unknown): number => {
  if (typeof v !== "string" || !v) return 0;
  const iso = v.includes("T") ? v : v.replace(" ", "T");
  return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? iso : `${iso}${iso.length <= 10 ? "T00:00:00" : ""}Z`) || 0;
};
const madridDate = (t: number) => madridClock(t).date;
const stripHtml = (s: unknown) => (typeof s === "string" ? s.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").trim() : "");

// ---- Facts for one agent ------------------------------------------------------------

export interface AgentData {
  facts: Facts;
  noStepDeals: number[];
  openLeadIds: Set<string>;
  doneByLead: Map<string, { at: number; answered: boolean }[]>;
  bigBudgetDeals: number[];
}

function isAnswered(a: Row): boolean {
  if (Number(a.outcome) === 35) return true;
  const s = String(a.subject ?? "");
  if (/no answer|nie odebra|wrong n|błędny numer|voicemail/i.test(s)) return false;
  return /answered|connected|odebrał|rozmowa/i.test(s);
}

/**
 * Gathers the facts for one agent. `period` = the rating period (points 1, 2, 5 use it; the other points
 * are a snapshot at the time of the check). `since` = how far back to read done activities.
 */
export async function gatherFacts(env: Env, agentId: string, period: Period, now: number, since: number): Promise<AgentData> {
  const db = env.DB;
  const from = madridTime(period.start, 0);
  const to = Math.min(madridTime(nextDate(period.end), 0), now);
  const today = madridDate(now);
  const quarterStart = (() => {
    const [y, m] = period.end.split("-").map(Number) as [number, number];
    return madridTime(`${y}-${String(Math.floor((m - 1) / 3) * 3 + 1).padStart(2, "0")}-01`, 0);
  })();

  // App data (D1).
  const [offers, reclaimed, qLeads] = await db.batch<Row>([
    db.prepare(`SELECT status FROM offers WHERE agent_id = ?1 AND phase = 'exclusive' AND created_at >= ?2 AND created_at < ?3 AND status IN ('accepted','declined','expired')`).bind(agentId, from, to),
    db.prepare(`SELECT COUNT(DISTINCT lead_id) AS n FROM events WHERE agent_id = ?1 AND type = 'lead.reclaimed_no_call' AND at >= ?2 AND at < ?3`).bind(agentId, from, to),
    db.prepare(`SELECT pipedrive_lead_id AS id FROM leads WHERE owner_agent_id = ?1 AND language = 'pl' AND assigned_at >= ?2 AND assigned_at < ?3`).bind(agentId, quarterStart, to),
  ]);
  const offerRows = (offers?.results ?? []) as { status: string }[];
  const quarterLeadIds = new Set(((qLeads?.results ?? []) as { id: string }[]).map((r) => r.id));

  // Pipedrive.
  const [dealsOpen, dealsWon, dealsV2, leads, undone, done, notes] = await Promise.all([
    v1All(env, `/deals?user_id=${agentId}&status=open`),
    v1All(env, `/deals?user_id=${agentId}&status=won`),
    v2All(env, `/deals?owner_id=${agentId}&pipeline_id=2&include_fields=source_lead_id&updated_since=${new Date(quarterStart).toISOString().slice(0, 19)}Z`),
    v1All(env, `/leads?owner_id=${agentId}&archived_status=not_archived`),
    v2All(env, `/activities?owner_id=${agentId}&done=false`),
    v2All(env, `/activities?owner_id=${agentId}&done=true&updated_since=${new Date(Math.min(since, from)).toISOString().slice(0, 19)}Z`),
    v1All(env, `/notes?user_id=${agentId}&start_date=${madridDate(from - DAY)}&end_date=${madridDate(to + DAY)}`),
  ]);

  // 3. Qualified: company leads of the quarter converted to a Purchase deal past Verification (or won).
  const quarterQualified = dealsV2.filter(
    (d) => typeof d.source_lead_id === "string" && quarterLeadIds.has(d.source_lead_id) && (Number(d.stage_id) !== STAGE_VERIFICATION || d.status === "won"),
  ).length;

  // 4. Next step on every open lead and deal (Purchase, Services, Listings).
  const activeDeals = dealsOpen.filter((d) => [2, 3, 4].includes(Number(d.pipeline_id)));
  const openWithoutNext = [
    ...leads.filter((l) => !l.next_activity_id).map((l) => `lead:${String(l.id)}`),
    ...activeDeals.filter((d) => !d.next_activity_date).map((d) => `deal:${String(d.id)}`),
  ];

  // 5. A note the same day after an answered call or a meeting held in the period.
  const notesByKey = new Map<string, Set<string>>();
  for (const n of notes) {
    const day = madridDate(ts(n.add_time));
    for (const k of [n.deal_id && `deal:${n.deal_id}`, n.lead_id && `lead:${n.lead_id}`, n.person_id && `person:${n.person_id}`]) {
      if (!k) continue;
      if (!notesByKey.has(k as string)) notesByKey.set(k as string, new Set());
      notesByKey.get(k as string)!.add(day);
    }
  }
  const callsWithoutNote: number[] = [];
  for (const a of done) {
    const at = ts(a.marked_as_done_time) || ts(a.update_time);
    if (at < from || at >= to) continue;
    const meeting = a.type === "meeting";
    if (!(meeting || (a.type === "call" && isAnswered(a)))) continue;
    const own = stripHtml(a.note);
    if (own && own !== APP_NOTE) continue;
    const day = madridDate(at);
    const keys = [a.deal_id && `deal:${a.deal_id}`, a.lead_id && `lead:${a.lead_id}`, a.person_id && `person:${a.person_id}`].filter(Boolean) as string[];
    if (!keys.some((k) => notesByKey.get(k)?.has(day))) callsWithoutNote.push(Number(a.id));
  }

  // 6. Overdue tasks: not done, due date more than 2 days ago.
  const cutoff = nextDate(today, -2);
  const overdueTasks = undone.filter((a) => typeof a.due_date === "string" && a.due_date < cutoff).map((a) => Number(a.id));

  // 7. Purchase deals "red" (rotting) or without a next step for more than 7 days.
  const purchase = activeDeals.filter((d) => Number(d.pipeline_id) === 2);
  const lastMove = (d: Row) => Math.max(ts(d.last_activity_date), ts(d.stage_change_time), ts(d.add_time), ts(d.update_time));
  const noStepDeals = purchase.filter((d) => !d.next_activity_date && now - lastMove(d) > 7 * DAY).map((d) => Number(d.id));
  const staleDeals = purchase.filter((d) => d.rotten_time || noStepDeals.includes(Number(d.id))).map((d) => Number(d.id));

  // 8. Client profile from Qualified.
  const profileMissing = purchase
    .filter((d) => Number(d.stage_id) !== STAGE_VERIFICATION && (!filled(d[F.budgetMax]) || !filled(d[F.purpose]) || !filled(d[F.targetUseDate])))
    .map((d) => Number(d.id));

  // 9. Developer registration (done activity "Client registration" / "Rejestracja") before the trip.
  const tripDeals = purchase.filter((d) => STAGES_TRIP.includes(Number(d.stage_id))).slice(0, 15);
  const registrationMissing: number[] = [];
  for (const d of tripDeals) {
    const acts = await v2All(env, `/activities?deal_id=${d.id}&done=true`);
    if (!acts.some((a) => /regist|rejestr/i.test(String(a.subject ?? "")))) registrationMissing.push(Number(d.id));
  }

  // 10. Transaction fields from Reservation (open deals, and deals won this quarter).
  const resDeals = [
    ...purchase.filter((d) => STAGES_RESERVATION.includes(Number(d.stage_id))),
    ...dealsWon.filter((d) => Number(d.pipeline_id) === 2 && ts(d.won_time) >= quarterStart),
  ];
  const reservationFieldsMissing = resDeals
    .filter((d) => Number(d.id) !== 25 && (!filled(d[F.reservationDate]) || !filled(d[F.purchasePrice]) || !filled(d[F.developer]) || !filled(d[F.leadSourceType])))
    .map((d) => Number(d.id));

  // For bonus deadlines: done calls per lead.
  const doneByLead = new Map<string, { at: number; answered: boolean }[]>();
  for (const a of done) {
    if (typeof a.lead_id !== "string" || a.type !== "call") continue;
    const list = doneByLead.get(a.lead_id) ?? [];
    list.push({ at: ts(a.marked_as_done_time) || ts(a.update_time), answered: isAnswered(a) });
    doneByLead.set(a.lead_id, list);
  }

  return {
    facts: {
      exclusiveOffers: offerRows.length,
      missedOffers: offerRows.filter((o) => o.status !== "accepted").length,
      reclaimed: Number((reclaimed?.results?.[0] as { n?: number } | undefined)?.n ?? 0),
      quarterLeads: quarterLeadIds.size,
      quarterQualified,
      openWithoutNext,
      callsWithoutNote,
      overdueTasks,
      staleDeals,
      profileMissing,
      registrationMissing,
      reservationFieldsMissing,
    },
    noStepDeals,
    openLeadIds: new Set(leads.map((l) => String(l.id))),
    doneByLead,
    bigBudgetDeals: purchase.filter((d) => (moneyValue(d[F.budgetMax]) ?? 0) > VIP_BUDGET_EUR).map((d) => Number(d.id)),
  };
}

// ---- Settings / once helpers ------------------------------------------------------------

async function getSetting(db: D1Database, key: string): Promise<string | null> {
  return (await db.prepare(`SELECT value FROM settings WHERE key = ?1`).bind(key).first<{ value: string }>())?.value ?? null;
}
async function setSetting(db: D1Database, key: string, value: string): Promise<void> {
  await db.prepare(`INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2`).bind(key, value).run();
}
/** True the first time it is called for `key`. */
async function once(db: D1Database, key: string): Promise<boolean> {
  const r = await db.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES (?1, ?2)`).bind(`once:${key}`, String(Date.now())).run();
  return (r.meta.changes ?? 0) > 0;
}

async function staff(env: Env): Promise<string[]> {
  const { results } = await env.DB.prepare(`SELECT id FROM agents WHERE role IN ('admin','coordinator') OR id = ?1`).bind(env.ONCALL_AGENT_ID).all<{ id: string }>();
  return [...new Set(results.map((r) => r.id))];
}
async function pushStaff(env: Env, title: string, body: string, tag: string): Promise<void> {
  for (const id of await staff(env)) await pushToAgent(env.DB, id, { title, body, url: "/?tab=admin", tag, ttlSeconds: 6 * 3600 }).catch(() => 0);
}

/** Agents who are rated: pilot agents with a PL or NL level (not Patryk, not Paulina). */
export async function ratedAgents(env: Env): Promise<{ id: string; name: string }[]> {
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT a.id, a.name FROM agents a JOIN agent_levels l ON l.agent_id = a.id WHERE a.pilot = 1 AND a.role = 'agent' AND a.id != ?1 ORDER BY a.name`,
  )
    .bind(env.ONCALL_AGENT_ID)
    .all<{ id: string; name: string }>();
  return results;
}

// ---- Ratings ------------------------------------------------------------------------------

export interface RatingRow {
  id: number;
  agent_id: string;
  period_start: string;
  period_end: string;
  points: string;
  manual_ok: number | null;
  manual_note: string | null;
  score: number | null;
  color: string | null;
  status: string;
  computed_at: number;
  finalized_at: number | null;
  finalized_by: string | null;
  bonus_status: string | null;
}

/** Finalise a rating: score with point 11 (if set), sanctions, bonus, pushes. Idempotent. */
export async function finalizeRating(env: Env, ratingId: number, by: string, now = Date.now()): Promise<RatingRow | null> {
  const db = env.DB;
  const r = await db.prepare(`SELECT * FROM ratings WHERE id = ?1`).bind(ratingId).first<RatingRow>();
  if (!r || r.status === "final") return r;
  const points = JSON.parse(r.points) as Point[];
  const s = score(points, r.manual_ok === null ? null : r.manual_ok === 1);
  const day = madridDate(now);
  await db.prepare(`UPDATE ratings SET status = 'final', score = ?2, color = ?3, finalized_at = ?4, finalized_by = ?5, bonus_status = ?6 WHERE id = ?1 AND status = 'draft'`)
    .bind(ratingId, s.score, s.color, now, by, s.color === "green" ? "due" : null)
    .run();
  // Run of non-green final ratings in a row, ending with this one.
  const { results: hist } = await db.prepare(`SELECT color FROM ratings WHERE agent_id = ?1 AND status = 'final' ORDER BY period_start DESC LIMIT 6`).bind(r.agent_id).all<{ color: string }>();
  let streak = 0;
  for (const h of hist) {
    if (h.color === "green") break;
    streak++;
  }
  const plan = sanctionFor(s.color, streak, day);
  if (plan) {
    await db.prepare(`INSERT INTO sanctions (agent_id, kind, from_date, to_date, rating_id, note, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`)
      .bind(r.agent_id, plan.kind, plan.fromDate, plan.toDate, ratingId, plan.note, now)
      .run();
  }
  const name = (await db.prepare(`SELECT name FROM agents WHERE id = ?1`).bind(r.agent_id).first<{ name: string }>())?.name ?? "Agent";
  const label = { green: "green", yellow: "yellow", red: "red" }[s.color];
  await pushToAgent(db, r.agent_id, {
    title: `Your rating ${r.period_start.slice(5)}–${r.period_end.slice(5)}: ${label}`,
    body: `${s.met}/${s.of} points${plan ? ` · ${plan.note}` : ""}`,
    url: "/?tab=results",
    tag: `rating:${ratingId}`,
    ttlSeconds: 86400,
  }).catch(() => 0);
  if (plan && plan.kind !== "talk") await pushStaff(env, `${name}: ${plan.note}`, `Rating ${r.period_start}–${r.period_end}: ${label}, ${s.met}/${s.of}`, `sanction:${ratingId}`);
  return db.prepare(`SELECT * FROM ratings WHERE id = ?1`).bind(ratingId).first<RatingRow>();
}

/** Compute (draft) the rating of one agent for `period`. */
async function computeRating(env: Env, agent: { id: string; name: string }, period: Period, now: number): Promise<void> {
  const data = await gatherFacts(env, agent.id, period, now, madridTime(period.start, 0));
  const points = scorePoints(data.facts);
  const s = score(points, null);
  await env.DB.prepare(
    `INSERT OR IGNORE INTO ratings (agent_id, period_start, period_end, points, score, color, status, computed_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'draft', ?7)`,
  )
    .bind(agent.id, period.start, period.end, JSON.stringify(points), s.score, s.color, now)
    .run();
}

// ---- Bonus: company-database contacts --------------------------------------------------------

const BONUS_FIRST_ATTEMPT_MS = 7 * DAY;
const BONUS_RESULT_MS = 14 * DAY;

async function assignBonusPack(env: Env, rating: RatingRow, now: number): Promise<void> {
  const db = env.DB;
  const size = Number((await getSetting(db, "bonus_pack_size")) ?? 12);
  const given = new Set(((await db.prepare(`SELECT lead_id FROM bonus_contacts WHERE status IN ('open','attempted') OR agent_id = ?1`).bind(rating.agent_id).all<{ lead_id: string }>()).results).map((r) => r.lead_id));
  const stock = (await v1All(env, `/leads?owner_id=${env.ONCALL_AGENT_ID}&archived_status=not_archived`))
    .filter((l) => Array.isArray(l.label_ids) && (l.label_ids as string[]).includes(REACTIVATION_LABEL) && !given.has(String(l.id)))
    .sort((a, b) => ts(a.add_time) - ts(b.add_time))
    .slice(0, Math.max(0, Math.min(size, 15)));
  if (stock.length === 0) {
    await db.prepare(`UPDATE ratings SET bonus_status = 'none_left' WHERE id = ?1`).bind(rating.id).run();
    await pushStaff(env, "Bonus pack: no company-database contacts left", "Add contacts with the Reactivation label, owner Patryk", `bonus-empty:${rating.id}`);
    return;
  }
  const due = new Date(now + DAY).toISOString().slice(0, 10);
  let n = 0;
  for (const l of stock) {
    const id = String(l.id);
    const r = await fetch(`${env.PIPEDRIVE_API_BASE}/leads/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-api-token": env.PIPEDRIVE_TOKEN! },
      body: JSON.stringify({ owner_id: Number(rating.agent_id) }),
    });
    if (!r.ok) continue;
    await fetch(`${env.PIPEDRIVE_API_BASE}/activities`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-token": env.PIPEDRIVE_TOKEN! },
      body: JSON.stringify({
        subject: `Reactivation call – ${String(l.title ?? "contact").replace(/^Reactivation\s*–\s*/i, "")}`.slice(0, 200),
        type: "call",
        done: 0,
        lead_id: id,
        user_id: Number(rating.agent_id),
        due_date: due,
        note: "Company database contact (bonus). Say where we have the number from and note whether the client agrees to further contact. 7 days to the first attempt, 14 days to a result.",
      }),
    }).catch(() => null);
    await db.prepare(`INSERT OR REPLACE INTO bonus_contacts (lead_id, agent_id, rating_id, assigned_at, status) VALUES (?1, ?2, ?3, ?4, 'open')`).bind(id, rating.agent_id, rating.id, now).run();
    n++;
  }
  await db.prepare(`UPDATE ratings SET bonus_status = 'done' WHERE id = ?1`).bind(rating.id).run();
  await pushToAgent(db, rating.agent_id, {
    title: `Bonus: ${n} contacts from the company database`,
    body: "Green rating – call them within 7 days. Details in Pipedrive (label Reactivation).",
    url: "/",
    tag: `bonus:${rating.id}`,
    ttlSeconds: 86400,
  }).catch(() => 0);
}

/** 7 days to the first attempt, 14 days to a result; otherwise the contact goes back to the base (owner Patryk). */
async function checkBonusDeadlines(env: Env, agentId: string, data: AgentData, now: number): Promise<void> {
  const db = env.DB;
  const { results } = await db.prepare(`SELECT lead_id, assigned_at, first_attempt_at, status FROM bonus_contacts WHERE agent_id = ?1 AND status IN ('open','attempted')`).bind(agentId).all<{
    lead_id: string; assigned_at: number; first_attempt_at: number | null; status: string;
  }>();
  for (const c of results) {
    const calls = (data.doneByLead.get(c.lead_id) ?? []).filter((x) => x.at >= c.assigned_at - 60_000);
    const first = c.first_attempt_at ?? (calls.length ? Math.min(...calls.map((x) => x.at)) : null);
    const result = !data.openLeadIds.has(c.lead_id) || calls.some((x) => x.answered);
    if (result) {
      await db.prepare(`UPDATE bonus_contacts SET status = 'done', first_attempt_at = COALESCE(first_attempt_at, ?2), result_at = ?3 WHERE lead_id = ?1`).bind(c.lead_id, first, now).run();
      continue;
    }
    const late = (!first && now - c.assigned_at > BONUS_FIRST_ATTEMPT_MS) || now - c.assigned_at > BONUS_RESULT_MS;
    if (late) {
      const r = await fetch(`${env.PIPEDRIVE_API_BASE}/leads/${encodeURIComponent(c.lead_id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-api-token": env.PIPEDRIVE_TOKEN! },
        body: JSON.stringify({ owner_id: Number(env.ONCALL_AGENT_ID) }),
      }).catch(() => null);
      if (r?.ok) await db.prepare(`UPDATE bonus_contacts SET status = 'returned', returned_at = ?2, first_attempt_at = ?3 WHERE lead_id = ?1`).bind(c.lead_id, now, first).run();
    } else if (first && !c.first_attempt_at) {
      await db.prepare(`UPDATE bonus_contacts SET status = 'attempted', first_attempt_at = ?2 WHERE lead_id = ?1`).bind(c.lead_id, first).run();
    }
  }
}

// ---- Live check of one agent ------------------------------------------------------------------

async function refreshAgent(env: Env, agent: { id: string; name: string }, now: number): Promise<void> {
  const db = env.DB;
  const period = periodOf(madridDate(now)) ?? { start: madridDate(now), end: nextDate(madridDate(now), 13) };
  const oldestBonus = (await db.prepare(`SELECT MIN(assigned_at) AS t FROM bonus_contacts WHERE agent_id = ?1 AND status IN ('open','attempted')`).bind(agent.id).first<{ t: number | null }>())?.t;
  const data = await gatherFacts(env, agent.id, period, now, oldestBonus ?? madridTime(period.start, 0));
  const points = scorePoints(data.facts);
  await db.prepare(
    `INSERT INTO agent_checks (agent_id, checked_at, no_step_deals, missing_res_fields, details, live) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT(agent_id) DO UPDATE SET checked_at = ?2, no_step_deals = ?3, missing_res_fields = ?4, details = ?5, live = ?6`,
  )
    .bind(
      agent.id,
      now,
      data.noStepDeals.length,
      data.facts.reservationFieldsMissing.length,
      JSON.stringify({ noStepDeals: data.noStepDeals, reservationFieldsMissing: data.facts.reservationFieldsMissing }),
      JSON.stringify({ period, points, score: score(points, null) }),
    )
    .run();
  await checkBonusDeadlines(env, agent.id, data, now);
  // Budget over 1 M EUR revealed later: the client stays with the agent, Patryk gets an alert (once per deal).
  for (const dealId of data.bigBudgetDeals) {
    if (await once(db, `bigbudget:${dealId}`)) await pushStaff(env, `${agent.name}: client budget over 1 M EUR`, `Deal ${dealId} – the client stays with ${agent.name}`, `bigbudget:${dealId}`);
  }
}

// ---- Schedule reminders ---------------------------------------------------------------------

/** Monday of the week after `date`. */
export function nextWeekStart(date: string): string {
  const wd = ((new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7) + 1;
  return nextDate(date, 8 - wd);
}

async function scheduleReminders(env: Env, now: number): Promise<boolean> {
  const c = madridClock(now);
  if (c.weekday !== 5 || c.minutes < 12 * 60) return false;
  const week = nextWeekStart(c.date);
  const agents = await ratedAgents(env);
  const { results } = await env.DB.prepare(`SELECT agent_id FROM schedule_confirmations WHERE week_start = ?1`).bind(week).all<{ agent_id: string }>();
  const done = new Set(results.map((r) => r.agent_id));
  const missing = agents.filter((a) => !done.has(a.id));
  if (c.minutes < 18 * 60) {
    if (!(await once(env.DB, `sched-remind:${week}`))) return false;
    for (const a of missing) {
      await pushToAgent(env.DB, a.id, { title: "Set your schedule for next week", body: "Deadline today 18:00 (Schedule tab → Confirm next week)", url: "/?tab=schedule", tag: `sched:${week}`, ttlSeconds: 6 * 3600 }).catch(() => 0);
    }
    return true;
  }
  if (!(await once(env.DB, `sched-late:${week}`))) return false;
  if (missing.length) await pushStaff(env, "Schedule for next week not confirmed", missing.map((a) => a.name).join(", "), `sched-late:${week}`);
  return true;
}

// ---- Entry point ---------------------------------------------------------------------------------

export async function runScheduled(env: Env, now = Date.now()): Promise<string> {
  const db = env.DB;
  // 1. Auto-finalise drafts older than 3 days (point 11 not checked → scored on 10 points).
  const stale = await db.prepare(`SELECT id FROM ratings WHERE status = 'draft' AND computed_at < ?1 ORDER BY id LIMIT 10`).bind(now - AUTO_FINALIZE_MS).all<{ id: number }>();
  for (const r of stale.results) await finalizeRating(env, r.id, "auto", now);

  if (!env.PIPEDRIVE_TOKEN) return stale.results.length ? "finalized" : "no pipedrive token";
  const agents = await ratedAgents(env);
  const today = madridDate(now);

  // 2. Rating for the period that just ended, one agent per run.
  const ended = lastEndedPeriod(today);
  if (ended) {
    const { results } = await db.prepare(`SELECT agent_id FROM ratings WHERE period_start = ?1`).bind(ended.start).all<{ agent_id: string }>();
    const have = new Set(results.map((r) => r.agent_id));
    const todo = agents.find((a) => !have.has(a.id));
    if (todo) {
      await computeRating(env, todo, ended, now);
      if (agents.every((a) => a.id === todo.id || have.has(a.id))) await pushStaff(env, "Ratings ready to check", `Period ${ended.start} – ${ended.end}: add point 11 and finalise (auto after 3 days)`, `ratings:${ended.start}`);
      return `rating ${todo.id}`;
    }
  }

  // 3. Bonus pack for one green-rated agent.
  const bonus = await db.prepare(`SELECT * FROM ratings WHERE bonus_status = 'due' ORDER BY id LIMIT 1`).first<RatingRow>();
  if (bonus) {
    await assignBonusPack(env, bonus, now);
    return `bonus ${bonus.agent_id}`;
  }

  // 4. Friday schedule reminders.
  if (await scheduleReminders(env, now)) return "schedule reminders";

  // 5. Live check of the agent checked longest ago.
  // Sorted by the last attempt, so one failing agent does not stop the others.
  const { results: tries } = await db.prepare(`SELECT key, value FROM settings WHERE key LIKE 'checktry:%'`).all<{ key: string; value: string }>();
  const last = new Map(tries.map((t) => [t.key.slice(9), Number(t.value)]));
  const next = [...agents].sort((a, b) => (last.get(a.id) ?? 0) - (last.get(b.id) ?? 0))[0];
  if (next) {
    await setSetting(db, `checktry:${next.id}`, String(now));
    await refreshAgent(env, next, now);
    return `check ${next.id}`;
  }
  return "idle";
}
