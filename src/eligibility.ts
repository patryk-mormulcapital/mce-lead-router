/**
 * Which agents may receive an offer right now, ranked for rotation.
 * Pure function; the Durable Object loads the snapshot from D1.
 */
import { rankByPool } from "./rotation";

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
