-- Version 43: Waybills ("Yuk xati") and Finished Goods Balance ("Jami ish sonlari").
-- Server-authoritative, immutable-snapshot dispatch documents with append-only audit events,
-- sequential per-company numbering, and append-only finished goods adjustments.
BEGIN;

CREATE TABLE IF NOT EXISTS company_waybill_sequences (
  company_id VARCHAR(64) NOT NULL,
  seq_year INTEGER NOT NULL CHECK (seq_year BETWEEN 2000 AND 2200),
  last_number INTEGER NOT NULL DEFAULT 0 CHECK (last_number >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, seq_year)
);

CREATE TABLE IF NOT EXISTS waybill_recipients (
  company_id VARCHAR(64) NOT NULL,
  recipient_id UUID NOT NULL,
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 160),
  phone TEXT CHECK (phone IS NULL OR length(btrim(phone)) <= 64),
  receiver_person TEXT CHECK (receiver_person IS NULL OR length(btrim(receiver_person)) <= 160),
  vehicle_number TEXT CHECK (vehicle_number IS NULL OR length(btrim(vehicle_number)) <= 64),
  address TEXT CHECK (address IS NULL OR length(btrim(address)) <= 300),
  note TEXT CHECK (note IS NULL OR length(note) <= 500),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by_type VARCHAR(24) NOT NULL CHECK (created_by_type IN ('DEVICE', 'TELEGRAM_ADMIN')),
  created_by_id VARCHAR(128) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, recipient_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_waybill_recipients_active_name
  ON waybill_recipients(company_id, lower(btrim(name)))
  WHERE is_active;

CREATE TABLE IF NOT EXISTS waybills (
  company_id VARCHAR(64) NOT NULL,
  waybill_id UUID NOT NULL,
  op_id UUID NOT NULL,
  waybill_no VARCHAR(40) NOT NULL CHECK (length(btrim(waybill_no)) BETWEEN 1 AND 40),
  seq_year INTEGER NOT NULL CHECK (seq_year BETWEEN 2000 AND 2200),
  seq_number INTEGER NOT NULL CHECK (seq_number > 0),
  dispatch_date DATE NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'ISSUED' CHECK (status IN ('ISSUED', 'VOIDED')),
  sender_company TEXT NOT NULL CHECK (length(btrim(sender_company)) BETWEEN 1 AND 200),
  recipient_id UUID,
  recipient_name TEXT NOT NULL CHECK (length(btrim(recipient_name)) BETWEEN 1 AND 200),
  recipient_phone TEXT CHECK (recipient_phone IS NULL OR length(btrim(recipient_phone)) <= 64),
  sender_person TEXT NOT NULL CHECK (length(btrim(sender_person)) BETWEEN 1 AND 160),
  receiver_person TEXT NOT NULL CHECK (length(btrim(receiver_person)) BETWEEN 1 AND 160),
  vehicle_number TEXT NOT NULL CHECK (length(btrim(vehicle_number)) BETWEEN 1 AND 64),
  driver_name TEXT CHECK (driver_name IS NULL OR length(btrim(driver_name)) <= 160),
  note TEXT CHECK (note IS NULL OR length(note) <= 1000),
  show_prices BOOLEAN NOT NULL DEFAULT FALSE,
  currency VARCHAR(12) NOT NULL DEFAULT 'UZS' CHECK (length(btrim(currency)) BETWEEN 1 AND 12),
  item_count INTEGER NOT NULL CHECK (item_count > 0),
  total_qty INTEGER NOT NULL CHECK (total_qty > 0),
  total_packs NUMERIC(14,2) CHECK (total_packs IS NULL OR total_packs >= 0),
  total_amount NUMERIC(18,2) CHECK (total_amount IS NULL OR total_amount >= 0),
  payload_sha256 CHAR(64) NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
  print_status VARCHAR(16) NOT NULL DEFAULT 'PENDING' CHECK (print_status IN ('PENDING', 'PRINTED', 'CANCELLED')),
  print_count INTEGER NOT NULL DEFAULT 0 CHECK (print_count >= 0),
  first_printed_at TIMESTAMPTZ,
  last_printed_at TIMESTAMPTZ,
  void_reason TEXT CHECK (void_reason IS NULL OR length(btrim(void_reason)) BETWEEN 1 AND 500),
  voided_at TIMESTAMPTZ,
  voided_by_type VARCHAR(24) CHECK (voided_by_type IS NULL OR voided_by_type IN ('DEVICE', 'TELEGRAM_ADMIN')),
  voided_by_id VARCHAR(128),
  created_by_type VARCHAR(24) NOT NULL CHECK (created_by_type IN ('DEVICE', 'TELEGRAM_ADMIN')),
  created_by_id VARCHAR(128) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, waybill_id),
  CONSTRAINT uq_waybills_op UNIQUE (company_id, op_id),
  CONSTRAINT uq_waybills_no UNIQUE (company_id, waybill_no),
  CONSTRAINT uq_waybills_seq UNIQUE (company_id, seq_year, seq_number),
  CONSTRAINT ck_waybills_void_consistency CHECK (
    (status = 'VOIDED') = (voided_at IS NOT NULL AND void_reason IS NOT NULL AND length(btrim(void_reason)) > 0)
  )
);

