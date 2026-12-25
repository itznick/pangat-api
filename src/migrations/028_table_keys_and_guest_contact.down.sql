-- Down for 028. Never drops a column that holds data. tables.qr_token always does (the keys are on the printed QR cards: losing them would
-- make every card useless after the next upgrade), so it stays; the API before 028 simply does not read it.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'orders' AND column_name = 'contact_verified_at')
     AND NOT EXISTS (SELECT 1 FROM orders WHERE customer_email IS NOT NULL OR contact_verified_at IS NOT NULL) THEN
    ALTER TABLE orders DROP COLUMN customer_email, DROP COLUMN contact_verified_at, DROP COLUMN contact_channel;
  END IF;
END $$;
