import type { LeadRouter } from "./lead-router";

export interface Env {
  DB: D1Database;
  LEAD_ROUTER: DurableObjectNamespace<LeadRouter>;
  ONCALL_AGENT_ID: string;
  /** Who gets a lead over 1 M EUR when Patryk does not call within 15 min (default Dymitr). */
  VIP_FALLBACK_AGENT_ID?: string;
  PIPEDRIVE_API_BASE: string;
  ALLOW_TEST_CLOCK: string;
  ROUTER_SECRET: string;
  PIPEDRIVE_TOKEN?: string;
  /** Pipedrive deal field key with the exact agent commission (EUR); empty = estimates only. */
  AGENT_COMMISSION_FIELD?: string;
  GREETING_WEBHOOK_URL?: string;
  OFFER_WEBHOOK_URL?: string;
  ONCALL_WEBHOOK_URL?: string;
  CLIENT_ACK_WEBHOOK_URL?: string;
  /** Cloudflare Access: team domain (e.g. mce.cloudflareaccess.com) and the application AUD tag. */
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  /** "1" only in local dev / tests: trust cf-access-authenticated-user-email without a JWT. */
  DEV_TRUST_EMAIL_HEADER?: string;
}
