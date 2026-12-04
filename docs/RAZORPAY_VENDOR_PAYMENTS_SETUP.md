# Restaurants accepting online payments (Razorpay Technology Partner)

Restaurants connect **their own** Razorpay account to Pangat and guests pay them online (UPI, cards, netbanking). The money goes to the restaurant's bank account through Razorpay; Pangat never holds it. This is separate from Pangat's own subscription billing (`RAZORPAY_SUBSCRIPTIONS_SETUP.md`).

**Status:** built and tested against a fake Razorpay that follows the documentation (`npm run test:vendor-payments`, 29 tests). **Not yet run against real Razorpay**: that needs the partner approval below. Until the platform has partner credentials, restaurants see "Online payments will appear here soon" and nothing else changes.

Source of the design: Razorpay's Technology Partner documentation (`razorpay.com/docs/partners/technology-partners`, section *Onboard businesses > Integrate OAuth*). Facts used from it are marked **[doc]**; anything marked **[to confirm]** is not stated in the docs and must be checked in test mode.

## 1. How it works for a restaurant owner

1. **Settings > Order types & payments > Online payments > Connect Razorpay.**
2. The browser goes to **Razorpay's own page** (`auth.razorpay.com`). **[doc]** An existing Razorpay customer signs in and connects without extra KYC; a new customer can create an account there and completes **KYC on Razorpay's hosted pages** (needs Razorpay's *co-branded onboarding* to be enabled on Pangat's partner account, see 2.5). **Pangat never sees documents, passwords or API secrets.** **[doc]** Only the account **Owner** can approve.
3. The owner approves Pangat and returns to Settings. Pangat stores only a revocable permission token, **encrypted**.
4. The owner switches on **Accept online payments at this outlet**. Guests now see **Pay online** at checkout, and on their order page while it is unpaid.
5. The order is marked paid **automatically** (bill number, audit trail, kitchen screen) only after Pangat has confirmed the payment with Razorpay.

KYC and activation are Razorpay's, not Pangat's. Razorpay reports the restaurant's status by webhook (`account.under_review`, `needs_clarification`, `activated`, `suspended`, `rejected`). In **live** mode online payment is offered only while the account is not in a blocking state, and the owner sees the reason in plain words. A restaurant that already had an activated account never triggers an event, so "unknown" is treated as fine.

## 2. What YOU must do (once, as Pangat)

### 2.1 Become a Razorpay Technology Partner **[doc]**
Create a Partner account at `razorpay.com/partners`, then in the Dashboard go to **Partner > Home > Explore Now** and request the switch to **Technology Partner**. Razorpay reviews the use case; **the docs say this takes about 2 to 3 weeks**. Filling the form does not guarantee approval.

### 2.2 Complete Pangat's partner KYC **[doc]**
After approval, submit KYC (bank account, GST, identity and business documents, address); review takes about 3 to 4 working days. Commission is settled only after KYC.

### 2.3 Create the OAuth application **[doc]**
Dashboard > **Partner > Applications > Create Application** (only an **Owner** user can). Name and logo appear on Razorpay's consent page. You get two clients, each with a **Client ID** and **Client Secret**:
* **Development client**: can use test and live; any redirect URI incl. localhost. Use this first.
* **Production client**: live mode only; **HTTPS** redirect URIs only. Use this to go live.

Add this **Redirect URI** to the application (exactly, with your real API host):
`https://<your-api-host>/api/v1/payments/connect/callback`

### 2.4 Webhook on the application **[doc]**
On the application click **Manage Webhook**:
* URL: `https://<your-api-host>/api/v1/online-payments/webhook`
* Secret: a long random string you invent (the same goes into Pangat below)
* Events: `account.app.authorization_revoked`, `payment.captured`, `payment.authorized`, `payment.failed`, `order.paid`, `refund.processed`, and the status events `account.activated`, `account.under_review`, `account.needs_clarification`, `account.suspended`, `account.rejected` (enable status webhooks by asking Razorpay; see below).

Razorpay expects a `2xx` within **5 seconds** and retries failures **[doc]**. Pangat records every delivery (Super Admin > Monitoring), rejects bad signatures, and ignores a repeated `x-razorpay-event-id`.

### 2.5 Ask Razorpay to switch on two features **[doc]**
Both are "enabled on demand" (write to `partners@razorpay.com` or your Razorpay contact):
* **Co-branded onboarding**: lets a restaurant with **no** Razorpay account create one and do KYC inside the connect flow. Without it, owners must already have a Razorpay account to connect.
* **Onboarding status webhooks** (`account.*` events): so Pangat can tell owners "under review / needs information / approved".

