/** When an order code cannot be emailed: use a second way if there is one, say why in words the operator can act on, and never punish the guest for it. */
import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import nodemailer from 'nodemailer'
process.env.JWT_SECRET = 'x'.repeat(40)
const { EmailDeliveryService, resolveEmailProviders } = await import('../dist/common/services/email-delivery.service.js')
const { OtpService } = await import('../dist/common/services/otp.service.js')
const { GuestVerificationService } = await import('../dist/guest-verification/guest-verification.service.js')

const KEYS = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'OTP_SMTP_HOST', 'BREVO_API_KEY', 'RESEND_API_KEY', 'SENDGRID_API_KEY', 'EMAIL_PROVIDER', 'EMAIL_FROM']
const mail = { to: 'guest@example.com', subject: 'S', htmlContent: '<p>x</p>', textContent: 'x' }
const realFetch = globalThis.fetch
let calls, answer
const json = (status, body) => new Response(JSON.stringify(body), { status })
const svc = () => new EmailDeliveryService({ get: () => undefined })
/** A port nothing listens on: refused at once, like a host that blocks mail ports, only quicker. */
const closedPort = () => new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)) }) })

beforeEach(() => {
  KEYS.forEach((k) => delete process.env[k]); calls = []; answer = () => json(201, { messageId: 'm1' })
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), init }); return answer(String(url), init) }
})
afterEach(() => { globalThis.fetch = realFetch; KEYS.forEach((k) => delete process.env[k]) })

describe('a second way to send', () => {
  it('when SMTP cannot connect, the email goes through the API key that is also set', async () => {
    process.env.SMTP_HOST = '127.0.0.1'; process.env.SMTP_PORT = String(await closedPort()); process.env.BREVO_API_KEY = 'k'
    assert.deepEqual(resolveEmailProviders().map((p) => p.provider), ['smtp', 'brevo'])
    const r = await svc().sendTransactionalEmail(mail)
    assert.deepEqual([r.delivered, r.provider, calls.length], [true, 'brevo', 1])
  })
  it('a refused Brevo email goes out through Resend, and one that was accepted is never sent twice', async () => {
    process.env.BREVO_API_KEY = 'k'; process.env.RESEND_API_KEY = 'r'
    answer = (u) => (u.includes('brevo') ? json(401, { code: 'unauthorized', message: 'Key not found' }) : json(200, { id: 'r1' }))
    assert.equal((await svc().sendTransactionalEmail(mail)).provider, 'resend')
    calls = []; answer = () => json(201, { messageId: 'm1' })
    await svc().sendTransactionalEmail(mail); assert.equal(calls.length, 1)
  })
  it('a provider chosen by name is the only one used', async () => {
    process.env.BREVO_API_KEY = 'k'; process.env.RESEND_API_KEY = 'r'; process.env.EMAIL_PROVIDER = 'brevo'
    answer = () => json(500, {})
    assert.equal((await svc().sendTransactionalEmail(mail)).delivered, false); assert.equal(calls.length, 1)
  })
  it('a provider that never answers is given up on', async () => {
    process.env.BREVO_API_KEY = 'k'
    await svc().sendTransactionalEmail(mail); assert.ok(calls[0].init.signal instanceof AbortSignal)
  })
})

describe('a host that blocks the usual mail ports (Render\'s free plan does)', () => {
  /** A mail server that takes everything, or hangs up on the login. */
  const mailServer = (login = true) => new Promise((ok) => {
    const got = { mails: 0 }
    const s = net.createServer((c) => {
      let data = false; c.on('error', () => {}); c.write('220 t\r\n')
      c.on('data', (b) => { for (const l of String(b).split('\r\n')) {
        if (data) { if (l === '.') { data = false; got.mails++; c.write('250 ok\r\n') } continue }
        if (/^EHLO/.test(l)) c.write('250-t\r\n250 AUTH PLAIN\r\n'); else if (/^AUTH/.test(l)) c.write(login ? '235 ok\r\n' : '535 bad login\r\n')
        else if (l === 'DATA') { data = true; c.write('354 go\r\n') } else if (l) c.write('250 ok\r\n')
      } })
    }).listen(0, '127.0.0.1', () => ok({ port: s.address().port, got, close: () => s.close() }))
  })
  /** The service with its connections led to local ports; `tried` lists the ports it asked for. */
  const routed = (ports) => {
    const s = svc(), tried = []
    s.openSmtp = (c) => { tried.push(c.port); return nodemailer.createTransport({ host: '127.0.0.1', port: ports[c.port], ...(c.user ? { auth: { user: c.user, pass: c.pass } } : {}) }) }
    return { s, tried }
  }
  const brevoSmtp = () => Object.assign(process.env, { SMTP_HOST: 'smtp-relay.brevo.com', SMTP_PORT: '587', SMTP_USER: 'u', SMTP_PASS: 'p' })

  it('goes through port 2525, and straight to it the next time', async () => {
    brevoSmtp(); const srv = await mailServer(); const { s, tried } = routed({ 587: await closedPort(), 2525: srv.port })
    try {
      assert.equal((await s.sendTransactionalEmail(mail)).delivered, true); assert.deepEqual(tried, [587, 2525])
      assert.equal((await s.sendTransactionalEmail(mail)).delivered, true); assert.deepEqual(tried, [587, 2525, 2525]); assert.equal(srv.got.mails, 2)
    } finally { srv.close() }
  })
  it('a refused login is not a blocked port: it is reported, not tried again', async () => {
    brevoSmtp(); const srv = await mailServer(false); const { s, tried } = routed({ 587: srv.port, 2525: srv.port })
    try { const r = await s.sendTransactionalEmail(mail); assert.equal(r.delivered, false); assert.match(r.fix, /password/i); assert.deepEqual(tried, [587]) } finally { srv.close() }
  })
  it('a mail server without that port is only tried once', async () => {
    brevoSmtp(); process.env.SMTP_HOST = 'smtp.gmail.com'; const { s, tried } = routed({ 587: await closedPort() })
    assert.match((await s.sendTransactionalEmail(mail)).fix, /port/i); assert.deepEqual(tried, [587])
  })
  it('never sends the password in clear on the spare port either', async () => {
    brevoSmtp(); const t = svc().openSmtp({ host: 'smtp-relay.brevo.com', port: 2525, user: 'u', pass: 'p' })
    assert.equal(t.options.requireTLS, true); t.close()
  })
})

