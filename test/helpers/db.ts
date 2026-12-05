import { pool } from '../../src/db/pool.js';

const KEEP = ['schema_migrations', 'app_secrets'];

/** Empties every table except migrations and secrets. Call in beforeAll of each test file. */
export async function resetDb(): Promise<void> {
  const { rows } = await pool.query<{ list: string | null }>(
    `SELECT string_agg(format('%I.%I', schemaname, tablename), ', ') AS list
       FROM pg_tables WHERE schemaname = 'public' AND NOT (tablename = ANY($1))`,
    [KEEP],
  );
  if (rows[0]?.list) await pool.query(`TRUNCATE ${rows[0].list} RESTART IDENTITY CASCADE`);
}
