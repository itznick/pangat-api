-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 023: restaurants accepting payments online through THEIR OWN Razorpay account
-- (Razorpay Technology Partner model, OAuth).
--
--  * restaurant_payment_accounts: one row per organisation (brand). The owner connects an existing or new Razorpay account
--    through Razorpay's own OAuth consent page; Razorpay hosts the sign-in and KYC. We store only the OAuth tokens, ENCRYPTED
--    (AES-256-GCM, the platform settings key), the Razorpay account id and the activation status Razorpay reports.
--    The same Razorpay account cannot be connected to two organisations at once (webhooks are routed by account id).
--  * payment_oauth_states: single-use, 10-minute, hashed "state" values that bind an OAuth round trip to the owner who started it.
--  * order_payments: one row per Razorpay order we create for a guest's order; amounts in integer paise; the order is marked
--    paid only through the existing atomic mark-paid path after the payment is verified with Razorpay.
--  * order_payment_refunds: every refund we know of (made from Pangat or noticed from Razorpay), unique per Razorpay refund id.
--  * orders.payment_method gains ONLINE.
--
-- Additive and idempotent. Nothing existing is rewritten. Online payment stays OFF until the platform has Razorpay partner
-- credentials AND an owner connects their account AND switches it on for an outlet.
-- ─────────────────────────────────────────────────────────────────────────────

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'orders_payment_method_enum') THEN
    ALTER TYPE "orders_payment_method_enum" ADD VALUE IF NOT EXISTS 'ONLINE';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'payment_method_enum') THEN
    ALTER TYPE "payment_method_enum" ADD VALUE IF NOT EXISTS 'ONLINE';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS restaurant_payment_accounts (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id      uuid        NOT NULL UNIQUE REFERENCES organizations(id) ON DELETE CASCADE,
  provider             varchar(20) NOT NULL DEFAULT 'razorpay',
  razorpay_account_id  varchar(40) NOT NULL,
  mode                 varchar(10) NOT NULL DEFAULT 'test',
  status               varchar(12) NOT NULL DEFAULT 'CONNECTED' CHECK (status IN ('CONNECTED', 'REVOKED', 'ERROR')),
  activation_status    varchar(24) NOT NULL DEFAULT 'unknown',
  access_token_enc     text,
  refresh_token_enc    text,
  public_token         varchar(120),
  access_expires_at    timestamptz,
  refresh_expires_at   timestamptz,
  scopes               varchar(100),
  connected_by         varchar(120),
  connected_at         timestamptz NOT NULL DEFAULT now(),
  revoked_at           timestamptz,
  last_refreshed_at    timestamptz,
  last_error           text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_rpa_connected_account ON restaurant_payment_accounts (razorpay_account_id) WHERE status = 'CONNECTED';

CREATE TABLE IF NOT EXISTS payment_oauth_states (
  state_hash       char(64)    PRIMARY KEY,
  organization_id  uuid        NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  staff_id         uuid,
  restaurant_id    uuid,
  mode             varchar(10) NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL,
  used_at          timestamptz
);

CREATE TABLE IF NOT EXISTS order_payments (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id             varchar(20) NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  restaurant_id        uuid        NOT NULL,
  organization_id      uuid        NOT NULL,
  payment_account_id   uuid        REFERENCES restaurant_payment_accounts(id),
  razorpay_account_id  varchar(40) NOT NULL,
  mode                 varchar(10) NOT NULL,
  razorpay_order_id    varchar(60) NOT NULL UNIQUE,
  razorpay_payment_id  varchar(60) UNIQUE,
  amount_paise         bigint      NOT NULL CHECK (amount_paise > 0),
  currency             varchar(3)  NOT NULL DEFAULT 'INR',
  status               varchar(20) NOT NULL DEFAULT 'CREATED'
                         CHECK (status IN ('CREATED', 'CAPTURED', 'FAILED', 'NEEDS_REFUND', 'REFUNDED', 'PARTIALLY_REFUNDED')),
  method               varchar(30),
  signature_valid      boolean,
  failure_reason       text,
  refunded_paise       bigint      NOT NULL DEFAULT 0,
  verified_at          timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_order_payments_order ON order_payments (order_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_order_payments_org   ON order_payments (organization_id, created_at DESC);

CREATE TABLE IF NOT EXISTS order_payment_refunds (
  razorpay_refund_id  varchar(60) PRIMARY KEY,
  order_payment_id    uuid        NOT NULL REFERENCES order_payments(id) ON DELETE RESTRICT,
  amount_paise        bigint      NOT NULL CHECK (amount_paise > 0),
  source              varchar(12) NOT NULL CHECK (source IN ('PANGAT', 'RAZORPAY')),
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_order_payment_refunds_payment ON order_payment_refunds (order_payment_id);
