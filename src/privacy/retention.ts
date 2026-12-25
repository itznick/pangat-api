import { DataSource } from 'typeorm';
import { getSetting } from '../platform/settings.service.js';

/**
 * Scheduled sweep: contact details and free-text dish notes on old FINISHED orders, and old demo requests.
 * Amounts, items, tax and payment fields stay: they are the business's financial record. Personal details are not needed for that.
 */
export async function runPrivacyRetention(ds: DataSource): Promise<{ ordersAnonymised: number; leadsDeleted: number }> {
  const months = getSetting<number>('compliance.dinerDataRetentionMonths') ?? 12;
  const leadMonths = getSetting<number>('compliance.leadRetentionMonths') || 18;
  const ordersAnonymised =
    months > 0
      ? ((await ds.query(
          `WITH old AS (
             SELECT id FROM orders WHERE created_at < now() - ($1 || ' months')::interval AND order_status IN ('COMPLETED','CANCELLED')
               AND (customer_phone IS NOT NULL OR customer_email IS NOT NULL OR customer_name IS NOT NULL OR delivery_address IS NOT NULL)),
           item_notes AS (UPDATE order_items SET notes = NULL WHERE notes IS NOT NULL AND order_id IN (SELECT id FROM old))
           UPDATE orders SET customer_name = NULL, customer_phone = NULL, customer_email = NULL, delivery_address = NULL, delivery_instructions = NULL,
             feedback = CASE WHEN feedback IS NULL THEN NULL ELSE feedback - 'comment' END
           WHERE id IN (SELECT id FROM old)`,
          [String(months)],
        ))[1] as number)
      : 0;
  const leadsDeleted = (await ds.query(`DELETE FROM leads WHERE created_at < now() - ($1 || ' months')::interval`, [String(leadMonths)]))[1] as number;
  // Sign-in and order codes are useless after minutes; the address they went to must not stay behind. A day keeps the hourly send limit honest.
  await ds.query(`DELETE FROM otp_codes WHERE created_at < now() - interval '1 day'`);
  return { ordersAnonymised, leadsDeleted };
}
