import { parseArgs } from 'node:util';
import { createPool } from '../db/pool.ts';
import { migrate } from '../db/migrate.ts';
import { generate } from './generate.ts';

const { values } = parseArgs({
  options: {
    orders: { type: 'string', default: '100000' },
    date: { type: 'string', default: new Date().toISOString().slice(0, 10) },
    out: { type: 'string', default: 'data' },
    seed: { type: 'string', default: '42' },
    'files-only': { type: 'boolean', default: false },
  },
});

if (!/^\d{4}-\d{2}-\d{2}$/.test(values.date!)) throw new Error(`--date must be YYYY-MM-DD, got "${values.date}"`);
const pool = values['files-only'] ? undefined : createPool();
try {
  if (pool) await migrate(pool);
  const t0 = performance.now();
  const m = await generate({
    orders: Number(values.orders),
    date: values.date!,
    outDir: values.out!,
    seed: Number(values.seed),
    pool,
  });
  console.log(`generated ${m.orders} orders and settlement files for ${m.date} in ${Math.round(performance.now() - t0)} ms`);
  console.log(`  ${m.files.stripe} (${m.expected.stripe.settlementRows} rows)`);
  console.log(`  ${m.files.adyen} (${m.expected.adyen.settlementRows} rows)`);
  console.log('injected anomalies:', JSON.stringify(m.expected, null, 2));
} finally {
  await pool?.end();
}
