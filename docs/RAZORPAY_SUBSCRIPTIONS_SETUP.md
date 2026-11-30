# Razorpay subscriptions: setup and how it works

This is Pangat's **own** billing: restaurant owners paying Pangat for a plan. (Restaurants collecting food-order payments from diners is a separate integration, see `PANGAT_RAZORPAY_TECHNICAL_READINESS.md`.)

**Status:** built and tested against a fake Razorpay server. **Not yet run against real Razorpay.** Online payment stays off until keys are set; until then owners keep seeing "Request this plan".

## 1. What you need to do (once)

1. **Razorpay Dashboard → Test Mode → Account & Settings → API Keys → Generate Key.** You get a *Key ID* (`rzp_test_…`) and a *Key Secret*.
2. Put them in the API's environment (Render → Environment) **or** in Super Admin → Settings → Payment gateway (stored encrypted):

   | Variable | Value |
   |---|---|
   | `RAZORPAY_KEY_ID` | `rzp_test_…` (later `rzp_live_…`) |
   | `RAZORPAY_KEY_SECRET` | the Key Secret. Never put it in git or chat |
   | `RAZORPAY_WEBHOOK_SECRET` | any long random string, the same one you give Razorpay in step 3 |

   Placeholders like `rzp_test_xxxxxxxx` are deliberately **not** treated as keys: checkout stays off.
3. **Dashboard → Account & Settings → Webhooks → Add new webhook**
   * URL: `https://<your-api-host>/api/v1/subscriptions/webhook/razorpay`
   * Secret: the `RAZORPAY_WEBHOOK_SECRET` value
   * Events: `subscription.authenticated`, `subscription.activated`, `subscription.charged`, `subscription.pending`, `subscription.halted`, `subscription.cancelled`, `subscription.completed`, `payment.failed`, `refund.processed`
4. Redeploy the API. The migration (`022_razorpay_checkout_coupons.sql`) applies itself on boot.
5. Sign in as an owner, open **Plan & billing → Plans**: buttons now say **Choose this plan** and open the Razorpay window.

Test mode needs no real money: use Razorpay's test cards/UPI (`success@razorpay`). For **live**: finish Razorpay KYC, generate *live* keys, add a **live** webhook, swap the three values. Test and live plans are kept apart automatically (`razorpay_plan_variants.mode`).

## 2. How a payment flows

```
Owner clicks "Choose this plan"
  → POST /subscriptions/checkout/quote   price shown = plan row + coupon row + GST, computed on the server
  → POST /subscriptions/checkout         creates the Razorpay plan (if that amount is new) and subscription
  → Razorpay window opens, owner pays
  → POST /subscriptions/checkout/verify  signature checked; server asks Razorpay "was it captured, and for the right amount?"
  → plan applied + GST invoice created   (the webhook does the same, whichever arrives first; the second is a no-op)
```

* The browser never sends an amount. A plan is applied **only** after the gateway confirms a captured payment of exactly the expected amount.
* One payment = one invoice, even if the webhook and the browser both report it (unique per Razorpay payment id).
* If the owner is on a **free trial**, the first payment is taken on the trial end date (setting `billing.honorTrialOnSubscribe`). Their plan changes then, not now.
* **Upgrade** = immediate, and the old Razorpay subscription is cancelled at once. **Downgrade / same plan again** = starts when the paid period ends and the old subscription is told to stop renewing then. Nobody is charged twice.
* Turning renewal off cancels at Razorpay at period end. If Razorpay refuses, renewal is *not* shown as off.
* A manual grant, cancel or reactivate by Pangat staff first ends the Razorpay subscription. Changing the plan of a card-paying restaurant from the admin console is refused (it would not change what the card is charged).

## 3. Plans, coupons and discounts are data

* **New plan** (Super Admin → Plans → New plan, visible to restaurants): buyable immediately. A Razorpay plan is created on first purchase. No code, no dashboard work.
* **Price change** on a plan nobody has bought: next purchase creates a new Razorpay plan for the new amount (Razorpay plans cannot be edited). A plan someone has bought cannot be re-priced in place (existing rule): create a new plan.
* **Coupons** (Super Admin → Subscriptions → Coupons & discounts): percent or flat (₹, before GST); first payment / first N payments / every payment; validity dates; total and per-restaurant limits; restrict to plans, monthly/yearly, or one restaurant. Codes are case-insensitive.
  * The discounted amount is what Razorpay charges; GST is on the discounted amount; the invoice stores list price, discount and coupon code.
  * When a limited coupon is used up, the subscription is moved to the full-price Razorpay plan from the next cycle.
  * A used coupon's discount cannot be edited (switch it off, create a new one).
* **Other discounts:** a private coupon for one restaurant (paste its organisation id) is how you give a negotiated deal. The "Founding 10" plan rows still work by manual assignment.

Settings that change behaviour without a deploy (Super Admin → Settings): `billing.checkoutEnabled` (master switch), `billing.honorTrialOnSubscribe`, `billing.cyclesMonthly` / `billing.cyclesYearly` (how many payments a Razorpay subscription is authorised for), GST %, SAC code, invoice prefix.

## 4. Things to verify in Razorpay **test mode** before going live

These follow Razorpay's documented API but could not be exercised without your keys. Check each once:

1. A normal first payment activates the plan and creates one invoice.
2. **Subscribing during a trial** (`start_at` in the future): mandate registered, plan unchanged, first charge on the trial end date (you can simulate by shortening a test trial).
3. **A coupon that ends** (`ONCE` / `N payments`): after the last discounted payment the subscription is moved to the full-price plan (`PATCH /subscriptions/:id` with `schedule_change_at: cycle_end`). **Check the next charge really is the full amount.** UPI AutoPay and e-mandates are authorised for a maximum amount; if Razorpay refuses a price *increase* on an existing mandate, prefer `FOREVER` coupons or a coupon on the first payment only through Razorpay Offers. Failures here raise a platform alert and the customer simply keeps paying the lower price.
4. **UPI AutoPay limit:** UPI mandates are capped per debit (₹15,000 for most categories). Yearly plans above that (e.g. Enterprise annual, ₹58,988 with GST) may not offer UPI; cards still work.
5. Cancel at period end and a downgrade (old subscription stops, new one starts on the date).
6. The webhook arrives and is accepted (Super Admin → Monitoring → webhook events shows `PROCESSED`).

## 5. Known gaps (unchanged from the lifecycle document)

SAC code and the GST registration details need your CA's confirmation; PDF tax invoices and credit notes for subscription refunds are not built; refunds are done in the Razorpay dashboard and arrive via `refund.processed`.

## 6. Tests

`npm run build && DATABASE_URL=<throwaway db> npm run test:razorpay` boots the API against a fake Razorpay (26 tests: pricing, dynamic plans, forged confirmations, duplicate delivery, trial/upgrade/downgrade, cancellation, coupons of every shape and every refusal).
