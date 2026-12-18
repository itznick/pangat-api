-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 026: keep the GST rate an order was placed with, and the tax split of each bill and credit note (T-116, T-117).
--
-- T-117: the bill printed a rate worked back from rounded amounts (17.99% for an 18% outlet). New orders store the outlet's
-- configured rate; the bill prints it and staff edits re-price with it. Older orders keep NULL.
-- T-116: a credit note recorded only its total. Bills and credit notes issued from now on also record the taxable value and
-- the GST they carry or reverse, so the register itself shows the tax given back (CGST Rule 53).
--
-- Additive and idempotent: nullable columns only, nothing existing is rewritten. tax_documents stays append-only: its triggers
-- refuse row UPDATE, DELETE and TRUNCATE, not a new column.
-- ─────────────────────────────────────────────────────────────────────────────
ALTER TABLE orders ADD COLUMN IF NOT EXISTS gst_percent numeric(5,2);
ALTER TABLE tax_documents ADD COLUMN IF NOT EXISTS taxable_value numeric(12,2);
ALTER TABLE tax_documents ADD COLUMN IF NOT EXISTS gst_amount numeric(12,2);
