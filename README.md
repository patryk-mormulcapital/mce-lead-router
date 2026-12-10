# mce-lead-router

Offers each new Polish form lead to an available MCE agent, records who accepted it and only then sets the owner in Pipedrive. Specification: https://claude.ai/artifact/GwUYdy9kdx9K6BXijuHMqT

Go-live: Monday 4.01.2027 (pilot: Dymitr and Mariusz, Mon–Fri 10:00–19:00 Europe/Madrid). App address from stage 3: agent.mormulcapital.com.

## How a lead flows

Exclusive offer 5 min to the agent furthest behind their monthly pool (`src/rotation.ts`) → broadcast 5 min to the other eligible agents → on-call (Patryk). The owner is set in Pipedrive and the client greeting is triggered only after acceptance, each at most once.

## Layout

| Path | What |
| --- | --- |
| `src/core.ts` | Pure state machine (receive, accept, decline, alarm) |
| `src/rotation.ts` | Pool-based rotation |
| `src/eligibility.ts` | Who may get an offer now: pilot, available, language, schedule (Madrid time), absence, overdue limit, pool |
| `src/lead-router.ts` | Durable Object, one per lead: serialises requests, timers as alarms, mirrors to D1, retries Pipedrive / greeting every 60 s |
| `src/index.ts` | HTTP API (Hono) |
| `migrations/0001_init.sql` | D1 schema |
| `test/` | Unit tests (`core`) and Worker tests with D1 + Durable Object, outbound calls mocked (`worker`) |

## API

| Method | Path | Auth |
| --- | --- | --- |
| POST | `/webhooks/lead` `{leadId, source, language}` | header `x-router-secret` (Zapier) |
| GET | `/api/me/offers` | Cloudflare Access e-mail |
| POST | `/api/offers/:leadId/accept` `{channel}` | Cloudflare Access e-mail |
| POST | `/api/offers/:leadId/decline` | Cloudflare Access e-mail |

Before deploying (stage 3): verify the Cloudflare Access JWT (`cf-access-jwt-assertion`), not only the e-mail header.

## Run

```bash
npm install
npm test            # 21 tests: core + worker (local D1 and Durable Object, no network)
npm run typecheck
```

Local server:

```bash
npx wrangler d1 migrations apply mce-lead-router --local
echo 'ROUTER_SECRET="dev-secret"' > .dev.vars
npx wrangler dev
```

## Configuration

Vars in `wrangler.toml`: `ONCALL_AGENT_ID` (30170279), `PIPEDRIVE_API_BASE`, `ALLOW_TEST_CLOCK` (must stay "0" in production).
Secrets: `ROUTER_SECRET`, `PIPEDRIVE_TOKEN`. Optional Zapier Catch Hooks: `GREETING_WEBHOOK_URL`, `OFFER_WEBHOOK_URL`, `ONCALL_WEBHOOK_URL`.
Without `PIPEDRIVE_TOKEN` or a hook URL the router skips that call (local development).
