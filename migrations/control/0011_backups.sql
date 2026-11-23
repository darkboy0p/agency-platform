-- Backup catalog (what was backed up, where, how it was checked). ADDITIVE ONLY. Contains no secrets and no backup content.
CREATE TABLE IF NOT EXISTS backup_runs (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind        TEXT NOT NULL CHECK (kind IN ('backup','verify','restore_test','prune')),
  status      TEXT NOT NULL CHECK (status IN ('running','completed','partial','failed','interrupted')),
  actor       TEXT NOT NULL,
  started_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  summary     JSONB NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS backup_runs_recent ON backup_runs(started_at DESC);

CREATE TABLE IF NOT EXISTS backup_items (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id           UUID NOT NULL REFERENCES backup_runs(id) ON DELETE RESTRICT,
  source           TEXT NOT NULL CHECK (source IN ('control','tenant')),
  tenant_id        UUID REFERENCES tenants(id) ON DELETE RESTRICT,
  label            TEXT NOT NULL,                       -- 'control' or the client's slug
  database_name    TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('uploaded','verified','failed','pruned')),
  object_key       TEXT,
  manifest_key     TEXT,
  plaintext_bytes  BIGINT,
  encrypted_bytes  BIGINT,
  plaintext_sha256 TEXT,
  encrypted_sha256 TEXT,
  key_id           TEXT,
  pg_dump_version  TEXT,
  row_counts       JSONB,
  error            TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  verified_at      TIMESTAMPTZ,
  restore_tested_at TIMESTAMPTZ,
  pruned_at        TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS backup_items_label ON backup_items(label, created_at DESC);
