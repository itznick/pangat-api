/** "T-05", "Table 5", "05" and "5" are the same table; "B5" is not, because its section letter differs. */
function tableKey(raw: unknown): string {
  const s = String(raw ?? '').toUpperCase().replace(/[\s\-_#.]/g, '');
  const m = /^([A-Z]*)(\d+)$/.exec(s);
  if (!m) return s;
  const section = ['', 'T', 'TABLE', 'TBL'].includes(m[1]) ? 'T' : m[1];
  return `${section}${Number(m[2])}`;
}

/**
 * The table a guest scanned or typed, or null when the outlet has no such table. An exact match wins over an equivalent one.
 * The section letter always counts: a guest at a removed table "B5" must never have food sent to "T05".
 */
export function matchTable<T extends { tableNumber: string }>(tables: T[], raw: unknown): T | null {
  const wanted = String(raw ?? '').trim().toUpperCase();
  if (!wanted) return null;
  const key = tableKey(wanted);
  return tables.find((t) => t.tableNumber.trim().toUpperCase() === wanted) ?? tables.find((t) => tableKey(t.tableNumber) === key) ?? null;
}
