import { describe, expect, it } from "vitest";
import { candidates, madridTime, nextSlotStart, type AgentSnapshot } from "../src/eligibility";

const agent = (over: Partial<AgentSnapshot>): AgentSnapshot => ({
  id: "a",
  languages: ["pl"],
  status: "available",
  pauseUntil: null,
  pilot: true,
  overdueLimit: null,
  overdueCount: 0,
  schedule: [],
  absences: [],
  poolUsed: 0,
  poolLimit: 50,
  ...over,
});
const weekdays10to19 = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startMin: 600, endMin: 1140, validFrom: "2027-01-01", validTo: null }));
const renataWeekend = [
  { weekday: 5, startMin: 1200, endMin: 1440, validFrom: "2027-01-01", validTo: null },
  { weekday: 6, startMin: 0, endMin: 1440, validFrom: "2027-01-01", validTo: null },
  { weekday: 7, startMin: 0, endMin: 840, validFrom: "2027-01-01", validTo: null },
];

describe("schedules", () => {
  it("Renata's own weekend availability makes her eligible on Saturday, the others not", () => {
    const sat = Date.parse("2027-01-09T11:00:00+01:00");
    const team = [agent({ id: "mariusz", schedule: weekdays10to19 }), agent({ id: "renata", schedule: renataWeekend })];
    expect(candidates(team, "pl", sat)).toEqual(["renata"]);
  });

  it("an absence day removes the agent", () => {
    const mon = Date.parse("2027-01-11T12:00:00+01:00");
    const a = agent({ schedule: weekdays10to19, absences: [{ fromDate: "2027-01-11", toDate: "2027-01-15" }] });
    expect(candidates([a], "pl", mon)).toEqual([]);
  });

  it("language: a Russian-speaking lead goes only to agents with 'ru'", () => {
    const mon = Date.parse("2027-01-11T12:00:00+01:00");
    const team = [agent({ id: "dymitr", languages: ["pl", "ru", "uk"], schedule: weekdays10to19 }), agent({ id: "mariusz", schedule: weekdays10to19 })];
    expect(candidates(team, "ru", mon)).toEqual(["dymitr"]);
  });

  it("next slot after Saturday night is Monday 10:00 Madrid", () => {
    const satNight = Date.parse("2027-01-09T23:30:00+01:00");
    expect(nextSlotStart([agent({ schedule: weekdays10to19 })], "pl", satNight)).toBe(Date.parse("2027-01-11T10:00:00+01:00"));
  });

  it("Madrid summer time is handled (UTC+2)", () => {
    expect(madridTime("2027-07-05", 600)).toBe(Date.parse("2027-07-05T10:00:00+02:00"));
    expect(madridTime("2027-01-04", 600)).toBe(Date.parse("2027-01-04T10:00:00+01:00"));
  });
});

describe("service window 9:00-20:00", () => {
  const allDay = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, startMin: 0, endMin: 1440, validFrom: "2027-01-01", validTo: null }));

  it("an agent available all night gets no offer at 22:00 or 8:59", () => {
    const a = agent({ schedule: allDay });
    expect(candidates([a], "pl", Date.parse("2027-01-12T22:00:00+01:00"))).toEqual([]);
    expect(candidates([a], "pl", Date.parse("2027-01-13T08:59:00+01:00"))).toEqual([]);
    expect(candidates([a], "pl", Date.parse("2027-01-13T09:00:00+01:00"))).toEqual(["a"]);
  });

  it("a lead at 23:10 waits for 9:00 the next morning", () => {
    expect(nextSlotStart([agent({ schedule: allDay })], "pl", Date.parse("2027-01-12T23:10:00+01:00"))).toBe(Date.parse("2027-01-13T09:00:00+01:00"));
  });
});
