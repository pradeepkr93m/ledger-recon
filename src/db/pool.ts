import pg from 'pg';

// bigint (int8) and numeric come back as strings by default; amounts in this
// project are minor units well inside Number.MAX_SAFE_INTEGER, so parse them.
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number(v));

export const DEFAULT_DATABASE_URL = 'postgres://postgres:postgres@localhost:5432/ledger';

export function createPool(opts: { connectionString?: string; schema?: string; max?: number } = {}): pg.Pool {
  return new pg.Pool({
    connectionString: opts.connectionString ?? process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL,
    max: opts.max ?? 10,
    // Tests run each file in its own schema.
    options: opts.schema ? `-c search_path=${opts.schema}` : undefined,
  });
}

/** Run fn in a transaction; rolls back on error. */
export async function withTx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
