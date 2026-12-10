# mce-lead-router

Offers each new Polish form lead to an available MCE agent, records who accepted it and only then sets the owner in Pipedrive. Specification: https://claude.ai/artifact/GwUYdy9kdx9K6BXijuHMqT

Go-live: Monday 4.01.2027. Agents: Dymitr, Mariusz, Renata and Patryk (pool 25 + on-call). Each agent sets their own availability in the app, weekends included; a lead that arrives when nobody is scheduled waits for the next slot (max 72 h, then on-call). App address: agent.mormulcapital.com.

## How a lead flows

Service window 9:00–20:00 Madrid, every day. Night leads (and leads with nobody scheduled) wait in the queue; the client gets a neutral acknowledgement at once (`CLIENT_ACK_WEBHOOK_URL`). When the window opens the first agent has 30 min to take the lead and log a call in Pipedrive; the router checks every 5 min. Call found → the client gets the agent introduction. No call by the deadline → the lead is taken back (agreed exception) and offered to the others for 5 min, then on-call.

Daytime: Exclusive offer 5 min to the agent furthest behind their monthly pool (`src/rotation.ts`) → broadcast 5 min to the other eligible agents → on-call (Patryk). The owner is set in Pipedrive and the client greeting is triggered only after acceptance, each at most once.

## Layout

| Path | What |
| --- | --- |
| `src/core.ts` | Pure state machine (receive, accept, decline, alarm) |
| `src/rotation.ts` | Pool-based rotation |
| `src/eligibility.ts` | Who may get an offer now: pilot, available, language, schedule (Madrid time), absence, overdue limit, pool; next scheduled slot |
| `src/levels.ts` | Desk model: levels L1–L3, monthly pools, quarterly review (promotion, demotion, warnings, 90-day review) |
| `seed/pilot-2027-01.sql` | Pilot agents, starting levels, Patryk's pool |
| `src/lead-router.ts` | Durable Object, one per lead: serialises requests, timers as alarms, mirrors to D1, retries Pipedrive / greeting every 60 s |
| `src/index.ts` | HTTP API (Hono) |
| `migrations/` | D1 schema |
| `test/` | Unit tests (`core`) and Worker tests with D1 + Durable Object, outbound calls mocked (`worker`) |

## API

| Method | Path | Auth |
| --- | --- | --- |
| POST | `/webhooks/lead` `{leadId, source, language}` | header `x-router-secret` (Zapier) |
| GET | `/api/me/offers` | Cloudflare Access e-mail |
| POST | `/api/offers/:leadId/accept` `{channel}` | Cloudflare Access e-mail |
| POST | `/api/offers/:leadId/decline` | Cloudflare Access e-mail |

Before deploying (stage 3): verify the Cloudflare Access JWT (`cf-access-jwt-assertion`), not only the e-mail header.

## Agent app

`app/` – React PWA (Status: availability, pause, pool, my leads · Offer: countdown, Take / Decline · Your lead: Call, Open in Pipedrive · Schedule: weekly hours, days off). Built into `dist/` and served by the same Worker at agent.mormulcapital.com behind Cloudflare Access (JWT verified with `ACCESS_TEAM_DOMAIN` + `ACCESS_AUD`).

Local: `.dev.vars` with `ROUTER_SECRET` and `DEV_TRUST_EMAIL_HEADER="1"`, then `npm run dev`.

Deploy: GitHub Actions on push to `main` (tests, D1 migrations, `wrangler deploy`); needs repo secrets `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and the real `database_id` in `wrangler.toml`.

## Run

```bash
npm install
npm test            # 48 tests: core + worker (local D1 and Durable Object, no network)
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
