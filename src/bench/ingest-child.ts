// Runs one ingest in a fresh process so its peak RSS is not polluted by
// earlier phases. --mode stream uses the real ingest path; --mode whole is
// the naive baseline: read the whole file, parse it into an array, then insert.
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { parse as parseSync } from 'csv-parse/sync';
import { createPool, withTx } from '../db/pool.ts';
import { ingestSettlementFile } from '../recon/ingest.ts';
import { getAdapter } from '../recon/adapters/index.ts';

const { values: a } = parseArgs({
  options: {
    schema: { type: 'string' }, psp: { type: 'string' }, file: { type: 'string' }, date: { type: 'string' },
    'batch-size': { type: 'string', default: '5000' }, mode: { type: 'string', default: 'stream' },
  },
});
const pool = createPool({ schema: a.schema, max: 2 });
let peakHeap = 0;
const timer = setInterval(() => { peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed); }, 5);
const t0 = performance.now();
let rows = 0;
let fileId: number | null = null;

if (a.mode === 'stream') {
  const r = await ingestSettlementFile(pool, a.file!, { psp: a.psp!, settlementDate: a.date!, batchSize: Number(a['batch-size']) });
  rows = r.rows;
  fileId = r.fileId;
} else {
  const adapter = getAdapter(a.psp!);
  const text = await readFile(a.file!, 'utf8');
  const records = parseSync(text, { columns: true }) as Record<string, string>[];
  const mapped = records.map((r, i) => adapter.map(r, i + 2)).flatMap((m) => (m.ok ? [m.row] : []));
  await withTx(pool, async (c) => {
    const { rows: f } = await c.query(
      `INSERT INTO settlement_files (psp, filename, sha256, settlement_date) VALUES ($1, 'baseline', md5(random()::text), $2) RETURNING id`,
      [a.psp, a.date]);
    for (let i = 0; i < mapped.length; i += 5000) {
      const b = mapped.slice(i, i + 5000);
      await c.query(
        `INSERT INTO settlement_rows (file_id, psp, line_no, record_type, psp_reference, merchant_reference, gross, fee, net, currency, booked_at)
         SELECT $1, $2, * FROM unnest($3::int[], $4::text[], $5::text[], $6::text[], $7::bigint[], $8::bigint[], $9::bigint[], $10::text[], $11::timestamptz[])`,
        [f[0].id, a.psp, b.map((r) => r.lineNo), b.map((r) => r.recordType), b.map((r) => r.pspReference),
          b.map((r) => r.merchantReference), b.map((r) => r.gross), b.map((r) => r.fee), b.map((r) => r.net),
          b.map((r) => r.currency), b.map((r) => r.bookedAt)]);
    }
    // Roll back so the baseline rows never take part in reconciliation.
    throw Object.assign(new Error('rollback'), { rollback: true });
  }).catch((e) => { if (!e.rollback) throw e; });
  rows = mapped.length;
}
clearInterval(timer);
await pool.end();
process.stdout.write(JSON.stringify({
  fileId, rows, ms: Math.round(performance.now() - t0),
  maxRssMb: Math.round(process.resourceUsage().maxRSS / 1024),
  peakHeapMb: Math.round(peakHeap / 1024 / 1024),
}));
