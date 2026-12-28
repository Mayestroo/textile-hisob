-- Version 42: Worker bot Davomat toggle and notification outbox.
-- Adds davomat_enabled flag on worker_attendance_settings (default FALSE so the
-- bot only shows Davomat once enabled in the desktop app) and creates the
-- worker_notifications outbox consumed by the worker Telegram bot.
BEGIN;

ALTER TABLE worker_attendance_settings
  ADD COLUMN IF NOT EXISTS davomat_enabled BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS worker_notifications (
  notification_id UUID PRIMARY KEY,
  company_id VARCHAR(64) NOT NULL,
  worker_id INTEGER NOT NULL CHECK (worker_id > 0),
  event_type VARCHAR(48) NOT NULL,
  dedup_key VARCHAR(255) NOT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  delivered_at TIMESTAMPTZ,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  UNIQUE (company_id, dedup_key)
);

CREATE INDEX IF NOT EXISTS idx_worker_notifications_pending
  ON worker_notifications(created_at ASC)
  WHERE delivered_at IS NULL AND attempts < 5;

CREATE INDEX IF NOT EXISTS idx_worker_notifications_company_worker
  ON worker_notifications(company_id, worker_id, created_at DESC);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'novda_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE worker_notifications TO novda_app';
  END IF;
END
$$;

INSERT INTO schema_migrations(version, name)
VALUES (42, 'deploy_worker_features_migration.sql')
ON CONFLICT (version) DO NOTHING;

COMMIT;
