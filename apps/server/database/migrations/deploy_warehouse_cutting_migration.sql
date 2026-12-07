-- Version 36: fabric warehouse ("Ombor") and cutting ("Bichuv").
-- Every fabric roll gets a QR sticker with a company-unique code. The warehouse
-- desktop weighs and registers rolls; cutters scan them on an Android TSD to take
-- a roll into cutting and to return the leftover weight.
-- These tables are server-owned: desktop workbook sync never writes them.
-- roll_movements is the append-only ledger; fabric_rolls holds the current state.
BEGIN;

CREATE TABLE IF NOT EXISTS fabric_types (
  company_id VARCHAR(64) NOT NULL,
  fabric_type_id UUID NOT NULL,
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by_device VARCHAR(128) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, fabric_type_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_fabric_types_name
  ON fabric_types(company_id, lower(btrim(name)));

CREATE TABLE IF NOT EXISTS fabric_receipts (
  company_id VARCHAR(64) NOT NULL,
  receipt_id UUID NOT NULL,
  receipt_date DATE NOT NULL,
  supplier TEXT CHECK (supplier IS NULL OR length(btrim(supplier)) BETWEEN 1 AND 200),
  note TEXT CHECK (note IS NULL OR length(note) <= 500),
  created_by_device VARCHAR(128) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, receipt_id)
);
CREATE INDEX IF NOT EXISTS idx_fabric_receipts_date ON fabric_receipts(company_id, receipt_date DESC);

-- One counter per company; roll codes are never reused, even for voided rolls.
CREATE TABLE IF NOT EXISTS company_roll_sequences (
  company_id VARCHAR(64) PRIMARY KEY,
  last_number BIGINT NOT NULL DEFAULT 0 CHECK (last_number >= 0)
);

CREATE TABLE IF NOT EXISTS fabric_rolls (
  company_id VARCHAR(64) NOT NULL,
  roll_id UUID NOT NULL,
  roll_number BIGINT NOT NULL CHECK (roll_number > 0),
  roll_code VARCHAR(32) NOT NULL,
  receipt_id UUID NOT NULL,
  fabric_type_id UUID NOT NULL,
  model_id VARCHAR(128) NOT NULL,
  color TEXT NOT NULL CHECK (length(btrim(color)) BETWEEN 1 AND 64),
  initial_kg NUMERIC(10,3) NOT NULL CHECK (initial_kg > 0),
  current_kg NUMERIC(10,3) NOT NULL CHECK (current_kg >= 0),
  status VARCHAR(16) NOT NULL DEFAULT 'IN_STOCK'
    CHECK (status IN ('IN_STOCK', 'IN_CUTTING', 'USED_UP', 'VOIDED')),
  -- Set only while the roll is in cutting: who took it and for which model.
  taken_kg NUMERIC(10,3),
  taken_by_cutter UUID,
  taken_at TIMESTAMPTZ,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, roll_id),
  CONSTRAINT uq_fabric_rolls_code UNIQUE (company_id, roll_code),
  CONSTRAINT uq_fabric_rolls_number UNIQUE (company_id, roll_number),
  CONSTRAINT fk_fabric_rolls_receipt FOREIGN KEY (company_id, receipt_id)
    REFERENCES fabric_receipts(company_id, receipt_id),
  CONSTRAINT fk_fabric_rolls_type FOREIGN KEY (company_id, fabric_type_id)
    REFERENCES fabric_types(company_id, fabric_type_id),
  CONSTRAINT fk_fabric_rolls_model FOREIGN KEY (company_id, model_id)
    REFERENCES models(company_id, id),
  CONSTRAINT ck_fabric_rolls_current_le_initial CHECK (current_kg <= initial_kg),
  CONSTRAINT ck_fabric_rolls_cutting_state CHECK (
    (status = 'IN_CUTTING') = (taken_kg IS NOT NULL AND taken_by_cutter IS NOT NULL AND taken_at IS NOT NULL)
  ),
  CONSTRAINT ck_fabric_rolls_used_up_empty CHECK (status <> 'USED_UP' OR current_kg = 0)
);
CREATE INDEX IF NOT EXISTS idx_fabric_rolls_stock ON fabric_rolls(company_id, status, model_id);
CREATE INDEX IF NOT EXISTS idx_fabric_rolls_receipt ON fabric_rolls(company_id, receipt_id);

