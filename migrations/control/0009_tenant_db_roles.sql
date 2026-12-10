-- Phase 2: each tenant database gets its own restricted login role. Only adds columns; nothing is changed or removed.
-- db_role is NULL for databases created before this version (they still use the old shared login until isolated).
ALTER TABLE tenant_databases ADD COLUMN IF NOT EXISTS db_role TEXT;
ALTER TABLE tenant_databases ADD COLUMN IF NOT EXISTS isolated_at TIMESTAMPTZ;