### 2.6 Give Pangat the credentials
Either Render environment variables or **Super Admin > Settings > Payment gateway** (secrets are stored encrypted):

| Variable | Value |
|---|---|
| `RAZORPAY_PARTNER_CLIENT_ID` | the application's Client ID |
| `RAZORPAY_PARTNER_CLIENT_SECRET` | its Client Secret (never in chat or git) |
| `RAZORPAY_PARTNER_REDIRECT_URI` | the redirect URI from 2.3 |
| `RAZORPAY_PARTNER_WEBHOOK_SECRET` | the webhook secret from 2.4 |
| `RAZORPAY_PARTNER_MODE` | `test` first, later `live` |

`.env.example` has placeholders; placeholders are ignored, so nothing switches on by accident. Settings also has the kill switch **Restaurants may take online payments** (`payments.onlineEnabled`).

## 3. Test it (test mode)
1. With the **development client** and `RAZORPAY_PARTNER_MODE=test`, sign in as an owner, connect a Razorpay **test** account, switch on online payment for the outlet.
2. Place a QR order as a guest, choose **Pay online**, pay with Razorpay test details (card `4111 1111 1111 1111`, UPI `success@razorpay`).
3. The order should turn **Paid** by itself, with a bill number, and a payment row under `GET /online-payments`.
4. Cancel a paid order and refund it with **Refund through Razorpay**: one refund, one credit note.
5. In the restaurant's Razorpay dashboard, **Applications > Revoke** Pangat: online payment should switch off within seconds (webhook).

### To confirm in test mode (the docs do not say)
* **Payment signature:** the docs verify Checkout's `razorpay_signature` with `HMAC_SHA256(order_id|payment_id, client_secret)`, but name the secret ambiguously for OAuth merchants. Pangat therefore **never relies on it**: it fetches the payment from Razorpay with the restaurant's own token and checks order id, amount and status. The signature result is only recorded (`order_payments.signature_valid`). If it turns out to be reliable, it can be made an extra requirement.
* **Webhooks for merchant payments:** that `payment.captured` / `order.paid` for a connected merchant reach the **application** webhook with the merchant's `account_id`. If they do not, the browser confirmation still marks orders paid; only the "guest closed the tab" safety net would be missing.
* **Refresh-token rotation:** the docs say the old refresh token expires when a new one is issued; Pangat stores the new pair atomically under a row lock (tested) and refreshes proactively (daily sweep, 14 days before expiry, and on a 401).
* **Refund idempotency** (`X-Refund-Idempotency`): documented for India; used on every refund.

## 4. Going live
1. Create/confirm the **production client**; add the HTTPS redirect URI and the webhook to it.
2. Set `RAZORPAY_PARTNER_MODE=live` and the production client's ID/secret.
3. **Restaurants connected in test mode must reconnect** (their tokens are test tokens); they are told so.
4. Take one real ₹1 order with a restaurant that has an activated Razorpay account, then refund it.

## 5. Safety rules built in
* The amount is always computed from the stored order; the browser sends only the order id and the guest's private tracking token (in the body, never the URL).
* An order is marked paid **only** through the existing atomic path, after Razorpay confirms a captured payment of exactly the right amount for that Razorpay order. A forged, wrong-order, wrong-amount, failed or not-yet-captured payment changes nothing.
* Money that arrives for a **cancelled** order, an order **already paid another way**, or a **second payment** is **refunded automatically** and operators are alerted (critical alert if the refund itself fails).
* One Razorpay account can serve only **one** Pangat organisation. Tokens are AES-256-GCM encrypted, never returned by any API, never logged.
* OAuth `state` is single-use, hashed, bound to the owner and expires in 10 minutes. A denied or forged callback connects nothing.
* A restaurant revoking access (or a dead refresh token) switches online payment off at once; counter and UPI ordering carry on.

## 6. Not built (yet)
* Pangat's own commission/fee split (Razorpay *Route* is not required for this model **[doc: Embedded Payments is a separate, optional product]**).
* Payouts/settlement reports inside Pangat: the restaurant uses its Razorpay dashboard.
* A Super Admin screen listing every restaurant's connection (status is visible to each owner; platform alerts cover revoke/suspend/reconnect).
