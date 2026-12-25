-- Version 41: Evening/night shift ("Kechki smena") bonus support for Davomat.
-- Adds night_shift BOOLEAN on worker_attendance and worker_attendance_events, and
-- night_shift_bonus (so'm per evening shift added to Oklad) on worker_attendance_settings.
BEGIN;

ALTER TABLE worker_attendance
  ADD COLUMN IF NOT EXISTS night_shift BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE worker_attendance_events
  ADD COLUMN IF NOT EXISTS night_shift BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE worker_attendance_settings
  ADD COLUMN IF NOT EXISTS night_shift_bonus BIGINT NOT NULL DEFAULT 0
    CHECK (night_shift_bonus >= 0);

INSERT INTO schema_migrations(version, name)
VALUES (41, 'deploy_attendance_night_shift_migration.sql')
ON CONFLICT (version) DO NOTHING;

COMMIT;
