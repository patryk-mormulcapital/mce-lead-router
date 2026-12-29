/**
 * Bi-weekly rating (29.12.2026): one rating per agent every 14 days from 4.01.2027.
 * 11 points – 10 checked automatically (app + Pipedrive), point 11 by Paulina on 3 random cases.
 * Score = share of points met: green ≥ 90%, yellow 75–89%, red < 75%.
 * Pure functions; the facts are gathered in jobs.ts.
 */
import { GO_LIVE } from "./levels";
import { nextDate } from "./eligibility";

export const PERIOD_DAYS = 14;

export interface Period {
  start: string; // Monday, YYYY-MM-DD
  end: string; // Sunday, inclusive
}

const dayIndex = (date: string) => Math.round((Date.parse(`${date}T12:00:00Z`) - Date.parse(`${GO_LIVE}T12:00:00Z`)) / 86_400_000);

/** Rating period that contains `date`, or null before go-live. */
export function periodOf(date: string): Period | null {
  const d = dayIndex(date);
  if (d < 0) return null;
  const start = nextDate(GO_LIVE, Math.floor(d / PERIOD_DAYS) * PERIOD_DAYS);
  return { start, end: nextDate(start, PERIOD_DAYS - 1) };
}

/** The last period that has fully ended before `date`, or null. */
export function lastEndedPeriod(date: string): Period | null {
  const cur = periodOf(date);
  if (!cur) return null;
  return periodOf(nextDate(cur.start, -1));
}

export interface Facts {
  exclusiveOffers: number;
  missedOffers: number; // exclusive offers declined or left to expire
  reclaimed: number; // leads taken back for no call in 5 min
  quarterLeads: number; // PL company leads owned since the quarter start (spam included)
  quarterQualified: number; // of those, converted to a Purchase deal that reached Qualified or later
  openWithoutNext: string[]; // open leads and deals without a next activity ("lead:<id>" / "deal:<id>")
  callsWithoutNote: number[]; // activity ids: answered calls and meetings without a note the same day
  overdueTasks: number[]; // activity ids: not done, due more than 2 days ago
  staleDeals: number[]; // Purchase deals rotting ("red") or without a next step for more than 7 days
  profileMissing: number[]; // Purchase deals from Qualified without budget, purpose or target date
  registrationMissing: number[]; // deals at Trip planned / Viewings done without a done developer registration
  reservationFieldsMissing: number[]; // deals from Reservation without reservation date, price, developer or source type
}

export interface Point {
  n: number;
  key: string;
  label: string;
  norm: string;
  value: string;
  ok: boolean;
  /** Pipedrive references to fix (deal / lead / activity ids, never client data). */
  refs?: (string | number)[];
}

const pct = (x: number) => `${Math.round(x * 100)}%`;

