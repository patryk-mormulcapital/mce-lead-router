import { describe, expect, it } from "vitest";
import { monthlyPool, PL_DESK, reviewQuarter, type QuarterResult } from "../src/levels";

const base: QuarterResult = { level: "L1", reservations: 0, companyReservations: 0, allGreen: true, demotedLastReview: false, daysSinceLastReservation: 10 };
const review = (r: Partial<QuarterResult>) => reviewQuarter(PL_DESK, { ...base, ...r });

describe("quarterly review, PL desk (29.12.2026)", () => {
  it("L1 target = 1 reservation from a company lead; a referral alone does not count", () => {
    expect(review({ reservations: 1, companyReservations: 0 }).outcome).toBe("end");
    expect(review({ reservations: 1, companyReservations: 1 }).outcome).toBe("stay");
  });

  it("promotion needs the full target of the next level and green ratings all quarter", () => {
    expect(review({ reservations: 3, companyReservations: 2 }).to).toBe("L2");
    expect(review({ reservations: 3, companyReservations: 2, allGreen: false }).to).toBe("L1");
    expect(review({ reservations: 3, companyReservations: 1 }).to).toBe("L1");
  });

  it("one level per quarter: L1 with 6 reservations goes to L2, not L3", () => {
    expect(review({ reservations: 6, companyReservations: 3 }).to).toBe("L2");
  });

  it("target missed: one level down; missed on L1 or right after a drop: end of cooperation", () => {
    expect(review({ level: "L3", reservations: 3, companyReservations: 3 })).toMatchObject({ to: "L2", outcome: "demote" });
    expect(review({ level: "L2", reservations: 3, companyReservations: 1 })).toMatchObject({ to: "L1", outcome: "demote" });
    expect(review({ level: "L2", reservations: 0, demotedLastReview: true }).outcome).toBe("end");
    expect(review({ level: "L1", reservations: 0 }).outcome).toBe("end");
  });

  it("way back after a drop: the target of the level the agent fell from + all green", () => {
    expect(review({ level: "L2", reservations: 6, companyReservations: 3, demotedLastReview: true }).to).toBe("L3");
  });

  it("L1 with no reservation for 90 days is flagged for Patryk", () => {
    expect(review({ reservations: 1, companyReservations: 1, daysSinceLastReservation: 90 }).endOfCooperationReview).toBe(true);
  });

  it("monthly pool scales with scheduled hours; under 20 h no pool", () => {
    expect(monthlyPool(PL_DESK.levels.L1, 40)).toBe(50);
    expect(monthlyPool(PL_DESK.levels.L1, 20)).toBe(40);
    expect(monthlyPool(PL_DESK.levels.L1, 19.5)).toBe(0);
    expect(monthlyPool(PL_DESK.levels.L2, 30)).toBe(73);
    expect(monthlyPool(PL_DESK.levels.L3, 100)).toBe(110);
  });
});
