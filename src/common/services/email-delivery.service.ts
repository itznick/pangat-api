import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import { getSetting } from '../../platform/settings.service.js';

export type EmailProvider = 'smtp' | 'brevo' | 'resend' | 'sendgrid';

export interface EmailDeliveryResult {
  delivered: boolean;
  provider: EmailProvider | 'none';
  messageId?: string;
  /** What went wrong, for logs and the operator. Never contains the recipient or a secret. */
  error?: string;
  /** What the operator can do about it */
  fix?: string;
}

export interface EmailOptions {
  to: string;
  subject: string;
  htmlContent: string;
  textContent?: string;
}

export interface SmtpSettings {
  host: string;
  port: number;
  user: string | null;
  pass: string | null;
}

interface ProviderConfig {
  provider: EmailProvider;
  /** API key for HTTP providers; the host name for SMTP */
  apiKey: string;
  smtp?: SmtpSettings;
}

/** Order matters: when `email.provider` is "auto", the first provider that has an API key wins (free tiers first). */
const PROVIDERS: { id: Exclude<EmailProvider, 'smtp'>; setting: string; env: string }[] = [
  { id: 'brevo', setting: 'email.brevoApiKey', env: 'BREVO_API_KEY' },
  { id: 'resend', setting: 'email.resendApiKey', env: 'RESEND_API_KEY' },
  { id: 'sendgrid', setting: 'email.sendgridApiKey', env: 'SENDGRID_API_KEY' },
];

type EnvReader = (name: string) => string | undefined;
const fromProcessEnv: EnvReader = (n) => process.env[n];

/** SMTP works with any mailbox or relay (Brevo, Gmail app password, Zoho, your host). OTP_SMTP_* names from other projects are accepted too. */
function resolveSmtp(env: EnvReader): SmtpSettings | null {
  const host = getSetting<string | null>('email.smtpHost') || env('SMTP_HOST') || env('OTP_SMTP_HOST');
  if (!host) return null;
  const port = Number(getSetting<number | null>('email.smtpPort') || env('SMTP_PORT') || env('OTP_SMTP_PORT') || 587);
  return {
    host,
    port: Number.isInteger(port) && port > 0 ? port : 587,
    user: getSetting<string | null>('email.smtpUser') || env('SMTP_USER') || env('OTP_SMTP_USER') || null,
    pass: getSetting<string | null>('email.smtpPass') || env('SMTP_PASS') || env('OTP_SMTP_PASS') || null,
  };
}

/**
 * Every provider that could send right now, best first. With "auto" the rest are fallbacks: when the first cannot send (a host that
 * blocks mail ports, a refused key), the next one is tried. A provider chosen by name is the only one used.
 */
export function resolveEmailProviders(env: EnvReader = fromProcessEnv): ProviderConfig[] {
  const wanted = String(getSetting<string | null>('email.provider') || env('EMAIL_PROVIDER') || 'auto').toLowerCase();
  const found: ProviderConfig[] = [];
  if (wanted === 'auto' || wanted === 'smtp') {
    const smtp = resolveSmtp(env);
    if (smtp) found.push({ provider: 'smtp', apiKey: smtp.host, smtp });
  }
  for (const p of PROVIDERS) {
    if (wanted !== 'auto' && wanted !== p.id) continue;
    const apiKey = getSetting<string | null>(p.setting) || env(p.env) || null;
    if (apiKey) found.push({ provider: p.id, apiKey });
  }
  return found;
}

/** Which provider will be used right now, or null when no email provider is configured. Safe to call from anywhere. */
export const resolveEmailProvider = (env: EnvReader = fromProcessEnv): ProviderConfig | null => resolveEmailProviders(env)[0] ?? null;

const LABEL: Record<EmailProvider, string> = { smtp: 'SMTP', brevo: 'Brevo', resend: 'Resend', sendgrid: 'SendGrid' };

export const isEmailConfigured = () => resolveEmailProvider() !== null;

/** A provider that does not answer must not keep a guest waiting for minutes. */
const HTTP_TIMEOUT_MS = 12_000;

/** The mail ports hosts tend to block (Render's free plan blocks all three), and the relays that also listen on 2525 for that reason. */
const BLOCKED_PORTS = new Set([25, 465, 587]);
const SPARE_PORT = 2525;
const HAS_SPARE_PORT = /(^|\.)(brevo\.com|sendinblue\.com|sendgrid\.net|mailgun\.org|postmarkapp\.com)$/i;

/** True only when no conversation with the server began, so trying again cannot send the email twice. */
const neverConnected = (err: any) =>
  err?.code === 'ECONNREFUSED' || (['ETIMEDOUT', 'ESOCKET', 'ECONNECTION'].includes(err?.code) && /^connect |connection timeout|greeting never received/i.test(String(err?.message)));

