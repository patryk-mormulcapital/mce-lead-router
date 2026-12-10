-- Desk model (10.12.2026): agent level history per desk.
CREATE TABLE agent_levels (
  agent_id TEXT NOT NULL,
  desk TEXT NOT NULL,
  level TEXT NOT NULL,           -- L1 / L2 / L3; NULL-level agents (Patryk) use a fixed pool
  valid_from TEXT NOT NULL,
  PRIMARY KEY (agent_id, desk, valid_from)
);
