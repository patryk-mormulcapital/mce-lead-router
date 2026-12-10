-- Pilot agents from 4.01.2027 (decisions 10.12.2026). Apply with:
--   npx wrangler d1 execute mce-lead-router --remote --file seed/pilot-2027-01.sql
-- Schedules are entered by the agents in the app. Pools for agents follow their level (src/levels.ts);
-- Patryk has a fixed pool of 25 (range 20-30) and is also on-call (ONCALL_AGENT_ID).
INSERT INTO agents (id, name, email, languages, status, pilot) VALUES
  ('33817340', 'Dymitr', 'dymitr@mormulcapital.com', '["pl","ru","uk"]', 'available', 1),
  ('35093978', 'Mariusz', 'mariusz@mormulcapital.com', '["pl"]', 'available', 1),
  ('31328920', 'Renata', 'renata@mormulcapital.com', '["pl"]', 'available', 1),
  ('30170279', 'Patryk', 'patryk@mormulcapital.com', '["pl"]', 'available', 1);

INSERT INTO agent_levels (agent_id, desk, level, valid_from) VALUES
  ('33817340', 'PL', 'L2', '2027-01-04'),
  ('35093978', 'PL', 'L1', '2027-01-04'),
  ('31328920', 'PL', 'L1', '2027-01-04');

INSERT INTO pools (agent_id, month, base_limit, base_hours, computed_limit) VALUES
  ('30170279', '2027-01', 25, 40, 25);
