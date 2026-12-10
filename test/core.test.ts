import { describe, expect, it } from "vitest";
import { accept, alarm, callCheck, callStarted, decline, receive, BROADCAST_MS, CALL_TAP_MS, CALL_WINDOW_MS, EXCLUSIVE_MS, type Effect, type LeadState } from "../src/core";

const MARIUSZ = "35093978";
const DYMITR = "33817340";
const RENATA = "31328920";
const PATRYK = "30170279"; // on-call
const LEAD = "test-lead-0001";
const T0 = Date.parse("2026-12-14T10:15:00+01:00");

const ofType = <T extends Effect["type"]>(effects: Effect[], type: T) =>
  effects.filter((e): e is Extract<Effect, { type: T }> => e.type === type);

/** Collects every effect of a sequence of steps, to check "at most once" rules across the whole flow. */
function journal() {
  const all: Effect[] = [];
  return {
    add<R extends { effects: Effect[] }>(r: R): R {
      all.push(...r.effects);
      return r;
    },
    count: (type: Effect["type"]) => all.filter((e) => e.type === type).length,
    all,
  };
}

describe("first scenario: agent 1 lets it expire, agent 2 accepts, owner set once", () => {
  it("assigns the lead to the second agent and sets the owner exactly once", () => {
    const j = journal();
    let s: LeadState = j.add(receive(null, { leadId: LEAD, at: T0, candidates: [MARIUSZ, DYMITR], oncallId: PATRYK })).state;

    expect(s.status).toBe("exclusive");
    const first = ofType(j.all, "notify_offer");
    expect(first).toHaveLength(1);
    expect(first[0]?.agentId).toBe(MARIUSZ);

    // Mariusz does nothing; the 2-minute alarm fires.
    const r1 = j.add(alarm(s, { at: T0 + EXCLUSIVE_MS, candidates: [MARIUSZ, DYMITR], oncallId: PATRYK }));
    s = r1.state;
    expect(s.status).toBe("broadcast");
    expect(ofType(r1.effects, "notify_offer").map((e) => e.agentId)).toEqual([DYMITR]); // Mariusz is not offered again
    expect(ofType(r1.effects, "set_alarm")[0]?.at).toBe(T0 + EXCLUSIVE_MS + BROADCAST_MS);

    // Dymitr accepts 30 s into the broadcast.
    const r2 = j.add(accept(s, { agentId: DYMITR, at: T0 + EXCLUSIVE_MS + 30_000, channel: "app" }));
    s = r2.state;
    expect(r2.reply).toBe("accepted");
    expect(s.status).toBe("assigned");
    expect(s.ownerId).toBe(DYMITR);
    expect(ofType(r2.effects, "set_owner")).toEqual([{ type: "set_owner", agentId: DYMITR }]);

    // The broadcast alarm may still fire (it was set before the accept): nothing must change.
    const r3 = j.add(alarm(s, { at: T0 + EXCLUSIVE_MS + BROADCAST_MS, candidates: [MARIUSZ, DYMITR], oncallId: PATRYK }));
    expect(r3.effects).toEqual([]);
    expect(j.count("trigger_greeting")).toBe(0); // client is introduced only once the call starts

    // Dymitr taps "Call" (twice – the second tap changes nothing).
    s = j.add(callStarted(s, { agentId: DYMITR, at: T0 + EXCLUSIVE_MS + 60_000 })).state;
    j.add(callStarted(s, { agentId: DYMITR, at: T0 + EXCLUSIVE_MS + 70_000 }));

    expect(j.count("set_owner")).toBe(1);
    expect(j.count("trigger_greeting")).toBe(1);
    expect(j.count("alert_oncall")).toBe(0);
  });
});

