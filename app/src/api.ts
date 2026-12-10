export interface Offer { id: string; lead_id: string; phase: "exclusive" | "broadcast"; expires_at: number; source: string | null; language: string }
export interface Slot { weekday: number; start_min: number; end_min: number }
export interface Absence { id: number; from_date: string; to_date: string; reason: string | null }
export interface Me {
  agent: { id: string; name: string; languages: string[]; status: "available" | "offline"; pauseUntil: number | null };
  pool: { used: number; limit: number };
  schedule: Slot[];
  absences: Absence[];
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
  pushKey: () => call<{ publicKey: string }>("/api/push/key"),
  pushSubscribe: (sub: PushSubscriptionJSON) => call("/api/push/subscribe", { method: "POST", body: JSON.stringify(sub) }),
  pushTest: () => call<{ delivered: number }>("/api/push/test", { method: "POST", body: "{}" }),
  pushStatus: () => call<{ devices: number }>("/api/push/status"),
  contact: (leadId: string) => call<{ name: string | null; phone: string | null }>(`/api/leads/${leadId}/contact`),
};

export const pipedriveLeadUrl = (id: string) => `https://mormulcapitalestates.pipedrive.com/leads/inbox/${id}`;
