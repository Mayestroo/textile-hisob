-- Version 44: Add optional bag/sack label (pack_label) to waybill_items
-- so multiple models/colors/sizes packed into the same bag are grouped and counted once.
BEGIN;

ALTER TABLE waybill_items
  ADD COLUMN IF NOT EXISTS pack_label VARCHAR(40);

COMMENT ON COLUMN waybill_items.pack_label IS
  'Optional bag/sack identifier (e.g. "1", "Qop-1") so multiple items packed in the same bag are counted once.';

INSERT INTO schema_migrations (version, name)
VALUES (44, 'deploy_waybill_pack_label_migration.sql')
ON CONFLICT (version) DO NOTHING;

COMMIT;
