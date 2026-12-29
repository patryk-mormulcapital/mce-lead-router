-- Pilot agents from 4.01.2027 (decisions 10.12.2026). Apply with:
--   npx wrangler d1 execute mce-lead-router --remote --file seed/pilot-2027-01.sql
-- Schedules are entered by the agents in the app. Pools follow the level (src/levels.ts) and the weekly hours.
-- Everyone starts on L1 (29.12.2026). Patryk has no pool: he is on-call (ONCALL_AGENT_ID) and takes the
-- overflow, leads nobody took or called, leads over 1 M EUR and leads when no agent is working.
INSERT OR IGNORE INTO agents (id, name, email, languages, status, pilot) VALUES
  ('33817340', 'Dymitr', 'dymitr@mormulcapital.com', '["pl","ru","uk"]', 'available', 1),
  ('35093978', 'Mariusz', 'mariusz@mormulcapital.com', '["pl"]', 'available', 1),
  ('31328920', 'Renata', 'renata@mormulcapital.com', '["pl"]', 'available', 1),
  ('30170279', 'Patryk', 'patryk@mormulcapital.com', '["pl"]', 'available', 1);

INSERT OR IGNORE INTO agent_levels (agent_id, desk, level, valid_from) VALUES
  ('33817340', 'PL', 'L1', '2027-01-04'),
  ('35093978', 'PL', 'L1', '2027-01-04'),
  ('31328920', 'PL', 'L1', '2027-01-04');

