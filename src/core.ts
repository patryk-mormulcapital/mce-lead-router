/**
 * MCE Lead Router – core state machine (pure, no I/O).
 *
 * One LeadState per Pipedrive lead. Every handler takes the current state and an
 * input, and returns the new state plus a list of effects for the caller
 * (Durable Object) to execute: notify agents, set the alarm, set the owner in
 * Pipedrive, trigger the client greeting, alert on-call.
 *
 * Guarantees enforced here (and tested in test/core.test.ts):
 *  - a lead gets at most one owner (first valid accept wins, later accepts are rejected);
 *  - a duplicate "lead received" does nothing;
 *  - an accept after the offer expired is rejected;
 *  - set_owner and trigger_greeting are emitted at most once per lead.
 */

export const EXCLUSIVE_MS = 300_000; // 5 min for the agent picked by rotation (Patryk, 10.12.2026)
export const BROADCAST_MS = 300_000; // 5 min for all other eligible agents (Patryk, 10.12.2026)
/** A lead that arrives when nobody is scheduled waits for the next scheduled slot, but never longer than this. */
export const MAX_QUEUE_MS = 72 * 3_600_000;
/** Leads that waited in the queue (night, nobody scheduled): the picked agent must take AND call within 30 min. */
export const CALL_WINDOW_MS = 30 * 60_000;
/** How often the router looks for the call in Pipedrive during that window. */
export const CALL_CHECK_EVERY_MS = 5 * 60_000;
/** Daytime leads: after "Take lead" the agent must tap "Call" within 5 min, or the lead moves on (Patryk, 10.12.2026). */
export const CALL_TAP_MS = 5 * 60_000;
/** Budget above 1 M EUR: the lead goes to Patryk first, who has 15 min to call (29.12.2026). */
export const VIP_CALL_MS = 15 * 60_000;

export type Phase = "exclusive" | "broadcast";
export type LeadStatus = "queued" | "exclusive" | "broadcast" | "assigned" | "oncall";
export type OfferStatus = "pending" | "accepted" | "declined" | "expired" | "cancelled";
export type Channel = "app" | "whatsapp" | "phone";

export interface Offer {
  id: string;
  agentId: string;
  phase: Phase;
  createdAt: number;
  expiresAt: number;
  status: OfferStatus;
  respondedAt?: number;
}

export interface LeadState {
  leadId: string;
  receivedAt: number;
  status: LeadStatus;
  offers: Offer[];
  ownerId?: string;
  assignedAt?: number;
  /** Last owner sent to Pipedrive (set_owner is emitted only when this changes). */
  ownerSetTo?: string;
  greetingEmitted: boolean;
  clientAckEmitted?: boolean;
  /** The owner must start the call (tap "Call" in the app, or a call logged in Pipedrive) by this time, or the lead moves on. */
  callDeadline?: number;
  callConfirmed?: boolean;
  reclaimedFrom?: string[];
  /**
   * Single-agent desk (NL → Karol, 10.12.2026): no rotation, the lead always stays with this agent.
   * Offers, the dialer and the 5-min call rule still apply, but misses raise an alert instead of moving the lead.
   * The desk's own Zap already introduces the agent to the client, so no greeting or night ack from here.
   */
  stickyAgentId?: string;
  /** Owner keeps the lead even if the call is late (VIP fallback, lead assigned by Patryk): late call = alert only. */
  keepOwner?: boolean;
  /** Budget above 1 M EUR (29.12.2026): Patryk first, then the fallback agent if he does not call in 15 min. */
  vip?: { phase: "oncall" | "fallback" | "released"; fallbackId?: string };
  duplicates: number;
  rejectedAccepts: number;
}

/** Agent ids sorted by rotation priority (best first), already filtered for eligibility. */
export type Candidates = string[];

