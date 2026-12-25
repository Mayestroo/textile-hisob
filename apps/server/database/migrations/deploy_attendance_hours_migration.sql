-- Version 39: Partial-day / hourly attendance ("soat bo'yicha").
-- Adds a company-level standard workday length setting (default 8 hours) and an
-- optional hours_worked column on worker_attendance and worker_attendance_events.
-- Semantics:
--   present = FALSE                          -> absent (0 hours)
--   present = TRUE AND hours_worked IS NULL  -> full standard workday
--   present = TRUE AND hours_worked = N      -> N hours worked (e.g., 4 or 5.5)
BEGIN;

CREATE TABLE IF NOT EXISTS worker_attendance_settings (
  company_id VARCHAR(64) PRIMARY KEY,
  standard_day_hours NUMERIC(4,2) NOT NULL DEFAULT 8 CHECK (standard_day_hours > 0 AND standard_day_hours <= 24),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by_device VARCHAR(128) NOT NULL
);

ALTER TABLE worker_attendance
  ADD COLUMN IF NOT EXISTS hours_worked NUMERIC(4,2)
    CHECK (hours_worked IS NULL OR (hours_worked >= 0 AND hours_worked <= 24));

ALTER TABLE worker_attendance_events
  ADD COLUMN IF NOT EXISTS hours_worked NUMERIC(4,2)
    CHECK (hours_worked IS NULL OR (hours_worked >= 0 AND hours_worked <= 24));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'novda_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE worker_attendance_settings TO novda_app';
  END IF;
END
$$;

INSERT INTO schema_migrations(version, name)
VALUES (39, 'deploy_attendance_hours_migration.sql')
ON CONFLICT (version) DO NOTHING;

COMMIT;
