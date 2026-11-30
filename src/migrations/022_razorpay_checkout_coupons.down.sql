-- Down for 022. Like every down script here it never drops a column or table that may hold data: it only removes what is provably empty.
DO $$
BEGIN
  IF to_regclass('public.coupon_redemptions') IS NOT NULL AND (SELECT COUNT(*) FROM coupon_redemptions) = 0 THEN
    DROP TABLE coupon_redemptions;
  END IF;
  IF to_regclass('public.subscription_checkouts') IS NOT NULL AND (SELECT COUNT(*) FROM subscription_checkouts) = 0 THEN
    DROP TABLE subscription_checkouts;
  END IF;
  IF to_regclass('public.razorpay_plan_variants') IS NOT NULL AND (SELECT COUNT(*) FROM razorpay_plan_variants) = 0 THEN
    DROP TABLE razorpay_plan_variants;
  END IF;
  IF to_regclass('public.coupons') IS NOT NULL AND (SELECT COUNT(*) FROM coupons) = 0 THEN
    DROP TABLE coupons;
  END IF;
END
$$;
-- organization_subscriptions.{effective_base_paise,coupon_id,coupon_code,coupon_cycles_remaining} and
-- subscription_invoices.{discount_amount_paise,coupon_code} are left in place (they may hold billing history).
