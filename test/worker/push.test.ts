import { env, fetchMock, SELF } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

const DYMITR = "dymitr@mormulcapital.com";
const get = (path: string) => SELF.fetch(`https://agent.test${path}`, { headers: { "cf-access-authenticated-user-email": DYMITR } });
const post = (path: string, body: unknown) =>
  SELF.fetch(`https://agent.test${path}`, { method: "POST", headers: { "content-type": "application/json", "cf-access-authenticated-user-email": DYMITR }, body: JSON.stringify(body) });

// Self-contained seed (the router tests may run before or after this file).
beforeAll(async () => {
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO agents (id, name, email, languages, status, pilot) VALUES ('33817340', 'Dymitr', ?1, '["pl"]', 'available', 1)`).bind(DYMITR),
    env.DB.prepare(`INSERT OR IGNORE INTO pools (agent_id, month, base_limit, computed_limit) VALUES ('33817340', '2027-01', 1000, 1000)`),
    ...[1, 2, 3, 4, 5].map((d) => env.DB.prepare(`INSERT INTO schedules (agent_id, weekday, start_min, end_min, valid_from) SELECT '33817340', ?1, 600, 1140, '2027-01-01' WHERE NOT EXISTS (SELECT 1 FROM schedules WHERE agent_id = '33817340' AND weekday = ?1)`).bind(d)),
  ]);
});

let pushes: string[] = [];
beforeEach(() => {
  pushes = [];
  fetchMock.activate();
  fetchMock.disableNetConnect();
  for (const origin of ["https://push.test", "https://pipedrive.test", "https://hooks.test"])
    fetchMock.get(origin).intercept({ path: () => true, method: () => true }).reply(201, (o) => { if (origin === "https://push.test") pushes.push(String(o.path)); return ""; }).persist();
});
afterEach(() => fetchMock.deactivate());

// A real browser key pair for the subscription (p256dh = uncompressed P-256 point, auth = 16 bytes).
async function fakeSubscription() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const raw = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return { endpoint: "https://push.test/device-1", keys: { p256dh: b64(raw), auth: b64(crypto.getRandomValues(new Uint8Array(16))) } };
}

describe("web push", () => {
  it("the VAPID key is generated once and stays the same", async () => {
    const a = (await (await get("/api/push/key")).json()) as { publicKey: string };
    const b = (await (await get("/api/push/key")).json()) as { publicKey: string };
    expect(a.publicKey).toMatch(/^[A-Za-z0-9_-]{80,}$/);
    expect(b.publicKey).toBe(a.publicKey);
  });

  it("a subscribed phone gets the test push and the push for a new offer", async () => {
    expect((await post("/api/push/subscribe", await fakeSubscription())).status).toBe(200);
    expect(await (await get("/api/push/status")).json()).toEqual({ devices: 1 });
    expect(await (await post("/api/push/test", {})).json()).toEqual({ delivered: 1 });

    await env.DB.prepare(`UPDATE agents SET pilot = 0 WHERE email != ?1`).bind(DYMITR).run();
    const at = Date.parse("2027-01-05T11:00:00+01:00");
    const lead = crypto.randomUUID();
    const r = await SELF.fetch("https://agent.test/webhooks/lead", {
      method: "POST",
      headers: { "content-type": "application/json", "x-router-secret": "test-secret" },
      body: JSON.stringify({ leadId: lead, source: "Poradnik", language: "pl", at }),
    });
    expect(await r.json()).toEqual({ result: "offered" });
    expect(pushes.length).toBe(2); // test + offer
    await env.DB.prepare(`UPDATE agents SET pilot = 1`).run();
  });
});
