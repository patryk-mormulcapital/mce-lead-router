/**
 * Admin (Patryk) and coordinator (Paulina) panel data. No client names or phone numbers:
 * leads are shown by source, language and a Pipedrive link only.
 * Amounts (commission, volume) only in /api/admin/results, which is admin-only.
 */
import { isEligible, madridClock } from "./eligibility";
import type { Env } from "./env";
import { loadAgents } from "./lead-router";
import { STICKY_BY_LANGUAGE } from "./levels";
import { cachedReservations, periods, totals } from "./results";

const DAY = 86_400_000;
const EXCEPTION_TYPES = ["lead.escalated_oncall", "lead.reclaimed_no_call", "call.late", "lead.sticky_assigned", "offer.accept_rejected", "lead.vip_to_oncall", "lead.vip_no_call", "lead.vip_fallback", "cron.failed"];
const LANGS = ["pl", "nl", "ru", "uk"];

export async function overview(env: Env, at = Date.now()) {
  const db = env.DB;
  const today = madridClock(at).date;
  const monthStart = Date.parse(`${today.slice(0, 7)}-01T00:00:00+01:00`);
  const [names, snaps] = await Promise.all([
    db.prepare(`SELECT id, name, role FROM agents`).all<{ id: string; name: string; role: string }>(),
    loadAgents(db, at),
  ]);
  const name = (id: string | null | undefined) => names.results.find((n) => n.id === id)?.name ?? (id ? `#${id}` : "—");

  const [offers, events, leads, levels] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT agent_id, status, created_at, responded_at FROM offers WHERE created_at >= ?1`).bind(monthStart),
    db.prepare(`SELECT lead_id, agent_id, type, payload, at FROM events WHERE at >= ?1 ORDER BY at DESC`).bind(Math.min(monthStart, at - 7 * DAY)),
    db.prepare(`SELECT pipedrive_lead_id AS id, received_at, source, language, state, owner_agent_id, assigned_at FROM leads WHERE received_at >= ?1 ORDER BY received_at DESC LIMIT 200`).bind(at - 3 * DAY),
    db.prepare(`SELECT agent_id, level, valid_from FROM agent_levels ORDER BY valid_from`),
  ]);
  const ev = (events?.results ?? []) as { lead_id: string; agent_id: string | null; type: string; payload: string | null; at: number }[];
  const of = (offers?.results ?? []) as { agent_id: string; status: string; created_at: number; responded_at: number | null }[];
  const lv = (levels?.results ?? []) as { agent_id: string; level: string; valid_from: string }[];
  const payload = (p: string | null) => {
    try {
      return p ? (JSON.parse(p) as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  };

  const agents = snaps.map((a) => {
    const mine = of.filter((o) => o.agent_id === a.id);
    const accepted = mine.filter((o) => o.status === "accepted" && o.responded_at);
    const calls = ev.filter((e) => e.agent_id === a.id && e.type === "call.started" && e.at >= monthStart);
    const fast = calls.filter((e) => Number(payload(e.payload).afterMs ?? Infinity) <= 5 * 60_000).length;
    const levelRows = lv.filter((l) => l.agent_id === a.id);
    const level = [...levelRows].reverse().find((l) => l.valid_from <= today) ?? levelRows[0];
    return {
      id: a.id,
      name: name(a.id),
      languages: a.languages,
      status: a.status,
      pauseUntil: a.pauseUntil,
      availableNow: a.languages.some((l) => isEligible(a, l, at)),
      sticky: Object.values(STICKY_BY_LANGUAGE).includes(a.id),
      oncall: a.id === env.ONCALL_AGENT_ID,
      level: level ? { level: level.level, validFrom: level.valid_from } : null,
      pool: { used: a.poolUsed, limit: a.poolLimit, hoursElapsed: Math.round((a.hoursElapsed ?? 0) * 10) / 10, hoursMonth: Math.round((a.hoursMonth ?? 0) * 10) / 10 },
      blocked: a.blocked ?? [],
      month: {
        offers: mine.length,
        accepted: accepted.length,
        declined: mine.filter((o) => o.status === "declined").length,
        expired: mine.filter((o) => o.status === "expired").length,
        medianAcceptSec: median(accepted.map((o) => ((o.responded_at ?? 0) - o.created_at) / 1000)),
        callsStarted: calls.length,
        callsWithin5min: fast,
        reclaimed: ev.filter((e) => e.agent_id === a.id && e.type === "lead.reclaimed_no_call" && e.at >= monthStart).length,
        lateCalls: ev.filter((e) => e.agent_id === a.id && e.type === "call.late" && e.at >= monthStart).length,
      },
    };
  });

  const leadRows = ((leads?.results ?? []) as { id: string; received_at: number; source: string | null; language: string; state: string; owner_agent_id: string | null; assigned_at: number | null }[]).map((l) => {
    const le = ev.filter((e) => e.lead_id === l.id);
    const call = le.find((e) => e.type === "call.started");
    const outcome = le.find((e) => e.type === "call.outcome");
    return {
      id: l.id,
      receivedAt: l.received_at,
      source: l.source,
      language: l.language,
      state: l.state,
      owner: l.owner_agent_id ? name(l.owner_agent_id) : null,
      assignedAt: l.assigned_at,
      callAfterSec: call ? Math.round(Number(payload(call.payload).afterMs ?? 0) / 1000) : null,
      outcome: outcome ? String(payload(outcome.payload).outcome ?? "") : null,
      reclaimed: le.filter((e) => e.type === "lead.reclaimed_no_call").map((e) => name(e.agent_id)),
      vip: le.some((e) => e.type === "lead.vip_to_oncall"),
      heldByOncall: l.owner_agent_id === env.ONCALL_AGENT_ID && (l.state === "assigned" || l.state === "oncall"),
    };
  });

  const exceptions = ev
    .filter((e) => EXCEPTION_TYPES.includes(e.type) && e.at >= at - 7 * DAY)
    .slice(0, 100)
    .map((e) => ({ at: e.at, type: e.type, leadId: e.lead_id, agent: e.agent_id ? name(e.agent_id) : null, detail: payload(e.payload) }));

  // Coverage: for the next 7 days, how many agents are scheduled in each hour 9–20, per language.
  const coverage = LANGS.map((lang) => ({
    language: lang,
    days: Array.from({ length: 7 }, (_, d) => {
      const day = madridClock(at + d * DAY);
      const hours = Array.from({ length: 11 }, (_, h) => {
        const minute = (9 + h) * 60;
        return snaps.filter(
          (a) =>
            a.languages.includes(lang) &&
            !a.absences.some((x) => x.fromDate <= day.date && day.date <= x.toDate) &&
            a.schedule.some((s) => s.weekday === day.weekday && s.startMin <= minute && minute < s.endMin && s.validFrom <= day.date && (s.validTo === null || day.date <= s.validTo)),
        ).length;
      });
      return { date: day.date, weekday: day.weekday, hours };
    }),
  }));

  return { now: at, today, agents, leads: leadRows, exceptions, coverage };
}

/** Admin only: results of every agent with the estimated agent commission. */
export async function adminResults(env: Env, today: string) {
  const p = periods(today);
  const { results } = await env.DB.prepare(`SELECT id, name FROM agents WHERE pilot = 1`).all<{ id: string; name: string }>();
  const rows = await Promise.all(
    results.map(async (a) => {
      const list = await cachedReservations(env, a.id);
      return { name: a.name, quarter: totals(list, ...p.quarter), year: totals(list, ...p.year) };
    }),
  );
  rows.sort((x, y) => y.quarter.reservations - x.quarter.reservations || y.quarter.volume - x.quarter.volume);
  const sum = (k: "quarter" | "year") => rows.reduce((s, r) => ({ reservations: s.reservations + r[k].reservations, volume: s.volume + r[k].volume, estCommission: s.estCommission + r[k].estCommission }), { reservations: 0, volume: 0, estCommission: 0 });
  return { quarterLabel: p.quarterLabel, year: today.slice(0, 4), rows, total: { quarter: sum("quarter"), year: sum("year") } };
}

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return Math.round(s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2);
}