/** What the operator should do about a refusal. `status` 0 means the provider could not be reached at all. */
function howToFix(provider: EmailProvider, status: number, reason: string): string {
  const name = LABEL[provider];
  if (provider === 'smtp' && status === 0) {
    return /auth|credential|login|535/i.test(reason)
      ? 'The mail server refused the username or password. Check both under Settings > Email.'
      : 'The mail server could not be reached. Many hosts, free plans above all, block the mail ports 25, 465 and 587. Use an API key instead of SMTP (Brevo has a free one) under Settings > Email.';
  }
  if (status === 0) return `${name} could not be reached. Try again in a few minutes and check ${name}'s status page.`;
  if (provider === 'brevo' && /\bIP\b/i.test(reason)) {
    return 'Brevo is blocking the address of the Pangat server. In Brevo open Security > Authorised IPs and switch off blocking for API keys, because a cloud server changes its address.';
  }
  if (status === 402 || status === 429 || /credit|quota|limit/i.test(reason)) return `The ${name} sending allowance is used up. Wait for it to renew or move to a bigger ${name} plan.`;
  if (/sender|from address|domain|verif/i.test(reason)) return `${name} does not accept the sender address. Verify it in ${name} and enter the same address as "From address" under Settings > Email.`;
  if (status === 401 || status === 403) return `${name} refused the API key. Make a new key in ${name} and save it under Settings > Email.`;
  return `${name} refused the email. Its log shows the reason.`;
}

