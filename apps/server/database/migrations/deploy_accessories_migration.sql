-- Version 37: Accessories ("Aksesuarlar") inventory, quantity ledger and Telegram access grants.
-- Quantity-only tracking (IN = kirim, OUT = ishlatilgan/chiqim, ADJUST = tuzatish, VOID = bekor qilish).
-- Server-owned tables: desktop workbook sync never writes them.
BEGIN;

CREATE TABLE IF NOT EXISTS accessory_items (
  company_id VARCHAR(64) NOT NULL,
  item_id UUID NOT NULL,
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  category TEXT CHECK (category IS NULL OR length(btrim(category)) BETWEEN 1 AND 64),
  unit VARCHAR(24) NOT NULL DEFAULT 'dona' CHECK (length(btrim(unit)) BETWEEN 1 AND 24),
  color TEXT CHECK (color IS NULL OR length(btrim(color)) <= 64),
  current_qty NUMERIC(14,3) NOT NULL DEFAULT 0 CHECK (current_qty >= 0),
  min_qty NUMERIC(14,3) NOT NULL DEFAULT 0 CHECK (min_qty >= 0),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by_type VARCHAR(16) NOT NULL CHECK (created_by_type IN ('DEVICE', 'TELEGRAM_ADMIN')),
  created_by_id VARCHAR(128) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, item_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_accessory_items_active_name
  ON accessory_items(company_id, lower(btrim(name)), COALESCE(lower(btrim(color)), ''))
  WHERE is_active;

-- Append-only quantity ledger:
--   IN     (+qty)  kirim
--   OUT    (-qty)  ishlatilgan / chiqim
--   ADJUST (+ / -) inventarizatsiya tuzatishi
--   VOID   (-target.qty_delta) xato kiritilgan harakatni bekor qilish
CREATE TABLE IF NOT EXISTS accessory_movements (
  company_id VARCHAR(64) NOT NULL,
  movement_id UUID NOT NULL,
  op_id UUID NOT NULL,
  item_id UUID NOT NULL,
  kind VARCHAR(16) NOT NULL CHECK (kind IN ('IN', 'OUT', 'ADJUST', 'VOID')),
  qty_delta NUMERIC(14,3) NOT NULL CHECK (qty_delta <> 0),
  qty_after NUMERIC(14,3) NOT NULL CHECK (qty_after >= 0),
  movement_date DATE NOT NULL,
  model_id VARCHAR(128),
  note TEXT CHECK (note IS NULL OR length(note) <= 500),
  voided_movement_id UUID,
  actor_type VARCHAR(16) NOT NULL CHECK (actor_type IN ('DEVICE', 'TELEGRAM_ADMIN')),
  actor_id VARCHAR(128) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, movement_id),
  CONSTRAINT uq_accessory_movements_op UNIQUE (company_id, op_id),
  CONSTRAINT fk_accessory_movements_item FOREIGN KEY (company_id, item_id)
    REFERENCES accessory_items(company_id, item_id),
  CONSTRAINT ck_accessory_movements_void CHECK ((kind = 'VOID') = (voided_movement_id IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_accessory_movements_voided_once
  ON accessory_movements(company_id, voided_movement_id)
  WHERE voided_movement_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_accessory_movements_item
  ON accessory_movements(company_id, item_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_accessory_movements_date
  ON accessory_movements(company_id, movement_date DESC, created_at DESC);

-- Telegram IDs granted access ONLY to the Accessories section in the Admin Bot / WebApp.
CREATE TABLE IF NOT EXISTS accessory_access_users (
  company_id VARCHAR(64) NOT NULL,
  telegram_id VARCHAR(24) NOT NULL CHECK (telegram_id ~ '^[0-9]{1,24}$'),
  label TEXT CHECK (label IS NULL OR length(btrim(label)) BETWEEN 1 AND 120),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  assigned_by_type VARCHAR(16) NOT NULL CHECK (assigned_by_type IN ('DEVICE', 'TELEGRAM_ADMIN')),
  assigned_by_id VARCHAR(128) NOT NULL,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, telegram_id)
);

CREATE INDEX IF NOT EXISTS idx_accessory_access_users_tg
  ON accessory_access_users(telegram_id, company_id)
  WHERE is_active = TRUE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'novda_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON TABLE accessory_items, accessory_access_users TO novda_app';
    EXECUTE 'REVOKE UPDATE, DELETE, TRUNCATE ON TABLE accessory_movements FROM novda_app';
    EXECUTE 'GRANT SELECT, INSERT ON TABLE accessory_movements TO novda_app';
  END IF;
END
$$;

INSERT INTO schema_migrations(version, name)
VALUES (37, 'deploy_accessories_migration.sql')
ON CONFLICT (version) DO NOTHING;

COMMIT;