export type Effect =
  | { type: "notify_offer"; agentId: string; offerId: string; phase: Phase; expiresAt: number }
  | { type: "cancel_offer"; agentId: string; offerId: string }
  | { type: "set_alarm"; at: number }
  | { type: "clear_alarm" }
  | { type: "set_owner"; agentId: string }
  | { type: "trigger_greeting"; agentId: string }
  | { type: "client_ack"; nextContactAt: number }
  | { type: "check_call"; agentId: string; since: number }
  | { type: "notify_assigned"; agentId: string; reason: "vip" | "vip_fallback" | "assigned" }
  | { type: "alert_oncall"; reason: "no_eligible_agent" | "queue_exhausted" | "sticky_not_taken" | "late_call" | "vip_lead" | "vip_fallback" | "vip_no_call" }
  | { type: "event"; name: string; key: string; agentId?: string; data?: Record<string, unknown> };

export interface Result {
  state: LeadState;
  effects: Effect[];
  /** Answer for the caller of accept / decline (shown in the app). */
  reply?: "accepted" | "already_taken" | "offer_expired" | "no_offer" | "declined" | "ignored" | "released" | "assigned" | "no_agent" | "not_allowed";
}

/** Offer ids are unique per lead; a second offer to the same agent in the same phase gets a counter. */
function offerId(s: LeadState, phase: Phase, agentId: string): string {
  const base = `${s.leadId}:${phase}:${agentId}`;
  const n = s.offers.filter((o) => o.id === base || o.id.startsWith(`${base}:`)).length;
  return n === 0 ? base : `${base}:${n + 1}`;
}

function clone(s: LeadState): LeadState {
  return { ...s, offers: s.offers.map((o) => ({ ...o })) };
}

function offeredAgents(s: LeadState): Set<string> {
  return new Set(s.offers.map((o) => o.agentId));
}

function openBroadcast(s: LeadState, at: number, candidates: Candidates, oncallId: string, effects: Effect[]): void {
  const already = offeredAgents(s);
  const targets = candidates.filter((a) => !already.has(a));
  if (targets.length === 0) {
    escalate(s, at, oncallId, "queue_exhausted", effects);
    return;
  }
  s.status = "broadcast";
  const expiresAt = at + BROADCAST_MS;
  for (const agentId of targets) {
    const o: Offer = { id: offerId(s, "broadcast", agentId), agentId, phase: "broadcast", createdAt: at, expiresAt, status: "pending" };
    s.offers.push(o);
    effects.push({ type: "event", name: "offer.created", key: `offer:${o.id}`, agentId });
    effects.push({ type: "notify_offer", agentId, offerId: o.id, phase: "broadcast", expiresAt });
  }
  effects.push({ type: "set_alarm", at: expiresAt });
}

function setOwner(s: LeadState, agentId: string, effects: Effect[]): void {
  if (s.ownerSetTo !== agentId) {
    s.ownerSetTo = agentId;
    effects.push({ type: "set_owner", agentId });
  }
}

function greet(s: LeadState, agentId: string, effects: Effect[]): void {
  if (s.stickyAgentId) return; // the desk's Zap introduces the agent
  if (!s.greetingEmitted) {
    s.greetingEmitted = true;
    effects.push({ type: "trigger_greeting", agentId });
    effects.push({ type: "event", name: "client.greeting_triggered", key: `greet:${s.leadId}`, agentId });
  }
}

function assign(s: LeadState, agentId: string, at: number, effects: Effect[], requireCall = true): void {
  s.ownerId = agentId;
  s.assignedAt = at;
  effects.push({ type: "clear_alarm" });
  setOwner(s, agentId, effects);
  if (!requireCall) {
    // On-call (escalation): no call deadline, greeting right away.
    s.callDeadline = undefined;
    greet(s, agentId, effects);
    return;
  }
  // Night leads keep their 30-min window; daytime leads get 5 min from "Take lead".
  s.callDeadline ??= at + CALL_TAP_MS;
  s.callConfirmed = false;
  // The client is introduced to the agent only once the call has started.
  effects.push({ type: "set_alarm", at: Math.min(at + CALL_CHECK_EVERY_MS, s.callDeadline) });
}

