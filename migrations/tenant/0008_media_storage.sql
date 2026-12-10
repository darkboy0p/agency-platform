-- Object storage for images. ADDITIVE ONLY: the `data` column and every existing row, id and /media/<id> URL stay exactly as they are.
ALTER TABLE media ADD COLUMN IF NOT EXISTS sha256              TEXT;          -- SHA-256 of `data`, filled by new uploads and by the migration
ALTER TABLE media ADD COLUMN IF NOT EXISTS storage_status      TEXT NOT NULL DEFAULT 'none' CHECK (storage_status IN ('none','copied','verified','failed'));
ALTER TABLE media ADD COLUMN IF NOT EXISTS storage_key         TEXT;
ALTER TABLE media ADD COLUMN IF NOT EXISTS storage_sha256      TEXT;
ALTER TABLE media ADD COLUMN IF NOT EXISTS storage_verified_at TIMESTAMPTZ;
ALTER TABLE media ADD COLUMN IF NOT EXISTS storage_error       TEXT;

-- Where this client's images are SERVED from. 'database' (the default) = exactly as before. 'object' = from object storage,
-- with automatic fallback to the database copy for any image whose object is missing, damaged or unverified.
CREATE TABLE IF NOT EXISTS media_storage (
  id         SMALLINT PRIMARY KEY CHECK (id = 1),
  mode       TEXT NOT NULL DEFAULT 'database' CHECK (mode IN ('database','object')),
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  changed_by TEXT NOT NULL DEFAULT 'system'
);
INSERT INTO media_storage (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS media_storage_events (
  id          BIGSERIAL PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('dry_run','migrate','verify','cutover','rollback','orphan_scan','orphan_delete')),
  status      TEXT NOT NULL CHECK (status IN ('running','completed','failed','interrupted','refused')),
  actor       TEXT NOT NULL,
  started_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  report      JSONB NOT NULL DEFAULT '{}'
);
