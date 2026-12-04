-- Down for 023. Never drops a table that holds data; the enum value ONLINE is left in place (Postgres cannot remove an enum value).
DO $$
BEGIN
  IF to_regclass('public.order_payment_refunds') IS NOT NULL AND (SELECT COUNT(*) FROM order_payment_refunds) = 0 THEN DROP TABLE order_payment_refunds; END IF;
  IF to_regclass('public.order_payments') IS NOT NULL AND (SELECT COUNT(*) FROM order_payments) = 0 THEN DROP TABLE order_payments; END IF;
  IF to_regclass('public.payment_oauth_states') IS NOT NULL AND (SELECT COUNT(*) FROM payment_oauth_states) = 0 THEN DROP TABLE payment_oauth_states; END IF;
  IF to_regclass('public.restaurant_payment_accounts') IS NOT NULL AND (SELECT COUNT(*) FROM restaurant_payment_accounts) = 0 THEN DROP TABLE restaurant_payment_accounts; END IF;
END
$$;
