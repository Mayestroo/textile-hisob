-- Version 35: salary payouts ("Oylik berildi") on the Umumiy hisobot sheet.
-- One row per company, period and worker records whether the worker has
-- collected the period's salary, and the amount that was due when it was marked.
-- Payouts are usually made after a month is closed, so closed periods stay markable.
-- These tables are server-owned: desktop workbook sync never writes them.
-- worker_payout_events is the append-only audit of every mark and unmark.
BEGIN;

CREATE TABLE IF NOT EXISTS worker_payouts (
  company_id VARCHAR(64) NOT NULL,
  period_id VARCHAR(128) NOT NULL,
  worker_id INTEGER NOT NULL CHECK (worker_id > 0),
  amount BIGINT NOT NULL,
  paid_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  paid_by_device VARCHAR(128) NOT NULL,
  PRIMARY KEY (company_id, period_id, worker_id)
);

CREATE TABLE IF NOT EXISTS worker_payout_events (
  company_id VARCHAR(64) NOT NULL,
  event_id UUID NOT NULL,
  period_id VARCHAR(128) NOT NULL,
  worker_id INTEGER NOT NULL,
  paid BOOLEAN NOT NULL,
  amount BIGINT,
  device_id VARCHAR(128) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, event_id)
);
CREATE INDEX IF NOT EXISTS idx_worker_payout_events_period
  ON worker_payout_events(company_id, period_id, worker_id, created_at);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'novda_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE worker_payouts TO novda_app';
    EXECUTE 'REVOKE UPDATE, DELETE, TRUNCATE ON TABLE worker_payout_events FROM novda_app';
    EXECUTE 'GRANT SELECT, INSERT ON TABLE worker_payout_events TO novda_app';
  END IF;
END
$$;

INSERT INTO schema_migrations(version, name)
VALUES (35, 'deploy_payroll_payouts_migration.sql')
ON CONFLICT (version) DO NOTHING;

COMMIT;
