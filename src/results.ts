/**
 * Agent results from Pipedrive (purchase pipeline 2): reservations, volume and estimated
 * commission per year / quarter. A reservation = deal with a Reservation date in the period
 * that is open or won now (lost deals, incl. "withdrew after reservation", drop out).
 * Cached in D1 for 15 minutes.
 */
import type { Env } from "./env";

const F = {
  reservationDate: "a445f642a1cf410f59ff4f77fa1c452d81c0f129",
  purchasePrice: "c2aa22a0bffac462585a9edccb17f4cbe9c24e4b",
  leadSourceType: "309b88f98172851f468760ceb8a3d545237f4395",
  netCommission: "084a92709299f20a0e14cf59995811f0a9bf8793",
};
const EXCLUDED_DEALS = new Set([25]); // deal 25 never counts to MCE results
/** Agent's share of MCE commission by Lead source type (146 company, 147 own, 148 referral partner, 149 joint, 321 company database). */
const SHARE: Record<number, number> = { 146: 0.4, 147: 0.6, 148: 0.4, 149: 0.2, 321: 0.4 };
const CACHE_MS = 15 * 60_000;

export interface Reservation {
  dealId: number;
  date: string; // YYYY-MM-DD
  volume: number | null; // purchase price, EUR
  company: boolean; // company lead (counts to the company-lead share of L2/L3 targets)
  estCommission: number | null; // agent's share, EUR: exact when entered on the deal, else estimate
  exact?: boolean; // true when the amount comes from the deal's agent-commission field
}

const money = (v: unknown): number | null => {
  if (typeof v === "number") return v;
  if (v && typeof v === "object" && typeof (v as { value?: unknown }).value === "number") return (v as { value: number }).value;
  return null;
};

export async function fetchReservations(env: Env, ownerId: string): Promise<Reservation[]> {
  if (!env.PIPEDRIVE_TOKEN) return [];
  const base = env.PIPEDRIVE_API_BASE.replace(/\/v1$/, "/v2");
  const out: Reservation[] = [];
  let cursor: string | undefined;
  do {
    const url = `${base}/deals?owner_id=${ownerId}&pipeline_id=2&status=open,won&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const r = await fetch(url, { headers: { "x-api-token": env.PIPEDRIVE_TOKEN } });
    if (!r.ok) throw new Error(`pipedrive ${r.status}`);
    const body = (await r.json()) as { data?: { id: number; value?: number; custom_fields?: Record<string, unknown> }[]; additional_data?: { next_cursor?: string | null } };
    for (const d of body.data ?? []) {
      const cf = d.custom_fields ?? {};
      const date = cf[F.reservationDate];
      if (typeof date !== "string" || EXCLUDED_DEALS.has(d.id)) continue;
      const src = typeof cf[F.leadSourceType] === "number" ? (cf[F.leadSourceType] as number) : 146;
      const base = money(cf[F.netCommission]) ?? (typeof d.value === "number" ? d.value : null);
      // Exact agent commission, entered on the deal after the reservation (field key in AGENT_COMMISSION_FIELD).
      const exactValue = env.AGENT_COMMISSION_FIELD ? money(cf[env.AGENT_COMMISSION_FIELD]) : null;
      out.push({
        dealId: d.id,
        date: date.slice(0, 10),
        volume: money(cf[F.purchasePrice]),
        company: src === 146 || src === 321, // company lead (forms) or company database (29.12.2026)
        estCommission: exactValue ?? (base === null ? null : Math.round(base * (SHARE[src] ?? 0.4))),
        exact: exactValue !== null,
      });
    }
    cursor = body.additional_data?.next_cursor ?? undefined;
  } while (cursor);
  return out;
}

export async function cachedReservations(env: Env, ownerId: string, now = Date.now()): Promise<Reservation[]> {
  const key = `res:${ownerId}`;
  const row = await env.DB.prepare(`SELECT value, updated_at FROM stats_cache WHERE key = ?1`).bind(key).first<{ value: string; updated_at: number }>();
  if (row && now - row.updated_at < CACHE_MS) return JSON.parse(row.value) as Reservation[];
  try {
    const fresh = await fetchReservations(env, ownerId);
    await env.DB.prepare(`INSERT INTO stats_cache (key, value, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET value = ?2, updated_at = ?3`)
      .bind(key, JSON.stringify(fresh), now)
      .run();
    return fresh;
  } catch {
    return row ? (JSON.parse(row.value) as Reservation[]) : [];
  }
}

/**
 * Days without a reservation for the L1 90-day rule. Counted from the later of the last
 * reservation and the desk's count start (4.01.2027 for all current PL agents).
 */
export function daysWithoutReservation(list: Reservation[], today: string, countFrom: string): number {
  const last = list.reduce((m, r) => (r.date > m ? r.date : m), "");
  const from = last > countFrom ? last : countFrom;
  if (today < from) return 0;
  return Math.round((Date.parse(today) - Date.parse(from)) / 86_400_000);
}

export interface Totals {
  reservations: number;
  companyReservations: number;
  volume: number;
  volumeMissing: number; // reservations without a purchase price
  estCommission: number;
  exactCount: number; // reservations whose commission is exact, not estimated
}

export function totals(list: Reservation[], from: string, to: string): Totals {
  const inRange = list.filter((r) => r.date >= from && r.date <= to);
  return {
    reservations: inRange.length,
    companyReservations: inRange.filter((r) => r.company).length,
    volume: inRange.reduce((s, r) => s + (r.volume ?? 0), 0),
    volumeMissing: inRange.filter((r) => r.volume === null).length,
    estCommission: inRange.reduce((s, r) => s + (r.estCommission ?? 0), 0),
    exactCount: inRange.filter((r) => r.exact).length,
  };
}

/** Year and quarter boundaries for a Madrid date. */
export function periods(today: string): { year: [string, string]; quarter: [string, string]; quarterLabel: string } {
  const y = today.slice(0, 4);
  const m = Number(today.slice(5, 7));
  const q = Math.floor((m - 1) / 3);
  const qs = `${y}-${String(q * 3 + 1).padStart(2, "0")}-01`;
  const qeMonth = q * 3 + 3;
  const qe = `${y}-${String(qeMonth).padStart(2, "0")}-${[31, 30, 30, 31][q]}`;
  return { year: [`${y}-01-01`, `${y}-12-31`], quarter: [qs, qe], quarterLabel: `Q${q + 1} ${y}` };
}
