// Every platform setting the code actually reads. Unknown keys are rejected on write, so nothing here is decorative.
export type SettingType = 'string' | 'number' | 'boolean' | 'text' | 'datetime' | 'email';

export interface SettingDef {
  key: string;
  group: string;
  label: string;
  help?: string;
  type: SettingType;
  secret?: boolean;
  default: string | number | boolean | null;
  min?: number;
  max?: number;
}

export const SETTING_GROUPS: { id: string; label: string; description: string }[] = [
  { id: 'branding', label: 'Branding', description: 'Name and contact details shown to restaurants' },
  { id: 'general', label: 'General', description: 'Application-wide switches' },
  { id: 'subscription', label: 'Subscription defaults', description: 'Trial and grace-period rules enforced by the API' },
  { id: 'billing', label: 'Tax & billing', description: 'Defaults applied to new plans and tax invoices' },
  { id: 'email', label: 'Email', description: 'Transactional email provider' },
  { id: 'notifications', label: 'Event notifications', description: 'Which platform events raise alerts' },
  { id: 'gateway', label: 'Payment gateway', description: 'Razorpay API keys and webhook verification (Pangat\'s own subscription billing)' },
  { id: 'operations', label: 'Maintenance', description: 'Maintenance mode and scheduled windows' },
  { id: 'security', label: 'Security', description: 'Sign-in protection' },
  { id: 'compliance', label: 'Privacy & compliance', description: 'Grievance officer, legal details and how long personal data is kept' },
];

