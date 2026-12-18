-- Down for 024. Like every down script here it never drops a column that holds data: only an all-empty column goes.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'orders' AND column_name = 'service_charge_percent')
     AND NOT EXISTS (SELECT 1 FROM orders WHERE service_charge_percent IS NOT NULL) THEN
    ALTER TABLE orders DROP COLUMN service_charge_percent;
  END IF;
END $$;
