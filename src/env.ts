import type { LeadRouter } from "./lead-router";

export interface Env {
  DB: D1Database;
  LEAD_ROUTER: DurableObjectNamespace<LeadRouter>;
  ONCALL_AGENT_ID: string;
  PIPEDRIVE_API_BASE: string;
  ALLOW_TEST_CLOCK: string;
  ROUTER_SECRET: string;
  PIPEDRIVE_TOKEN?: string;
  GREETING_WEBHOOK_URL?: string;
  OFFER_WEBHOOK_URL?: string;
  ONCALL_WEBHOOK_URL?: string;
  CLIENT_ACK_WEBHOOK_URL?: string;
}
