-- Version 40: Excused/Unexcused absence ("Sababli" / "Sababsiz") and Jarima penalty support.
-- Adds absence_reason ('EXCUSED' | 'UNEXCUSED') on worker_attendance and events,
-- unexcused_penalty (so'm per unexcused day) on worker_attendance_settings, and
-- worker_attendance_penalty_sync to track exactly how much attendance penalty has
-- already been pushed into Umumiy hisobot -> JARIMA for each (company, period, worker),
-- preventing double-charging and preserving manually entered fines.
BEGIN;

ALTER TABLE worker_attendance
  ADD COLUMN IF NOT EXISTS absence_reason VARCHAR(16)
    CHECK (absence_reason IS NULL OR absence_reason IN ('EXCUSED', 'UNEXCUSED'));

ALTER TABLE worker_attendance_events
  ADD COLUMN IF NOT EXISTS absence_reason VARCHAR(16)
    CHECK (absence_reason IS NULL OR absence_reason IN ('EXCUSED', 'UNEXCUSED'));

ALTER TABLE worker_attendance_settings
  ADD COLUMN IF NOT EXISTS unexcused_penalty BIGINT NOT NULL DEFAULT 0
    CHECK (unexcused_penalty >= 0);

CREATE TABLE IF NOT EXISTS worker_attendance_penalty_sync (
  company_id VARCHAR(64) NOT NULL,
  period_id VARCHAR(128) NOT NULL,
  worker_id INTEGER NOT NULL CHECK (worker_id > 0),
  synced_amount BIGINT NOT NULL DEFAULT 0 CHECK (synced_amount >= 0),
  synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  synced_by_device VARCHAR(128) NOT NULL,
  PRIMARY KEY (company_id, period_id, worker_id)
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'novda_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE worker_attendance_penalty_sync TO novda_app';
  END IF;
END
$$;

INSERT INTO schema_migrations(version, name)
VALUES (40, 'deploy_attendance_penalty_migration.sql')
ON CONFLICT (version) DO NOTHING;

COMMIT;
