import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { once } from 'node:events';
import type { Writable } from 'node:stream';
import { stringify } from 'csv-stringify';
import Cursor from 'pg-cursor';
import type pg from 'pg';
import { fromMinor } from '../money.ts';

export const REPORT_COLUMNS = [
  'exception_id', 'type', 'status', 'order_ref', 'psp_reference',
  'expected_amount', 'actual_amount', 'amount_diff',
  'expected_fee', 'actual_fee', 'fee_diff',
  'expected_currency', 'actual_currency', 'resolution_note',
] as const;

const EXCEPTIONS_SQL = `
  SELECT id, type, status, order_ref, psp_reference, expected_amount, actual_amount,
         expected_fee, actual_fee, trim(expected_currency) AS expected_currency,
         trim(actual_currency) AS actual_currency, resolution_note
  FROM recon_exceptions WHERE run_id = $1 ORDER BY type, id`;

interface ExceptionRow {
  id: number; type: string; status: string; order_ref: string | null; psp_reference: string | null;
  expected_amount: number | null; actual_amount: number | null; expected_fee: number | null;
  actual_fee: number | null; expected_currency: string | null; actual_currency: string | null;
  resolution_note: string | null;
}

/** Amounts in reports are decimal strings in major units, like the PSP files. */
function toReportRow(r: ExceptionRow): Record<(typeof REPORT_COLUMNS)[number], string | number | null> {
  const ec = r.expected_currency ?? r.actual_currency ?? 'XXX';
  const ac = r.actual_currency ?? ec;
  const fmt = (v: number | null, cur: string) => (v == null ? null : fromMinor(v, cur));
  const sameCur = r.expected_currency != null && r.expected_currency === r.actual_currency;
  return {
    exception_id: r.id,
    type: r.type,
    status: r.status,
    order_ref: r.order_ref,
    psp_reference: r.psp_reference,
    expected_amount: fmt(r.expected_amount, ec),
    actual_amount: fmt(r.actual_amount, ac),
    amount_diff: sameCur && r.expected_amount != null && r.actual_amount != null
      ? fromMinor(r.actual_amount - r.expected_amount, ac) : null,
    expected_fee: fmt(r.expected_fee, ec),
    actual_fee: fmt(r.actual_fee, ac),
    fee_diff: sameCur && r.expected_fee != null && r.actual_fee != null
      ? fromMinor(r.actual_fee - r.expected_fee, ac) : null,
    expected_currency: r.expected_currency,
    actual_currency: r.actual_currency,
    resolution_note: r.resolution_note,
  };
}

/** Iterate a run's exceptions in pages of 2,000 through a server-side cursor. */
async function* exceptionRows(pool: pg.Pool, runId: number) {
  const client = await pool.connect();
  const cursor = client.query(new Cursor<ExceptionRow>(EXCEPTIONS_SQL, [runId]));
  try {
    for (;;) {
      const rows = await cursor.read(2000);
      if (rows.length === 0) return;
      for (const r of rows) yield toReportRow(r);
    }
  } finally {
    await cursor.close();
    client.release();
  }
}

async function write(out: Writable, chunk: string) {
  if (!out.write(chunk)) await once(out, 'drain');
}

export async function writeCsvReport(pool: pg.Pool, runId: number, out: Writable): Promise<number> {
  const csv = stringify({ header: true, columns: [...REPORT_COLUMNS] });
  csv.pipe(out);
  let n = 0;
  for await (const row of exceptionRows(pool, runId)) {
    if (!csv.write(row)) await once(csv, 'drain');
    n++;
  }
  csv.end();
  await once(out, 'finish');
  return n;
}

export async function writeJsonReport(pool: pg.Pool, runId: number, out: Writable): Promise<number> {
  const { rows } = await pool.query('SELECT summary FROM recon_runs WHERE id = $1', [runId]);
  if (!rows[0]) throw new Error(`recon run ${runId} not found`);
  await write(out, `{"summary":${JSON.stringify(rows[0].summary)},"exceptions":[`);
  let n = 0;
  for await (const row of exceptionRows(pool, runId)) {
    await write(out, (n++ ? ',\n' : '\n') + JSON.stringify(row));
  }
  out.end('\n]}\n');
  await once(out, 'finish');
  return n;
}

/** Write recon_<psp>_<date>.json and .csv into dir. */
export async function writeReports(pool: pg.Pool, runId: number, dir: string): Promise<{ json: string; csv: string }> {
  await mkdir(dir, { recursive: true });
  const { rows } = await pool.query(
    `SELECT psp, to_char(settlement_date, 'YYYY-MM-DD') AS d FROM recon_runs WHERE id = $1`, [runId]);
  const base = path.join(dir, `recon_${rows[0].psp}_${rows[0].d}_run${runId}`);
  await writeJsonReport(pool, runId, createWriteStream(`${base}.json`));
  await writeCsvReport(pool, runId, createWriteStream(`${base}.csv`));
  return { json: `${base}.json`, csv: `${base}.csv` };
}
