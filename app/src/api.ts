export interface Offer { id: string; lead_id: string; phase: "exclusive" | "broadcast"; expires_at: number; source: string | null; language: string }
export interface Slot { weekday: number; start_min: number; end_min: number }
export interface Absence { id: number; from_date: string; to_date: string; reason: string | null }
export interface Me {
  agent: { id: string; name: string; role: "agent" | "admin" | "coordinator"; languages: string[]; status: "available" | "offline"; pauseUntil: number | null };
  pool: { used: number; limit: number };
  schedule: Slot[];
  absences: Absence[];
}
export interface Totals { reservations: number; companyReservations: number; volume: number; volumeMissing: number; estCommission: number; exactCount: number }
export interface Results {
  today: string;
  year: Totals & { label: string };
  quarter: Totals & { label: string };
  level: { level: "L1" | "L2" | "L3"; validFrom: string; minReservations: number; companyNeeded: number; leadsPerMonth: string; minQualifiedRate: number; noReservation: { days: number; limit: number } | null } | null;
  showCommission: boolean;
}
export interface Team {
  quarterLabel: string;
  ranking: { name: string; me: boolean; reservationsQuarter: number; volumeQuarter: number; reservationsYear: number }[];
  contest: null | {
    name: string; ends: string; rules: string | null;
    team: { reservations: number; volume: number; minReservations: number | null; minVolume: number | null };
    standings: { name: string; me: boolean; reservations: number; volume: number }[];
  };
}
export interface AdminAgent {
  id: string; name: string; languages: string[]; status: string; pauseUntil: number | null; availableNow: boolean; sticky: boolean; oncall: boolean;
  level: { level: string; validFrom: string } | null; pool: { used: number; limit: number };
  month: { offers: number; accepted: number; declined: number; expired: number; medianAcceptSec: number | null; callsStarted: number; callsWithin5min: number; reclaimed: number; lateCalls: number };
}
export interface Overview {
  now: number; today: string; agents: AdminAgent[];
  leads: { id: string; receivedAt: number; source: string | null; language: string; state: string; owner: string | null; assignedAt: number | null; callAfterSec: number | null; outcome: string | null; reclaimed: string[] }[];
  exceptions: { at: number; type: string; leadId: string; agent: string | null; detail: Record<string, unknown> }[];
  coverage: { language: string; days: { date: string; weekday: number; hours: number[] }[] }[];
}
type Partial3 = { reservations: number; companyReservations?: number; volume?: number; estCommission?: number };
export interface AdminResults {
  quarterLabel: string; year: string; amounts: boolean;
  rows: { name: string; quarter: Partial3; year: Partial3 }[];
  total: { quarter: Partial3; year: Partial3 };
}
export interface MyLead { id: string; source: string | null; language: string; assigned_at: number }

async function call<T>(path: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const r = await fetch(path, { ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) }, credentials: "include" });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as T };
}

export const api = {
  me: () => call<Me>("/api/me"),
  offers: () => call<{ offers: Offer[] }>("/api/me/offers"),
  leads: () => call<{ leads: MyLead[] }>("/api/me/leads"),
  accept: (leadId: string) => call<{ result: string }>(`/api/offers/${leadId}/accept`, { method: "POST", body: JSON.stringify({ channel: "app" }) }),
  decline: (leadId: string) => call<{ result: string }>(`/api/offers/${leadId}/decline`, { method: "POST", body: "{}" }),
  status: (body: { status?: "available" | "offline"; pauseMinutes?: number }) => call("/api/me/status", { method: "POST", body: JSON.stringify(body) }),
  saveSchedule: (slots: { weekday: number; startMin: number; endMin: number }[]) => call("/api/me/schedule", { method: "PUT", body: JSON.stringify({ slots }) }),
  addAbsence: (fromDate: string, toDate: string, reason: string) => call("/api/me/absences", { method: "POST", body: JSON.stringify({ fromDate, toDate, reason }) }),
  removeAbsence: (id: number) => call(`/api/me/absences/${id}`, { method: "DELETE" }),
  results: () => call<Results>("/api/me/results"),
  team: () => call<Team>("/api/team"),
  pushKey: () => call<{ publicKey: string }>("/api/push/key"),
  pushSubscribe: (sub: PushSubscriptionJSON) => call("/api/push/subscribe", { method: "POST", body: JSON.stringify(sub) }),
  pushTest: () => call<{ delivered: number }>("/api/push/test", { method: "POST", body: "{}" }),
  pushStatus: () => call<{ devices: number }>("/api/push/status"),
  startCall: (leadId: string) => call<{ result: string }>(`/api/leads/${leadId}/call`, { method: "POST", body: "{}" }),
  outcome: (leadId: string, outcome: "answered" | "no_answer" | "wrong_number") =>
    call<{ ok: boolean }>(`/api/leads/${leadId}/outcome`, { method: "POST", body: JSON.stringify({ outcome }) }),
  overview: () => call<Overview>("/api/admin/overview"),
  adminResults: () => call<AdminResults>("/api/admin/results"),
  setPool: (agentId: string, month: string, limit: number | null) => call("/api/admin/pools", { method: "PUT", body: JSON.stringify({ agentId, month, limit }) }),
  contact: (leadId: string) => call<{ name: string | null; phone: string | null }>(`/api/leads/${leadId}/contact`),
};

export const pipedriveLeadUrl = (id: string) => `https://mormulcapitalestates.pipedrive.com/leads/inbox/${id}`;