function escalate(s: LeadState, at: number, oncallId: string, reason: "no_eligible_agent" | "queue_exhausted", effects: Effect[]): void {
  if (s.stickyAgentId) {
    // Single-agent desk: the lead stays with its agent; on-call only gets an alert.
    s.status = "assigned";
    effects.push({ type: "event", name: "lead.sticky_assigned", key: `sticky:${s.leadId}`, agentId: s.stickyAgentId, data: { reason } });
    effects.push({ type: "alert_oncall", reason: "sticky_not_taken" });
    s.callDeadline = undefined; // fresh 5 minutes to call from now
    assign(s, s.stickyAgentId, at, effects);
    return;
  }
  s.status = "oncall";
  effects.push({ type: "event", name: "lead.escalated_oncall", key: `oncall:${s.leadId}`, agentId: oncallId, data: { reason } });
  effects.push({ type: "alert_oncall", reason });
  assign(s, oncallId, at, effects, false);
}

function assignVip(s: LeadState, at: number, oncallId: string, effects: Effect[]): void {
  s.status = "assigned";
  s.ownerId = oncallId;
  s.assignedAt = at;
  s.callDeadline = at + VIP_CALL_MS;
  s.callConfirmed = false;
  s.vip = { ...(s.vip ?? {}), phase: "oncall" };
  effects.push({ type: "event", name: "lead.vip_to_oncall", key: `vip:${s.leadId}`, agentId: oncallId });
  effects.push({ type: "clear_alarm" });
  setOwner(s, oncallId, effects);
  effects.push({ type: "alert_oncall", reason: "vip_lead" });
  effects.push({ type: "notify_assigned", agentId: oncallId, reason: "vip" });
  effects.push({ type: "set_alarm", at: Math.min(at + CALL_CHECK_EVERY_MS, s.callDeadline) });
}

function startExclusive(s: LeadState, at: number, agentId: string, effects: Effect[], callWindow = false): void {
  s.status = "exclusive";
  const expiresAt = at + (callWindow ? CALL_WINDOW_MS : EXCLUSIVE_MS);
  if (callWindow) s.callDeadline = expiresAt;
  const o: Offer = { id: offerId(s, "exclusive", agentId), agentId, phase: "exclusive", createdAt: at, expiresAt, status: "pending" };
  s.offers.push(o);
  effects.push({ type: "event", name: "offer.created", key: `offer:${o.id}`, agentId });
  effects.push({ type: "notify_offer", agentId, offerId: o.id, phase: "exclusive", expiresAt: o.expiresAt });
  effects.push({ type: "set_alarm", at: o.expiresAt });
}

/**
 * Nobody eligible right now: wait for the next scheduled slot (agents set their own
 * availability in the app, weekends included); if there is none within 72 h of
 * arrival, the on-call person gets the lead.
 */
function queueOrEscalate(s: LeadState, at: number, nextSlotAt: number | null | undefined, oncallId: string, effects: Effect[]): void {
  if (nextSlotAt != null && nextSlotAt > at && nextSlotAt - s.receivedAt <= MAX_QUEUE_MS) {
    const first = s.status !== "queued";
    s.status = "queued";
    if (first) effects.push({ type: "event", name: "lead.queued", key: `queued:${s.leadId}`, data: { until: nextSlotAt } });
    if (!s.clientAckEmitted && !s.stickyAgentId) {
      s.clientAckEmitted = true;
      effects.push({ type: "client_ack", nextContactAt: nextSlotAt });
    }
    effects.push({ type: "set_alarm", at: nextSlotAt });
    return;
  }
  escalate(s, at, oncallId, "no_eligible_agent", effects);
}

