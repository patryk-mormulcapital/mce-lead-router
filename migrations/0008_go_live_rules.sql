-- Rules from 29.12.2026 for the go-live on 4.01.2027.

-- Equal start: every PL agent on L1 from 4.01.2027 (Dymitr and Mariusz were set to L2 earlier).
UPDATE agent_levels SET level = 'L1' WHERE desk = 'PL' AND valid_from = '2027-01-04';
INSERT OR IGNORE INTO agent_levels (agent_id, desk, level, valid_from) VALUES
  ('33817340', 'PL', 'L1', '2027-01-04'),
  ('35093978', 'PL', 'L1', '2027-01-04'),
  ('31328920', 'PL', 'L1', '2027-01-04');

-- Patryk has no pool of his own: he takes the overflow, leads nobody took or called, leads over 1 M EUR
-- and leads when no agent is working.
DELETE FROM pools WHERE agent_id = '30170279';

-- UA/RU leads go to Dymitr (sticky, 20.12.2026).
UPDATE agents SET languages = '["pl","ru","uk"]' WHERE id = '33817340';

-- Results of the Pipedrive checks per agent (refreshed by the cron job, one agent at a time).
CREATE TABLE agent_checks (
  agent_id TEXT PRIMARY KEY,
  checked_at INTEGER NOT NULL,
  no_step_deals INTEGER NOT NULL DEFAULT 0,      -- open Purchase deals without a next step for more than 7 days
  missing_res_fields INTEGER NOT NULL DEFAULT 0, -- deals from Reservation with incomplete transaction fields
  details TEXT,                                  -- JSON: deal ids per problem (no client names)
  live TEXT                                      -- JSON: rating points for the current period so far
);

-- Bi-weekly rating (from 4.01.2027, periods of 14 days). 11 points: 10 automatic + 1 by Paulina.
CREATE TABLE ratings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL,
  period_start TEXT NOT NULL,      -- YYYY-MM-DD (Monday)
  period_end TEXT NOT NULL,        -- YYYY-MM-DD (Sunday, inclusive)
  points TEXT NOT NULL,            -- JSON array of the automatic points
  manual_ok INTEGER,               -- point 11: 1 = 3 of 3 cases fine, 0 = not, NULL = not checked
  manual_note TEXT,
  score REAL,                      -- share of points met, 0..1
  color TEXT,                      -- green | yellow | red
  status TEXT NOT NULL DEFAULT 'draft', -- draft | final
  computed_at INTEGER NOT NULL,
  finalized_at INTEGER,
  finalized_by TEXT,
  bonus_status TEXT,               -- NULL | due | done | none_left
  UNIQUE (agent_id, period_start)
);

-- Sanctions (no money penalties): talk, pool cut 20% for a month, a week without new leads, review.
CREATE TABLE sanctions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL,
  kind TEXT NOT NULL,              -- talk | pool_cut | no_leads | review
  from_date TEXT NOT NULL,
  to_date TEXT NOT NULL,
  rating_id INTEGER,
  note TEXT,
  created_at INTEGER NOT NULL
);

-- "My schedule for next week is set" – due by Friday 18:00.
CREATE TABLE schedule_confirmations (
  agent_id TEXT NOT NULL,
  week_start TEXT NOT NULL,        -- Monday YYYY-MM-DD
  at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, week_start)
);

-- Bonus: company-database contacts handed to green-rated agents (7 days to the first attempt, 14 to a result).
CREATE TABLE bonus_contacts (
  lead_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  rating_id INTEGER,
  assigned_at INTEGER NOT NULL,
  first_attempt_at INTEGER,
  result_at INTEGER,
  returned_at INTEGER,
  status TEXT NOT NULL DEFAULT 'open' -- open | attempted | done | returned
);
CREATE INDEX bonus_agent ON bonus_contacts(agent_id, status);