describe("no double assignment, no double greeting", () => {
  const start = () => receive(null, { leadId: LEAD, at: T0, candidates: [MARIUSZ, DYMITR], oncallId: PATRYK }).state;

  it("a late accept from agent 1 after agent 2 took the lead is rejected", () => {
    let s = alarm(start(), { at: T0 + EXCLUSIVE_MS, candidates: [MARIUSZ, DYMITR], oncallId: PATRYK }).state;
    s = accept(s, { agentId: DYMITR, at: T0 + EXCLUSIVE_MS + 5_000, channel: "app" }).state;
    const late = accept(s, { agentId: MARIUSZ, at: T0 + EXCLUSIVE_MS + 6_000, channel: "whatsapp" });
    expect(late.reply).toBe("already_taken");
    expect(ofType(late.effects, "set_owner")).toHaveLength(0);
    expect(ofType(late.effects, "trigger_greeting")).toHaveLength(0);
    expect(late.state.ownerId).toBe(DYMITR);
  });

  it("an accept after the 2 minutes, before the alarm is processed, is rejected", () => {
    const r = accept(start(), { agentId: MARIUSZ, at: T0 + EXCLUSIVE_MS + 1, channel: "app" });
    expect(r.reply).toBe("offer_expired");
    expect(r.state.status).toBe("exclusive");
    expect(ofType(r.effects, "set_owner")).toHaveLength(0);
  });

  it("a repeated webhook for the same lead creates no new offer", () => {
    const s = start();
    const dup = receive(s, { leadId: LEAD, at: T0 + 2_000, candidates: [MARIUSZ, DYMITR], oncallId: PATRYK });
    expect(dup.reply).toBe("ignored");
    expect(dup.effects.map((e) => e.type)).toEqual(["event"]);
    expect(dup.state.offers).toHaveLength(1);
  });

  it("tap in the app and 'press 1' at the same moment give one owner and one greeting", () => {
    const j = journal();
    let s = start();
    const a = j.add(accept(s, { agentId: MARIUSZ, at: T0 + 10_000, channel: "app" }));
    s = a.state;
    const b = j.add(accept(s, { agentId: MARIUSZ, at: T0 + 10_000, channel: "phone" }));
    expect(a.reply).toBe("accepted");
    expect(b.reply).toBe("already_taken");
    j.add(callStarted(s, { agentId: MARIUSZ, at: T0 + 20_000 }));
    expect(j.count("set_owner")).toBe(1);
    expect(j.count("trigger_greeting")).toBe(1);
  });

  it("two agents accepting the same broadcast at the same millisecond: first processed wins", () => {
    const candidates = [MARIUSZ, DYMITR, RENATA];
    let s = receive(null, { leadId: LEAD, at: T0, candidates, oncallId: PATRYK }).state;
    s = decline(s, { agentId: MARIUSZ, at: T0 + 1_000, candidates, oncallId: PATRYK }).state;
    const at = T0 + 20_000;
    const j = journal();
    const d = j.add(accept(s, { agentId: DYMITR, at, channel: "app" }));
    const r = j.add(accept(d.state, { agentId: RENATA, at, channel: "app" }));
    expect(d.reply).toBe("accepted");
    expect(r.reply).toBe("already_taken");
    expect(r.state.ownerId).toBe(DYMITR);
    expect(j.count("set_owner")).toBe(1);
    // Renata's pending broadcast offer was withdrawn when Dymitr accepted.
    expect(ofType(d.effects, "cancel_offer").map((e) => e.agentId)).toEqual([RENATA]);
  });

  it("the alarm firing twice does not expire anything twice", () => {
    const first = alarm(start(), { at: T0 + EXCLUSIVE_MS, candidates: [MARIUSZ, DYMITR], oncallId: PATRYK });
    const second = alarm(first.state, { at: T0 + EXCLUSIVE_MS + 10, candidates: [MARIUSZ, DYMITR], oncallId: PATRYK });
    expect(ofType(second.effects, "notify_offer")).toHaveLength(0);
    expect(second.effects.filter((e) => e.type === "event")).toHaveLength(0);
    expect(ofType(second.effects, "set_alarm")[0]?.at).toBe(T0 + EXCLUSIVE_MS + BROADCAST_MS);
  });
});

describe("escalation to on-call", () => {
  it("no eligible agent: the lead goes straight to on-call", () => {
    const r = receive(null, { leadId: LEAD, at: T0, candidates: [], oncallId: PATRYK });
    expect(r.state.status).toBe("oncall");
    expect(r.state.ownerId).toBe(PATRYK);
    expect(ofType(r.effects, "alert_oncall")[0]?.reason).toBe("no_eligible_agent");
    expect(ofType(r.effects, "set_owner")).toEqual([{ type: "set_owner", agentId: PATRYK }]);
  });

  it("nobody takes it in 5 minutes: on-call after the broadcast", () => {
    const c = [MARIUSZ, DYMITR];
    let s = receive(null, { leadId: LEAD, at: T0, candidates: c, oncallId: PATRYK }).state;
    s = alarm(s, { at: T0 + EXCLUSIVE_MS, candidates: c, oncallId: PATRYK }).state;
    const r = alarm(s, { at: T0 + EXCLUSIVE_MS + BROADCAST_MS, candidates: c, oncallId: PATRYK });
    expect(r.state.status).toBe("oncall");
    expect(r.state.ownerId).toBe(PATRYK);
    expect(ofType(r.effects, "alert_oncall")[0]?.reason).toBe("queue_exhausted");
  });

  it("both agents decline: on-call without waiting", () => {
    const c = [MARIUSZ, DYMITR];
    let s = receive(null, { leadId: LEAD, at: T0, candidates: c, oncallId: PATRYK }).state;
    s = decline(s, { agentId: MARIUSZ, at: T0 + 5_000, candidates: c, oncallId: PATRYK }).state;
    expect(s.status).toBe("broadcast");
    const r = decline(s, { agentId: DYMITR, at: T0 + 9_000, candidates: c, oncallId: PATRYK });
    expect(r.state.status).toBe("oncall");
    expect(r.state.ownerId).toBe(PATRYK);
  });

  it("a decline from the only candidate goes to on-call, not back to the same agent", () => {
    const c = [MARIUSZ];
    const s = receive(null, { leadId: LEAD, at: T0, candidates: c, oncallId: PATRYK }).state;
    const r = decline(s, { agentId: MARIUSZ, at: T0 + 3_000, candidates: c, oncallId: PATRYK });
    expect(r.state.status).toBe("oncall");
    expect(ofType(r.effects, "notify_offer")).toHaveLength(0);
  });
});

