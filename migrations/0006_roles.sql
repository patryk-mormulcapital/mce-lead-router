-- Roles (Patryk, 10.12.2026): admin panel for Patryk (with amounts), coordinator panel for Paulina (no amounts).
ALTER TABLE agents ADD COLUMN role TEXT NOT NULL DEFAULT 'agent'; -- agent | admin | coordinator
UPDATE agents SET role = 'admin' WHERE id = '30170279';
-- Paulina: never offered leads (pilot = 0), signs in for the coordinator panel and alerts.
INSERT OR IGNORE INTO agents (id, name, email, languages, status, pilot, role)
VALUES ('34292573', 'Paulina', 'paulina@mormulcapital.com', '[]', 'offline', 0, 'coordinator');
