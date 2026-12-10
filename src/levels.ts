/**
 * Desk model: levels, monthly pools and the quarterly review (decided 10.12.2026).
 * Pure functions; one LevelTable per desk (PL now; NL, UA/RU, CZ later with their own numbers).
 */

export type Level = "L1" | "L2" | "L3";
export const LEVEL_ORDER: Level[] = ["L1", "L2", "L3"];

export interface LevelRule {
  leadsMin: number; // company leads per month (spam included)
  leadsMax: number; // pool cap per month
  minReservationsPerQuarter: number;
  /** Share of the minimum that must come from company leads (referrals / own clients fill the rest). */
  minCompanyShare: number;
}

export interface DeskConfig {
  desk: string;
  levels: Record<Level, LevelRule>;
  minQualifiedRate: number; // Qualified / all pool leads, spam included
  minFastFirstAttemptRate: number; // share of leads called right after taking (night: within 30 min from 9:00); automatic call to the client after accept is planned
  maxDealsWithoutNextStep: number; // open deals with no next step for > 7 days
  noReservationDaysLimit: number; // L1: no reservation in this many days -> end-of-cooperation review
  noReservationCountFrom: string; // the 90-day count starts no earlier than this date
}

export const PL_DESK: DeskConfig = {
  desk: "PL",
  levels: {
    L1: { leadsMin: 30, leadsMax: 50, minReservationsPerQuarter: 1, minCompanyShare: 0 },
    L2: { leadsMin: 50, leadsMax: 80, minReservationsPerQuarter: 3, minCompanyShare: 0.5 },
    L3: { leadsMin: 80, leadsMax: 110, minReservationsPerQuarter: 6, minCompanyShare: 0.5 },
  },
  minQualifiedRate: 0.15,
  minFastFirstAttemptRate: 1,
  maxDealsWithoutNextStep: 0,
  noReservationDaysLimit: 90,
  noReservationCountFrom: "2027-01-04", // same start for all current PL agents
};

/**
 * Monthly pool inside the level range: the minimum plus a share of (max − min) for the weekly hours an agent
 * makes available, 40 h or more = the level maximum (e.g. L1 30–50: 20 h → 40, 40 h → 50). No hours = no pool.
 */
export function monthlyPool(rule: LevelRule, weeklyHours: number, baseHours = 40): number {
  if (weeklyHours <= 0) return 0;
  return Math.round(rule.leadsMin + ((rule.leadsMax - rule.leadsMin) * Math.min(weeklyHours, baseHours)) / baseHours);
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
  companyReservations: number; // from company (router) leads
  poolLeads: number; // all company leads received, spam included
  qualified: number; // of those leads, reached Qualified
  fastFirstAttemptRate: number; // 0..1
  dealsWithoutNextStep: number;
  warnedLastQuarter: boolean;
  daysSinceLastReservation: number; // since start date if none yet
}

export interface Review {
  from: Level;
  to: Level;
  targetMet: boolean;
  conditionsMet: boolean;
  warning: boolean;
  reasons: string[];
  /** L1 without a reservation for too long: Patryk decides about ending the cooperation. */
  endOfCooperationReview: boolean;
}

function meets(rule: LevelRule, r: QuarterResult): boolean {
  const needCompany = Math.ceil(rule.minReservationsPerQuarter * rule.minCompanyShare);
  return r.reservations >= rule.minReservationsPerQuarter && r.companyReservations >= needCompany;
}

export function reviewQuarter(cfg: DeskConfig, r: QuarterResult, opts: { calibration: boolean }): Review {
  const reasons: string[] = [];
  const idx = LEVEL_ORDER.indexOf(r.level);
  const qualifiedRate = r.poolLeads > 0 ? r.qualified / r.poolLeads : 0;

  const conditions: [boolean, string][] = [
    [qualifiedRate >= cfg.minQualifiedRate, `Qualified ${(qualifiedRate * 100).toFixed(1)}% < ${cfg.minQualifiedRate * 100}%`],
    [r.fastFirstAttemptRate >= cfg.minFastFirstAttemptRate, `first call right after taking ${(r.fastFirstAttemptRate * 100).toFixed(0)}% < ${cfg.minFastFirstAttemptRate * 100}%`],
    [r.dealsWithoutNextStep <= cfg.maxDealsWithoutNextStep, `${r.dealsWithoutNextStep} deals without next step > 7 days`],
  ];
  for (const [ok, why] of conditions) if (!ok) reasons.push(why);
  const conditionsMet = reasons.length === 0;
  const targetMet = meets(cfg.levels[r.level], r);
  if (!targetMet) reasons.unshift(`${r.reservations} reservations (${r.companyReservations} from company leads) below ${r.level} minimum`);

  let to = r.level;
  // Promotion: highest level whose minimum is met, with all standing conditions met.
  if (conditionsMet) {
    for (let i = LEVEL_ORDER.length - 1; i > idx; i--) {
      if (meets(cfg.levels[LEVEL_ORDER[i]!], r)) {
        to = LEVEL_ORDER[i]!;
        break;
      }
    }
  }
  const warning = !conditionsMet;
  if (to === r.level && !opts.calibration && idx > 0) {
    if (!targetMet || (warning && r.warnedLastQuarter)) to = LEVEL_ORDER[idx - 1]!;
  }
  return {
    from: r.level,
    to,
    targetMet,
    conditionsMet,
    warning,
    reasons,
    endOfCooperationReview: r.level === "L1" && to === "L1" && r.daysSinceLastReservation >= cfg.noReservationDaysLimit,
  };
}

/**
 * Languages served by a single agent: no rotation, every lead stays with that agent
 * (NL → Karol van der Linden, Patryk 10.12.2026). Pools and levels do not apply.
 */
export const STICKY_BY_LANGUAGE: Record<string, string> = { nl: "34256295" };