describe("leads outside everyone's schedule wait for the next slot", () => {
  const SAT = Date.parse("2027-01-09T23:30:00+01:00");
  const MON_10 = Date.parse("2027-01-11T10:00:00+01:00");

  it("queues the lead and offers it when the first slot opens", () => {
    const r = receive(null, { leadId: LEAD, at: SAT, candidates: [], oncallId: PATRYK, nextSlotAt: MON_10 });
    expect(r.state.status).toBe("queued");
    expect(ofType(r.effects, "set_alarm")[0]?.at).toBe(MON_10);
    expect(ofType(r.effects, "set_owner")).toHaveLength(0);
    expect(accept(r.state, { agentId: MARIUSZ, at: SAT + 1, channel: "app" }).reply).toBe("no_offer");

    const opened = alarm(r.state, { at: MON_10, candidates: [MARIUSZ, DYMITR], oncallId: PATRYK });
    expect(opened.state.status).toBe("exclusive");
    expect(ofType(opened.effects, "notify_offer").map((e) => e.agentId)).toEqual([MARIUSZ]);
  });

  it("if the slot opens but nobody is available, it waits for the next one", () => {
    const q = receive(null, { leadId: LEAD, at: SAT, candidates: [], oncallId: PATRYK, nextSlotAt: MON_10 }).state;
    const again = alarm(q, { at: MON_10, candidates: [], oncallId: PATRYK, nextSlotAt: MON_10 + 3_600_000 });
    expect(again.state.status).toBe("queued");
    expect(again.effects.filter((e) => e.type === "event")).toHaveLength(0); // "queued" logged once
  });

  it("no slot within 72 h of arrival: on-call gets it", () => {
    const r = receive(null, { leadId: LEAD, at: SAT, candidates: [], oncallId: PATRYK, nextSlotAt: SAT + 80 * 3_600_000 });
    expect(r.state.status).toBe("oncall");
    expect(r.state.ownerId).toBe(PATRYK);
  });
});

