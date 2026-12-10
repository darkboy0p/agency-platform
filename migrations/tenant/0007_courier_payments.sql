-- Steadfast courier, payment methods (bKash / Nagad / Rocket / bank) and Bangladesh delivery areas.
-- Everything here only ADDS columns and one table, so existing orders and settings are untouched.

ALTER TABLE shop_config ADD COLUMN IF NOT EXISTS delivery_fee_outside_bdt BIGINT CHECK (delivery_fee_outside_bdt IS NULL OR (delivery_fee_outside_bdt >= 0 AND delivery_fee_outside_bdt <= 100000));
ALTER TABLE shop_config ADD COLUMN IF NOT EXISTS cod_enabled   BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE shop_config ADD COLUMN IF NOT EXISTS bkash_number  TEXT NOT NULL DEFAULT '';
ALTER TABLE shop_config ADD COLUMN IF NOT EXISTS nagad_number  TEXT NOT NULL DEFAULT '';
ALTER TABLE shop_config ADD COLUMN IF NOT EXISTS rocket_number TEXT NOT NULL DEFAULT '';
ALTER TABLE shop_config ADD COLUMN IF NOT EXISTS bank_details  TEXT NOT NULL DEFAULT '';

ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS district             TEXT NOT NULL DEFAULT '';
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS upazila              TEXT NOT NULL DEFAULT '';
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS payment_reference    TEXT NOT NULL DEFAULT '';
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS courier_consignment_id TEXT NOT NULL DEFAULT '';
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS courier_status       TEXT NOT NULL DEFAULT '';
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS courier_message      TEXT NOT NULL DEFAULT '';
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS courier_sent_at      TIMESTAMPTZ;
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS courier_checked_at   TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS shop_orders_courier ON shop_orders(courier_sent_at) WHERE courier_consignment_id <> '';

-- One row per store. The two keys are stored ENCRYPTED (AES-256-GCM, platform master key) and are never shown again.
CREATE TABLE IF NOT EXISTS shop_courier_config (
  id               SMALLINT PRIMARY KEY CHECK (id = 1),
  steadfast_enabled BOOLEAN NOT NULL DEFAULT false,
  mode             TEXT NOT NULL DEFAULT 'test' CHECK (mode IN ('test','live')),
  api_key_enc      TEXT NOT NULL DEFAULT '',
  secret_key_enc   TEXT NOT NULL DEFAULT '',
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO shop_courier_config (id) VALUES (1) ON CONFLICT DO NOTHING;
