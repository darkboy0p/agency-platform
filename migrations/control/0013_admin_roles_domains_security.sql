-- Phase 2.7: administrator RBAC, immutable audit trail, and safe domain ownership.
ALTER TABLE platform_admins ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'read_only';
UPDATE platform_admins SET role='owner' WHERE role='read_only';
ALTER TABLE platform_admins DROP CONSTRAINT IF EXISTS platform_admins_role_check;
ALTER TABLE platform_admins ADD CONSTRAINT platform_admins_role_check CHECK (role IN ('owner','operations_manager','billing_manager','support','technical','read_only'));
CREATE TABLE IF NOT EXISTS admin_permission_overrides (
  admin_id UUID NOT NULL REFERENCES platform_admins(id) ON DELETE CASCADE,
  permission TEXT NOT NULL,
  effect TEXT NOT NULL CHECK (effect IN ('grant','deny')),
  updated_by UUID REFERENCES platform_admins(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(admin_id, permission)
);
CREATE INDEX IF NOT EXISTS admin_permission_overrides_permission ON admin_permission_overrides(permission);
-- Pending claims are not ownership. Verified and suspended records reserve a hostname.
ALTER TABLE domains DROP CONSTRAINT IF EXISTS domains_hostname_key;
ALTER TABLE domains DROP CONSTRAINT IF EXISTS domains_status_check;
ALTER TABLE domains ADD CONSTRAINT domains_status_check CHECK (status IN ('pending','verified','suspended','failed','removed'));
ALTER TABLE domains ADD COLUMN IF NOT EXISTS suspension_reason TEXT;
ALTER TABLE domains ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ;
ALTER TABLE domains ADD COLUMN IF NOT EXISTS domain_kind TEXT NOT NULL DEFAULT 'custom' CHECK (domain_kind IN ('custom','platform'));
-- Normalize www and apex into a shared website ownership key.
CREATE OR REPLACE FUNCTION domain_ownership_key(host TEXT) RETURNS TEXT LANGUAGE SQL IMMUTABLE STRICT AS $$
  SELECT CASE WHEN lower(host) LIKE 'www.%' THEN substring(lower(host) FROM 5) ELSE lower(host) END
$$;
CREATE UNIQUE INDEX IF NOT EXISTS domains_one_live_ownership_key
  ON domains(domain_ownership_key(hostname)) WHERE status IN ('verified','suspended');
-- Pending claims intentionally have no uniqueness constraint: an unverified claimant cannot squat on a name.
CREATE INDEX IF NOT EXISTS domains_tenant_status ON domains(tenant_id,status);
-- Audit is append-only, including statement-level TRUNCATE protection.
CREATE OR REPLACE FUNCTION prevent_audit_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;
DROP TRIGGER IF EXISTS audit_log_no_update_delete ON audit_log;
CREATE TRIGGER audit_log_no_update_delete BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION prevent_audit_mutation();
DROP TRIGGER IF EXISTS audit_log_no_truncate ON audit_log;
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log FOR EACH STATEMENT EXECUTE FUNCTION prevent_audit_mutation();
-- Serialize owner demotion/deactivation attempts at the database boundary as well.
CREATE OR REPLACE FUNCTION protect_last_active_platform_owner() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE active_owner_count INTEGER;
BEGIN
  IF OLD.role = 'owner' AND OLD.is_active AND (NEW.role <> 'owner' OR NOT NEW.is_active) THEN
    PERFORM pg_advisory_xact_lock(727275);
    SELECT count(*) INTO active_owner_count FROM (
      SELECT id FROM platform_admins WHERE role='owner' AND is_active=true FOR UPDATE
    ) AS locked_owners;
    IF active_owner_count <= 1 THEN
      RAISE EXCEPTION 'the last active platform owner cannot be demoted or deactivated';
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS platform_admin_last_owner_guard ON platform_admins;
CREATE TRIGGER platform_admin_last_owner_guard BEFORE UPDATE OF role,is_active ON platform_admins
FOR EACH ROW EXECUTE FUNCTION protect_last_active_platform_owner();
ALTER TABLE domains DROP CONSTRAINT IF EXISTS domains_suspension_reason_check;
ALTER TABLE domains ADD CONSTRAINT domains_suspension_reason_check
  CHECK (status <> 'suspended' OR (suspension_reason IS NOT NULL AND length(btrim(suspension_reason)) > 0));
