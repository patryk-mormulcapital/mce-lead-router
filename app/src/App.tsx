import { useCallback, useEffect, useState } from "react";
import { api, pipedriveLeadUrl, type Me, type MyLead, type Offer } from "./api";

type Tab = "home" | "schedule";
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
// <input type="time"> has no 24:00, so the end of the day is shown as 23:59 and saved as 24:00.
const hhmm = (min: number) => (min >= 1440 ? "23:59" : `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`);
const toMin = (v: string) => {
  const [h, m] = v.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
};

function useNow(ms = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [offers, setOffers] = useState<Offer[]>([]);
  const [leads, setLeads] = useState<MyLead[]>([]);
  const [tab, setTab] = useState<Tab>("home");
  const [taken, setTaken] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const r = await api.me();
    if (r.status === 401) return setError("Please sign in with your company Google account.");
    if (r.status === 403) return setError("This account is not set up as an MCE agent.");
    setMe(r.body);
    setError(null);
    setOffers((await api.offers()).body.offers ?? []);
    setLeads((await api.leads()).body.leads ?? []);
  }, []);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => document.visibilityState === "visible" && void refresh(), 5000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [refresh]);

  if (error) return <div className="screen"><p className="notice">{error}</p></div>;
  if (!me) return <div className="screen"><p className="muted">Loading…</p></div>;

  const offer = offers[0];
  return (
    <div className="screen">
      <header>
        <span className="brand">MCE Agent</span>
        <span className="muted">{me.agent.name}</span>
      </header>
      {offer ? (
        <OfferCard offer={offer} onDone={(leadId) => { setTaken(leadId); void refresh(); }} onRefresh={refresh} />
      ) : taken ? (
        <TakenLead leadId={taken} onClose={() => setTaken(null)} />
      ) : tab === "home" ? (
        <Home me={me} leads={leads} onChange={refresh} onOpen={setTaken} />
      ) : (
        <Schedule me={me} onChange={refresh} />
      )}
      {!offer && !taken && (
        <nav>
          <button className={tab === "home" ? "on" : ""} onClick={() => setTab("home")}>Status</button>
          <button className={tab === "schedule" ? "on" : ""} onClick={() => setTab("schedule")}>Schedule</button>
        </nav>
      )}
    </div>
  );
}

function OfferCard({ offer, onDone, onRefresh }: { offer: Offer; onDone: (leadId: string) => void; onRefresh: () => void }) {
  const now = useNow();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const left = Math.max(0, Math.round((offer.expires_at - now) / 1000));
  const callWindow = offer.expires_at - now > 6 * 60_000;
  const act = async (kind: "accept" | "decline") => {
    setBusy(true);
    const r = kind === "accept" ? await api.accept(offer.lead_id) : await api.decline(offer.lead_id);
    setBusy(false);
    if (kind === "accept" && r.status === 200) return onDone(offer.lead_id);
    if (r.body.result === "already_taken") setMsg("Another agent took this lead.");
    else if (r.body.result === "offer_expired") setMsg("This offer has expired.");
    setTimeout(onRefresh, 1500);
  };
  return (
    <section className="card offer">
      <p className="label">{offer.phase === "exclusive" ? "New lead for you" : "Open lead – first to take it"}</p>
      <p className="timer">{Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}</p>
      <p>{offer.source ?? "Form"} · {offer.language.toUpperCase()}</p>
      {callWindow && <p className="notice">Night lead: take it and call within the time shown, or it goes to another agent.</p>}
      {msg && <p className="notice">{msg}</p>}
      <div className="row">
        <button className="primary" disabled={busy || left === 0} onClick={() => act("accept")}>Take</button>
        <button disabled={busy || left === 0} onClick={() => act("decline")}>Decline</button>
      </div>
    </section>
  );
}

function TakenLead({ leadId, onClose }: { leadId: string; onClose: () => void }) {
  const [contact, setContact] = useState<{ name: string | null; phone: string | null } | null>(null);
  useEffect(() => {
    void api.contact(leadId).then((r) => setContact(r.body));
  }, [leadId]);
  return (
    <section className="card">
      <p className="label">Your lead</p>
      <h2>{contact === null ? "…" : contact.name ?? "Lead"}</h2>
      <div className="col">
        {contact?.phone && <a className="button primary" href={`tel:${contact.phone.replace(/\s/g, "")}`}>Call {contact.phone}</a>}
        <a className="button" href={pipedriveLeadUrl(leadId)} target="_blank" rel="noreferrer">Open in Pipedrive</a>
        <button onClick={onClose}>Back</button>
      </div>
      <p className="muted small">Log the call on this lead in Pipedrive (outcome required).</p>
    </section>
  );
}

