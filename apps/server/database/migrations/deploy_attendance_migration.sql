-- Version 38: Worker daily attendance ("Davomat"), confirmed days and daily Oklad rates.
-- Missing worker_attendance rows on a confirmed day default to present ("Keldi").
-- worker_attendance_days records every date that was reviewed (auto-inserted on any mark
-- or explicitly via confirm-day when everyone was present).
-- worker_attendance_rates stores each worker's daily wage (so'm/kun) for Oklad calculation.
-- worker_attendance_events is the append-only audit log of every mark/unmark.
-- Server-owned tables: desktop workbook sync never writes them.
BEGIN;

CREATE TABLE IF NOT EXISTS worker_attendance (
  company_id VARCHAR(64) NOT NULL,
  attendance_date DATE NOT NULL,
  worker_id INTEGER NOT NULL CHECK (worker_id > 0),
  present BOOLEAN NOT NULL,
  note TEXT CHECK (note IS NULL OR length(note) <= 300),
  marked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  marked_by_device VARCHAR(128) NOT NULL,
  PRIMARY KEY (company_id, attendance_date, worker_id)
);

CREATE INDEX IF NOT EXISTS idx_worker_attendance_company_date
  ON worker_attendance(company_id, attendance_date);

CREATE TABLE IF NOT EXISTS worker_attendance_days (
  company_id VARCHAR(64) NOT NULL,
  attendance_date DATE NOT NULL,
  confirmed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  confirmed_by_device VARCHAR(128) NOT NULL,
  PRIMARY KEY (company_id, attendance_date)
);

CREATE TABLE IF NOT EXISTS worker_attendance_rates (
  company_id VARCHAR(64) NOT NULL,
  worker_id INTEGER NOT NULL CHECK (worker_id > 0),
  daily_rate BIGINT NOT NULL DEFAULT 0 CHECK (daily_rate >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by_device VARCHAR(128) NOT NULL,
  PRIMARY KEY (company_id, worker_id)
);

CREATE TABLE IF NOT EXISTS worker_attendance_events (
  company_id VARCHAR(64) NOT NULL,
  event_id UUID NOT NULL,
  attendance_date DATE NOT NULL,
  worker_id INTEGER NOT NULL,
  present BOOLEAN NOT NULL,
  note TEXT CHECK (note IS NULL OR length(note) <= 300),
  device_id VARCHAR(128) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_worker_attendance_events_date
  ON worker_attendance_events(company_id, attendance_date, worker_id, created_at DESC);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'novda_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE worker_attendance, worker_attendance_days, worker_attendance_rates TO novda_app';
    EXECUTE 'REVOKE UPDATE, DELETE, TRUNCATE ON TABLE worker_attendance_events FROM novda_app';
    EXECUTE 'GRANT SELECT, INSERT ON TABLE worker_attendance_events TO novda_app';
  END IF;
END
$$;

INSERT INTO schema_migrations(version, name)
VALUES (38, 'deploy_attendance_migration.sql')
ON CONFLICT (version) DO NOTHING;

COMMIT;
