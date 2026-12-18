-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 024: keep the service charge rate an order was placed with (T-081).
--
-- A staff edit used to work the rate out again from the old rounded amounts, so a tiny first order (service rounded to Rs 0)
-- lost its service charge after an edit, and other edits came out a few paise off. New orders now store the rate itself.
-- Older orders keep NULL and are edited exactly as before.
--
-- Additive and idempotent: one nullable column, nothing existing is rewritten.
-- ─────────────────────────────────────────────────────────────────────────────
ALTER TABLE orders ADD COLUMN IF NOT EXISTS service_charge_percent numeric(5,2);
