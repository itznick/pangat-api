-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 027: the service charge is optional (CCPA guidelines of 4 July 2022, upheld by the Delhi High Court on 28 March 2025).
--
-- "No hotel or restaurant shall add service charge automatically or by default in the bill." From now on an order carries the
-- service charge only when the guest chose it (or asked staff to add it). orders.service_charge_included records that choice;
-- service_charge_percent keeps the rate the outlet offered when the order was placed, so the charge can be added or removed later
-- at that same rate until the bill is paid.
--
-- Existing orders: until now every order was charged at the rate it stored, so an order with a stored rate or a charge above zero
-- is marked included. An edit or a removal of an old unpaid order then behaves exactly as its bill was priced. Additive and idempotent.
-- ─────────────────────────────────────────────────────────────────────────────
ALTER TABLE orders ADD COLUMN IF NOT EXISTS service_charge_included boolean;
UPDATE orders SET service_charge_included = (COALESCE(service_charge_amount, 0) > 0 OR COALESCE(service_charge_percent, 0) > 0)
 WHERE service_charge_included IS NULL;
ALTER TABLE orders ALTER COLUMN service_charge_included SET DEFAULT false;
ALTER TABLE orders ALTER COLUMN service_charge_included SET NOT NULL;
