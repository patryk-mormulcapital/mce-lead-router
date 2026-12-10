-- Mariusz starts at L2 (Patryk, 10.12.2026), not L1.
UPDATE agent_levels SET level = 'L2' WHERE agent_id = '35093978' AND desk = 'PL' AND valid_from = '2027-01-04';
INSERT OR IGNORE INTO agent_levels (agent_id, desk, level, valid_from) VALUES ('35093978', 'PL', 'L2', '2027-01-04');