CREATE INDEX IF NOT EXISTS idx_waybills_date
  ON waybills(company_id, dispatch_date DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_waybills_status_date
  ON waybills(company_id, status, dispatch_date DESC);

CREATE INDEX IF NOT EXISTS idx_waybills_recipient
  ON waybills(company_id, lower(btrim(recipient_name)));

CREATE TABLE IF NOT EXISTS waybill_items (
  company_id VARCHAR(64) NOT NULL,
  item_id UUID NOT NULL,
  waybill_id UUID NOT NULL,
  line_no INTEGER NOT NULL CHECK (line_no > 0),
  model_id VARCHAR(128) NOT NULL,
  model_name_snapshot TEXT NOT NULL CHECK (length(btrim(model_name_snapshot)) BETWEEN 1 AND 200),
  party_record_id VARCHAR(128),
  party_number_snapshot VARCHAR(64),
  color_snapshot VARCHAR(64),
  size_snapshot VARCHAR(64),
  qty INTEGER NOT NULL CHECK (qty > 0),
  pack_count NUMERIC(14,2) CHECK (pack_count IS NULL OR pack_count >= 0),
  unit_price NUMERIC(18,2) CHECK (unit_price IS NULL OR unit_price >= 0),
  line_total NUMERIC(18,2) CHECK (line_total IS NULL OR line_total >= 0),
  note TEXT CHECK (note IS NULL OR length(note) <= 300),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, item_id),
  CONSTRAINT uq_waybill_items_line UNIQUE (company_id, waybill_id, line_no),
  CONSTRAINT fk_waybill_items_waybill FOREIGN KEY (company_id, waybill_id)
    REFERENCES waybills(company_id, waybill_id) ON DELETE RESTRICT,
  CONSTRAINT fk_waybill_items_model FOREIGN KEY (company_id, model_id)
    REFERENCES models(company_id, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_waybill_items_waybill
  ON waybill_items(company_id, waybill_id, line_no ASC);

CREATE INDEX IF NOT EXISTS idx_waybill_items_model
  ON waybill_items(company_id, model_id, created_at DESC);

CREATE TABLE IF NOT EXISTS waybill_events (
  company_id VARCHAR(64) NOT NULL,
  event_id UUID NOT NULL,
  waybill_id UUID NOT NULL,
  op_id UUID,
  event_type VARCHAR(24) NOT NULL CHECK (
    event_type IN ('ISSUED', 'PRINT_REQUESTED', 'PRINT_COMPLETED', 'PRINT_CANCELLED', 'REPRINTED', 'VOIDED', 'EXPORTED')
  ),
  copy_number INTEGER CHECK (copy_number IS NULL OR copy_number > 0),
  note TEXT CHECK (note IS NULL OR length(note) <= 500),
  meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  actor_type VARCHAR(24) NOT NULL CHECK (actor_type IN ('DEVICE', 'TELEGRAM_ADMIN')),
  actor_id VARCHAR(128) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, event_id),
  CONSTRAINT fk_waybill_events_waybill FOREIGN KEY (company_id, waybill_id)
    REFERENCES waybills(company_id, waybill_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_waybill_events_op
  ON waybill_events(company_id, op_id)
  WHERE op_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_waybill_events_waybill
  ON waybill_events(company_id, waybill_id, created_at ASC);

CREATE TABLE IF NOT EXISTS finished_goods_adjustments (
  company_id VARCHAR(64) NOT NULL,
  adjustment_id UUID NOT NULL,
  op_id UUID NOT NULL,
  model_id VARCHAR(128) NOT NULL,
  model_name_snapshot TEXT NOT NULL CHECK (length(btrim(model_name_snapshot)) BETWEEN 1 AND 200),
  kind VARCHAR(24) NOT NULL CHECK (kind IN ('OPENING_BALANCE', 'RETURN', 'DEFECT_WRITEOFF', 'ADJUST')),
  qty_delta INTEGER NOT NULL CHECK (qty_delta <> 0),
  effective_date DATE NOT NULL,
  party_number VARCHAR(64),
  color VARCHAR(64),
  size VARCHAR(64),
  reason TEXT NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  actor_type VARCHAR(24) NOT NULL CHECK (actor_type IN ('DEVICE', 'TELEGRAM_ADMIN')),
  actor_id VARCHAR(128) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, adjustment_id),
  CONSTRAINT uq_finished_goods_adjustments_op UNIQUE (company_id, op_id),
  CONSTRAINT fk_finished_goods_adjustments_model FOREIGN KEY (company_id, model_id)
    REFERENCES models(company_id, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_fg_adjustments_model_date
  ON finished_goods_adjustments(company_id, model_id, effective_date DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_fg_adjustments_date
  ON finished_goods_adjustments(company_id, effective_date DESC, created_at DESC);

-- Prevent mutation of immutable snapshot fields on issued waybills.
CREATE OR REPLACE FUNCTION prevent_waybill_snapshot_mutation()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.waybill_id IS DISTINCT FROM OLD.waybill_id
     OR NEW.op_id IS DISTINCT FROM OLD.op_id
     OR NEW.waybill_no IS DISTINCT FROM OLD.waybill_no
     OR NEW.seq_year IS DISTINCT FROM OLD.seq_year
     OR NEW.seq_number IS DISTINCT FROM OLD.seq_number
     OR NEW.dispatch_date IS DISTINCT FROM OLD.dispatch_date
     OR NEW.sender_company IS DISTINCT FROM OLD.sender_company
     OR NEW.recipient_id IS DISTINCT FROM OLD.recipient_id
     OR NEW.recipient_name IS DISTINCT FROM OLD.recipient_name
     OR NEW.recipient_phone IS DISTINCT FROM OLD.recipient_phone
     OR NEW.sender_person IS DISTINCT FROM OLD.sender_person
     OR NEW.receiver_person IS DISTINCT FROM OLD.receiver_person
     OR NEW.vehicle_number IS DISTINCT FROM OLD.vehicle_number
     OR NEW.driver_name IS DISTINCT FROM OLD.driver_name
     OR NEW.note IS DISTINCT FROM OLD.note
     OR NEW.show_prices IS DISTINCT FROM OLD.show_prices
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.item_count IS DISTINCT FROM OLD.item_count
     OR NEW.total_qty IS DISTINCT FROM OLD.total_qty
     OR NEW.total_packs IS DISTINCT FROM OLD.total_packs
     OR NEW.total_amount IS DISTINCT FROM OLD.total_amount
     OR NEW.payload_sha256 IS DISTINCT FROM OLD.payload_sha256
     OR NEW.created_by_type IS DISTINCT FROM OLD.created_by_type
     OR NEW.created_by_id IS DISTINCT FROM OLD.created_by_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'IMMUTABLE_WAYBILL_SNAPSHOT: Issued waybill snapshot fields cannot be modified';
  END IF;

  IF OLD.status = 'VOIDED' AND (
       NEW.status <> 'VOIDED'
       OR NEW.void_reason IS DISTINCT FROM OLD.void_reason
       OR NEW.voided_at IS DISTINCT FROM OLD.voided_at
       OR NEW.voided_by_type IS DISTINCT FROM OLD.voided_by_type
       OR NEW.voided_by_id IS DISTINCT FROM OLD.voided_by_id
     )
  THEN
    RAISE EXCEPTION 'IMMUTABLE_WAYBILL_STATUS: Voided waybill cannot be reopened or altered';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_waybills_immutable_snapshot ON waybills;
CREATE TRIGGER trg_waybills_immutable_snapshot
BEFORE UPDATE ON waybills
FOR EACH ROW
EXECUTE FUNCTION prevent_waybill_snapshot_mutation();

-- Prevent any UPDATE or DELETE on append-only tables.
CREATE OR REPLACE FUNCTION prevent_waybill_ledger_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'IMMUTABLE_WAYBILL_LEDGER: % records cannot be modified or deleted', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_waybill_items_immutable ON waybill_items;
CREATE TRIGGER trg_waybill_items_immutable
BEFORE UPDATE OR DELETE ON waybill_items
FOR EACH ROW EXECUTE FUNCTION prevent_waybill_ledger_mutation();

DROP TRIGGER IF EXISTS trg_waybill_events_immutable ON waybill_events;
CREATE TRIGGER trg_waybill_events_immutable
BEFORE UPDATE OR DELETE ON waybill_events
FOR EACH ROW EXECUTE FUNCTION prevent_waybill_ledger_mutation();

DROP TRIGGER IF EXISTS trg_fg_adjustments_immutable ON finished_goods_adjustments;
CREATE TRIGGER trg_fg_adjustments_immutable
BEFORE UPDATE OR DELETE ON finished_goods_adjustments
FOR EACH ROW EXECUTE FUNCTION prevent_waybill_ledger_mutation();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'novda_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON TABLE company_waybill_sequences, waybill_recipients, waybills TO novda_app';
    EXECUTE 'REVOKE DELETE, TRUNCATE ON TABLE company_waybill_sequences, waybill_recipients, waybills FROM novda_app';
    EXECUTE 'REVOKE UPDATE, DELETE, TRUNCATE ON TABLE waybill_items, waybill_events, finished_goods_adjustments FROM novda_app';
    EXECUTE 'GRANT SELECT, INSERT ON TABLE waybill_items, waybill_events, finished_goods_adjustments TO novda_app';
  END IF;
END
$$;

INSERT INTO schema_migrations(version, name)
VALUES (43, 'deploy_waybills_migration.sql')
ON CONFLICT (version) DO NOTHING;

COMMIT;
