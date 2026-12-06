-- Version 34: net profit ("Sof foyda") inputs owned by the company admin WebApp.
-- Order prices live outside models/parties so desktop sync never overwrites them.
-- Expenses ("Chiqim") are never deleted: a removed expense is marked VOIDED.
BEGIN;

CREATE TABLE IF NOT EXISTS model_order_prices (
  company_id VARCHAR(64) NOT NULL,
  model_id VARCHAR(128) NOT NULL,
  price NUMERIC(20,2) NOT NULL CHECK (price >= 0),
  updated_by VARCHAR(32) NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, model_id)
);

-- Optional per-party override of the model's order price.
CREATE TABLE IF NOT EXISTS party_order_prices (
  company_id VARCHAR(64) NOT NULL,
  party_record_id VARCHAR(128) NOT NULL,
  price NUMERIC(20,2) NOT NULL CHECK (price >= 0),
  updated_by VARCHAR(32) NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, party_record_id)
);

CREATE TABLE IF NOT EXISTS company_expenses (
  expense_id UUID NOT NULL,
  company_id VARCHAR(64) NOT NULL,
  period_id VARCHAR(128) NOT NULL,
  expense_date DATE NOT NULL,
  amount NUMERIC(20,2) NOT NULL CHECK (amount > 0),
  description TEXT NOT NULL CHECK (length(btrim(description)) BETWEEN 1 AND 500),
  status VARCHAR(16) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'VOIDED')),
  created_by VARCHAR(32) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  voided_by VARCHAR(32),
  voided_at TIMESTAMPTZ,
  PRIMARY KEY (company_id, expense_id),
  CHECK ((status = 'VOIDED') = (voided_at IS NOT NULL AND voided_by IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_company_expenses_period
  ON company_expenses(company_id, period_id, expense_date);

INSERT INTO schema_migrations(version, name)
VALUES (34, 'deploy_company_profit_migration.sql')
ON CONFLICT (version) DO NOTHING;

COMMIT;
