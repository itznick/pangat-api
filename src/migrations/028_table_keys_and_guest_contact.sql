-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 028: table QR keys and the confirmed guest contact on an order.
--
-- tables.qr_token: until now a table's link held only its number, so a guest at table 1 could change the address to table 2 and order
-- for it. Every table gets its own random key, which is only in its QR code; a guest order for a table is refused without it. QR cards
-- printed before this migration have no key: they still open the menu, but the outlet must print new ones to take table orders.
--
-- orders.customer_email / contact_verified_at / contact_channel: who ordered, confirmed with a code before the kitchen saw the order.
-- NULL on earlier orders and on walk-ins taken by staff. Additive and idempotent.
-- ─────────────────────────────────────────────────────────────────────────────
ALTER TABLE tables ADD COLUMN IF NOT EXISTS qr_token varchar(32);

-- "QR codes printed and placed" is no longer true for outlets whose tables had no key: the go-live checklist asks them to print again.
UPDATE restaurants SET onboarding = (onboarding - 'qrPlaced') || '{"qrReprint": true}'::jsonb
 WHERE id IN (SELECT restaurant_id FROM tables WHERE qr_token IS NULL);
UPDATE tables SET qr_token = replace(gen_random_uuid()::text, '-', '') WHERE qr_token IS NULL;

ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_email varchar(180);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS contact_verified_at timestamptz;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS contact_channel varchar(10);
