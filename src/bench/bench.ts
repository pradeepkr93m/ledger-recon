// Benchmark: generate N synthetic orders + settlement files, then time and
// measure memory for each phase. Runs in a throwaway schema and checks the
// recon output against the generator's ground truth, so a fast-but-wrong run
// fails loudly.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir, cpus, totalmem } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { writeFile } from 'node:fs/promises';
import pg from 'pg';
import { createPool } from '../db/pool.ts';
import { migrate } from '../db/migrate.ts';
import { generate } from '../seed/generate.ts';
import { reconcileFile } from '../recon/match.ts';
import { writeReports } from '../recon/report.ts';
import type { Psp } from '../recon/adapters/types.ts';

const { values } = parseArgs({
  options: {
    orders: { type: 'string', default: '100000' },
    out: { type: 'string' },
    'batch-size': { type: 'string', default: '5000' },
  },
});
const N = Number(values.orders);
const batchSize = Number(values['batch-size']);
const MB = 1024 * 1024;

interface Phase { phase: string; ms: number; rows?: number; peakRssMb: number; peakHeapMb: number; isolated?: boolean }

const CHILD = fileURLToPath(new URL('./ingest-child.ts', import.meta.url));
/** Ingest in a child process so its peak RSS is its own. */
async function ingestIsolated(phase: string, args: Record<string, string>) {
  const { stdout } = await promisify(execFile)(process.execPath,
    [CHILD, ...Object.entries(args).flatMap(([k, v]) => [`--${k}`, v])],
    { env: process.env, maxBuffer: 1 << 20 });
  const r = JSON.parse(stdout) as { fileId: number; rows: number; ms: number; maxRssMb: number; peakHeapMb: number };
  phases.push({ phase, ms: r.ms, rows: r.rows, peakRssMb: r.maxRssMb, peakHeapMb: r.peakHeapMb, isolated: true });
  return r;
}
const phases: Phase[] = [];

/** Run fn while sampling RSS and heap every 10 ms; record the peaks. */
async function measure<T>(phase: string, fn: () => Promise<T>, rows?: (r: T) => number): Promise<T> {
  globalThis.gc?.();
  let peakRss = process.memoryUsage().rss;
  let peakHeap = process.memoryUsage().heapUsed;
  const timer = setInterval(() => {
    const m = process.memoryUsage();
    if (m.rss > peakRss) peakRss = m.rss;
    if (m.heapUsed > peakHeap) peakHeap = m.heapUsed;
  }, 10);
  const t0 = performance.now();
  try {
    const out = await fn();
    const m = process.memoryUsage();
    peakRss = Math.max(peakRss, m.rss);
    peakHeap = Math.max(peakHeap, m.heapUsed);
    phases.push({
      phase, ms: Math.round(performance.now() - t0), rows: rows?.(out),
      peakRssMb: Math.round(peakRss / MB), peakHeapMb: Math.round(peakHeap / MB),
    });
    return out;
  } finally {
    clearInterval(timer);
  }
}

const schema = `bench_${Date.now()}`;
const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
await admin.connect();
await admin.query(`CREATE SCHEMA ${schema}`);
const pool = createPool({ schema, max: 4 });
const dir = await mkdtemp(path.join(tmpdir(), 'ledger-recon-bench-'));
const date = '2026-12-21';

try {
  await migrate(pool);
  const manifest = await measure('generate orders + files (DB insert of orders)', () =>
    generate({ orders: N, date, outDir: dir, pool, batchSize }), (m) => m.orders);

  const sizes: Record<string, number> = {};
  let failures = 0;
  for (const psp of ['stripe', 'adyen'] as Psp[]) {
    sizes[psp] = (await stat(manifest.files[psp])).size;
    const ing = await ingestIsolated(`ingest ${psp}: stream + batch ${batchSize}`, {
      schema, psp, file: manifest.files[psp], date, 'batch-size': String(batchSize), mode: 'stream' });
    if (psp === 'stripe') {
      await ingestIsolated('ingest stripe: baseline, whole file in memory', {
        schema, psp, file: manifest.files[psp], date, mode: 'whole' });
    }
    const s = await measure(`reconcile ${psp} (SQL set-based)`, () => reconcileFile(pool, ing.fileId),
      (r) => r.settlementPaymentRows);
    await measure(`write ${psp} JSON + CSV report`, () => writeReports(pool, s.runId, dir));
    const { matched, settlementRows: _rows, ...expected } = manifest.expected[psp];
    const ok = JSON.stringify(s.exceptions) === JSON.stringify(expected) && s.matched === matched;
    if (!ok) failures++;
    console.log(`${psp}: ${ok ? 'OK' : 'MISMATCH'} matched=${s.matched} exceptions=${JSON.stringify(s.exceptions)}`);
  }

  const result = {
    orders: manifest.orders,
    fileSizesMb: Object.fromEntries(Object.entries(sizes).map(([k, v]) => [k, +(v / MB).toFixed(1)])),
    machine: { platform: process.platform, arch: process.arch, cpus: cpus()[0]?.model, cores: cpus().length,
      memGb: Math.round(totalmem() / 1024 ** 3), node: process.version,
      postgres: (await pool.query('SHOW server_version')).rows[0].server_version },
    processMaxRssMb: Math.round(process.resourceUsage().maxRSS / 1024),
    phases,
  };
  console.log('\n| Phase | Rows | Time | Rows/s | Peak RSS | Peak heap |\n|---|---:|---:|---:|---:|---:|');
  // Peak RSS of isolated phases is that child process's own maximum; for the
  // rest it is the bench process's RSS, which never shrinks back.
  for (const p of phases) {
    const rps = p.rows ? Math.round(p.rows / (p.ms / 1000)).toLocaleString('en-GB') : '';
    console.log(`| ${p.phase} | ${p.rows?.toLocaleString('en-GB') ?? ''} | ${(p.ms / 1000).toFixed(2)} s | ${rps} | ${p.peakRssMb} MB | ${p.peakHeapMb} MB |`);
  }
  console.log(`\nfiles: ${JSON.stringify(result.fileSizesMb)} MB; machine: ${JSON.stringify(result.machine)}`);
  if (values.out) await writeFile(values.out, JSON.stringify(result, null, 2) + '\n');
  if (failures) {
    console.error('recon output did not match the injected anomalies');
    process.exitCode = 1;
  }
} finally {
  await pool.end();
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin.end();
  await rm(dir, { recursive: true, force: true });
}