/** A new lead arrives (from the Zap). Duplicate posts are ignored. */
export function receive(
  prev: LeadState | null,
  input: {
    leadId: string;
    at: number;
    candidates: Candidates;
    oncallId: string;
    nextSlotAt?: number | null;
    stickyAgentId?: string;
    /** Budget above 1 M EUR in the form: Patryk first; this agent if he does not call in 15 min. */
    vip?: { fallbackId?: string };
  },
): Result {
  if (prev) {
    const s = clone(prev);
    s.duplicates += 1;
    return {
      state: s,
      effects: [{ type: "event", name: "lead.duplicate_ignored", key: `dup:${s.leadId}:${s.duplicates}` }],
      reply: "ignored",
    };
  }
  const s: LeadState = {
    leadId: input.leadId,
    receivedAt: input.at,
    status: "exclusive",
    offers: [],
    greetingEmitted: false,
    duplicates: 0,
    rejectedAccepts: 0,
    ...(input.stickyAgentId ? { stickyAgentId: input.stickyAgentId } : {}),
  };
  const effects: Effect[] = [{ type: "event", name: "lead.received", key: `recv:${s.leadId}` }];
  if (input.vip && !input.stickyAgentId) {
    s.vip = { phase: "oncall", fallbackId: input.vip.fallbackId };
    // Night: waits for the morning like any lead, then goes to Patryk.
    if (input.nextSlotAt != null && input.nextSlotAt > input.at) queueOrEscalate(s, input.at, input.nextSlotAt, input.oncallId, effects);
    else assignVip(s, input.at, input.oncallId, effects);
    return { state: s, effects };
  }
  const first = input.candidates[0];
  if (first) startExclusive(s, input.at, first, effects);
  else queueOrEscalate(s, input.at, input.nextSlotAt, input.oncallId, effects);
  return { state: s, effects };
}

/**
 * Agent accepts (app tap, WhatsApp link or "press 1"). Calls are serialised by
 * the Durable Object, so the first call that finds a pending, unexpired offer wins.
 */
export function accept(prev: LeadState, input: { agentId: string; at: number; channel: Channel }): Result {
  const s = clone(prev);
  const effects: Effect[] = [];
  const reject = (reply: "already_taken" | "offer_expired" | "no_offer"): Result => {
    s.rejectedAccepts += 1;
    effects.push({
      type: "event",
      name: "offer.accept_rejected",
      key: `accrej:${s.leadId}:${s.rejectedAccepts}`,
      agentId: input.agentId,
      data: { reason: reply, channel: input.channel },
    });
    return { state: s, effects, reply };
  };

  if (s.status === "assigned" || s.status === "oncall") return reject("already_taken");
  const offer =
    s.offers.find((o) => o.agentId === input.agentId && o.phase === s.status && o.status === "pending") ??
    s.offers.find((o) => o.agentId === input.agentId && o.phase === s.status);
  if (!offer) return reject("no_offer");
  if (offer.status !== "pending") return reject(offer.status === "expired" ? "offer_expired" : "no_offer");
  if (input.at >= offer.expiresAt) return reject("offer_expired");

  offer.status = "accepted";
  offer.respondedAt = input.at;
  s.status = "assigned";
  effects.push({ type: "event", name: "offer.accepted", key: `acc:${s.leadId}`, agentId: input.agentId, data: { channel: input.channel, phase: offer.phase } });
  for (const o of s.offers) {
    if (o.status === "pending") {
      o.status = "cancelled";
      effects.push({ type: "cancel_offer", agentId: o.agentId, offerId: o.id });
    }
  }
  assign(s, input.agentId, input.at, effects);
  return { state: s, effects, reply: "accepted" };
}

/** Agent declines. In the exclusive phase the lead moves on at once. */
export function decline(
  prev: LeadState,
  input: { agentId: string; at: number; candidates: Candidates; oncallId: string },
): Result {
  const s = clone(prev);
  const effects: Effect[] = [];
  const offer = s.offers.find((o) => o.agentId === input.agentId && o.phase === s.status && o.status === "pending");
  if (!offer || input.at >= offer.expiresAt) return { state: s, effects, reply: "no_offer" };
  offer.status = "declined";
  offer.respondedAt = input.at;
  effects.push({ type: "event", name: "offer.declined", key: `dec:${offer.id}`, agentId: input.agentId });

  if (s.status === "exclusive") {
    openBroadcast(s, input.at, input.candidates, input.oncallId, effects);
  } else if (s.offers.every((o) => o.phase !== "broadcast" || o.status !== "pending")) {
    effects.push({ type: "clear_alarm" });
    escalate(s, input.at, input.oncallId, "queue_exhausted", effects);
  }
  return { state: s, effects, reply: "declined" };
}

