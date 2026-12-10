-- Transactional email (Phase 2.6). ADDITIVE ONLY. Nothing here is marketing: there is no campaign, list or subscriber concept.
CREATE TABLE IF NOT EXISTS email_outbox (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_key          TEXT NOT NULL UNIQUE,                       -- one row per real-world event: the same event can never be queued twice
  tenant_id          UUID REFERENCES tenants(id) ON DELETE RESTRICT,
  category           TEXT NOT NULL CHECK (category IN ('subscription','merchant','customer','security')),
  template           TEXT NOT NULL,
  brand              TEXT NOT NULL CHECK (brand IN ('platform','store')),
  locale             TEXT NOT NULL DEFAULT 'en' CHECK (locale IN ('en','bn')),
  recipient_email    TEXT,
  recipient_kind     TEXT NOT NULL DEFAULT 'address' CHECK (recipient_kind IN ('address','tenant_owner')),
  payload            JSONB,                                      -- only the fields the template needs; scrubbed after a retention period
  status             TEXT NOT NULL CHECK (status IN ('queued','sending','accepted','delivered','bounced','complained','failed_permanent','skipped')),
  status_reason      TEXT,
  attempts           INTEGER NOT NULL DEFAULT 0,
  max_attempts       INTEGER NOT NULL DEFAULT 6,
  send_nonce         INTEGER NOT NULL DEFAULT 0,                 -- raised only by an administrator's manual retry
  next_attempt_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_by          TEXT,
  locked_until       TIMESTAMPTZ,
  provider           TEXT,
  provider_message_id TEXT,
  last_error         TEXT,                                       -- always redacted
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_attempt_at    TIMESTAMPTZ,
  accepted_at        TIMESTAMPTZ,
  delivered_at       TIMESTAMPTZ,
  bounced_at         TIMESTAMPTZ,
  complained_at      TIMESTAMPTZ,
  payload_scrubbed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS email_outbox_due ON email_outbox (next_attempt_at) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS email_outbox_status ON email_outbox (status, created_at DESC);
CREATE INDEX IF NOT EXISTS email_outbox_tenant ON email_outbox (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS email_outbox_recipient ON email_outbox (recipient_email, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS email_outbox_provider_id ON email_outbox (provider_message_id) WHERE provider_message_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS email_attempts (
  id                  BIGSERIAL PRIMARY KEY,
  email_id            UUID NOT NULL REFERENCES email_outbox(id) ON DELETE CASCADE,
  attempt_no          INTEGER NOT NULL,
  started_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at         TIMESTAMPTZ,
  outcome             TEXT CHECK (outcome IN ('accepted','temporary','rate_limited','permanent','config','render_error','no_recipient')),
  http_status         INTEGER,
  error               TEXT,
  provider_message_id TEXT
);
CREATE INDEX IF NOT EXISTS email_attempts_email ON email_attempts (email_id, attempt_no);

-- Every webhook delivery is recorded once (by the provider's event id). A repeat is recognised and ignored.
CREATE TABLE IF NOT EXISTS email_webhook_events (
  event_id            TEXT PRIMARY KEY,
  type                TEXT NOT NULL,
  provider_message_id TEXT,
  to_addresses        TEXT[],
  bounce_type         TEXT,
  received_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  result              TEXT NOT NULL,                              -- applied | ignored | unknown_message | recipient_mismatch | stale
  applied_at          TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS email_webhook_message ON email_webhook_events (provider_message_id);

-- Single-use, expiring tokens (password reset, email verification). Only a SHA-256 hash of the token is stored.
CREATE TABLE IF NOT EXISTS email_tokens (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash    TEXT NOT NULL UNIQUE,
  purpose       TEXT NOT NULL CHECK (purpose IN ('admin_password_reset','staff_password_reset','staff_email_verify','customer_password_reset','customer_email_verify')),
  tenant_id     UUID REFERENCES tenants(id) ON DELETE CASCADE,
  subject_id    TEXT NOT NULL,
  subject_email TEXT NOT NULL,
  expires_at    TIMESTAMPTZ NOT NULL,
  used_at       TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS email_tokens_subject ON email_tokens (purpose, subject_email, created_at DESC);

-- A subscription reminder now points at the email that carries it. It becomes 'delivered' only when that email is confirmed delivered.
ALTER TABLE subscription_reminders ADD COLUMN IF NOT EXISTS email_id UUID REFERENCES email_outbox(id);
