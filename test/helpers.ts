import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { createPool } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';

const url = process.env.DATABASE_URL;

/**
 * A fresh, migrated schema per test file so files can run in parallel and
 * never need to delete ledger rows (which the ledger forbids anyway).
 */
export async function freshDb(): Promise<{ pool: pg.Pool; drop: () => Promise<void> }> {
  if (!url) throw new Error('DATABASE_URL must point at a PostgreSQL database for integration tests');
  const schema = `test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();
  const pool = createPool({ connectionString: url, schema, max: 4 });
  await migrate(pool);
  return {
    pool,
    drop: async () => {
      await pool.end();
      const c = new pg.Client({ connectionString: url });
      await c.connect();
      await c.query(`DROP SCHEMA ${schema} CASCADE`);
      await c.end();
    },
  };
}