export function scorePoints(f: Facts): Point[] {
  const missRate = f.exclusiveOffers ? f.missedOffers / f.exclusiveOffers : 0;
  const qRate = f.quarterLeads ? f.quarterQualified / f.quarterLeads : 1;
  return [
    { n: 1, key: "missed_offers", label: "Lead offers not taken", norm: "max. 20%", value: f.exclusiveOffers ? `${pct(missRate)} (${f.missedOffers}/${f.exclusiveOffers})` : "no offers", ok: missRate <= 0.2 },
    { n: 2, key: "reclaimed", label: "Leads taken back for no call in 5 min", norm: "0", value: String(f.reclaimed), ok: f.reclaimed === 0 },
    { n: 3, key: "qualified", label: "Leads to Qualified, quarter to date", norm: "min. 15%", value: f.quarterLeads ? `${pct(qRate)} (${f.quarterQualified}/${f.quarterLeads})` : "no leads yet", ok: qRate >= 0.15 },
    { n: 4, key: "next_step", label: "Every open lead and deal has a next activity with a date", norm: "100%", value: f.openWithoutNext.length ? `${f.openWithoutNext.length} without` : "all", ok: f.openWithoutNext.length === 0, refs: f.openWithoutNext },
    { n: 5, key: "notes", label: "Note the same day after a call or meeting", norm: "100%", value: f.callsWithoutNote.length ? `${f.callsWithoutNote.length} without` : "all", ok: f.callsWithoutNote.length === 0, refs: f.callsWithoutNote },
    { n: 6, key: "overdue", label: "Overdue tasks older than 2 days", norm: "0", value: String(f.overdueTasks.length), ok: f.overdueTasks.length === 0, refs: f.overdueTasks },
    { n: 7, key: "stale_deals", label: "Red deals or deals without a step for more than 7 days", norm: "0", value: String(f.staleDeals.length), ok: f.staleDeals.length === 0, refs: f.staleDeals },
    { n: 8, key: "profile", label: "Client profile from Qualified (budget, purpose, date)", norm: "100%", value: f.profileMissing.length ? `${f.profileMissing.length} incomplete` : "all", ok: f.profileMissing.length === 0, refs: f.profileMissing },
    { n: 9, key: "registration", label: "Developer registration confirmed before the trip", norm: "100%", value: f.registrationMissing.length ? `${f.registrationMissing.length} missing` : "all", ok: f.registrationMissing.length === 0, refs: f.registrationMissing },
    { n: 10, key: "reservation_fields", label: "Transaction fields complete from Reservation", norm: "100%", value: f.reservationFieldsMissing.length ? `${f.reservationFieldsMissing.length} incomplete` : "all", ok: f.reservationFieldsMissing.length === 0, refs: f.reservationFieldsMissing },
  ];
}

export type Color = "green" | "yellow" | "red";

/** Point 11 (Paulina, 3 random lost / archived cases): true = 3 of 3 with a real reason, null = not checked. */
export function score(points: Point[], manualOk: boolean | null): { score: number; met: number; of: number; color: Color } {
  const met = points.filter((p) => p.ok).length + (manualOk === true ? 1 : 0);
  const of = points.length + (manualOk === null ? 0 : 1);
  const s = of ? met / of : 1;
  return { score: s, met, of, color: s >= 0.9 ? "green" : s >= 0.75 ? "yellow" : "red" };
}

export interface SanctionPlan {
  kind: "talk" | "pool_cut" | "no_leads" | "review";
  fromDate: string;
  toDate: string;
  note: string;
}

/**
 * Sanctions after a final rating (no money penalties), from the run of non-green ratings in a row
 * ending with this one (`streak`, 1 = only this one):
 *  1st yellow → talk with Paulina and a plan; 2nd in a row, or red → pool −20% next month;
 *  3rd in a row → a week without new leads + talk with Patryk; after that → level drop or cooperation decision.
 */
export function sanctionFor(color: Color, streak: number, finalizedOn: string): SanctionPlan | null {
  if (color === "green") return null;
  if (streak >= 4) return { kind: "review", fromDate: finalizedOn, toDate: finalizedOn, note: "4th rating in a row not green: level drop or decision about the cooperation (Patryk)" };
  if (streak === 3) return { kind: "no_leads", fromDate: nextDate(finalizedOn), toDate: nextDate(finalizedOn, 7), note: "3rd rating in a row not green: a week without new leads and a talk with Patryk" };
  if (color === "red" || streak === 2) {
    const [y, m] = finalizedOn.split("-").map(Number) as [number, number];
    const ny = m === 12 ? y + 1 : y;
    const nm = m === 12 ? 1 : m + 1;
    const from = `${ny}-${String(nm).padStart(2, "0")}-01`;
    const to = nextDate(`${nm === 12 ? ny + 1 : ny}-${String(nm === 12 ? 1 : nm + 1).padStart(2, "0")}-01`, -1);
    return { kind: "pool_cut", fromDate: from, toDate: to, note: color === "red" ? "Red rating: pool −20% next month" : "2nd rating in a row not green: pool −20% next month" };
  }
  return { kind: "talk", fromDate: finalizedOn, toDate: finalizedOn, note: "1st yellow rating: talk with Paulina and an improvement plan until the next review" };
}