export const SETTINGS: SettingDef[] = [
  { key: 'branding.platformName', group: 'branding', label: 'Platform name', type: 'string', default: 'Pangat' },
  { key: 'branding.supportEmail', group: 'branding', label: 'Support email', type: 'email', default: null },
  { key: 'branding.supportPhone', group: 'branding', label: 'Support phone', type: 'string', default: null },
  { key: 'branding.logoUrl', group: 'branding', label: 'Logo URL', type: 'string', default: null, help: 'https:// link to a square logo' },

  { key: 'general.selfSignupEnabled', group: 'general', label: 'Allow self-service sign-up', type: 'boolean', default: false, help: 'Off by default: new restaurants are provisioned by a platform admin. Turn on only when the public sign-up page is live and you are ready to support unassisted sign-ups.' },
  { key: 'general.publicOrderingEnabled', group: 'general', label: 'Accept guest QR orders platform-wide', type: 'boolean', default: true, help: 'Emergency switch: when off, no outlet can accept new guest orders.' },

  { key: 'subscription.defaultTrialDays', group: 'subscription', label: 'Default trial length (days)', type: 'number', default: 14, min: 0, max: 90 },
  { key: 'subscription.defaultTrialPlanCode', group: 'subscription', label: 'Trial plan code', type: 'string', default: 'PANGAT_TRIAL', help: 'The non-public plan every new restaurant\'s free trial runs on (14 days, 1 outlet, 20 tables, 8 staff). Existing trials are not changed.' },
  { key: 'subscription.gracePeriodDays', group: 'subscription', label: 'Grace period after expiry (days)', type: 'number', default: 7, min: 0, max: 60, help: 'How long a lapsed restaurant keeps working before access is restricted.' },
  { key: 'subscription.trialReminderDays', group: 'subscription', label: 'Trial reminder (days before end)', type: 'number', default: 3, min: 0, max: 30 },

  { key: 'billing.gstPercentage', group: 'billing', label: 'Default GST %', type: 'number', default: 18, min: 0, max: 40 },
  { key: 'billing.supplierStateCode', group: 'billing', label: 'Supplier state code', type: 'string', default: '27', help: 'Decides CGST+SGST vs IGST on invoices.' },
  { key: 'billing.supplierGstin', group: 'billing', label: 'Supplier GSTIN', type: 'string', default: null },
  { key: 'billing.sacCode', group: 'billing', label: 'Default SAC code', type: 'string', default: '998314' },
  { key: 'billing.checkoutEnabled', group: 'billing', label: 'Online subscription payment', type: 'boolean', default: true, help: 'Master switch for owners paying for a plan through Razorpay. Even when on, nothing is charged until Razorpay keys are configured (Settings > Payment gateway).' },
  { key: 'billing.honorTrialOnSubscribe', group: 'billing', label: 'Keep the remaining free trial when someone subscribes', type: 'boolean', default: true, help: 'On: an owner who subscribes mid-trial is first charged when the trial ends. Off: they are charged immediately.' },
  { key: 'billing.cyclesMonthly', group: 'billing', label: 'Razorpay billing cycles (monthly plans)', type: 'number', default: 120, min: 1, max: 1200, help: 'How many monthly payments a new Razorpay subscription is authorised for (120 = ten years).' },
  { key: 'billing.cyclesYearly', group: 'billing', label: 'Razorpay billing cycles (yearly plans)', type: 'number', default: 10, min: 1, max: 100, help: 'How many yearly payments a new Razorpay subscription is authorised for.' },
  { key: 'billing.invoicePrefix', group: 'billing', label: 'Invoice number prefix', type: 'string', default: 'PGT', help: 'Up to 4 letters or digits. Invoice numbers are consecutive per financial year and at most 16 characters, e.g. PGT/2627/000001. Applies to new invoices only.' },

  { key: 'email.fromEmail', group: 'email', label: 'From address', type: 'email', default: null },
  { key: 'email.fromName', group: 'email', label: 'From name', type: 'string', default: 'Pangat Hospitality' },
  { key: 'email.provider', group: 'email', label: 'Provider', type: 'string', default: null, help: 'smtp, brevo, resend or sendgrid. Leave empty to use the first provider that has an API key (EMAIL_PROVIDER env var also works).' },
  { key: 'email.smtpHost', group: 'email', label: 'SMTP host', type: 'string', default: null, help: 'e.g. smtp-relay.brevo.com or smtp.gmail.com. Works with any mailbox that offers SMTP.' },
  { key: 'email.smtpPort', group: 'email', label: 'SMTP port', type: 'number', default: null, min: 1, max: 65535, help: '587 (STARTTLS, the default) or 465 (SSL).' },
  { key: 'email.smtpUser', group: 'email', label: 'SMTP username', type: 'string', default: null },
  { key: 'email.smtpPass', group: 'email', label: 'SMTP password', type: 'string', secret: true, default: null },
  { key: 'email.brevoApiKey', group: 'email', label: 'Brevo API key', type: 'string', secret: true, default: null, help: 'Free plan: 300 emails/day. Verify your sender address in Brevo first.' },
  { key: 'email.resendApiKey', group: 'email', label: 'Resend API key', type: 'string', secret: true, default: null, help: 'Free plan: 100 emails/day. Needs a verified sending domain.' },
  { key: 'email.sendgridApiKey', group: 'email', label: 'SendGrid API key', type: 'string', secret: true, default: null },

  { key: 'notifications.alertEmails', group: 'notifications', label: 'Alert recipients', type: 'text', default: null, help: 'Comma-separated emails that receive critical platform alerts.' },
  { key: 'notifications.emailAlerts', group: 'notifications', label: 'Email critical alerts', type: 'boolean', default: false },
  { key: 'notifications.event.NEW_LEAD', group: 'notifications', label: 'New lead / demo request', type: 'boolean', default: true },
  { key: 'notifications.event.PLAN_CHANGE_REQUESTED', group: 'notifications', label: 'Plan change requested by a restaurant', type: 'boolean', default: true },
  { key: 'notifications.event.NEW_RESTAURANT', group: 'notifications', label: 'New restaurant registered', type: 'boolean', default: true },
  { key: 'notifications.event.PAYMENT_FAILED', group: 'notifications', label: 'Subscription payment failed', type: 'boolean', default: true },
  { key: 'notifications.event.SUBSCRIPTION_EXPIRED', group: 'notifications', label: 'Subscription expired', type: 'boolean', default: true },
  { key: 'notifications.event.WEBHOOK_FAILURE', group: 'notifications', label: 'Webhook rejected or failed', type: 'boolean', default: true },
  { key: 'notifications.event.GUEST_CODES_FAILING', group: 'notifications', label: 'Guests are not receiving order codes', type: 'boolean', default: true },
  { key: 'notifications.event.SUPPORT_TICKET', group: 'notifications', label: 'New support ticket', type: 'boolean', default: true },

  { key: 'gateway.razorpayKeyId', group: 'gateway', label: 'Razorpay Key ID', type: 'string', default: null, help: 'Starts with rzp_test_ (test mode) or rzp_live_ (live mode). Overrides the RAZORPAY_KEY_ID environment variable when set. Not secret, but only the Key Secret below can charge anyone.' },
  { key: 'gateway.razorpayKeySecret', group: 'gateway', label: 'Razorpay Key Secret', type: 'string', secret: true, default: null, help: 'Overrides the RAZORPAY_KEY_SECRET environment variable when set. Stored encrypted. Until a Key ID and Key Secret exist, owners cannot pay online and the plan page falls back to "Request this plan".' },
  { key: 'gateway.partnerClientId', group: 'gateway', label: 'Razorpay partner app: Client ID', type: 'string', default: null, help: 'For restaurants taking online payments into THEIR OWN Razorpay account. From Razorpay Partner Dashboard > Applications (development client for test, production client for live). Overrides RAZORPAY_PARTNER_CLIENT_ID.' },
  { key: 'gateway.partnerClientSecret', group: 'gateway', label: 'Razorpay partner app: Client Secret', type: 'string', secret: true, default: null, help: 'The matching client secret. Stored encrypted. Overrides RAZORPAY_PARTNER_CLIENT_SECRET.' },
  { key: 'gateway.partnerRedirectUri', group: 'gateway', label: 'Razorpay partner app: redirect URI', type: 'string', default: null, help: 'Must be added to the application in Razorpay exactly as written here: https://<your-api-host>/api/v1/payments/connect/callback. Overrides RAZORPAY_PARTNER_REDIRECT_URI.' },
  { key: 'gateway.partnerWebhookSecret', group: 'gateway', label: 'Razorpay partner app: webhook secret', type: 'string', secret: true, default: null, help: 'The secret you set under Applications > Manage Webhook. Webhooks without a valid signature are rejected. Overrides RAZORPAY_PARTNER_WEBHOOK_SECRET.' },
  { key: 'gateway.partnerMode', group: 'gateway', label: 'Razorpay partner mode', type: 'string', default: null, help: 'test or live (empty = test, unless RAZORPAY_PARTNER_MODE says otherwise). A restaurant that connected in test mode must reconnect after you switch to live. Overrides RAZORPAY_PARTNER_MODE.' },
  { key: 'payments.onlineEnabled', group: 'gateway', label: 'Restaurants may take online payments', type: 'boolean', default: true, help: 'Emergency switch: when off, no outlet offers online payment and no new online payment can start. Even when on, nothing works until partner credentials are set and a restaurant connects its account.' },
  { key: 'gateway.razorpayWebhookSecret', group: 'gateway', label: 'Razorpay webhook secret', type: 'string', secret: true, default: null, help: 'Overrides the RAZORPAY_WEBHOOK_SECRET environment variable when set.' },

  { key: 'operations.maintenanceEnabled', group: 'operations', label: 'Maintenance mode', type: 'boolean', default: false, help: 'Restaurant users see a maintenance notice and cannot use the console. Platform admins are unaffected.' },
  { key: 'operations.maintenanceMessage', group: 'operations', label: 'Maintenance message', type: 'text', default: 'Pangat is undergoing scheduled maintenance. We will be back shortly.' },
  { key: 'operations.maintenanceStart', group: 'operations', label: 'Scheduled window start', type: 'datetime', default: null, help: 'Optional: maintenance switches on automatically in this window.' },
  { key: 'operations.maintenanceEnd', group: 'operations', label: 'Scheduled window end', type: 'datetime', default: null },

  { key: 'compliance.legalName', group: 'compliance', label: 'Legal name of the business', type: 'string', default: 'Pangat Technologies', help: 'Shown on the Privacy Policy and Terms.' },
  { key: 'compliance.registeredAddress', group: 'compliance', label: 'Registered address', type: 'text', default: null, help: 'Shown on the Privacy Policy and Terms when set.' },
  { key: 'compliance.grievanceOfficerName', group: 'compliance', label: 'Grievance officer: name', type: 'string', default: 'Nikhil Bhamare', help: 'Published on the Privacy Policy. People can write to this person about their data.' },
  { key: 'compliance.grievanceOfficerEmail', group: 'compliance', label: 'Grievance officer: email', type: 'email', default: null, help: 'Published on the Privacy Policy and notified of every new privacy request. Set this before launch.' },
  { key: 'compliance.grievanceOfficerPhone', group: 'compliance', label: 'Grievance officer: phone', type: 'string', default: null },
  { key: 'compliance.responseDays', group: 'compliance', label: 'Days to answer a privacy request', type: 'number', default: 30, min: 1, max: 90, help: 'Shown to people as the target and used for the due date.' },
  { key: 'compliance.dinerDataRetentionMonths', group: 'compliance', label: 'Keep diner contact details (months)', type: 'number', default: 12, min: 0, max: 120, help: 'After this long, names, phone numbers and delivery addresses on finished orders are removed. The bill itself (amounts, tax, items) is kept for tax records. 0 keeps them for ever.' },
  { key: 'compliance.leadRetentionMonths', group: 'compliance', label: 'Keep demo-request details (months)', type: 'number', default: 18, min: 1, max: 120 },
  { key: 'compliance.jurisdictionCity', group: 'compliance', label: 'City for legal disputes', type: 'string', default: null, help: 'Named in the Terms as the place where disputes are heard. Ask your lawyer.' },

  { key: 'security.maxFailedLogins', group: 'security', label: 'Failed sign-ins before lockout', type: 'number', default: 5, min: 3, max: 20 },
  { key: 'security.adminLoginOtp', group: 'security', label: 'Email code for platform admin sign-in', type: 'boolean', default: false, help: 'Platform admins must also enter a 6-digit code emailed to them. Only enforced while an email provider is configured, so a missing provider can never lock everyone out.' },
  { key: 'security.adminTotpRequired', group: 'security', label: 'Require an authenticator app for platform admins', type: 'boolean', default: false, help: 'Platform admins without two-factor can only open the set-up screen until they turn it on. Turn this on once every admin has set it up (or can).' },
  { key: 'security.signupEmailOtp', group: 'security', label: 'Verify email on self-service sign-up', type: 'boolean', default: false, help: 'New restaurants must confirm their owner email with a 6-digit code before the account is created. Only enforced while an email provider is configured.' },
  { key: 'security.guestOrderOtp', group: 'security', label: 'Guests confirm an emailed code before ordering', type: 'boolean', default: true, help: 'A guest enters their mobile number and email, and the order reaches the kitchen only after they type the 6-digit code emailed to them. Staff walk-in orders are not affected. Only enforced while an email provider is configured. Switch it off if your email provider is down or its daily limit is used up, otherwise guests cannot order.' },
  { key: 'security.lockoutMinutes', group: 'security', label: 'Lockout duration (minutes)', type: 'number', default: 15, min: 1, max: 1440 },
];

export const SETTING_BY_KEY = new Map(SETTINGS.map((s) => [s.key, s]));
