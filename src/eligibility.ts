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
      .map((a) => ({ agentId: a.id, used: a.poolUsed, limit: a.poolLimit, lastOfferAt: a.lastOfferAt })),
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
