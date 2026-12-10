-- MCE Lead Router – initial schema (stage 2). No client phone numbers or e-mails are stored.
CREATE TABLE agents (
  id TEXT PRIMARY KEY,                 -- Pipedrive user id
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,          -- company Google account, matched to Cloudflare Access
  languages TEXT NOT NULL DEFAULT '["pl"]', -- JSON array
  status TEXT NOT NULL DEFAULT 'offline' CHECK (status IN ('available','paused','offline')),
  pause_until INTEGER,                 -- ms epoch
  overdue_limit INTEGER,               -- NULL = no limit yet
  overdue_count INTEGER NOT NULL DEFAULT 0, -- refreshed from Pipedrive (stage 7)
  pilot INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE schedules (
  agent_id TEXT NOT NULL REFERENCES agents(id),
  weekday INTEGER NOT NULL CHECK (weekday BETWEEN 1 AND 7), -- 1 = Monday
  start_min INTEGER NOT NULL,          -- minutes from midnight, Europe/Madrid
  end_min INTEGER NOT NULL,
  valid_from TEXT NOT NULL,            -- YYYY-MM-DD
  valid_to TEXT                        -- NULL = open-ended
);

CREATE TABLE absences (
  agent_id TEXT NOT NULL REFERENCES agents(id),
  from_date TEXT NOT NULL,
  to_date TEXT NOT NULL,
  reason TEXT
);

CREATE TABLE pools (
  agent_id TEXT NOT NULL REFERENCES agents(id),
  month TEXT NOT NULL,                 -- YYYY-MM
  base_limit INTEGER NOT NULL,
  base_hours INTEGER NOT NULL DEFAULT 40,
  computed_limit INTEGER NOT NULL,
  PRIMARY KEY (agent_id, month)
);

CREATE TABLE hour_weights (
  weekday INTEGER NOT NULL,
  hour INTEGER NOT NULL,
  weight REAL NOT NULL,
  PRIMARY KEY (weekday, hour)
);

CREATE TABLE leads (
  pipedrive_lead_id TEXT PRIMARY KEY,
  received_at INTEGER NOT NULL,
  source TEXT,
  language TEXT NOT NULL DEFAULT 'pl',
  state TEXT NOT NULL,
  owner_agent_id TEXT,
  assigned_at INTEGER,
  is_spam INTEGER NOT NULL DEFAULT 0   -- set later from Pipedrive archive reason; spam does not count to pools
);

CREATE TABLE offers (
  id TEXT PRIMARY KEY,                 -- <leadId>:<phase>:<agentId>
  lead_id TEXT NOT NULL REFERENCES leads(pipedrive_lead_id),
  agent_id TEXT NOT NULL,
  phase TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  responded_at INTEGER
);
CREATE INDEX offers_agent_status ON offers(agent_id, status);

CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lead_id TEXT,
  agent_id TEXT,
  type TEXT NOT NULL,
  payload TEXT,
  at INTEGER NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE
);
CREATE INDEX events_lead ON events(lead_id);

CREATE TABLE push_subscriptions (
  agent_id TEXT NOT NULL REFERENCES agents(id),
  endpoint TEXT PRIMARY KEY,
  keys TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
