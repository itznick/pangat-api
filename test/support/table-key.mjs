/** The secret part of a table's QR code, read from the THROWAWAY test database (a guest gets it by scanning the card on the table). */
import pg from 'pg';

const DB = process.env.DATABASE_URL || 'postgres://postgres:pg@localhost:5432/pangat';
if (/neon\.tech|amazonaws|render\.com|supabase|railway/i.test(DB)) throw new Error('Refusing to run against a hosted database');
const pool = new pg.Pool({ connectionString: DB, max: 1, allowExitOnIdle: true });

/** "1", "01" and "T01" are the same table to the API, and here. */
export async function tableKey(slug, table) {
  const name = /^\d+$/.test(String(table)) ? `T${String(Number(table)).padStart(2, '0')}` : String(table);
  const { rows } = await pool.query('SELECT t.qr_token FROM tables t JOIN restaurants r ON r.id = t.restaurant_id WHERE r.slug = $1 AND t.table_number = $2', [slug, name]);
  if (!rows[0]) throw new Error(`no table ${name} at ${slug}`);
  return rows[0].qr_token;
}