-- Cutters log in on a scanner with their own PIN.
CREATE TABLE IF NOT EXISTS cutters (
  company_id VARCHAR(64) NOT NULL,
  cutter_id UUID NOT NULL,
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  pin_hash TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, cutter_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_cutters_active_name
  ON cutters(company_id, lower(btrim(name))) WHERE is_active;

-- A scanner (TSD) is paired once by scanning a short-lived code shown on the desktop.
CREATE TABLE IF NOT EXISTS cutting_scanner_pairings (
  code_hash CHAR(64) PRIMARY KEY,
  company_id VARCHAR(64) NOT NULL,
  created_by_device VARCHAR(128) NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS cutting_scanners (
  company_id VARCHAR(64) NOT NULL,
  scanner_id UUID NOT NULL,
  token_hash CHAR(64) NOT NULL UNIQUE,
  label TEXT NOT NULL CHECK (length(btrim(label)) BETWEEN 1 AND 80),
  is_revoked BOOLEAN NOT NULL DEFAULT FALSE,
  created_by_device VARCHAR(128) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  PRIMARY KEY (company_id, scanner_id)
);

CREATE TABLE IF NOT EXISTS cutter_sessions (
  session_id UUID PRIMARY KEY,
  token_hash CHAR(64) NOT NULL UNIQUE,
  company_id VARCHAR(64) NOT NULL,
  cutter_id UUID NOT NULL,
  scanner_id UUID NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_cutter_sessions_cutter FOREIGN KEY (company_id, cutter_id) REFERENCES cutters(company_id, cutter_id),
  CONSTRAINT fk_cutter_sessions_scanner FOREIGN KEY (company_id, scanner_id) REFERENCES cutting_scanners(company_id, scanner_id)
);

CREATE TABLE IF NOT EXISTS cutter_login_attempts (
  company_id VARCHAR(64) NOT NULL,
  scanner_id UUID NOT NULL,
  cutter_id UUID NOT NULL,
  failed_count INTEGER NOT NULL DEFAULT 0,
  window_expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (company_id, scanner_id, cutter_id)
);

-- Append-only ledger. kg_delta is the change of warehouse stock:
--   RECEIVED +initial, TAKEN -taken, RETURNED +leftover, USED_UP 0,
--   ADJUSTED new-old, MODEL_CHANGED 0, VOIDED -current.
-- consumed_kg is set when a cutting closes (RETURNED / USED_UP): taken - leftover.
-- kg_after is the known weight of the roll after the event.
CREATE TABLE IF NOT EXISTS roll_movements (
  company_id VARCHAR(64) NOT NULL,
  movement_id UUID NOT NULL,
  op_id UUID NOT NULL,
  roll_id UUID NOT NULL,
  kind VARCHAR(16) NOT NULL
    CHECK (kind IN ('RECEIVED', 'TAKEN', 'RETURNED', 'USED_UP', 'ADJUSTED', 'MODEL_CHANGED', 'VOIDED')),
  kg_delta NUMERIC(10,3) NOT NULL,
  kg_after NUMERIC(10,3) NOT NULL CHECK (kg_after >= 0),
  consumed_kg NUMERIC(10,3) CHECK (consumed_kg IS NULL OR consumed_kg >= 0),
  model_id VARCHAR(128) NOT NULL,
  previous_model_id VARCHAR(128),
  color TEXT NOT NULL,
  cutter_id UUID,
  scanner_id UUID,
  device_id VARCHAR(128),
  note TEXT CHECK (note IS NULL OR length(note) <= 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, movement_id),
  CONSTRAINT uq_roll_movements_op UNIQUE (company_id, op_id),
  CONSTRAINT fk_roll_movements_roll FOREIGN KEY (company_id, roll_id) REFERENCES fabric_rolls(company_id, roll_id),
  CONSTRAINT ck_roll_movements_actor CHECK (
    (cutter_id IS NOT NULL AND scanner_id IS NOT NULL AND device_id IS NULL)
    OR (cutter_id IS NULL AND scanner_id IS NULL AND device_id IS NOT NULL)
  ),
  CONSTRAINT ck_roll_movements_consumed CHECK ((consumed_kg IS NOT NULL) = (kind IN ('RETURNED', 'USED_UP')))
);
CREATE INDEX IF NOT EXISTS idx_roll_movements_roll ON roll_movements(company_id, roll_id, created_at);
CREATE INDEX IF NOT EXISTS idx_roll_movements_day ON roll_movements(company_id, created_at);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'novda_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON TABLE fabric_types, fabric_receipts, company_roll_sequences, fabric_rolls, cutters, cutting_scanners, cutter_sessions TO novda_app';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE cutting_scanner_pairings, cutter_login_attempts TO novda_app';
    EXECUTE 'REVOKE UPDATE, DELETE, TRUNCATE ON TABLE roll_movements FROM novda_app';
    EXECUTE 'GRANT SELECT, INSERT ON TABLE roll_movements TO novda_app';
  END IF;
END
$$;

INSERT INTO schema_migrations(version, name)
VALUES (36, 'deploy_warehouse_cutting_migration.sql')
ON CONFLICT (version) DO NOTHING;

COMMIT;
