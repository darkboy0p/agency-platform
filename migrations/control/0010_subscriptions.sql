-- Subscription engine. ADDITIVE ONLY: no existing row is changed, no existing table is dropped.
--  * `packages` (features/limits and the OLD default prices) and every `tenant_billing` agreement stay exactly as they are.
--  * Existing clients are NOT given a subscription row: they stay on their own agreement until an administrator
--    migrates them on purpose (subscriptions.origin = 'migrated').
CREATE TABLE IF NOT EXISTS subscription_plans (
  tier                  SMALLINT PRIMARY KEY REFERENCES packages(tier),   -- features and limits still come from `packages`
  name                  TEXT NOT NULL,
  monthly_bdt           BIGINT NOT NULL CHECK (monthly_bdt >= 0),
  annual_months_charged SMALLINT NOT NULL DEFAULT 10 CHECK (annual_months_charged BETWEEN 1 AND 12),
  annual_enabled        BOOLEAN NOT NULL DEFAULT true,
  active                BOOLEAN NOT NULL DEFAULT true,
  updated_by            TEXT NOT NULL DEFAULT 'system',
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO subscription_plans (tier, name, monthly_bdt) VALUES
  (1,'Starter',499), (2,'Growth',999), (3,'Store',1599), (4,'Professional',2299), (5,'Business',2999)
ON CONFLICT (tier) DO NOTHING;

CREATE TABLE IF NOT EXISTS subscription_settings (
  id                SMALLINT PRIMARY KEY CHECK (id = 1),
  trial_enabled     BOOLEAN NOT NULL DEFAULT true,
  trial_days        SMALLINT NOT NULL DEFAULT 14 CHECK (trial_days BETWEEN 1 AND 90),
  grace_days        SMALLINT NOT NULL DEFAULT 7 CHECK (grace_days BETWEEN 0 AND 90),
  invoice_lead_days SMALLINT NOT NULL DEFAULT 7 CHECK (invoice_lead_days BETWEEN 0 AND 60),
  reminder_days     SMALLINT[] NOT NULL DEFAULT '{7,3,1}',
  updated_by        TEXT NOT NULL DEFAULT 'system',
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO subscription_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS subscriptions (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  plan_tier            SMALLINT NOT NULL REFERENCES packages(tier),
  billing_period       TEXT NOT NULL CHECK (billing_period IN ('monthly','annual')),
  months               SMALLINT NOT NULL CHECK (months IN (1, 12)),
  price_bdt            BIGINT NOT NULL CHECK (price_bdt >= 0),          -- price of one full period, locked when it was agreed
  status               TEXT NOT NULL CHECK (status IN ('trialing','pending_payment','active','past_due','suspended','cancelled','expired')),
  origin               TEXT NOT NULL DEFAULT 'new' CHECK (origin IN ('new','migrated')),
  anchor_day           SMALLINT NOT NULL CHECK (anchor_day BETWEEN 1 AND 31),
  current_period_start DATE NOT NULL,
  current_period_end   DATE NOT NULL,                                    -- exclusive: the next period starts on this day
  trial_ends_on        DATE,
  grace_days           SMALLINT NOT NULL CHECK (grace_days BETWEEN 0 AND 90),
  cancel_at_period_end BOOLEAN NOT NULL DEFAULT false,
  pending_tier         SMALLINT REFERENCES packages(tier),               -- requested change, applied at the next renewal
  pending_period       TEXT CHECK (pending_period IN ('monthly','annual')),
  next_invoice_id      UUID,
  next_tier            SMALLINT,
  next_period          TEXT,
  next_months          SMALLINT,
  next_price_bdt       BIGINT,
  migrated_from        JSONB,
  created_by           TEXT NOT NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at             TIMESTAMPTZ,
  CHECK (current_period_end > current_period_start)
);
-- One live subscription per client, enforced by the database.
CREATE UNIQUE INDEX IF NOT EXISTS one_live_subscription ON subscriptions(tenant_id)
  WHERE status IN ('trialing','pending_payment','active','past_due','suspended');
CREATE INDEX IF NOT EXISTS subscriptions_status ON subscriptions(status, current_period_end);

CREATE TABLE IF NOT EXISTS subscription_events (
  id              BIGSERIAL PRIMARY KEY,
  subscription_id UUID NOT NULL REFERENCES subscriptions(id) ON DELETE RESTRICT,
  tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  kind            TEXT NOT NULL,
  detail          JSONB NOT NULL DEFAULT '{}',
  actor           TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS subscription_events_sub ON subscription_events(subscription_id, id);
CREATE INDEX IF NOT EXISTS subscription_events_tenant ON subscription_events(tenant_id, id);

-- Reminders are queued here. Nothing is sent by this table: a reminder stays 'pending' until a delivery channel (email) marks it.
CREATE TABLE IF NOT EXISTS subscription_reminders (
  id              BIGSERIAL PRIMARY KEY,
  tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  subscription_id UUID NOT NULL REFERENCES subscriptions(id) ON DELETE RESTRICT,
  invoice_id      UUID REFERENCES invoices(id) ON DELETE RESTRICT,
  kind            TEXT NOT NULL CHECK (kind IN ('trial_ending','renewal_upcoming','payment_due','overdue','suspended')),
  days_offset     SMALLINT NOT NULL,
  ref_key         TEXT NOT NULL,
  due_on          DATE,
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','failed','skipped')),
  channel         TEXT NOT NULL DEFAULT 'email',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at    TIMESTAMPTZ,
  error           TEXT,
  UNIQUE (subscription_id, ref_key)
);
CREATE INDEX IF NOT EXISTS subscription_reminders_pending ON subscription_reminders(status, created_at);

-- Invoices: two new kinds, and a link to the subscription. Existing invoices keep kind 'setup' / 'monthly' untouched.
ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_kind_check;
ALTER TABLE invoices ADD CONSTRAINT invoices_kind_check CHECK (kind IN ('setup','monthly','subscription','adjustment'));
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS subscription_id UUID REFERENCES subscriptions(id) ON DELETE RESTRICT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS period_end DATE;
CREATE UNIQUE INDEX IF NOT EXISTS one_invoice_per_subscription_period ON invoices(subscription_id, period_start)
  WHERE kind = 'subscription' AND status <> 'void';
