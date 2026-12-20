-- Down for 027. Like every down script here it never drops a column that holds data: the column goes only while every order's
-- flag can still be read back from its rate and amount, as it was before 027 (no order has been offered a charge and declined it).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'orders' AND column_name = 'service_charge_included')
     AND NOT EXISTS (SELECT 1 FROM orders WHERE service_charge_included <> (COALESCE(service_charge_amount, 0) > 0 OR COALESCE(service_charge_percent, 0) > 0)) THEN
    ALTER TABLE orders DROP COLUMN service_charge_included;
  END IF;
END $$;
