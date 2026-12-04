/** TypeORM returns [rows, count] for UPDATE/DELETE ... RETURNING on Postgres and plain rows for SELECT / INSERT. */
export const rowsOf = (r: any): any[] => (Array.isArray(r) && r.length === 2 && Array.isArray(r[0]) && typeof r[1] === 'number' ? r[0] : Array.isArray(r) ? r : []);
