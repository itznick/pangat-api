-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 025: GST on the service charge and the delivery fee (T-097).
--
-- Under section 15 of the CGST Act the value of a supply includes any amount the supplier charges, so the service charge and
-- the restaurant's own delivery fee are taxed with the food. Orders placed from now on record gst_on_charges = true and are
-- billed that way. Existing orders keep false: their bills were issued with GST on the food only, and an edit keeps that rule.
--
-- Additive and idempotent: one column with a default, nothing existing is rewritten.
-- ─────────────────────────────────────────────────────────────────────────────
ALTER TABLE orders ADD COLUMN IF NOT EXISTS gst_on_charges boolean NOT NULL DEFAULT false;
