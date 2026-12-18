-- Down for 025. Like every down script here it never drops a column that holds data: only a column no order uses goes.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'orders' AND column_name = 'gst_on_charges')
     AND NOT EXISTS (SELECT 1 FROM orders WHERE gst_on_charges) THEN
    ALTER TABLE orders DROP COLUMN gst_on_charges;
  END IF;
END $$;
