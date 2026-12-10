-- Global AVERIX customer accounts. Additive only: existing tenants and purchase requests remain intact.
CREATE TABLE IF NOT EXISTS platform_customers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL,
  email_normalized TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  email_verified_at TIMESTAMPTZ,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS platform_customer_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID NOT NULL REFERENCES platform_customers(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ip TEXT,
  user_agent TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS platform_customer_sessions_customer ON platform_customer_sessions(customer_id);
CREATE INDEX IF NOT EXISTS platform_customer_sessions_expiry ON platform_customer_sessions(expires_at);
CREATE TABLE IF NOT EXISTS platform_customer_login_attempts (
  id BIGSERIAL PRIMARY KEY,
  email_normalized TEXT NOT NULL,
  ip TEXT NOT NULL,
  ok BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS platform_customer_login_attempts_email ON platform_customer_login_attempts(email_normalized, created_at DESC);
CREATE INDEX IF NOT EXISTS platform_customer_login_attempts_ip ON platform_customer_login_attempts(ip, created_at DESC);
ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS customer_id UUID REFERENCES platform_customers(id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS purchase_requests_customer ON purchase_requests(customer_id, created_at DESC);
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS owner_customer_id UUID REFERENCES platform_customers(id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS tenants_owner_customer ON tenants(owner_customer_id, created_at DESC);

CREATE TABLE IF NOT EXISTS platform_customer_registration_attempts (
  id BIGSERIAL PRIMARY KEY,
  email_normalized TEXT NOT NULL,
  ip TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS platform_customer_registration_attempts_ip ON platform_customer_registration_attempts(ip, created_at DESC);
