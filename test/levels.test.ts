import { describe, expect, it } from "vitest";
import { monthlyPool, PL_DESK, reviewQuarter, type QuarterResult } from "../src/levels";

const good: Omit<QuarterResult, "level" | "reservations" | "companyReservations"> = {
  poolLeads: 200,
  qualified: 34, // 17%
  fastFirstAttemptRate: 1,
  dealsWithoutNextStep: 0,
  warnedLastQuarter: false,
  daysSinceLastReservation: 10,
};
const review = (r: Partial<QuarterResult> & Pick<QuarterResult, "level">, calibration = false) =>
  reviewQuarter(PL_DESK, { ...good, reservations: 0, companyReservations: 0, ...r }, { calibration });

describe("quarterly review, PL desk", () => {
  it("L3 with 3 of 6 reservations drops to L2", () => {
    expect(review({ level: "L3", reservations: 3, companyReservations: 3 }).to).toBe("L2");
  });

  it("in the Q1 2027 calibration quarter nobody drops", () => {
    expect(review({ level: "L3", reservations: 0 }, true).to).toBe("L3");
  });

  it("promotions also apply in calibration; L1 with 6 reservations jumps to L3", () => {
    expect(review({ level: "L1", reservations: 6, companyReservations: 3 }, true).to).toBe("L3");
  });

  it("at L2 referrals alone do not keep the level: at least 2 of 3 must be company leads", () => {
    expect(review({ level: "L2", reservations: 3, companyReservations: 1 }).to).toBe("L1");
    expect(review({ level: "L2", reservations: 3, companyReservations: 2 }).to).toBe("L2");
  });

  it("Qualified below 15% (spam included) blocks promotion and gives a warning, not a drop", () => {
    const r = review({ level: "L1", reservations: 3, companyReservations: 2, qualified: 20 }); // 10%
    expect(r.to).toBe("L1");
    expect(r.warning).toBe(true);
  });

  it("second quarter in a row with a warning drops one level even if the target is met", () => {
    expect(review({ level: "L2", reservations: 3, companyReservations: 3, fastFirstAttemptRate: 0.5, warnedLastQuarter: true }).to).toBe("L1");
  });

  it("L1 with no reservation for 90 days is flagged for the end-of-cooperation review", () => {
    const r = review({ level: "L1", reservations: 0, daysSinceLastReservation: 90 }, true);
    expect(r.endOfCooperationReview).toBe(true);
    expect(r.to).toBe("L1");
  });

  it("monthly pool scales with scheduled hours", () => {
    expect(monthlyPool(PL_DESK.levels.L1, 40)).toBe(50);
    expect(monthlyPool(PL_DESK.levels.L1, 20)).toBe(40);
    expect(monthlyPool(PL_DESK.levels.L2, 30)).toBe(73);
    expect(monthlyPool(PL_DESK.levels.L1, 0)).toBe(0);
    expect(monthlyPool(PL_DESK.levels.L3, 100)).toBe(110); // never above the level cap
  });
});
