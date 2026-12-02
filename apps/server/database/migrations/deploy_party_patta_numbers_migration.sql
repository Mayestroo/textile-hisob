-- Version 33: a printed party owns an explicit, possibly non-contiguous list of
-- patta numbers, and only a party deleted in the current open month before any
-- ticket releases its numbers for reuse.
BEGIN;

ALTER TABLE parties ADD COLUMN IF NOT EXISTS patta_numbers_json JSONB;
ALTER TABLE parties ADD COLUMN IF NOT EXISTS is_reusable BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE parties DROP CONSTRAINT IF EXISTS parties_patta_numbers_array;
ALTER TABLE parties ADD CONSTRAINT parties_patta_numbers_array
  CHECK (patta_numbers_json IS NULL OR jsonb_typeof(patta_numbers_json) = 'array');

-- Existing archived rows belong to earlier months or unknown history: freeze
-- them so a new party never jumps back into an old gap. Ranges stay untouched.
UPDATE parties SET is_reusable = FALSE WHERE is_archived = TRUE AND is_reusable = TRUE;

INSERT INTO schema_migrations(version, name)
VALUES (33, 'deploy_party_patta_numbers_migration.sql')
ON CONFLICT (version) DO NOTHING;

COMMIT;
