-- Down for 026. Like every down script here it never drops a column that holds data: only a column nothing uses goes.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'orders' AND column_name = 'gst_percent')
     AND NOT EXISTS (SELECT 1 FROM orders WHERE gst_percent IS NOT NULL) THEN
    ALTER TABLE orders DROP COLUMN gst_percent;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'tax_documents' AND column_name = 'taxable_value')
     AND NOT EXISTS (SELECT 1 FROM tax_documents WHERE taxable_value IS NOT NULL OR gst_amount IS NOT NULL) THEN
    ALTER TABLE tax_documents DROP COLUMN taxable_value;
    ALTER TABLE tax_documents DROP COLUMN gst_amount;
  END IF;
END $$;