describe("night leads: 30 minutes to take and call, otherwise the lead moves on", () => {
  const NIGHT = Date.parse("2027-01-12T23:10:00+01:00");
  const NINE = Date.parse("2027-01-13T09:00:00+01:00");
  const c = [MARIUSZ, DYMITR];

  const morning = () => {
    const q = receive(null, { leadId: LEAD, at: NIGHT, candidates: [], oncallId: PATRYK, nextSlotAt: NINE });
    return { queued: q, opened: alarm(q.state, { at: NINE, candidates: c, oncallId: PATRYK }) };
  };

  it("at night the client gets a neutral acknowledgement at once, no agent is notified", () => {
    const { queued } = morning();
    expect(ofType(queued.effects, "client_ack")).toEqual([{ type: "client_ack", nextContactAt: NINE }]);
    expect(ofType(queued.effects, "notify_offer")).toHaveLength(0);
  });

  it("at 9:00 the first agent gets 30 minutes, not 5", () => {
    const { opened } = morning();
    expect(ofType(opened.effects, "notify_offer")[0]?.expiresAt).toBe(NINE + CALL_WINDOW_MS);
  });

  it("take + call within 30 min: owner set at take, agent introduced to the client only after the call", () => {
    const j = journal();
    const { opened } = morning();
    const taken = j.add(accept(opened.state, { agentId: MARIUSZ, at: NINE + 2 * 60_000, channel: "app" }));
    expect(ofType(taken.effects, "set_owner")).toEqual([{ type: "set_owner", agentId: MARIUSZ }]);
    expect(ofType(taken.effects, "trigger_greeting")).toHaveLength(0);

    const notYet = j.add(callCheck(taken.state, { at: NINE + 7 * 60_000, callFound: false, candidates: c, oncallId: PATRYK }));
    expect(ofType(notYet.effects, "set_alarm")[0]?.at).toBe(NINE + 12 * 60_000);

    const called = j.add(callCheck(notYet.state, { at: NINE + 12 * 60_000, callFound: true, candidates: c, oncallId: PATRYK }));
    expect(called.state.callConfirmed).toBe(true);
    expect(ofType(called.effects, "trigger_greeting")).toEqual([{ type: "trigger_greeting", agentId: MARIUSZ }]);
    expect(j.count("set_owner")).toBe(1);
  });

  it("taken but no call by 9:30: lead taken back, offered to the others for 5 min, first agent excluded", () => {
    const { opened } = morning();
    const taken = accept(opened.state, { agentId: MARIUSZ, at: NINE + 60_000, channel: "app" }).state;
    const r = callCheck(taken, { at: NINE + CALL_WINDOW_MS, callFound: false, candidates: c, oncallId: PATRYK });
    expect(r.state.status).toBe("broadcast");
    expect(r.state.ownerId).toBeUndefined();
    expect(r.state.reclaimedFrom).toEqual([MARIUSZ]);
    expect(ofType(r.effects, "set_owner")).toEqual([{ type: "set_owner", agentId: PATRYK }]);
    expect(ofType(r.effects, "notify_offer").map((e) => e.agentId)).toEqual([DYMITR]);

    // Dymitr takes it: daytime rules (5 min to tap Call), introduced when he calls.
    const d = accept(r.state, { agentId: DYMITR, at: NINE + CALL_WINDOW_MS + 60_000, channel: "app" });
    expect(ofType(d.effects, "set_owner")).toEqual([{ type: "set_owner", agentId: DYMITR }]);
    expect(d.state.callDeadline).toBe(NINE + CALL_WINDOW_MS + 60_000 + CALL_TAP_MS);
    const call = callStarted(d.state, { agentId: DYMITR, at: NINE + CALL_WINDOW_MS + 90_000 });
    expect(ofType(call.effects, "trigger_greeting")).toEqual([{ type: "trigger_greeting", agentId: DYMITR }]);
  });

  it("nobody takes it in 30 minutes: normal broadcast, then on-call", () => {
    const { opened } = morning();
    const b = alarm(opened.state, { at: NINE + CALL_WINDOW_MS, candidates: c, oncallId: PATRYK });
    expect(b.state.status).toBe("broadcast");
    const o = alarm(b.state, { at: NINE + CALL_WINDOW_MS + BROADCAST_MS, candidates: c, oncallId: PATRYK });
    expect(o.state.ownerId).toBe(PATRYK);
  });

});

describe("daytime leads: tap Call within 5 minutes of taking the lead (Patryk, 10.12.2026)", () => {
  const c = [MARIUSZ, DYMITR, RENATA];
  const taken = () => {
    const s = receive(null, { leadId: LEAD, at: T0, candidates: c, oncallId: PATRYK }).state;
    return accept(s, { agentId: MARIUSZ, at: T0 + 60_000, channel: "app" });
  };

  it("accept: owner set, no greeting yet, 5-minute call deadline", () => {
    const a = taken();
    expect(ofType(a.effects, "set_owner")).toEqual([{ type: "set_owner", agentId: MARIUSZ }]);
    expect(ofType(a.effects, "trigger_greeting")).toHaveLength(0);
    expect(a.state.callDeadline).toBe(T0 + 60_000 + CALL_TAP_MS);
    expect(ofType(a.effects, "set_alarm").at(-1)?.at).toBe(T0 + 60_000 + CALL_TAP_MS);
  });

  it("tap Call in time: call confirmed, greeting once, later check does nothing", () => {
    const a = taken();
    const t = callStarted(a.state, { agentId: MARIUSZ, at: T0 + 90_000 });
    expect(t.reply).toBe("accepted");
    expect(t.state.callConfirmed).toBe(true);
    expect(ofType(t.effects, "trigger_greeting")).toEqual([{ type: "trigger_greeting", agentId: MARIUSZ }]);
    const late = callCheck(t.state, { at: T0 + 60_000 + CALL_TAP_MS, callFound: false, candidates: c, oncallId: PATRYK });
    expect(late.effects).toEqual([]);
    expect(late.state.ownerId).toBe(MARIUSZ);
  });

  it("no tap and no call in Pipedrive after 5 minutes: the lead goes to the other agents", () => {
    const a = taken();
    const r = callCheck(a.state, { at: T0 + 60_000 + CALL_TAP_MS, callFound: false, candidates: c, oncallId: PATRYK });
    expect(r.state.status).toBe("broadcast");
    expect(r.state.reclaimedFrom).toEqual([MARIUSZ]);
    expect(ofType(r.effects, "notify_offer").map((e) => e.agentId)).toEqual([DYMITR, RENATA]);
    // A tap after the lead moved on is ignored.
    expect(callStarted(r.state, { agentId: MARIUSZ, at: T0 + 60_000 + CALL_TAP_MS + 5_000 }).reply).toBe("ignored");
  });

  it("a call logged in Pipedrive (without the app) also counts", () => {
    const a = taken();
    const r = callCheck(a.state, { at: T0 + 60_000 + CALL_TAP_MS, callFound: true, candidates: c, oncallId: PATRYK });
    expect(r.state.callConfirmed).toBe(true);
    expect(r.state.ownerId).toBe(MARIUSZ);
  });

  it("only the owner can start the call; on-call has no deadline", () => {
    const a = taken();
    expect(callStarted(a.state, { agentId: DYMITR, at: T0 + 90_000 }).reply).toBe("ignored");
    const o = receive(null, { leadId: LEAD, at: T0, candidates: [], oncallId: PATRYK });
    expect(o.state.callDeadline).toBeUndefined();
    expect(callStarted(o.state, { agentId: PATRYK, at: T0 + 1_000 }).reply).toBe("accepted");
  });
});

