-- NL desk (Patryk, 10.12.2026): Karol van der Linden, single agent, no rotation.
-- Default availability 9:00–20:00 every day (NL leads always go to Karol, weekends included); he can change it in the app.
INSERT OR IGNORE INTO agents (id, name, email, languages, status, pilot)
VALUES ('34256295', 'Karol', 'karol@mormulcapital.com', '["nl"]', 'available', 1);
INSERT INTO schedules (agent_id, weekday, start_min, end_min, valid_from) SELECT '34256295', 1, 540, 1200, '2026-12-10' WHERE NOT EXISTS (SELECT 1 FROM schedules WHERE agent_id = '34256295' AND weekday = 1);
INSERT INTO schedules (agent_id, weekday, start_min, end_min, valid_from) SELECT '34256295', 2, 540, 1200, '2026-12-10' WHERE NOT EXISTS (SELECT 1 FROM schedules WHERE agent_id = '34256295' AND weekday = 2);
INSERT INTO schedules (agent_id, weekday, start_min, end_min, valid_from) SELECT '34256295', 3, 540, 1200, '2026-12-10' WHERE NOT EXISTS (SELECT 1 FROM schedules WHERE agent_id = '34256295' AND weekday = 3);
INSERT INTO schedules (agent_id, weekday, start_min, end_min, valid_from) SELECT '34256295', 4, 540, 1200, '2026-12-10' WHERE NOT EXISTS (SELECT 1 FROM schedules WHERE agent_id = '34256295' AND weekday = 4);
INSERT INTO schedules (agent_id, weekday, start_min, end_min, valid_from) SELECT '34256295', 5, 540, 1200, '2026-12-10' WHERE NOT EXISTS (SELECT 1 FROM schedules WHERE agent_id = '34256295' AND weekday = 5);
INSERT INTO schedules (agent_id, weekday, start_min, end_min, valid_from) SELECT '34256295', 6, 540, 1200, '2026-12-10' WHERE NOT EXISTS (SELECT 1 FROM schedules WHERE agent_id = '34256295' AND weekday = 6);
INSERT INTO schedules (agent_id, weekday, start_min, end_min, valid_from) SELECT '34256295', 7, 540, 1200, '2026-12-10' WHERE NOT EXISTS (SELECT 1 FROM schedules WHERE agent_id = '34256295' AND weekday = 7);
-- Karol starts at L1 (Patryk, 10.12.2026); same level rules as PL, but all NL leads go to him (no pool).
INSERT OR IGNORE INTO agent_levels (agent_id, desk, level, valid_from) VALUES ('34256295', 'NL', 'L1', '2027-01-04');
