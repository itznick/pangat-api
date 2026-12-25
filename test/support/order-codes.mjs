/**
 * For the website's browser tests: a pretend mailbox, so a test can order like a guest who reads the emailed code.
 * THROWAWAY database only. Run beside the API:  node test/support/order-codes.mjs 4188
 *   POST /on    the API now emails order codes (to here)       POST /off   back to no email provider, so no codes
 *   GET  /code?to=<address>   the newest code sent there, or 404
 */
import http from 'node:http';
import net from 'node:net';
import pg from 'pg';

const DB = process.env.DATABASE_URL || 'postgres://postgres:pg@localhost:5432/pangat';
if (/neon\.tech|amazonaws|render\.com|supabase|railway/i.test(DB)) throw new Error('Refusing to run against a hosted database');
const PORT = Number(process.argv[2] || 4188);
const pool = new pg.Pool({ connectionString: DB, max: 2 });
const KEYS = ['email.smtpHost', 'email.smtpPort'];

const codes = new Map();
const smtp = net.createServer((s) => {
  let data = false, buf = '', msg = '', to = '';
  s.on('error', () => {}); s.write('220 test\r\n');
  s.on('data', (d) => {
    buf += d; let i;
    while ((i = buf.indexOf('\r\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      if (data) {
        if (line !== '.') { msg += `${line}\n`; continue; }
        data = false; const code = /Code: (\d{6})/.exec(msg.replace(/=\n/g, ''))?.[1];
        if (code) codes.set(to.toLowerCase(), code);
        msg = ''; s.write('250 ok\r\n'); continue;
      }
      if (/^RCPT TO:<([^>]+)>/i.test(line)) to = /<([^>]+)>/.exec(line)[1];
      if (/^DATA/i.test(line)) { data = true; s.write('354 go\r\n'); } else if (/^QUIT/i.test(line)) { s.write('221 bye\r\n'); s.end(); } else s.write('250 ok\r\n');
    }
  });
});
await new Promise((ok) => smtp.listen(0, '127.0.0.1', ok));

const off = () => pool.query('DELETE FROM platform_settings WHERE key = ANY($1)', [KEYS]);
const on = async () => {
  for (const [key, value] of [[KEYS[0], '127.0.0.1'], [KEYS[1], smtp.address().port]]) {
    await pool.query(`INSERT INTO platform_settings (key, value, is_secret, updated_by, updated_at) VALUES ($1, $2::jsonb, false, 'test-harness', now()) ON CONFLICT (key) DO UPDATE SET value = $2::jsonb`, [key, JSON.stringify(value)]);
  }
};
http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    if (req.method === 'POST' && u.pathname === '/on') await on();
    else if (req.method === 'POST' && u.pathname === '/off') await off();
    else {
      const code = codes.get((u.searchParams.get('to') || '').toLowerCase());
      res.writeHead(code ? 200 : 404).end(code ?? ''); return;
    }
    res.writeHead(200).end('ok');
  } catch (e) { res.writeHead(500).end(String(e.message)); }
}).listen(PORT, '127.0.0.1', () => console.log(`order codes on ${PORT}`));
