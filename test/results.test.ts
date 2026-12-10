import { describe, expect, it } from "vitest";
import { periods, totals, type Reservation } from "../src/results";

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
    expect(totals(list, "2026-10-01", "2026-12-31")).toEqual({ reservations: 2, companyReservations: 1, volume: 500_000, volumeMissing: 1, estCommission: 16_000 });
    expect(totals(list, "2026-01-01", "2026-12-31").reservations).toBe(3);
  });
});