describe('why it failed, in words the operator can act on', () => {
  const why = async (status, body) => { process.env.BREVO_API_KEY = 'secret-key-1'; answer = () => json(status, body); return svc().sendTransactionalEmail(mail) }
  it('names a blocked server address', async () => {
    const r = await why(401, { code: 'unauthorized', message: 'We have detected you are using an unrecognised IP address 74.1.2.3.' })
    assert.match(r.error, /Brevo HTTP 401/); assert.match(r.fix, /Authorised IPs/i)
  })
  it('names a wrong key, an unverified sender and a used-up allowance', async () => {
    assert.match((await why(401, { code: 'unauthorized', message: 'Key not found' })).fix, /API key/)
    assert.match((await why(400, { code: 'invalid_parameter', message: 'Sender is not valid' })).fix, /sender/i)
    assert.match((await why(402, { code: 'not_enough_credits', message: 'not enough credits' })).fix, /allowance|limit/i)
  })
  it('names a host that blocks mail ports', async () => {
    process.env.SMTP_HOST = '127.0.0.1'; process.env.SMTP_PORT = String(await closedPort())
    const r = await svc().sendTransactionalEmail(mail)
    assert.equal(r.delivered, false); assert.match(r.fix, /port/i); assert.match(r.fix, /API key/i)
  })
  it('never repeats the guest address or the key', async () => {
    const r = await why(400, { message: 'guest@example.com is blocked, key secret-key-1' })
    assert.doesNotMatch(JSON.stringify(r), /guest@example\.com|secret-key-1/)
  })
  it('survives an answer that is not JSON', async () => {
    process.env.BREVO_API_KEY = 'k'; answer = () => new Response('<html>bad gateway</html>', { status: 502 })
    const r = await svc().sendTransactionalEmail(mail); assert.match(r.error, /502/); assert.ok(r.fix)
  })
})

describe('is the sender address allowed? (Brevo accepts mail from an unverified sender, then drops it)', () => {
  const check = (senders, domains) => { process.env.BREVO_API_KEY = 'k'; answer = (u) => (u.endsWith('/senders/domains') ? json(200, { domains }) : json(200, { senders })); return svc().senderProblem() }
  it('warns when neither the address nor its domain is verified', async () => {
    process.env.EMAIL_FROM = 'hello@cafe.example'
    assert.match(await check([{ email: 'other@cafe.example', active: true }], []), /hello@cafe\.example/)
    assert.match(await check([{ email: 'hello@cafe.example', active: false }], []), /not verified/)
  })
  it('is quiet for a verified address, a verified domain, or when Brevo cannot say', async () => {
    process.env.EMAIL_FROM = 'Hello@cafe.example'
    assert.equal(await check([{ email: 'hello@cafe.example', active: true }], []), null)
    assert.equal(await check([], [{ domain_name: 'cafe.example', authenticated: true }]), null)
    answer = () => json(500, {}); assert.equal(await svc().senderProblem(), null)
  })
})

describe('a code that was never sent does not count against the guest', () => {
  const db = () => {
    const rows = []
    return { rows, async query(sql, p = []) {
      if (sql.includes('COUNT(*) FILTER')) return [{ per_hour: rows.length, last_at: rows.length ? new Date(rows.at(-1).at) : null }]
      if (sql.startsWith('INSERT')) { rows.push({ hash: p[2], at: Date.now() }); return [] }
      if (sql.startsWith('DELETE')) { const i = rows.findIndex((r) => r.hash === p[2]); if (i >= 0) rows.splice(i, 1); return [] }
      return []
    } }
  }
  it('the next try is allowed at once, however often sending failed', async () => {
    let up = false; const d = db()
    const otp = new OtpService(d, { sendTransactionalEmail: async () => ({ delivered: up, provider: 'brevo', fix: up ? undefined : 'Check the key.' }) })
    for (let i = 0; i < 7; i++) assert.equal(await otp.issue('ORDER', 'a@b.com'), false)
    assert.equal(d.rows.length, 0); up = true
    assert.equal(await otp.issue('ORDER', 'a@b.com'), true)
  })
  it('the mobile number is not used up either, and the alert says what to do', async () => {
    process.env.BREVO_API_KEY = 'k'
    let up = false; const alerts = []
    const otp = { issue: async () => up, lastProblem: 'Brevo HTTP 401. In Brevo, switch off IP blocking.' }
    const s = new GuestVerificationService({ findOne: async () => ({ id: 'o-email-fail', name: 'Cafe', isActive: true }) }, otp, { emit: async (...a) => { alerts.push(a) } })
    const ask = () => s.requestCode({ restaurantSlug: 'cafe', phone: '9811111111', email: 'a@b.com', consentAccepted: true })
    for (let i = 0; i < 8; i++) await assert.rejects(ask, (e) => e.getResponse().code === 'CODE_NOT_SENT')
    up = true; assert.equal((await ask()).channel, 'EMAIL')
    assert.match(alerts[0][3], /switch off IP blocking/)
  })
})
