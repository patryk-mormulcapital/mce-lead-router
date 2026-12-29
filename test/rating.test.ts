import { describe, expect, it } from "vitest";
import { lastEndedPeriod, periodOf, sanctionFor, score, scorePoints, type Facts } from "../src/rating";
import { rankByPool } from "../src/rotation";
import { queueUntil, scheduledHours, type AgentSnapshot } from "../src/eligibility";

const clean: Facts = {
  exclusiveOffers: 10, missedOffers: 2, reclaimed: 0, quarterLeads: 20, quarterQualified: 3,
  openWithoutNext: [], callsWithoutNote: [], overdueTasks: [], staleDeals: [], profileMissing: [], registrationMissing: [], reservationFieldsMissing: [],
};

describe("rating periods", () => {
  it("14-day periods from Monday 4.01.2027", () => {
    expect(periodOf("2027-01-03")).toBeNull();
    expect(periodOf("2027-01-04")).toEqual({ start: "2027-01-04", end: "2027-01-17" });
    expect(periodOf("2027-01-18")).toEqual({ start: "2027-01-18", end: "2027-01-31" });
    expect(lastEndedPeriod("2027-01-18")).toEqual({ start: "2027-01-04", end: "2027-01-17" });
    expect(lastEndedPeriod("2027-01-10")).toBeNull();
  });
});

describe("points and colours", () => {
  it("all 10 automatic points met at the limits (20% missed, 15% Qualified)", () => {
    const p = scorePoints(clean);
    expect(p).toHaveLength(10);
    expect(p.every((x) => x.ok)).toBe(true);
    expect(score(p, true)).toMatchObject({ met: 11, of: 11, color: "green" });
  });

  it("one point missed of 11 is still green; two is yellow; three is red", () => {
    expect(score(scorePoints({ ...clean, reclaimed: 1 }), true).color).toBe("green"); // 10/11
    expect(score(scorePoints({ ...clean, reclaimed: 1, overdueTasks: [5] }), true).color).toBe("yellow"); // 9/11
    expect(score(scorePoints({ ...clean, reclaimed: 1, overdueTasks: [5] }), false).color).toBe("red"); // 8/11
  });

  it("point 11 not checked: scored on 10 points", () => {
    expect(score(scorePoints({ ...clean, missedOffers: 3 }), null)).toMatchObject({ met: 9, of: 10, color: "green" });
  });
});

describe("sanctions (no money penalties)", () => {
  it("1st yellow talk, 2nd pool cut next month, red pool cut, 3rd week without leads, 4th review", () => {
    expect(sanctionFor("green", 0, "2027-01-20")).toBeNull();
    expect(sanctionFor("yellow", 1, "2027-01-20")?.kind).toBe("talk");
    expect(sanctionFor("yellow", 2, "2027-01-20")).toMatchObject({ kind: "pool_cut", fromDate: "2027-02-01", toDate: "2027-02-28" });
    expect(sanctionFor("red", 1, "2027-12-05")).toMatchObject({ kind: "pool_cut", fromDate: "2028-01-01", toDate: "2028-01-31" });
    expect(sanctionFor("yellow", 3, "2027-02-17")).toMatchObject({ kind: "no_leads", fromDate: "2027-02-18", toDate: "2027-02-24" });
    expect(sanctionFor("red", 4, "2027-03-03")?.kind).toBe("review");
  });
});

describe("pace ranking by worked hours", () => {
  it("a 4-day agent gets as many leads per worked hour as a 5-day agent", () => {
    // Both 50 pool; A has 40 h elapsed of 160, B 20 h of 80 (works half the days so far)
    expect(rankByPool([
      { agentId: "A", used: 12, limit: 50, hoursElapsed: 40, hoursMonth: 160 }, // 12 / 12.5 = 0.96
      { agentId: "B", used: 13, limit: 50, hoursElapsed: 20, hoursMonth: 80 }, // 13 / 12.5 = 1.04
    ])).toEqual(["A", "B"]);
  });
});

const agent = (o: Partial<AgentSnapshot>): AgentSnapshot => ({
  id: "x", languages: ["pl"], status: "available", pauseUntil: null, pilot: true, overdueLimit: null, overdueCount: 0,
  schedule: [], absences: [], poolUsed: 0, poolLimit: 40, ...o,
});

describe("night queue", () => {
  const tueToWed = [3].map((weekday) => ({ weekday, startMin: 600, endMin: 1140, validFrom: "2027-01-01", validTo: null }));
  it("night lead waits for the first agent slot of the next morning", () => {
    expect(queueUntil([agent({ schedule: tueToWed })], "pl", Date.parse("2027-01-12T22:00:00+01:00"))).toBe(Date.parse("2027-01-13T10:00:00+01:00"));
  });
  it("nobody scheduled the next day: 9:00, then on-call", () => {
    expect(queueUntil([agent({ schedule: tueToWed })], "pl", Date.parse("2027-01-13T22:00:00+01:00"))).toBe(Date.parse("2027-01-14T09:00:00+01:00"));
  });
  it("early morning (before 9) waits for the same day", () => {
    expect(queueUntil([agent({ schedule: tueToWed })], "pl", Date.parse("2027-01-13T07:00:00+01:00"))).toBe(Date.parse("2027-01-13T10:00:00+01:00"));
  });
  it("inside the service window there is no waiting", () => {
    expect(queueUntil([agent({ schedule: tueToWed })], "pl", Date.parse("2027-01-13T12:00:00+01:00"))).toBeNull();
  });
  it("scheduled hours count only 9–20 and skip days off", () => {
    const a = { schedule: [{ weekday: 1, startMin: 480, endMin: 1260, validFrom: "2027-01-01", validTo: null }], absences: [{ fromDate: "2027-01-11", toDate: "2027-01-11" }] };
    expect(scheduledHours(a, Date.parse("2027-01-01T00:00:00+01:00"), Date.parse("2027-02-01T00:00:00+01:00"))).toBe(33); // Mondays 4, 18, 25 × 11 h
  });
});
