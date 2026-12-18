# Pangat API

NestJS + TypeORM + PostgreSQL backend for the Pangat restaurant ERP (orders, kitchen display, tables, menu,
inventory & recipes, staff, subscriptions, reports, audit trail).

## Run

```bash
npm install
cp .env.example .env   # set DATABASE_URL and JWT_SECRET
npm run build && node dist/main      # or: npm run start:dev
```

## Database

* Production runs with `synchronize: false`. Numbered SQL files in `src/migrations` are the schema.
  Files `009` and later are applied **automatically on boot** (idempotent, additive, one transaction per file,
  advisory-locked, recorded in `schema_migrations`). Set `AUTO_MIGRATE=false` to run them yourself.
* Down scripts (`*.down.sql`) never drop columns that may hold data.

## Tests

```bash
npm test                    # unit tests (no database needed)
# live integration tests: start the API against a throwaway database first
THROTTLE_DISABLED=true PLATFORM_BOOTSTRAP_SECRET=bootstrapsecret1234567 RAZORPAY_WEBHOOK_SECRET=whsec_test_123 \
  DATABASE_URL=postgres://... node dist/main &
npm run test:integration
npm run test:platform      # platform admin roles, settings, audit, support
npm run test:compliance    # bills, credit notes, append-only tables, consent, redaction, privacy requests, two-factor
```

## Razorpay (subscriptions and coupons)

Owners pay for plans through Razorpay Subscriptions; coupons and plans are data created in Super Admin. Setup, flow and the checks to do in test mode: `docs/RAZORPAY_SUBSCRIPTIONS_SETUP.md`. `npm run test:razorpay` runs the live suite against a built-in fake Razorpay.

## Restaurants taking online payments (Razorpay Technology Partner)

