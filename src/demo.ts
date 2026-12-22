// End-to-end demo used by `docker compose up`: migrate, seed synthetic data
// (once), reconcile both PSP files, write reports. Safe to re-run.
import { createPool } from './db/pool.ts';
import { migrate } from './db/migrate.ts';
import { generate } from './seed/generate.ts';
import { ingestSettlementFile } from './recon/ingest.ts';
import { reconcileFile } from './recon/match.ts';
import { writeReports } from './recon/report.ts';
import type { Psp } from './recon/adapters/types.ts';

const orders = Number(process.env.SEED_ORDERS ?? 100_000);
// Empty means today (UTC): the files settle yesterday's captures, T+1.
const date = process.env.SEED_DATE || new Date().toISOString().slice(0, 10);
if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) {
  throw new Error(`SEED_DATE must be YYYY-MM-DD, got "${date}"`);
}
const dataDir = process.env.DATA_DIR ?? 'data';
const reportDir = process.env.REPORT_DIR ?? 'reports';

const pool = createPool();
try {
  await migrate(pool, (m) => console.log(`[migrate] ${m}`));
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM recon_runs');
  if (rows[0].n > 0) {
    console.log(`[demo] ${rows[0].n} recon run(s) already present; skipping seed`);
  } else {
    console.log(`[demo] generating ${orders} synthetic orders for settlement date ${date}`);
    const m = await generate({ orders, date, outDir: dataDir, pool });
    for (const psp of ['stripe', 'adyen'] as Psp[]) {
      const ing = await ingestSettlementFile(pool, m.files[psp], { psp, settlementDate: date });
      const s = await reconcileFile(pool, ing.fileId);
      const out = await writeReports(pool, s.runId, reportDir);
      console.log(`[demo] ${psp}: ${ing.rows} rows ingested in ${Math.round(ing.ms)} ms; matched ${s.matched} in ${s.ms} ms;`,
        `exceptions ${JSON.stringify(s.exceptions)}; report ${out.csv}`);
    }
  }
} finally {
  await pool.end();
}
