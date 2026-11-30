-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 022: Razorpay subscription checkout and coupons.
--
--  * coupons / coupon_redemptions: a coupon is DATA, not code. Platform admins create them (percent or flat, once / N cycles /
--    forever, validity window, redemption caps, optional restriction to plans, billing intervals or one organisation).
--  * razorpay_plan_variants: Razorpay plans are immutable, so every distinct price we charge (list price, or list price with a
--    coupon applied) maps to one Razorpay plan, created on demand. A new Pangat plan or a new coupon therefore needs no code
--    change and no manual work in the Razorpay dashboard.
--  * subscription_checkouts: one row per attempt to start or change a paid subscription. A plan is only applied to the
--    organisation AFTER the gateway reports a captured payment; the checkout row is the pending intent until then.
--  * organization_subscriptions: effective_base_paise (the recurring price actually charged, excl. GST, NULL = plan price) and the
--    coupon bookkeeping (how many discounted cycles remain).
--  * subscription_invoices: discount_amount_paise + coupon_code so a tax invoice shows list price, discount and the taxable value.
--
-- Additive and idempotent. Nothing existing is rewritten. Collection stays OFF until Razorpay keys are configured.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS coupons (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code                   varchar(40)  NOT NULL,
  description            text,
  discount_type          varchar(10)  NOT NULL CHECK (discount_type IN ('PERCENT', 'FLAT')),
  discount_value         numeric(12,2) NOT NULL CHECK (discount_value > 0),
  duration               varchar(10)  NOT NULL DEFAULT 'ONCE' CHECK (duration IN ('ONCE', 'REPEATING', 'FOREVER')),
  duration_cycles        int          CHECK (duration_cycles IS NULL OR duration_cycles > 0),
  valid_from             timestamptz,
  valid_until            timestamptz,
  max_redemptions        int          CHECK (max_redemptions IS NULL OR max_redemptions > 0),
  per_org_limit          int          NOT NULL DEFAULT 1 CHECK (per_org_limit > 0),
  applicable_plan_codes  text         NOT NULL DEFAULT '',
  applicable_intervals   text         NOT NULL DEFAULT '',
  organization_id        uuid         REFERENCES organizations(id) ON DELETE CASCADE,
  redemption_count       int          NOT NULL DEFAULT 0,
  is_active              boolean      NOT NULL DEFAULT true,
  created_by             varchar(120),
  created_at             timestamptz  NOT NULL DEFAULT now(),
  updated_at             timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT chk_coupon_percent_range CHECK (discount_type <> 'PERCENT' OR discount_value <= 100)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_coupons_code ON coupons (UPPER(code));

CREATE TABLE IF NOT EXISTS razorpay_plan_variants (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id           uuid        NOT NULL REFERENCES subscription_plans(id) ON DELETE CASCADE,
  amount_paise      bigint      NOT NULL CHECK (amount_paise > 0),
  period            varchar(10) NOT NULL,
  razorpay_plan_id  varchar(100) NOT NULL,
  mode              varchar(10) NOT NULL DEFAULT 'test',
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_rzp_variant_plan_amount UNIQUE (plan_id, amount_paise, mode),
  CONSTRAINT uq_rzp_variant_rzp_id UNIQUE (razorpay_plan_id)
);

CREATE TABLE IF NOT EXISTS subscription_checkouts (
  id                             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id                uuid        NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  plan_id                        uuid        NOT NULL REFERENCES subscription_plans(id),
  coupon_id                      uuid        REFERENCES coupons(id),
  coupon_code                    varchar(40),
  status                         varchar(20) NOT NULL DEFAULT 'CREATED'
                                   CHECK (status IN ('CREATED', 'AUTHENTICATED', 'ACTIVATED', 'FAILED', 'CANCELLED', 'SUPERSEDED')),
  razorpay_plan_id               varchar(100),
  razorpay_subscription_id       varchar(100),
  razorpay_payment_id            varchar(100),
  replaces_razorpay_subscription_id varchar(100),
  list_base_paise                bigint      NOT NULL,
  discount_paise                 bigint      NOT NULL DEFAULT 0,
  base_paise                     bigint      NOT NULL,
  tax_percentage                 numeric(5,2) NOT NULL DEFAULT 18.00,
  total_paise                    bigint      NOT NULL,
  coupon_cycles                  int,
  start_at                       timestamptz,
  short_url                      text,
  failure_reason                 text,
  created_by                     varchar(120),
  activated_at                   timestamptz,
  created_at                     timestamptz NOT NULL DEFAULT now(),
  updated_at                     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_checkout_rzp_subscription ON subscription_checkouts (razorpay_subscription_id) WHERE razorpay_subscription_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_checkout_org ON subscription_checkouts (organization_id, created_at DESC);

CREATE TABLE IF NOT EXISTS coupon_redemptions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  coupon_id        uuid        NOT NULL REFERENCES coupons(id),
  organization_id  uuid        NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  checkout_id      uuid        NOT NULL REFERENCES subscription_checkouts(id),
  discount_paise   bigint      NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_coupon_redemption_checkout UNIQUE (checkout_id)
);
CREATE INDEX IF NOT EXISTS idx_coupon_redemptions_org ON coupon_redemptions (coupon_id, organization_id);

ALTER TABLE organization_subscriptions ADD COLUMN IF NOT EXISTS effective_base_paise     bigint;
ALTER TABLE organization_subscriptions ADD COLUMN IF NOT EXISTS coupon_id                uuid;
ALTER TABLE organization_subscriptions ADD COLUMN IF NOT EXISTS coupon_code              varchar(40);
ALTER TABLE organization_subscriptions ADD COLUMN IF NOT EXISTS coupon_cycles_remaining  int;

ALTER TABLE subscription_invoices ADD COLUMN IF NOT EXISTS discount_amount_paise bigint NOT NULL DEFAULT 0;
ALTER TABLE subscription_invoices ADD COLUMN IF NOT EXISTS coupon_code           varchar(40);