/** The Durable Object alarm fired. Safe to call late, early or twice. */
export function alarm(prev: LeadState, input: { at: number; candidates: Candidates; oncallId: string; nextSlotAt?: number | null }): Result {
  const s = clone(prev);
  const effects: Effect[] = [];
  if (s.status === "assigned" || s.status === "oncall") return { state: s, effects };
  if (s.status === "queued") {
    if (s.vip?.phase === "oncall") {
      assignVip(s, input.at, input.oncallId, effects);
      return { state: s, effects };
    }
    const first = input.candidates[0];
    if (first) startExclusive(s, input.at, first, effects, true);
    else queueOrEscalate(s, input.at, input.nextSlotAt, input.oncallId, effects);
    return { state: s, effects };
  }

  const current = s.offers.filter((o) => o.phase === s.status && o.status === "pending");
  const due = current.filter((o) => input.at >= o.expiresAt);
  if (due.length === 0) {
    const next = Math.min(...current.map((o) => o.expiresAt));
    if (Number.isFinite(next)) effects.push({ type: "set_alarm", at: next });
    return { state: s, effects };
  }
  for (const o of due) {
    o.status = "expired";
    effects.push({ type: "event", name: "offer.expired", key: `exp:${o.id}`, agentId: o.agentId });
    effects.push({ type: "cancel_offer", agentId: o.agentId, offerId: o.id });
  }
  if (s.status === "exclusive") {
    openBroadcast(s, input.at, input.candidates, input.oncallId, effects);
  } else if (current.every((o) => o.status !== "pending")) {
    escalate(s, input.at, input.oncallId, "queue_exhausted", effects);
  }
  return { state: s, effects };
}

/**
 * The owner tapped "Call" in the app (the phone dialer opened with the client's number).
 * Confirms the call at once: client greeting with the agent's name, no more checks.
 * Idempotent; ignored for anyone but the current owner.
 */
export function callStarted(prev: LeadState, input: { agentId: string; at: number }): Result {
  const s = clone(prev);
  const effects: Effect[] = [];
  if ((s.status !== "assigned" && s.status !== "oncall") || s.ownerId !== input.agentId) return { state: s, effects, reply: "ignored" };
  if (s.callConfirmed || s.status === "oncall") return { state: s, effects, reply: "accepted" }; // on-call has no call deadline
  s.callConfirmed = true;
  effects.push({ type: "event", name: "call.started", key: `callok:${s.leadId}`, agentId: input.agentId, data: { afterMs: input.at - (s.assignedAt ?? input.at) } });
  effects.push({ type: "clear_alarm" });
  greet(s, input.agentId, effects);
  return { state: s, effects, reply: "accepted" };
}

/**
 * After acceptance: the router looked in Pipedrive for a call by the owner.
 * Call found -> confirmed, client greeting with the agent's name. Deadline passed without
 * a call -> the lead is taken back (agreed exception, 10.12.2026) and offered to the
 * other agents for 5 minutes, then on-call.
 */
