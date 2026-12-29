/**
 * Which agents may receive an offer right now, ranked for rotation.
 * Pure function; the Durable Object loads the snapshot from D1.
 */
import { rankByPool } from "./rotation";

/** Service window of the PL desk (decided 10.12.2026): leads are offered only 9:00-20:00 Madrid, every day. */
export const SERVICE_START_MIN = 9 * 60;
export const SERVICE_END_MIN = 20 * 60;

export interface AgentSnapshot {
  id: string;
  languages: string[];
  status: "available" | "paused" | "offline";
  pauseUntil: number | null;
  pilot: boolean;
  overdueLimit: number | null;
  overdueCount: number;
  schedule: { weekday: number; startMin: number; endMin: number; validFrom: string; validTo: string | null }[];
  absences: { fromDate: string; toDate: string }[];
  poolUsed: number;
  poolLimit: number;
  lastOfferAt?: number;
  /** Single-agent language desk (NL Karol, UA/RU Dymitr): no pool needed. */
  sticky?: boolean;
  /** Scheduled service hours elapsed this month and in the whole month (for the pace ranking). */
  hoursElapsed?: number;
  hoursMonth?: number;
  /** No new leads right now: deals without a next step > 7 days, missing reservation fields, or a sanction week. */
  blocked?: string[];
}

/** Weekday (1 = Monday), minutes from midnight and YYYY-MM-DD in Europe/Madrid. */
export function madridClock(at: number): { weekday: number; minutes: number; date: string } {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Madrid",
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(at));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const weekday = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(get("weekday")) + 1;
  return { weekday, minutes: Number(get("hour")) * 60 + Number(get("minute")), date: `${get("year")}-${get("month")}-${get("day")}` };
}

export function isEligible(a: AgentSnapshot, language: string, at: number): boolean {
  if (!a.pilot || a.status !== "available") return false;
  if (a.pauseUntil !== null && a.pauseUntil > at) return false;
  if (!a.languages.includes(language)) return false;
  if (a.overdueLimit !== null && a.overdueCount > a.overdueLimit) return false;
  if (a.blocked && a.blocked.length > 0) return false;
  const { weekday, minutes, date } = madridClock(at);
  if (minutes < SERVICE_START_MIN || minutes >= SERVICE_END_MIN) return false;
  if (a.absences.some((x) => x.fromDate <= date && date <= x.toDate)) return false;
  return a.schedule.some(
    (s) => s.weekday === weekday && s.startMin <= minutes && minutes < s.endMin && s.validFrom <= date && (s.validTo === null || date <= s.validTo),
  );
}

export function candidates(agents: AgentSnapshot[], language: string, at: number): string[] {
  return rankByPool(
    agents
      .filter((a) => isEligible(a, language, at))
      .map((a) => ({ agentId: a.id, used: a.poolUsed, limit: a.poolLimit, lastOfferAt: a.lastOfferAt, hoursElapsed: a.hoursElapsed, hoursMonth: a.hoursMonth })),
  );
}

/**
 * Earliest moment after `at` when some pilot agent speaking `language` starts a
 * scheduled slot (absences respected; status and pauses cannot be predicted).
 * Looks 7 days ahead. Returns null when there is none.
 */
export function nextSlotStart(agents: AgentSnapshot[], language: string, at: number): number | null {
  let best: number | null = null;
  for (let day = 0; day <= 7; day++) {
    const probe = at + day * 86_400_000;
    const { weekday, date } = madridClock(probe);
    for (const a of agents) {
      if (!a.pilot || a.status === "offline" || !a.languages.includes(language)) continue;
      if (a.absences.some((x) => x.fromDate <= date && date <= x.toDate)) continue;
      for (const s of a.schedule) {
        if (s.weekday !== weekday || s.validFrom > date || (s.validTo !== null && date > s.validTo)) continue;
        const startMin = Math.max(s.startMin, SERVICE_START_MIN);
        if (startMin >= Math.min(s.endMin, SERVICE_END_MIN)) continue;
        // Already inside today's slot (e.g. queued at 8:00, slot 0:00-24:00): next chance is the window opening.
        const start = madridTime(date, startMin);
        if (start > at && (best === null || start < best)) best = start;
      }
    }
    if (best !== null) return best;
  }
  return best;
}

/** Epoch ms of `minutes` after midnight on `date` (YYYY-MM-DD) in Europe/Madrid. */
export function madridTime(date: string, minutes: number): number {
  const guess = Date.parse(`${date}T00:00:00Z`) + minutes * 60_000;
  // Madrid is UTC+1 or UTC+2; pick the offset whose local clock matches.
  for (const offsetH of [1, 2]) {
    const t = guess - offsetH * 3_600_000;
    const c = madridClock(t);
    if (c.date === date && c.minutes === minutes) return t;
  }
  return guess - 3_600_000;
}

/** Is `at` inside the service window (9:00–20:00 Madrid)? */
export function inServiceWindow(at: number): boolean {
  const { minutes } = madridClock(at);
  return minutes >= SERVICE_START_MIN && minutes < SERVICE_END_MIN;
}

/**
 * Night leads (20:00–9:00) wait for the morning (29.12.2026): until the first slot of an agent who can take
 * the lead that day, or until 9:00 when nobody is scheduled that day (then the on-call person gets it).
 * Inside the service window there is no waiting: nobody available now = on-call. Returns null then.
 */
export function queueUntil(agents: AgentSnapshot[], language: string, at: number): number | null {
  if (inServiceWindow(at)) return null;
  const now = madridClock(at);
  const day = now.minutes < SERVICE_START_MIN ? now.date : madridClock(at + 12 * 3_600_000).date;
  const dayStart = madridTime(day, SERVICE_START_MIN);
  const { weekday } = madridClock(dayStart);
  let best: number | null = null;
  for (const a of agents) {
    if (!a.pilot || a.status === "offline" || !a.languages.includes(language) || a.poolLimit <= 0 && !a.sticky) continue;
    if (a.absences.some((x) => x.fromDate <= day && day <= x.toDate)) continue;
    for (const s of a.schedule) {
      if (s.weekday !== weekday || s.validFrom > day || (s.validTo !== null && day > s.validTo)) continue;
      const start = Math.max(s.startMin, SERVICE_START_MIN);
      if (start >= Math.min(s.endMin, SERVICE_END_MIN)) continue;
      const t = madridTime(day, start);
      if (best === null || t < best) best = t;
    }
  }
  return best ?? dayStart;
}

/** Scheduled service hours of one agent between two instants (absences respected), day by day. */
export function scheduledHours(a: Pick<AgentSnapshot, "schedule" | "absences">, from: number, to: number): number {
  if (to <= from) return 0;
  let min = 0;
  const last = madridClock(to).date;
  for (let date = madridClock(from).date; date <= last; date = nextDate(date)) {
    if (a.absences.some((x) => x.fromDate <= date && date <= x.toDate)) continue;
    const weekday = ((new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7) + 1;
    for (const s of a.schedule) {
      if (s.weekday !== weekday || s.validFrom > date || (s.validTo !== null && date > s.validTo)) continue;
      const lo = Math.max(madridTime(date, Math.max(s.startMin, SERVICE_START_MIN)), from);
      const hi = Math.min(madridTime(date, Math.min(s.endMin, SERVICE_END_MIN)), to);
      if (hi > lo) min += (hi - lo) / 60_000;
    }
  }
  return min / 60;
}

export function nextDate(date: string, days = 1): string {
  return new Date(Date.parse(`${date}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}
