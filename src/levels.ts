/**
 * Desk model: levels, monthly pools and the quarterly review (rules from 29.12.2026, go-live 4.01.2027).
 * Pure functions; one DeskConfig per desk (PL now; NL uses the L1 target with all NL leads).
 */

export type Level = "L1" | "L2" | "L3";
export const LEVEL_ORDER: Level[] = ["L1", "L2", "L3"];

export interface LevelRule {
  leadsMin: number; // company leads per month (spam included)
  leadsMax: number; // pool cap per month
  minReservationsPerQuarter: number;
  /** How many of those reservations must come from company leads (form leads or the company database). */
  minCompanyReservations: number;
}

export interface DeskConfig {
  desk: string;
  levels: Record<Level, LevelRule>;
  /** Weekly hours (9:00–20:00) below this = no pool. */
  minWeeklyHours: number;
  /** Weekly hours at or above this = the level maximum. */
  fullWeeklyHours: number;
  noReservationDaysLimit: number; // L1: no reservation in this many days -> Patryk decides
  noReservationCountFrom: string; // the 90-day count starts no earlier than this date
  /** Pool cut after a second yellow rating in a row or a red one. */
  poolCutShare: number;
}

export const GO_LIVE = "2027-01-04";

export const PL_DESK: DeskConfig = {
  desk: "PL",
  levels: {
    L1: { leadsMin: 30, leadsMax: 50, minReservationsPerQuarter: 1, minCompanyReservations: 1 },
    L2: { leadsMin: 50, leadsMax: 80, minReservationsPerQuarter: 3, minCompanyReservations: 2 },
    L3: { leadsMin: 80, leadsMax: 110, minReservationsPerQuarter: 6, minCompanyReservations: 3 },
  },
  minWeeklyHours: 20,
  fullWeeklyHours: 40,
  noReservationDaysLimit: 90,
  noReservationCountFrom: GO_LIVE,
  poolCutShare: 0.2,
};

/**
 * Monthly pool inside the level range: the minimum plus a share of (max − min) for the weekly hours an agent
 * makes available; 40 h or more = the level maximum (L1 30–50: 20 h → 40, 40 h → 50). Under 20 h = no pool.
 */
export function monthlyPool(rule: LevelRule, weeklyHours: number, cfg: Pick<DeskConfig, "minWeeklyHours" | "fullWeeklyHours"> = PL_DESK): number {
  if (weeklyHours < cfg.minWeeklyHours || weeklyHours <= 0) return 0;
  const h = Math.min(weeklyHours, cfg.fullWeeklyHours);
  return Math.round(rule.leadsMin + ((rule.leadsMax - rule.leadsMin) * h) / cfg.fullWeeklyHours);
}

/** Weekly hours inside the service window (9:00–20:00) from schedule rows valid on `date`. */
export function weeklyServiceHours(rows: { startMin: number; endMin: number; validFrom: string; validTo: string | null }[], date: string): number {
  let min = 0;
  for (const r of rows) {
    if (r.validFrom > date || (r.validTo !== null && r.validTo < date)) continue;
    min += Math.max(0, Math.min(r.endMin, 1200) - Math.max(r.startMin, 540));
  }
  return min / 60;
}

export interface QuarterResult {
  level: Level;
  reservations: number; // all sources, net of withdrawals
  companyReservations: number; // from company leads (forms) or the company database
  /** Every bi-weekly rating finalised in the quarter was green (and there was at least one). */
  allGreen: boolean;
  /** The agent dropped a level at the previous quarterly review. */
  demotedLastReview: boolean;
  daysSinceLastReservation: number;
}

export type Outcome = "promote" | "stay" | "demote" | "end";

export interface Review {
  from: Level;
  to: Level;
  outcome: Outcome;
  targetMet: boolean;
  reasons: string[];
  /** L1 without a reservation for 90 days: Patryk decides about the cooperation. */
  endOfCooperationReview: boolean;
}

export function meetsTarget(rule: LevelRule, r: Pick<QuarterResult, "reservations" | "companyReservations">): boolean {
  return r.reservations >= rule.minReservationsPerQuarter && r.companyReservations >= rule.minCompanyReservations;
}

/**
 * End-of-quarter review (29.12.2026):
 *  - promotion (also the way back after a drop): the full target of the next level + green ratings all quarter;
 *  - target missed: one level down; missed on L1, or missed again right after a drop: end of cooperation;
 *  - L1 with no reservation for 90 days (counted from 4.01.2027): flagged for Patryk's decision.
 * No calibration quarter: Q1 2027 counts in full.
 */
export function reviewQuarter(cfg: DeskConfig, r: QuarterResult): Review {
  const idx = LEVEL_ORDER.indexOf(r.level);
  const reasons: string[] = [];
  const targetMet = meetsTarget(cfg.levels[r.level], r);
  let to = r.level;
  let outcome: Outcome = "stay";
  if (targetMet) {
    const next = LEVEL_ORDER[idx + 1];
    if (next && meetsTarget(cfg.levels[next], r)) {
      if (r.allGreen) {
        to = next;
        outcome = "promote";
      } else reasons.push(`${next} target met, but not every rating this quarter was green`);
    }
  } else {
    const rule = cfg.levels[r.level];
    reasons.push(`${r.reservations}/${rule.minReservationsPerQuarter} reservations, ${r.companyReservations}/${rule.minCompanyReservations} from company leads`);
    if (idx === 0 || r.demotedLastReview) {
      outcome = "end";
      reasons.push(idx === 0 ? "target missed on L1" : "target missed again after a drop");
    } else {
      to = LEVEL_ORDER[idx - 1]!;
      outcome = "demote";
    }
  }
  return {
    from: r.level,
    to,
    outcome,
    targetMet,
    reasons,
    endOfCooperationReview: r.level === "L1" && r.daysSinceLastReservation >= cfg.noReservationDaysLimit,
  };
}

/**
 * Languages served by a single agent: no rotation, every lead stays with that agent, no pool.
 * NL → Karol van der Linden (10.12.2026); UA/RU → Dymitr (20.12.2026).
 */
export const STICKY_BY_LANGUAGE: Record<string, string> = { nl: "34256295", ru: "33817340", uk: "33817340" };

/** Leads with a budget above this (form) go to Patryk first (29.12.2026). */
export const VIP_BUDGET_EUR = 1_000_000;
