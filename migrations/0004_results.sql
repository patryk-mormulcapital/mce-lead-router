-- Results, ranking and contests (10.12.2026).
CREATE TABLE stats_cache (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE contests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  desk TEXT NOT NULL DEFAULT 'PL',
  starts TEXT NOT NULL,              -- YYYY-MM-DD
  ends TEXT NOT NULL,                -- YYYY-MM-DD
  team_min_reservations INTEGER,     -- prize pool opens at this many team reservations ...
  team_min_volume REAL,              -- ... or this team volume (EUR)
  rules TEXT,                        -- short text shown to agents (no prize amounts)
  active INTEGER NOT NULL DEFAULT 1
);

-- Q4 2026 contest as decided 9.10.2026 (prize amounts are never shown in the app).
INSERT INTO contests (name, starts, ends, team_min_reservations, team_min_volume, rules) VALUES
  ('Q4 2026 contest', '2026-10-01', '2026-12-31', 10, 8000000,
   'Prize pool opens when the team reaches 10 reservations or 8 000 000 EUR volume. Prizes for the most reservations and for the highest volume (min. 5 000 000 EUR).');