export function callCheck(
  prev: LeadState,
  input: { at: number; callFound: boolean; candidates: Candidates; oncallId: string },
): Result {
  const s = clone(prev);
  const effects: Effect[] = [];
  if (s.status !== "assigned" || s.callDeadline === undefined || s.callConfirmed || !s.ownerId) return { state: s, effects };
  if (input.callFound) {
    s.callConfirmed = true;
    effects.push({ type: "event", name: "call.confirmed", key: `callok:${s.leadId}`, agentId: s.ownerId });
    greet(s, s.ownerId, effects);
    return { state: s, effects };
  }
  if (input.at < s.callDeadline) {
    effects.push({ type: "set_alarm", at: Math.min(input.at + CALL_CHECK_EVERY_MS, s.callDeadline) });
    return { state: s, effects };
  }
  if (s.vip?.phase === "oncall" && s.ownerId === input.oncallId) {
    const fallback = s.vip.fallbackId;
    effects.push({ type: "event", name: "lead.vip_no_call", key: `vipmiss:${s.leadId}`, agentId: s.ownerId });
    if (!fallback || fallback === input.oncallId) {
      effects.push({ type: "alert_oncall", reason: "vip_no_call" });
      s.callDeadline = undefined;
      return { state: s, effects };
    }
    s.vip = { ...s.vip, phase: "fallback" };
    s.ownerId = fallback;
    s.assignedAt = input.at;
    s.callDeadline = input.at + CALL_TAP_MS;
    s.keepOwner = true;
    effects.push({ type: "event", name: "lead.vip_fallback", key: `vipfb:${s.leadId}`, agentId: fallback });
    setOwner(s, fallback, effects);
    effects.push({ type: "alert_oncall", reason: "vip_fallback" });
    effects.push({ type: "notify_assigned", agentId: fallback, reason: "vip_fallback" });
    effects.push({ type: "set_alarm", at: Math.min(input.at + CALL_CHECK_EVERY_MS, s.callDeadline) });
    return { state: s, effects };
  }
  if (s.stickyAgentId || s.keepOwner) {
    // Single-agent desk, VIP fallback or a lead assigned by Patryk: never moved; on-call is alerted and checks stop.
    effects.push({ type: "event", name: "call.late", key: `late:${s.leadId}`, agentId: s.ownerId });
    effects.push({ type: "alert_oncall", reason: "late_call" });
    s.callDeadline = undefined;
    return { state: s, effects };
  }
  const from = s.ownerId;
  effects.push({ type: "event", name: "lead.reclaimed_no_call", key: `reclaim:${s.leadId}:${from}`, agentId: from });
  s.reclaimedFrom = [...(s.reclaimedFrom ?? []), from];
  s.ownerId = undefined;
  s.assignedAt = undefined;
  s.callDeadline = undefined; // the next agent gets 5 min from taking it
  s.status = "exclusive"; // so openBroadcast treats it as the end of the exclusive phase
  setOwner(s, input.oncallId, effects); // out of the first agent's hands while the others decide
  openBroadcast(s, input.at, input.candidates, input.oncallId, effects);
  return { state: s, effects };
}

/**
 * Patryk (on-call) hands a lead he holds back to the queue: normal rotation from now
 * (5-min exclusive offer, broadcast, then on-call again). Only for leads he owns.
 */
export function release(prev: LeadState, input: { at: number; candidates: Candidates; oncallId: string }): Result {
  const s = clone(prev);
  const effects: Effect[] = [];
  if ((s.status !== "assigned" && s.status !== "oncall") || s.ownerId !== input.oncallId) return { state: s, effects, reply: "not_allowed" };
  const first = input.candidates.find((a) => a !== input.oncallId);
  if (!first) return { state: s, effects, reply: "no_agent" };
  effects.push({ type: "event", name: "lead.released", key: `release:${s.leadId}:${s.offers.length}`, agentId: input.oncallId });
  s.ownerId = undefined;
  s.assignedAt = undefined;
  s.callDeadline = undefined;
  s.callConfirmed = false;
  s.keepOwner = false;
  if (s.vip) s.vip = { ...s.vip, phase: "released" };
  effects.push({ type: "clear_alarm" });
  startExclusive(s, input.at, first, effects);
  return { state: s, effects, reply: "released" };
}

/**
 * Patryk (on-call) gives a lead he holds to a chosen agent. The agent has 5 min to tap Call;
 * a late call only raises an alert – the lead is not taken back.
 */
export function assignTo(prev: LeadState, input: { at: number; agentId: string; oncallId: string }): Result {
  const s = clone(prev);
  const effects: Effect[] = [];
  if (s.ownerId !== input.oncallId || (s.status !== "assigned" && s.status !== "oncall")) return { state: s, effects, reply: "not_allowed" };
  if (input.agentId === input.oncallId) return { state: s, effects, reply: "not_allowed" };
  s.status = "assigned";
  s.ownerId = input.agentId;
  s.assignedAt = input.at;
  s.callDeadline = input.at + CALL_TAP_MS;
  s.callConfirmed = false;
  s.keepOwner = true;
  if (s.vip) s.vip = { ...s.vip, phase: "released" };
  effects.push({ type: "event", name: "lead.assigned_by_oncall", key: `assignto:${s.leadId}:${input.agentId}:${input.at}`, agentId: input.agentId });
  effects.push({ type: "clear_alarm" });
  setOwner(s, input.agentId, effects);
  effects.push({ type: "notify_assigned", agentId: input.agentId, reason: "assigned" });
  effects.push({ type: "set_alarm", at: Math.min(input.at + CALL_CHECK_EVERY_MS, s.callDeadline) });
  return { state: s, effects, reply: "assigned" };
}