Each restaurant connects its own Razorpay account (OAuth, KYC on Razorpay's pages) and guests pay into it. Setup, flow and what to confirm in test mode: `docs/RAZORPAY_VENDOR_PAYMENTS_SETUP.md`. `npm run test:vendor-payments` runs the live suite against a built-in fake Razorpay.

## Email & OTP

* Mail goes out over **SMTP** (any mailbox: Brevo, Gmail app password, Zoho...) or an HTTPS API: **Brevo** (free 300/day), **Resend** (free 100/day) or SendGrid. See `.env.example`.
* One-time codes are emailed (6 digits, 10 min, 5 guesses, 1/min resend, 5/hour), stored only as an HMAC (`otp_codes`, migration 012).
* Both uses are opt-in under Super Admin > Settings > Security and are only enforced while an email provider is configured:
  `security.adminLoginOtp` (platform admins enter a code after their password) and `security.signupEmailOtp`
  (`POST /auth/signup-otp`, then `emailOtp` on `POST /auth/onboard`).

## Compliance and operations documents

* `docs/COMPLIANCE.md`: who is who, data inventory and retention, rights process, role matrix, open questions for a lawyer / CA.
* `docs/INCIDENT_RESPONSE.md`: what to do in the first hour, and the CERT-In 6-hour / DPDP clocks.
* `docs/BACKUP_RESTORE.md`: Neon restore drill and the real restore procedure.

## Audit history

* **Restaurant audit (`audit_logs`)** and **platform audit (`platform_audit_logs`)** are append-only: the database rejects UPDATE, DELETE and TRUNCATE (migration 013). Deleting an outlet cannot erase its history (`ON DELETE RESTRICT`).
  Dev tip: to reset a test database, drop and recreate it rather than truncating these two tables.
* Every entry carries who, their role, from which IP and browser, and the request id (also returned to clients in the `X-Request-Id` header).
* Money and security actions (cancel, refund, mark paid, settings, staff, menu, tables, passwords) are saved **in the same transaction** as their audit entry; if the record cannot be written the action fails.
* Pangat staff opening a restaurant's console data is logged (`MERCHANT_DATA_VIEWED/CHANGED`, category PRIVACY) and shown to the owner under Settings → Activity. It needs the `merchant.view` permission.
* `TRUST_PROXY_HOPS`: leave unset on Render. By default only private-network proxies are trusted, so the recorded IP is the visitor's public address however many internal hops there are. Set a whole number only where the proxies have public addresses.

## Security model (summary)

* JWT sessions; deactivated accounts and password changes invalidate existing tokens immediately.
* Brute-force lockout on passwords (5 tries / 15 min) and on kitchen PINs (per outlet + client).
* Every staff route passes `JwtAuthGuard` -> `RolesGuard` -> `TenantGuard` (resource-derived tenant check).
* WebSocket rooms require a JWT (staff) or the order's private tracking token (guests).
* Subscription state gates writes and plan features (`402`); see `subscriptions/subscription-access.ts`.

---

## Description

[Nest](https://github.com/nestjs/nest) framework TypeScript starter repository.

## Project setup

```bash
$ npm install
```

## Compile and run the project

```bash
# development
$ npm run start

# watch mode
$ npm run start:dev

# production mode
$ npm run start:prod
```

## Run tests

```bash
# unit tests
$ npm run test

# e2e tests
$ npm run test:e2e

# test coverage
$ npm run test:cov
```

## Deployment

When you're ready to deploy your NestJS application to production, there are some key steps you can take to ensure it runs as efficiently as possible. Check out the [deployment documentation](https://docs.nestjs.com/deployment) for more information.

If you are looking for a cloud-based platform to deploy your NestJS application, check out [Mau](https://mau.nestjs.com), our official platform for deploying NestJS applications on AWS. Mau makes deployment straightforward and fast, requiring just a few simple steps:

```bash
$ npm install -g @nestjs/mau
$ mau deploy
```

With Mau, you can deploy your application in just a few clicks, allowing you to focus on building features rather than managing infrastructure.

## Observability

In production applications, observability is essential for understanding how your system behaves, detecting issues early, and maintaining reliable performance.

[NestJS Observe](https://observe.nestjs.com) automatically instruments your NestJS application, giving you deep visibility into your system with minimal setup:

- **Distributed tracing:** Follow requests across services and understand how they flow through your system.
- **Waterfall analysis:** Visualize request execution and identify slow operations, bottlenecks, and unexpected delays.
- **Performance analysis:** Analyze application performance in real time and quickly pinpoint areas that need optimization.
- **Metrics:** Track key application and infrastructure metrics to understand system health and performance trends.
- **Logging:** Centralize and correlate logs with traces and other telemetry to make debugging easier.
- **Error tracking:** Detect errors quickly and investigate their root causes with the surrounding context.
- **SLA monitoring:** Track service-level objectives and identify when your application is approaching or exceeding defined thresholds.
- **Alarms and alerts:** Set up alerts for critical errors, performance degradation, SLA violations, and other anomalies so your team can react quickly.

## Resources

Check out a few resources that may come in handy when working with NestJS:

- Visit the [NestJS Documentation](https://docs.nestjs.com) to learn more about the framework.
- For questions and support, please visit our [Discord channel](https://discord.gg/G7Qnnhy).
- To dive deeper and get more hands-on experience, check out our official video [courses](https://courses.nestjs.com/).
- Deploy your application to AWS with the help of [NestJS Mau](https://mau.nestjs.com) in just a few clicks.
- Auto-instrument your application with [NestJS Observer](https://observer.nestjs.com). Distributed tracing, metrics, and logging made easy. Error tracking and performance monitoring for your NestJS applications.
- Visualize your application graph and interact with the NestJS application in real-time using [NestJS Devtools](https://devtools.nestjs.com).
- Need help with your project (part-time to full-time)? Check out our official [enterprise support](https://enterprise.nestjs.com).
- To stay in the loop and get updates, follow us on [X](https://x.com/nestframework) and [LinkedIn](https://linkedin.com/company/nestjs).
- Looking for a job, or have a job to offer? Check out our official [Jobs board](https://jobs.nestjs.com).

## Support

Nest is an MIT-licensed open source project. It can grow thanks to the sponsors and support by the amazing backers. If you'd like to join them, please [read more here](https://docs.nestjs.com/support).

## Stay in touch

- Author - [Kamil Myśliwiec](https://twitter.com/kammysliwiec)
- Website - [https://nestjs.com](https://nestjs.com/)
- Twitter - [@nestframework](https://twitter.com/nestframework)

## License

Nest is [MIT licensed](https://github.com/nestjs/nest/blob/master/LICENSE).
