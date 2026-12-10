-- Per-store notification choices (Phase 2.6). Additive. Essential security/account emails and the order confirmation are NOT controlled here.
CREATE TABLE IF NOT EXISTS notification_settings (
  id                  SMALLINT PRIMARY KEY CHECK (id = 1),
  new_order_email     BOOLEAN NOT NULL DEFAULT true,     -- email the store owner when an order arrives
  status_emails       BOOLEAN NOT NULL DEFAULT true,     -- email customers when their order status changes
  shipment_emails     BOOLEAN NOT NULL DEFAULT true,     -- email customers when a parcel with a tracking code is created
  notify_address      TEXT,                              -- where new-order emails go (default: the owner's login email)
  reply_to_address    TEXT,                              -- customers' replies go here (default: none)
  contact_phone       TEXT,                              -- shown to customers in order emails
  language            TEXT NOT NULL DEFAULT 'en' CHECK (language IN ('en','bn')),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by          TEXT NOT NULL DEFAULT 'system'
);
INSERT INTO notification_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