describe("NL desk: single agent, no rotation, the lead always stays with Karol (Patryk, 10.12.2026)", () => {
  const KAROL = "34256295";
  const start = () => receive(null, { leadId: LEAD, at: T0, candidates: [KAROL], oncallId: PATRYK, stickyAgentId: KAROL });

  it("offered to Karol; taken -> call rule applies, no greeting from the router (NL Zap introduces him)", () => {
    const r = start();
    expect(ofType(r.effects, "notify_offer").map((e) => e.agentId)).toEqual([KAROL]);
    const a = accept(r.state, { agentId: KAROL, at: T0 + 30_000, channel: "app" });
    expect(a.state.callDeadline).toBe(T0 + 30_000 + CALL_TAP_MS);
    const c = callStarted(a.state, { agentId: KAROL, at: T0 + 40_000 });
    expect(c.state.callConfirmed).toBe(true);
    expect(ofType(c.effects, "trigger_greeting")).toHaveLength(0);
  });

  it("not taken in 5 min: still assigned to Karol, alert to on-call, never to Patryk as owner", () => {
    const r = alarm(start().state, { at: T0 + EXCLUSIVE_MS, candidates: [KAROL], oncallId: PATRYK });
    expect(r.state.status).toBe("assigned");
    expect(r.state.ownerId).toBe(KAROL);
    expect(ofType(r.effects, "set_owner")).toEqual([{ type: "set_owner", agentId: KAROL }]);
    expect(ofType(r.effects, "alert_oncall")).toEqual([{ type: "alert_oncall", reason: "sticky_not_taken" }]);
    expect(r.state.callDeadline).toBe(T0 + EXCLUSIVE_MS + CALL_TAP_MS);
  });

  it("declined: stays with Karol", () => {
    const r = decline(start().state, { agentId: KAROL, at: T0 + 10_000, candidates: [KAROL], oncallId: PATRYK });
    expect(r.state.ownerId).toBe(KAROL);
  });

  it("no Call tap in 5 min: alert only, the lead is not moved", () => {
    const a = accept(start().state, { agentId: KAROL, at: T0 + 30_000, channel: "app" });
    const r = callCheck(a.state, { at: T0 + 30_000 + CALL_TAP_MS, callFound: false, candidates: [KAROL], oncallId: PATRYK });
    expect(r.state.ownerId).toBe(KAROL);
    expect(r.state.status).toBe("assigned");
    expect(ofType(r.effects, "alert_oncall")).toEqual([{ type: "alert_oncall", reason: "late_call" }]);
    expect(ofType(r.effects, "set_owner")).toHaveLength(0);
    expect(ofType(r.effects, "notify_offer")).toHaveLength(0);
  });

  it("night: queued without the neutral ack (NL Zap already texts the client)", () => {
    const r = receive(null, { leadId: LEAD, at: T0, candidates: [], oncallId: PATRYK, nextSlotAt: T0 + 3_600_000, stickyAgentId: KAROL });
    expect(r.state.status).toBe("queued");
    expect(ofType(r.effects, "client_ack")).toHaveLength(0);
  });
});
