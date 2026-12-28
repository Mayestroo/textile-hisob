-- ==============================================================================
-- Novda Hisob-Kitob — Production Least-Privilege Database Roles
-- ==============================================================================
-- Execute as postgres superuser during initial database provisioning.

-- 1. Create dedicated application runtime user (NO superuser, NO createdb)
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'novda_app') THEN
    CREATE ROLE novda_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION PASSWORD 'CHANGE_ME_STRONG_PASSWORD';
  END IF;
END
$$;

-- Re-apply security attributes when this script is replayed for an existing role.
ALTER ROLE novda_app WITH NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;

-- 2. Connect to production database
-- \c novda_prod

-- 3. Revoke all default public permissions
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO novda_app;

-- 4. Grant table permissions (DML only: SELECT, INSERT, UPDATE, DELETE)
-- novda_app cannot ALTER or DROP tables
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  operations_dedup,
  change_log,
  models,
  workers,
  tickets,
  ticket_entries,
  production_adjustments,
  worker_adjustments,
  parties,
  periods,
  legacy_party_collision_exceptions,
  migration_party_resolutions,
  printed_pattas,
  printed_patta_operations,
  migration_baseline_decisions,
  baseline_import_runs,
  migration_baseline_exclusions,
  party_sequence_leases,
  server_devices,
  operator_login_attempts,
  migration_reconciliation_candidates,
  migration_reconciliation_resolutions,
  server_operators,
  operator_sessions,
  activation_companies,
  activation_company_admins,
  activation_requests,
  activation_request_limits,
  activation_events,
  activation_policy_events,
  worker_credentials,
  worker_telegram_bindings,
  worker_telegram_binding_events,
  worker_binding_limits,
  worker_onboarding_contacts,
  company_batch_settings,
  patta_batch_settings,
  period_archives,
  company_patta_sequences,
  model_order_prices,
  party_order_prices,
  company_expenses,
  fabric_types,
  fabric_receipts,
  company_roll_sequences,
  fabric_rolls,
  cutters,
  cutting_scanner_pairings,
  cutting_scanners,
  cutter_sessions,
  cutter_login_attempts,
  worker_payouts,
  accessory_items,
  accessory_access_users,
  worker_attendance,
  worker_attendance_days,
  worker_attendance_rates,
  worker_attendance_settings,
  worker_attendance_penalty_sync,
  worker_notifications
TO novda_app;

-- Accessories movements are append-only: read and insert only.
GRANT SELECT, INSERT ON TABLE accessory_movements TO novda_app;

-- Fabric roll movements are the warehouse ledger: read and insert only.
GRANT SELECT, INSERT ON TABLE roll_movements TO novda_app;

-- Salary payout marks keep an append-only audit: read and insert only.
GRANT SELECT, INSERT ON TABLE worker_payout_events TO novda_app;

-- Worker attendance events are append-only: read and insert only.
GRANT SELECT, INSERT ON TABLE worker_attendance_events TO novda_app;

-- Resolution evidence is append-only. Application code can read/insert but
-- cannot mutate or delete fences and audit rows.
GRANT SELECT, INSERT ON TABLE allocation_review_candidates TO novda_app;
GRANT SELECT, INSERT ON TABLE allocation_resolution_fences, allocation_resolution_audit TO novda_app;
GRANT SELECT, INSERT ON TABLE staj_debt_claims, staj_debt_events TO novda_app;

GRANT SELECT ON TABLE schema_migrations TO novda_app;

-- Bootstrap snapshots and canonical-ID resolution read these server-owned maps.
GRANT SELECT ON TABLE
  model_id_aliases,
  party_id_aliases,
  protected_party_patta_ranges
TO novda_app;

-- Sync push/pull/bootstrap and purge fences read historical purge eras and tombstones.
GRANT SELECT ON TABLE
  historical_purge_eras,
  purged_entity_tombstones,
  purged_operation_tombstones
TO novda_app;

-- 5. Grant sequence usage for auto-incrementing change_log
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO novda_app;

-- 6. Ensure future tables created by migrations also grant permissions
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO novda_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO novda_app;
