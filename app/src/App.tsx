import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api, pipedriveLeadUrl, type AdminResults, type Me, type MyLead, type Offer, type Overview, type Results, type Team } from "./api";

type Tab = "home" | "results" | "team" | "schedule" | "admin";
const TAB_LABEL: Record<Tab, string> = { home: "Status", results: "Results", team: "Team", schedule: "Schedule", admin: "Admin" };
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
// <input type="time"> has no 24:00, so the end of the day is shown as 23:59 and saved as 24:00.
const hhmm = (min: number) => (min >= 1440 ? "23:59" : `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`);
const toMin = (v: string) => {
  const [h, m] = v.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
};
const eur = (n: number) => (n >= 1_000_000 ? `€${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M` : n >= 1000 ? `€${Math.round(n / 1000)}k` : `€${Math.round(n)}`);
const initials = (name: string) => name.split(/\s+/).map((p) => p[0]).join("").slice(0, 2).toUpperCase();

function useNow(ms = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

const Icon = {
  home: <path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z" />,
  results: <path d="M4 20V10m6 10V4m6 16v-7m4 7H2" />,
  team: <path d="M8 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Zm8 1a3 3 0 1 0 0-6M2 20c0-3.3 2.7-6 6-6s6 2.7 6 6m2-6c3 0 6 2 6 6" />,
  schedule: <path d="M4 6h16v14H4zM4 10h16M8 3v4m8-4v4" />,
  phone: <path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2" />,
  open: <path d="M14 4h6v6m0-6L10 14M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />,
  bell: <path d="M6 16V11a6 6 0 1 1 12 0v5l2 2H4zM10 21h4" />,
  admin: <path d="M12 3 4 6v6c0 4.5 3.4 8.3 8 9 4.6-.7 8-4.5 8-9V6zM9 12l2 2 4-4" />,
  trophy: <path d="M7 4h10v5a5 5 0 0 1-10 0zM7 6H4a3 3 0 0 0 3 4m10-4h3a3 3 0 0 1-3 4M12 14v4m-4 3h8" />,
};
const Svg = ({ d, size = 22 }: { d: ReactNode; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {d}
  </svg>
);

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [offers, setOffers] = useState<Offer[]>([]);
  const [leads, setLeads] = useState<MyLead[]>([]);
  const [tab, setTab] = useState<Tab>(new URLSearchParams(location.search).get("tab") === "admin" ? "admin" : "home");
  const [taken, setTaken] = useState<{ id: string; fresh: boolean } | null>(null);
  const seenOffer = useRef<string | null>(null);

  const refresh = useCallback(async () => {
    const r = await api.me();
    if (r.status === 401) return setError("Please sign in with your company e-mail.");
    if (r.status === 403) return setError("This account is not set up as an MCE agent yet.");
    setMe(r.body);
    setError(null);
    if (r.body.agent.role === "coordinator") return; // Paulina: panel only, no offers or own leads
    const o = (await api.offers()).body.offers ?? [];
    setOffers(o);
    if (o[0] && seenOffer.current !== o[0].id) {
      seenOffer.current = o[0].id;
      navigator.vibrate?.([200, 100, 200]);
    }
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

  const offer = offers[0];
  const role = me?.agent.role ?? "agent";
  const tabs: Tab[] = role === "coordinator" ? ["admin", "team"] : role === "admin" ? ["home", "results", "team", "schedule", "admin"] : ["home", "results", "team", "schedule"];
  const current: Tab = tabs.includes(tab) ? tab : tabs[0]!;
  return (
    <div className="app">
      <header className="topbar">
        <img src="/logo-cream.webp" alt="Mormul Capital Estates" className="logo" />
        {me && <span className="avatar" title={me.agent.name}>{initials(me.agent.name)}</span>}
      </header>
      <main className="screen">
        {error ? (
          <p className="notice">{error}</p>
        ) : !me ? (
          <p className="muted center">Loading…</p>
        ) : offer ? (
          <OfferCard offer={offer} onDone={(leadId) => { setTaken({ id: leadId, fresh: true }); void refresh(); }} onRefresh={refresh} />
        ) : taken ? (
          <TakenLead leadId={taken.id} fresh={taken.fresh} onClose={() => { setTaken(null); void refresh(); }} />
        ) : current === "admin" ? (
          <AdminView admin={role === "admin"} />
        ) : current === "home" ? (
          <Home me={me} leads={leads} onChange={refresh} onOpen={(id) => setTaken({ id, fresh: false })} />
        ) : current === "results" ? (
          <ResultsView />
        ) : current === "team" ? (
          <TeamView />
        ) : (
          <Schedule me={me} onChange={refresh} />
        )}
      </main>
      {me && !offer && !taken && (
        <nav className="tabbar" style={{ gridTemplateColumns: `repeat(${tabs.length}, 1fr)` }}>
          {tabs.map((t) => (
            <button key={t} className={current === t ? "on" : ""} onClick={() => setTab(t)}>
              <Svg d={Icon[t]} />
              <span>{TAB_LABEL[t]}</span>
            </button>
          ))}
        </nav>
      )}
    </div>
  );
}

function Ring({ fraction, children }: { fraction: number; children: ReactNode }) {
  const r = 88;
  const c = 2 * Math.PI * r;
  return (
    <div className="ring">
      <svg viewBox="0 0 200 200">
        <circle cx="100" cy="100" r={r} className="ring-bg" />
        <circle cx="100" cy="100" r={r} className="ring-fg" strokeDasharray={c} strokeDashoffset={c * (1 - Math.max(0, Math.min(1, fraction)))} />
      </svg>
      <div className="ring-inner">{children}</div>
    </div>
  );
}

function OfferCard({ offer, onDone, onRefresh }: { offer: Offer; onDone: (leadId: string) => void; onRefresh: () => void }) {
  const now = useNow();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  // Offer windows are 5 min (exclusive, broadcast) or 30 min (morning call window for night leads).
  const total = useRef(offer.expires_at - Date.now() > 5 * 60_000 + 5_000 ? 30 * 60_000 : 5 * 60_000);
  const leftMs = Math.max(0, offer.expires_at - now);
  const left = Math.round(leftMs / 1000);
  const callWindow = total.current > 6 * 60_000;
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
    <section className="offer">
      <p className="eyebrow light">{offer.phase === "exclusive" ? "New lead for you" : "Open lead · first to take it"}</p>
      <Ring fraction={leftMs / total.current}>
        <span className="timer">{Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}</span>
        <span className="small light">to take it</span>
      </Ring>
      <div className="chips">
        <span className="chip">{offer.source ?? "Form"}</span>
        <span className="chip">{offer.language.toUpperCase()}</span>
      </div>
      <p className="small light">{callWindow ? "Night lead: take it and tap Call within the time shown, or it goes to another agent." : "After you take it, your phone opens with the client's number. Tap Call within 5 min, or the lead goes to another agent."}</p>
      {msg && <p className="notice dark">{msg}</p>}
      <div className="offer-actions">
        <button className="gold big" disabled={busy || left === 0} onClick={() => act("accept")}>Take lead</button>
        <button className="ghost" disabled={busy || left === 0} onClick={() => act("decline")}>Decline</button>
      </div>
    </section>
  );
}

function TakenLead({ leadId, fresh, onClose }: { leadId: string; fresh: boolean; onClose: () => void }) {
  const [contact, setContact] = useState<{ name: string | null; phone: string | null } | null>(null);
  const [called, setCalled] = useState(false);
  const [lost, setLost] = useState(false);
  const [logged, setLogged] = useState<string | null>(null);
  const started = useRef(Date.now());
  const now = useNow();
  const tried = useRef(false);

  const dial = useCallback(async (phone: string) => {
    const r = await api.startCall(leadId);
    if (r.status !== 200) return setLost(true);
    setCalled(true);
    window.location.href = `tel:${phone.replace(/[^0-9+]/g, "")}`;
  }, [leadId]);

  useEffect(() => {
    void api.contact(leadId).then((r) => {
      if (r.status === 403) return setLost(true);
      setContact(r.body);
      // Fresh accept: open the phone dialer straight away (the phone still asks for one tap to call).
      if (fresh && r.body.phone && !tried.current) {
        tried.current = true;
        void dial(r.body.phone);
      }
    });
  }, [leadId, fresh, dial]);

  const left = Math.max(0, Math.round((started.current + 5 * 60_000 - now) / 1000));
  const log = async (o: "answered" | "no_answer" | "wrong_number") => {
    await api.outcome(leadId, o);
    setLogged(o === "no_answer" ? "Saved. A second call attempt is set in Pipedrive in 2 h." : "Saved in Pipedrive.");
  };

  if (lost)
    return (
      <section className="card">
        <p className="eyebrow">Lead moved on</p>
        <h2>The call did not start in time, so this lead went to another agent.</h2>
        <button className="btn primary" onClick={onClose}>Back</button>
      </section>
    );
  return (
    <section className="card">
      <p className="eyebrow">Your lead</p>
      <h2>{contact === null ? "…" : contact.name ?? "Lead"}</h2>
      {fresh && !called && <p className="notice">Tap Call within {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}, or the lead moves to another agent.</p>}
      <div className="col">
        {contact?.phone && (
          <button className={`btn ${called ? "" : "primary big"}`} onClick={() => dial(contact.phone!)}>
            <Svg d={Icon.phone} size={18} /> {called ? "Call again" : "Call"} {contact.phone}
          </button>
        )}
        {contact && !contact.phone && <p className="small muted">No phone number on this lead – open it in Pipedrive.</p>}
        {called && !logged && (
          <>
            <p className="eyebrow" style={{ marginTop: 8 }}>How did the call go?</p>
            <div className="segmented three">
              <button onClick={() => log("answered")}>Answered</button>
              <button onClick={() => log("no_answer")}>No answer</button>
              <button onClick={() => log("wrong_number")}>Wrong no.</button>
            </div>
          </>
        )}
        {logged && <p className="small muted">{logged}</p>}
        <a className="btn" href={pipedriveLeadUrl(leadId)} target="_blank" rel="noreferrer">
          <Svg d={Icon.open} size={18} /> Open in Pipedrive
        </a>
        <button className="btn ghost-dark" onClick={onClose}>Back</button>
      </div>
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
  const state = offline ? "off" : paused ? "paused" : "on";
  return (
    <>
      <p className="greeting">Hello, {me.agent.name}</p>
      <section className={`card status ${state}`}>
        <div className="status-row">
          <span className={`dot ${state}`} />
          <div>
            <p className="eyebrow">Status</p>
            <h2>{state === "off" ? "Not taking leads" : state === "paused" ? `Paused until ${new Date(me.agent.pauseUntil!).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}` : "Taking leads in my hours"}</h2>
          </div>
        </div>
        {state === "on" ? (
          <div className="segmented">
            <button onClick={() => set({ pauseMinutes: 15 })}>15 min</button>
            <button onClick={() => set({ pauseMinutes: 30 })}>30 min</button>
            <button onClick={() => set({ pauseMinutes: 60 })}>1 h</button>
            <button onClick={() => set({ status: "offline" })}>Off</button>
          </div>
        ) : (
          <button className="btn primary" onClick={() => set({ status: "available" })}>Resume</button>
        )}
      </section>
      <section className="card">
        <div className="split">
          <div>
            <p className="eyebrow">Pool this month</p>
            <p className="kpi">{me.pool.used}<span className="muted"> / {me.pool.limit}</span></p>
          </div>
          <span className="pill">{pct}%</span>
        </div>
        <div className="bar"><div style={{ width: `${pct}%` }} /></div>
      </section>
      <Notifications />
      <section className="card">
        <p className="eyebrow">My leads · 14 days</p>
        {leads.length === 0 && <p className="muted small">No leads yet.</p>}
        {leads.map((l) => (
          <button key={l.id} className="listitem" onClick={() => onOpen(l.id)}>
            <span>{new Date(l.assigned_at).toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}</span>
            <span className="muted">{l.source ?? "Form"} ›</span>
          </button>
        ))}
      </section>
    </>
  );
}

function ResultsView() {
  const [r, setR] = useState<Results | null>(null);
  useEffect(() => {
    void api.results().then((x) => setR(x.body));
  }, []);
  if (!r) return <p className="muted center">Loading results…</p>;
  const lv = r.level;
  const q = r.quarter;
  const target = lv?.minReservations ?? 0;
  const pct = target ? Math.min(100, Math.round((q.reservations / target) * 100)) : 0;
  const upcoming = lv && lv.validFrom > r.today;
  return (
    <>
      <section className="card hero">
        <p className="eyebrow light">{r.year.label} so far</p>
        <div className="hero-grid">
          <div><p className="kpi light">{r.year.reservations}</p><p className="small light">sales</p></div>
          <div><p className="kpi light">{eur(r.year.volume)}</p><p className="small light">volume</p></div>
          {r.showCommission && <div><p className="kpi gold-text">{eur(r.year.estCommission)}</p><p className="small light">{r.year.exactCount === r.year.reservations && r.year.reservations > 0 ? "commission" : "est. commission"}</p></div>}
        </div>
        {r.showCommission && r.year.exactCount > 0 && r.year.exactCount < r.year.reservations && <p className="tiny light">Commission confirmed for {r.year.exactCount} of {r.year.reservations} sales, the rest estimated</p>}
        {r.year.volumeMissing > 0 && <p className="tiny light">{r.year.volumeMissing} sale(s) without a purchase price in Pipedrive</p>}
      </section>
      <section className="card">
        <div className="split">
          <div>
            <p className="eyebrow">{q.label}</p>
            <p className="kpi">{q.reservations}{target ? <span className="muted"> / {target}</span> : null}</p>
            <p className="small muted">sales this quarter · {eur(q.volume)} volume</p>
          </div>
          {lv && <span className={`level ${lv.level}`}>{lv.level}</span>}
        </div>
        {target > 0 && <div className="bar"><div style={{ width: `${pct}%` }} /></div>}
        {r.showCommission && <p className="small muted">{q.exactCount === q.reservations && q.reservations > 0 ? "Commission" : "Estimated commission"} this quarter: <strong>{eur(q.estCommission)}</strong></p>}
      </section>
      {lv && (
        <section className="card">
          <p className="eyebrow">My level {upcoming ? `· from ${new Date(lv.validFrom).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}` : ""}</p>
          <ul className="checks">
            <li>{lv.leadsPerMonth} company leads per month</li>
            <li>At least {lv.minReservations} sale(s) per quarter{lv.companyNeeded ? `, ${lv.companyNeeded} of them from company leads` : ""}</li>
            <li>At least {Math.round(lv.minQualifiedRate * 100)}% of leads to Qualified</li>
            <li>Call every lead right after taking it (night leads: within 30 min from 9:00)</li>
            <li>No deal without a next step for more than 7 days</li>
          </ul>
          {lv.noReservation && (
            <p className="small muted">Days since last sale: <strong>{lv.noReservation.days}</strong> / {lv.noReservation.limit}</p>
          )}
          <p className="tiny muted">Estimated commission = 40% of the MCE commission for company leads, 60% for your own clients. It is replaced by the exact amount once it is entered after the reservation.</p>
        </section>
      )}
    </>
  );
}

function TeamView() {
  const [t, setT] = useState<Team | null>(null);
  useEffect(() => {
    void api.team().then((x) => setT(x.body));
  }, []);
  if (!t) return <p className="muted center">Loading team…</p>;
  const c = t.contest;
  return (
    <>
      {c && (
        <section className="card hero">
          <div className="split">
            <p className="eyebrow light"><Svg d={Icon.trophy} size={16} /> {c.name}</p>
            <span className="small light">until {new Date(c.ends).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}</span>
          </div>
          {c.team.minReservations && (
            <>
              <p className="small light">Team: {c.team.reservations} / {c.team.minReservations} sales{c.team.minVolume ? ` · ${eur(c.team.volume)} / ${eur(c.team.minVolume)}` : ""}</p>
              <div className="bar light"><div style={{ width: `${Math.min(100, Math.round(Math.max(c.team.reservations / c.team.minReservations, c.team.minVolume ? c.team.volume / c.team.minVolume : 0) * 100))}%` }} /></div>
            </>
          )}
          <ol className="podium">
            {c.standings.map((s, i) => (
              <li key={s.name} className={s.me ? "me" : ""}>
                <span className="place">{i + 1}</span>
                <span className="who">{s.name}</span>
                <span>{s.reservations} · {eur(s.volume)}</span>
              </li>
            ))}
          </ol>
          {c.rules && <p className="tiny light">{c.rules}</p>}
        </section>
      )}
      <section className="card">
        <p className="eyebrow">Ranking · {t.quarterLabel}</p>
        <table className="rank">
          <thead><tr><th>#</th><th>Agent</th><th>Sales</th><th>Volume</th><th>Year</th></tr></thead>
          <tbody>
            {t.ranking.map((r, i) => (
              <tr key={r.name} className={r.me ? "me" : ""}>
                <td>{i + 1}</td><td>{r.name}</td><td>{r.reservationsQuarter}</td><td>{eur(r.volumeQuarter)}</td><td>{r.reservationsYear}</td>
              </tr>
            ))}
          </tbody>
        </table>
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
        <p className="eyebrow">Weekly availability</p>
        <p className="small muted">Leads are offered 9:00–20:00 every day, only inside the hours you set here.</p>
        {DAYS.map((d, i) => {
          const day = i + 1;
          const mine = slots.map((s, idx) => ({ ...s, idx })).filter((s) => s.weekday === day);
          return (
            <div key={d} className="day">
              <strong>{d}</strong>
              <div className="slots">
                {mine.length === 0 && <span className="muted small">Off</span>}
                {mine.map((s) => (
                  <span key={s.idx} className="slot">
                    <input type="time" value={s.start} onChange={(e) => setSlots(slots.map((x, j) => (j === s.idx ? { ...x, start: e.target.value } : x)))} />
                    <span className="muted">–</span>
                    <input type="time" value={s.end} onChange={(e) => setSlots(slots.map((x, j) => (j === s.idx ? { ...x, end: e.target.value } : x)))} />
                    <button className="icon" aria-label="Remove" onClick={() => setSlots(slots.filter((_, j) => j !== s.idx))}>×</button>
                  </span>
                ))}
              </div>
              <button className="icon add" aria-label="Add hours" onClick={() => setSlots([...slots, { weekday: day, start: "09:00", end: "20:00" }])}>+</button>
            </div>
          );
        })}
        <button className="btn primary" onClick={save}>Save schedule</button>
        {saved && <p className="small muted">Saved. Changes apply from today.</p>}
      </section>
      <section className="card">
        <p className="eyebrow">Days off</p>
        {me.absences.map((a) => (
          <div key={a.id} className="listitem">
            <span>{a.from_date} – {a.to_date}</span>
            <button className="icon" aria-label="Remove" onClick={async () => { await api.removeAbsence(a.id); onChange(); }}>×</button>
          </div>
        ))}
        <div className="dates">
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          <button className="btn" disabled={!from || !to} onClick={async () => { await api.addAbsence(from, to, ""); setFrom(""); setTo(""); onChange(); }}>Add</button>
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
        <p className="eyebrow"><Svg d={Icon.bell} size={14} /> Notifications</p>
        <p className="small">Add MCE Agent to your home screen and open it from the icon to receive lead notifications.</p>
      </section>
    );
  if (state === "on")
    return (
      <section className="card compact">
        <div className="split">
          <p className="small"><Svg d={Icon.bell} size={14} /> Notifications on for this phone</p>
          <button className="link" onClick={test}>Send test</button>
        </div>
        {msg && <p className="tiny muted">{msg}</p>}
      </section>
    );
  return (
    <section className="card">
      <p className="eyebrow"><Svg d={Icon.bell} size={14} /> Notifications</p>
      {state === "blocked" ? (
        <p className="small">Notifications are blocked. Allow them for MCE Agent in the phone settings.</p>
      ) : (
        <button className="btn primary" onClick={enable}>Turn on notifications</button>
      )}
    </section>
  );
}

// ---- Admin / coordinator panel ----------------------------------------------------

type AdminSection = "today" | "agents" | "coverage" | "money";
const EXC: Record<string, string> = {
  "lead.escalated_oncall": "Lead went to on-call",
  "lead.reclaimed_no_call": "No call in time – lead moved on",
  "call.late": "No call in 5 min (lead kept)",
  "lead.sticky_assigned": "Not taken in time (lead kept)",
  "offer.accept_rejected": "Late or double accept rejected",
};
const STATE: Record<string, string> = { queued: "Waiting for 9:00", exclusive: "Offered", broadcast: "Open to all", assigned: "Assigned", oncall: "On-call" };
const OUTCOME: Record<string, string> = { answered: "answered", no_answer: "no answer", wrong_number: "wrong no." };
const hm = (t: number) => new Date(t).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Madrid" });
const dm = (t: number) => new Date(t).toLocaleDateString("en-GB", { day: "2-digit", month: "short", timeZone: "Europe/Madrid" });

function AdminView({ admin }: { admin: boolean }) {
  const [o, setO] = useState<Overview | null>(null);
  const [sec, setSec] = useState<AdminSection>("today");
  const load = useCallback(() => void api.overview().then((r) => setO(r.body)), []);
  useEffect(() => {
    load();
    const t = setInterval(load, 20_000);
    return () => clearInterval(t);
  }, [load]);
  if (!o) return <p className="muted center">Loading panel…</p>;
  const sections: AdminSection[] = ["today", "agents", "coverage", "money"];
  const live = o.agents.filter((a) => a.availableNow).length;
  return (
    <>
      <p className="greeting">{admin ? "Admin panel" : "Coordinator panel"}</p>
      <section className="card hero">
        <div className="hero-grid">
          <div><p className="kpi light">{o.leads.filter((l) => l.receivedAt >= o.now - 86_400_000).length}</p><p className="small light">leads 24 h</p></div>
          <div><p className="kpi light">{live}</p><p className="small light">agents live now</p></div>
          <div><p className="kpi gold-text">{o.exceptions.filter((e) => e.at >= o.now - 86_400_000).length}</p><p className="small light">alerts 24 h</p></div>
        </div>
      </section>
      <div className="segmented" style={{ gridTemplateColumns: `repeat(${sections.length}, 1fr)`, marginBottom: 12 }}>
        {sections.map((s) => (
          <button key={s} className={sec === s ? "on" : ""} onClick={() => setSec(s)}>{{ today: "Today", agents: "Agents", coverage: "Coverage", money: "Results" }[s]}</button>
        ))}
      </div>
      {sec === "today" && <AdminToday o={o} />}
      {sec === "agents" && <AdminAgents o={o} admin={admin} onChange={load} />}
      {sec === "coverage" && <AdminCoverage o={o} />}
      {sec === "money" && <AdminMoney />}
    </>
  );
}

function AdminToday({ o }: { o: Overview }) {
  return (
    <>
      <section className="card">
        <p className="eyebrow">Alerts · 7 days</p>
        {o.exceptions.length === 0 && <p className="small muted">Nothing to check.</p>}
        {o.exceptions.slice(0, 30).map((e, i) => (
          <a key={i} className="listitem" href={pipedriveLeadUrl(e.leadId)} target="_blank" rel="noreferrer">
            <span><strong>{EXC[e.type] ?? e.type}</strong>{e.agent ? ` · ${e.agent}` : ""}</span>
            <span className="muted">{dm(e.at)} {hm(e.at)}</span>
          </a>
        ))}
      </section>
      <section className="card">
        <p className="eyebrow">Leads · 72 h</p>
        {o.leads.length === 0 && <p className="small muted">No leads yet.</p>}
        {o.leads.map((l) => (
          <a key={l.id} className="listitem lead" href={pipedriveLeadUrl(l.id)} target="_blank" rel="noreferrer">
            <span>
              <strong>{hm(l.receivedAt)}</strong> {l.source ?? "Form"} · {l.language.toUpperCase()}
              <br />
              <span className="tiny muted">
                {STATE[l.state] ?? l.state}
                {l.owner ? ` · ${l.owner}` : ""}
                {l.callAfterSec !== null ? ` · call after ${Math.max(1, Math.round(l.callAfterSec / 60))} min` : l.state === "assigned" ? " · no call yet" : ""}
                {l.outcome ? ` · ${OUTCOME[l.outcome] ?? l.outcome}` : ""}
                {l.reclaimed.length ? ` · moved from ${l.reclaimed.join(", ")}` : ""}
              </span>
            </span>
            <span className="muted">{dm(l.receivedAt)} ›</span>
          </a>
        ))}
      </section>
    </>
  );
}

function AdminAgents({ o, admin, onChange }: { o: Overview; admin: boolean; onChange: () => void }) {
  const month = o.today.slice(0, 7);
  return (
    <>
      {o.agents.map((a) => {
        const state = a.availableNow ? "on" : a.pauseUntil && a.pauseUntil > o.now ? "paused" : "off";
        return (
          <section key={a.id} className="card">
            <div className="split">
              <div className="status-row" style={{ alignItems: "center" }}>
                <span className={`dot ${state}`} style={{ marginTop: 0 }} />
                <div>
                  <h2 style={{ margin: 0 }}>{a.name}</h2>
                  <p className="tiny muted" style={{ margin: 0 }}>
                    {a.languages.map((l) => l.toUpperCase()).join(" / ")} · {state === "on" ? "live now" : state === "paused" ? "paused" : "not live now"}
                    {a.oncall ? " · on-call" : ""}{a.sticky ? " · all NL leads" : ""}
                  </p>
                </div>
              </div>
              {a.level && <span className={`level ${a.level.level}`}>{a.level.level}</span>}
            </div>
            {!a.sticky && <PoolRow a={a} month={month} admin={admin} onChange={onChange} />}
            <div className="stats">
              <span><b>{a.month.accepted}</b>/{a.month.offers} taken</span>
              <span><b>{a.month.declined}</b> declined</span>
              <span><b>{a.month.expired}</b> expired</span>
              <span><b>{a.month.medianAcceptSec ?? "–"}</b>{a.month.medianAcceptSec !== null ? " s" : ""} to take</span>
              <span><b>{a.month.callsWithin5min}</b>/{a.month.callsStarted} called ≤ 5 min</span>
              <span className={a.month.reclaimed + a.month.lateCalls ? "warn" : ""}><b>{a.month.reclaimed + a.month.lateCalls}</b> missed calls</span>
            </div>
          </section>
        );
      })}
      <p className="tiny muted center">This month. Pools: level range scaled by weekly hours 9–20 (40 h = maximum).</p>
    </>
  );
}

function PoolRow({ a, month, admin, onChange }: { a: Overview["agents"][number]; month: string; admin: boolean; onChange: () => void }) {
  const [edit, setEdit] = useState(false);
  const [v, setV] = useState(String(a.pool.limit));
  const pct = a.pool.limit ? Math.min(100, Math.round((a.pool.used / a.pool.limit) * 100)) : 0;
  return (
    <>
      <div className="split" style={{ marginTop: 10 }}>
        <span className="small">Pool {a.pool.used} / {a.pool.limit}</span>
        {admin && !edit && <button className="link" onClick={() => setEdit(true)}>Change</button>}
      </div>
      {edit ? (
        <div className="dates" style={{ gridTemplateColumns: "1fr auto auto" }}>
          <input type="number" min={0} max={500} value={v} onChange={(e) => setV(e.target.value)} />
          <button className="btn" onClick={async () => { await api.setPool(a.id, month, Number(v)); setEdit(false); onChange(); }}>Save</button>
          <button className="btn" onClick={async () => { await api.setPool(a.id, month, null); setEdit(false); onChange(); }}>Auto</button>
        </div>
      ) : (
        <div className="bar"><div style={{ width: `${pct}%` }} /></div>
      )}
    </>
  );
}

function AdminCoverage({ o }: { o: Overview }) {
  return (
    <>
      {o.coverage.map((c) => (
        <section key={c.language} className="card">
          <p className="eyebrow">{c.language.toUpperCase()} · agents scheduled, next 7 days</p>
          <div className="cov">
            <span />
            {Array.from({ length: 11 }, (_, h) => <span key={h} className="tiny muted">{9 + h}</span>)}
            {c.days.map((d) => (
              <Fragment key={d.date}>
                <span className="tiny">{DAYS[d.weekday - 1]}</span>
                {d.hours.map((n, h) => <span key={h} className={`cell c${Math.min(n, 3)}`}>{n || ""}</span>)}
              </Fragment>
            ))}
          </div>
        </section>
      ))}
      <p className="tiny muted center">Red = nobody scheduled; leads in those hours wait for the next agent or go to on-call.</p>
    </>
  );
}

function AdminMoney() {
  const [r, setR] = useState<AdminResults | null>(null);
  useEffect(() => void api.adminResults().then((x) => setR(x.body)), []);
  if (!r) return <p className="muted center">Loading…</p>;
  const m = r.amounts;
  return (
    <section className="card">
      <p className="eyebrow">{r.quarterLabel}{m ? " · only you see amounts" : ""}</p>
      <table className="rank">
        <thead><tr><th>Agent</th><th>Sales</th>{m ? <><th>Volume</th><th>Agent comm.</th></> : <><th>Company leads</th><th>{r.year}</th></>}</tr></thead>
        <tbody>
          {r.rows.map((x) => (
            <tr key={x.name}>
              <td>{x.name}</td><td>{x.quarter.reservations}</td>
              {m ? <><td>{eur(x.quarter.volume ?? 0)}</td><td>{eur(x.quarter.estCommission ?? 0)}</td></> : <><td>{x.quarter.companyReservations ?? 0}</td><td>{x.year.reservations}</td></>}
            </tr>
          ))}
          <tr className="me"><td>Total</td><td>{r.total.quarter.reservations}</td>{m ? <><td>{eur(r.total.quarter.volume ?? 0)}</td><td>{eur(r.total.quarter.estCommission ?? 0)}</td></> : <><td /><td>{r.total.year.reservations}</td></>}</tr>
        </tbody>
      </table>
      {m && <p className="small muted">{r.year}: {r.total.year.reservations} sales · {eur(r.total.year.volume ?? 0)} · agents {eur(r.total.year.estCommission ?? 0)}</p>}
    </section>
  );
}