/** The provider's own words, without the recipient's address or any secret, short enough for a log line. */
function safeReason(raw: unknown, secrets: (string | null | undefined)[]): string {
  let t = String(raw ?? '').replace(/\s+/g, ' ').trim();
  for (const s of secrets) if (s) t = t.split(s).join('[hidden]');
  return t.replace(/[^\s<>"']+@[^\s<>"',;]+/g, '[address]').slice(0, 200);
}

/** Brevo and Resend answer { message }, SendGrid { errors: [{ message }] }. Anything else has no usable reason. */
async function refusal(r: Response): Promise<string> {
  const b: any = await r.json().catch(() => null);
  return String(b?.message ?? b?.errors?.[0]?.message ?? '');
}

@Injectable()
export class EmailDeliveryService {
  private readonly logger = new Logger(EmailDeliveryService.name);

  constructor(private readonly configService: ConfigService) {}

  private readonly env: EnvReader = (n) => this.configService.get<string>(n) ?? process.env[n];

  /** The address emails are sent from. The provider must have verified it. */
  senderAddress(): string {
    return getSetting<string | null>('email.fromEmail') || this.env('EMAIL_FROM') || this.env('OTP_FROM_EMAIL') || 'no-reply@pangat.in';
  }

  /**
   * Brevo says "accepted" to mail from an address it has not verified and then drops it, so a successful send proves nothing about the
   * sender. Returns what is wrong with it, or null when it is fine, when another provider is used, or when Brevo cannot tell.
   */
  async senderProblem(): Promise<string | null> {
    const cfg = resolveEmailProvider(this.env);
    if (cfg?.provider !== 'brevo') return null;
    const read = async (path: string): Promise<any> => {
      const r = await fetch(`https://api.brevo.com/v3/${path}`, { headers: { 'api-key': cfg.apiKey, accept: 'application/json' }, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    };
    try {
      const from = this.senderAddress().toLowerCase();
      const [{ senders }, { domains }] = await Promise.all([read('senders'), read('senders/domains')]);
      if ((senders ?? []).some((s: any) => s.active && String(s.email).toLowerCase() === from)) return null;
      if ((domains ?? []).some((d: any) => d.authenticated && from.endsWith(`@${String(d.domain_name).toLowerCase()}`))) return null;
      return `The sender ${from} is not verified in Brevo, so Brevo accepts the emails and then drops them. Verify it in Brevo under Senders, or enter a verified address as "From address".`;
    } catch {
      return null;
    }
  }

  /**
   * Dispatches transactional email through the configured provider (SMTP, or the Brevo / Resend / SendGrid HTTPS APIs).
   * Brevo and Resend both have a free tier, which is enough for password resets and OTPs at pilot scale.
   *
   * Returns delivered: true ONLY when the provider genuinely accepts the message. Never fabricates message IDs.
   * Never logs recipient addresses, codes, tokens or provider secrets.
   */
  async sendTransactionalEmail(options: EmailOptions): Promise<EmailDeliveryResult> {
    const providers = resolveEmailProviders(this.env);
    const fromEmail = this.senderAddress();
    const fromName = getSetting<string | null>('email.fromName') || 'Pangat Hospitality';

    if (!providers.length) {
      this.logger.warn('No transactional email provider configured (set SMTP_HOST, BREVO_API_KEY, RESEND_API_KEY or SENDGRID_API_KEY). Email dispatch skipped.');
      return {
        delivered: false,
        provider: 'none',
        error: 'Transactional email provider is not configured. Add an API key under Settings > Email or set SMTP_HOST (+ SMTP_USER / SMTP_PASS) or an API key such as BREVO_API_KEY.',
        fix: 'No email provider is set up. Add an API key under Settings > Email.',
      };
    }

    let failed: EmailDeliveryResult | undefined;
    for (const cfg of providers) {
      const secrets = [cfg.smtp?.pass, cfg.provider === 'smtp' ? null : cfg.apiKey, options.to];
      let status = 0;
      let reason: string;
      try {
        const res = await this.dispatch(cfg, { fromEmail, fromName }, options);
        if (res.ok) {
          this.logger.log(`Email dispatched via ${cfg.provider} (Provider ID: ${res.messageId || 'none'})`);
          return { delivered: true, provider: cfg.provider, ...(res.messageId ? { messageId: res.messageId } : {}) };
        }
        status = res.status;
        reason = safeReason(res.reason, secrets) || 'Request rejected by provider';
      } catch (err: any) {
        reason = safeReason(err?.message, secrets) || 'Network error during email dispatch';
      }
      const error = status ? `${LABEL[cfg.provider]} HTTP ${status}: ${reason}` : `${LABEL[cfg.provider]}: ${reason}`;
      this.logger.error(`Email not sent. ${error}`);
      // The first provider is the one the operator meant to use, so its failure is the one to report
      failed ??= { delivered: false, provider: cfg.provider, error, fix: howToFix(cfg.provider, status, reason) };
    }
    return failed!;
  }

  /** Relays whose usual port turned out to be blocked here, until the next restart */
  private readonly useSparePort = new Set<string>();

  openSmtp(c: SmtpSettings) {
    return nodemailer.createTransport({
      host: c.host,
      port: c.port,
      secure: c.port === 465, // the others upgrade with STARTTLS
      requireTLS: c.port === 587 || c.port === SPARE_PORT, // never send credentials in clear on a submission port
      ...(c.user ? { auth: { user: c.user, pass: c.pass ?? '' } } : {}),
      connectionTimeout: 8_000,
      greetingTimeout: 8_000,
      socketTimeout: 15_000,
    });
  }

  private async sendSmtp(c: SmtpSettings, from: { fromEmail: string; fromName: string }, o: EmailOptions) {
    const transport = this.openSmtp(c);
    try {
      const info = await transport.sendMail({
        from: { name: from.fromName, address: from.fromEmail },
        to: o.to,
        subject: o.subject,
        html: o.htmlContent,
        ...(o.textContent ? { text: o.textContent } : {}),
      });
      const accepted = Array.isArray(info.accepted) && info.accepted.length > 0;
      return { ok: accepted, status: accepted ? 250 : 550, messageId: info.messageId };
    } finally {
      transport.close();
    }
  }

  private async dispatch(
    cfg: ProviderConfig,
    from: { fromEmail: string; fromName: string },
    o: EmailOptions,
  ): Promise<{ ok: boolean; status: number; messageId?: string; reason?: string }> {
    const json = { 'Content-Type': 'application/json' };

    if (cfg.provider === 'smtp') {
      const c = cfg.smtp!;
      const spare = BLOCKED_PORTS.has(c.port) && HAS_SPARE_PORT.test(c.host);
      if (spare && this.useSparePort.has(c.host)) return this.sendSmtp({ ...c, port: SPARE_PORT }, from, o);
      try {
        return await this.sendSmtp(c, from, o);
      } catch (err) {
        if (!spare || !neverConnected(err)) throw err;
        this.logger.warn(`${c.host} cannot be reached on port ${c.port}; trying port ${SPARE_PORT}`);
        const res = await this.sendSmtp({ ...c, port: SPARE_PORT }, from, o);
        this.useSparePort.add(c.host); // the next guest does not wait for the blocked port again
        return res;
      }
    }

    if (cfg.provider === 'brevo') {
      const r = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        headers: { ...json, 'api-key': cfg.apiKey, accept: 'application/json' },
        body: JSON.stringify({
          sender: { email: from.fromEmail, name: from.fromName },
          to: [{ email: o.to }],
          subject: o.subject,
          htmlContent: o.htmlContent,
          ...(o.textContent ? { textContent: o.textContent } : {}),
        }),
      });
      if (!r.ok) return { ok: false, status: r.status, reason: await refusal(r) };
      const body: any = await r.json().catch(() => ({}));
      return { ok: r.ok, status: r.status, messageId: body?.messageId };
    }

    if (cfg.provider === 'resend') {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        headers: { ...json, Authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify({
          from: `${from.fromName} <${from.fromEmail}>`,
          to: [o.to],
          subject: o.subject,
          html: o.htmlContent,
          ...(o.textContent ? { text: o.textContent } : {}),
        }),
      });
      if (!r.ok) return { ok: false, status: r.status, reason: await refusal(r) };
      const body: any = await r.json().catch(() => ({}));
      return { ok: r.ok, status: r.status, messageId: body?.id };
    }

    const r = await fetch('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST',
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      headers: { ...json, Authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: o.to }], subject: o.subject }],
        from: { email: from.fromEmail, name: from.fromName },
        content: [
          { type: 'text/html', value: o.htmlContent },
          ...(o.textContent ? [{ type: 'text/plain', value: o.textContent }] : []),
        ],
      }),
    });
    const raw = r.headers.get('x-message-id');
    if (!r.ok) return { ok: false, status: r.status, reason: await refusal(r) };
    return { ok: r.status === 200 || r.status === 202, status: r.status, messageId: raw?.trim() || undefined };
  }
}