function Home({ me, leads, onChange, onOpen }: { me: Me; leads: MyLead[]; onChange: () => void; onOpen: (id: string) => void }) {
  const now = useNow(30_000);
  const paused = me.agent.pauseUntil !== null && me.agent.pauseUntil > now;
  const offline = me.agent.status === "offline";
  const set = async (body: Parameters<typeof api.status>[0]) => {
    await api.status(body);
    onChange();
  };
  const pct = me.pool.limit ? Math.min(100, Math.round((me.pool.used / me.pool.limit) * 100)) : 0;
  return (
    <>
      <section className="card">
        <p className="label">Status</p>
        <h2>{offline ? "Not taking leads" : paused ? `Paused until ${new Date(me.agent.pauseUntil!).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}` : "Taking leads in my schedule"}</h2>
        <div className="row">
          {offline || paused ? (
            <button className="primary" onClick={() => set({ status: "available" })}>Resume</button>
          ) : (
            <>
              <button onClick={() => set({ pauseMinutes: 15 })}>Pause 15</button>
              <button onClick={() => set({ pauseMinutes: 30 })}>30</button>
              <button onClick={() => set({ pauseMinutes: 60 })}>60</button>
              <button onClick={() => set({ status: "offline" })}>Off</button>
            </>
          )}
        </div>
      </section>
      <Notifications />
      <section className="card">
        <p className="label">Pool this month</p>
        <h2>{me.pool.used} / {me.pool.limit}</h2>
        <div className="bar"><div style={{ width: `${pct}%` }} /></div>
      </section>
      <section className="card">
        <p className="label">My leads (14 days)</p>
        {leads.length === 0 && <p className="muted">None yet.</p>}
        {leads.map((l) => (
          <button key={l.id} className="listitem" onClick={() => onOpen(l.id)}>
            <span>{new Date(l.assigned_at).toLocaleString("en-GB", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}</span>
            <span className="muted">{l.source ?? "Form"}</span>
          </button>
        ))}
      </section>
    </>
  );
}

function Schedule({ me, onChange }: { me: Me; onChange: () => void }) {
  const [slots, setSlots] = useState(me.schedule.map((s) => ({ weekday: s.weekday, start: hhmm(s.start_min), end: hhmm(s.end_min) })));
  const [saved, setSaved] = useState(false);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const save = async () => {
    const r = await api.saveSchedule(slots.map((s) => ({ weekday: s.weekday, startMin: toMin(s.start), endMin: s.end === "23:59" ? 1440 : toMin(s.end) })).filter((s) => s.startMin < s.endMin));
    setSaved(r.status === 200);
    onChange();
  };
  return (
    <>
      <section className="card">
        <p className="label">Weekly availability</p>
        <p className="muted small">Leads are offered 9:00–20:00 every day, only inside the hours you set here.</p>
        {DAYS.map((d, i) => {
          const day = i + 1;
          const mine = slots.map((s, idx) => ({ ...s, idx })).filter((s) => s.weekday === day);
          return (
            <div key={d} className="day">
              <strong>{d}</strong>
              {mine.map((s) => (
                <span key={s.idx} className="slot">
                  <input type="time" value={s.start} onChange={(e) => setSlots(slots.map((x, j) => (j === s.idx ? { ...x, start: e.target.value } : x)))} />–
                  <input type="time" value={s.end} onChange={(e) => setSlots(slots.map((x, j) => (j === s.idx ? { ...x, end: e.target.value } : x)))} />
                  <button className="x" onClick={() => setSlots(slots.filter((_, j) => j !== s.idx))}>×</button>
                </span>
              ))}
              <button className="add" onClick={() => setSlots([...slots, { weekday: day, start: "09:00", end: "20:00" }])}>+</button>
            </div>
          );
        })}
        <button className="primary" onClick={save}>Save schedule</button>
        {saved && <p className="muted small">Saved. Changes apply from today.</p>}
      </section>
      <section className="card">
        <p className="label">Days off</p>
        {me.absences.map((a) => (
          <div key={a.id} className="listitem">
            <span>{a.from_date} – {a.to_date}</span>
            <button className="x" onClick={async () => { await api.removeAbsence(a.id); onChange(); }}>×</button>
          </div>
        ))}
        <div className="row">
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          <button disabled={!from || !to} onClick={async () => { await api.addAbsence(from, to, ""); setFrom(""); setTo(""); onChange(); }}>Add</button>
        </div>
      </section>
    </>
  );
}

function urlB64ToUint8Array(b64: string): Uint8Array {
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (ch) => ch.charCodeAt(0));
}

function Notifications() {
  const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const standalone = window.matchMedia("(display-mode: standalone)").matches || (navigator as unknown as { standalone?: boolean }).standalone === true;
  const [state, setState] = useState<"unknown" | "on" | "off" | "blocked">("unknown");
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!supported) return;
    void (async () => {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (Notification.permission === "denied") setState("blocked");
      else if (sub) {
        await api.pushSubscribe(sub.toJSON()); // keep the server copy fresh
        setState("on");
      } else setState("off");
    })();
  }, [supported]);

  const enable = async () => {
    setMsg(null);
    const perm = await Notification.requestPermission();
    if (perm !== "granted") return setState(perm === "denied" ? "blocked" : "off");
    const reg = await navigator.serviceWorker.ready;
    const { publicKey } = (await api.pushKey()).body;
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToUint8Array(publicKey) as BufferSource });
    const r = await api.pushSubscribe(sub.toJSON());
    setState(r.status === 200 ? "on" : "off");
  };
  const test = async () => {
    const r = await api.pushTest();
    setMsg(r.body.delivered > 0 ? "Test sent – it should appear in a few seconds." : "No device received it – turn notifications on again.");
  };

  if (!supported || !standalone)
    return (
      <section className="card">
        <p className="label">Notifications</p>
        <p className="notice">Add MCE Agent to your home screen and open it from the icon to receive lead notifications.</p>
      </section>
    );
  return (
    <section className="card">
      <p className="label">Notifications</p>
      {state === "on" && <h2>On for this phone</h2>}
      {state === "blocked" && <p className="notice">Notifications are blocked. Allow them for MCE Agent in the phone settings.</p>}
      <div className="row">
        {state !== "on" && state !== "blocked" && <button className="primary" onClick={enable}>Turn on notifications</button>}
        {state === "on" && <button onClick={test}>Send test</button>}
      </div>
      {msg && <p className="muted small">{msg}</p>}
    </section>
  );
}
