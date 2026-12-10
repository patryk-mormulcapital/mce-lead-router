import { describe, expect, it } from "vitest";
import { daysWithoutReservation, periods, totals, type Reservation } from "../src/results";

describe("periods", () => {
  it("quarters and year in Madrid dates", () => {
    expect(periods("2027-02-14")).toEqual({ year: ["2027-01-01", "2027-12-31"], quarter: ["2027-01-01", "2027-03-31"], quarterLabel: "Q1 2027" });
    expect(periods("2026-12-10").quarter).toEqual(["2026-10-01", "2026-12-31"]);
    expect(periods("2027-05-01").quarter).toEqual(["2027-04-01", "2027-06-30"]);
  });
});

describe("totals", () => {
  const list: Reservation[] = [
    { dealId: 1, date: "2026-10-05", volume: 500_000, company: true, estCommission: 10_000 },
    { dealId: 2, date: "2026-11-16", volume: null, company: false, estCommission: 6_000 },
    { dealId: 3, date: "2026-07-20", volume: 900_000, company: true, estCommission: 18_000 },
  ];
  it("counts only the period, separates company reservations and flags missing prices", () => {
    expect(totals(list, "2026-10-01", "2026-12-31")).toEqual({ reservations: 2, companyReservations: 1, volume: 500_000, volumeMissing: 1, estCommission: 16_000, exactCount: 0 });
    expect(totals(list, "2026-01-01", "2026-12-31").reservations).toBe(3);
  });
});

describe("daysWithoutReservation", () => {
  const list: Reservation[] = [{ dealId: 1, date: "2027-02-01", volume: 1, company: true, estCommission: 1 }];
  it("counts from 4.01.2027 when there is no later reservation", () => {
    expect(daysWithoutReservation([], "2027-04-04", "2027-01-04")).toBe(90);
    expect(daysWithoutReservation([{ ...list[0]!, date: "2026-11-16" }], "2027-01-14", "2027-01-04")).toBe(10);
  });
  it("restarts from the last reservation and is 0 before the start", () => {
    expect(daysWithoutReservation(list, "2027-03-03", "2027-01-04")).toBe(30);
    expect(daysWithoutReservation([], "2026-12-20", "2027-01-04")).toBe(0);
  });
});

describe("totals exactCount", () => {
  it("counts reservations with an exact commission", () => {
    const l: Reservation[] = [
      { dealId: 1, date: "2027-01-10", volume: 1, company: true, estCommission: 5, exact: true },
      { dealId: 2, date: "2027-01-11", volume: 1, company: true, estCommission: 5 },
    ];
    expect(totals(l, "2027-01-01", "2027-03-31").exactCount).toBe(1);
  });
});
