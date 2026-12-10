-- Order workflow: 13 statuses, a human order number, requirements, status history, private notes and secure public tracking.
DO $$
DECLARE c text;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'purchase_requests'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%status%' LOOP
    EXECUTE format('ALTER TABLE purchase_requests DROP CONSTRAINT %I', c);
  END LOOP;
END $$;
-- The earlier five-step list maps onto the new one. Nothing is lost.
UPDATE purchase_requests SET status = CASE status WHEN 'paid' THEN 'payment_received' WHEN 'client_created' THEN 'in_development' ELSE status END;
ALTER TABLE purchase_requests ADD CONSTRAINT purchase_requests_status_check CHECK (status IN
  ('new','under_review','contacted','discussion','awaiting_payment','payment_received','approved','in_development','testing','ready_for_handover','completed','rejected','cancelled'));

ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS order_number INTEGER GENERATED ALWAYS AS IDENTITY (START WITH 1001);
CREATE UNIQUE INDEX IF NOT EXISTS purchase_requests_number ON purchase_requests(order_number);
ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS business_category  TEXT NOT NULL DEFAULT '';
ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS template_key       TEXT;
ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS expected_products  TEXT NOT NULL DEFAULT '';
ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS required_features  TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS needs_custom_domain BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS preferred_contact  TEXT NOT NULL DEFAULT 'whatsapp';
ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS verify_hash        TEXT;
ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS updated_at         TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE purchase_requests ADD CONSTRAINT purchase_requests_contact_check CHECK (preferred_contact IN ('whatsapp','phone','email'));
CREATE INDEX IF NOT EXISTS purchase_requests_updated ON purchase_requests(updated_at DESC);

CREATE TABLE IF NOT EXISTS order_status_history (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id    UUID NOT NULL REFERENCES purchase_requests(id) ON DELETE CASCADE,
  from_status TEXT,
  to_status   TEXT NOT NULL,
  note        TEXT NOT NULL DEFAULT '',
  actor       TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_status_history_order ON order_status_history(order_id, created_at);

CREATE TABLE IF NOT EXISTS order_notes (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id   UUID NOT NULL REFERENCES purchase_requests(id) ON DELETE CASCADE,
  body       TEXT NOT NULL,
  actor      TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_notes_order ON order_notes(order_id, created_at);

-- Every verification attempt on the public tracking page, so guessing can be slowed down.
CREATE TABLE IF NOT EXISTS order_track_log (
  id           BIGSERIAL PRIMARY KEY,
  order_number INTEGER,
  ip           TEXT NOT NULL,
  ok           BOOLEAN NOT NULL,
  at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_track_log_ip ON order_track_log(ip, at DESC);
CREATE INDEX IF NOT EXISTS order_track_log_order ON order_track_log(order_number, at DESC);

INSERT INTO order_status_history (order_id, from_status, to_status, note, actor, created_at)
SELECT id, NULL, status, 'Carried over from the earlier order list', 'system', created_at FROM purchase_requests
WHERE NOT EXISTS (SELECT 1 FROM order_status_history h WHERE h.order_id = purchase_requests.id);
