import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parse } from 'csv-parse/sync';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { freshDb } from './helpers.ts';
import { ingestSettlementFile } from '../src/recon/ingest.ts';
import { reconcileFile, type ReconSummary } from '../src/recon/match.ts';
import { writeReports } from '../src/recon/report.ts';
import { getBalances } from '../src/ledger/ledger.ts';
import { ADYEN_COLUMNS } from '../src/recon/adapters/adyen.ts';
import { STRIPE_COLUMNS } from '../src/recon/adapters/stripe.ts';

let pool: pg.Pool;
let drop: () => Promise<void>;
let dir: string;

const order = (ref: string, pspRef: string, amount: number, fee: number, capturedAt: string, psp = 'stripe', currency = 'GBP') =>
  ({ ref, psp, pspRef, amount, fee, capturedAt, currency });

async function insertOrders(os: ReturnType<typeof order>[]) {
  for (const o of os) {
    await pool.query(
      `INSERT INTO orders (order_ref, psp, psp_reference, amount, currency, expected_fee, captured_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [o.ref, o.psp, o.pspRef, o.amount, o.currency, o.fee, o.capturedAt],
    );
  }
}

function stripeCsv(rows: { ch: string; gross: string; fee: string; net: string; cur?: string; cat?: string }[]) {
  const lines = [STRIPE_COLUMNS.join(',')];
  rows.forEach((r, i) => {
    const values: Record<string, string> = {
      balance_transaction_id: `txn_${i}`, created_utc: '2026-12-20 12:00:00', available_on_utc: '2026-12-21 00:00:00',
      currency: r.cur ?? 'gbp', gross: r.gross, fee: r.fee, net: r.net, reporting_category: r.cat ?? 'charge',
      source_id: r.ch, description: '', charge_id: r.ch, payment_intent_id: '', 'payment_metadata[order_id]': '',
    };
    lines.push(STRIPE_COLUMNS.map((c) => values[c] ?? '').join(','));
  });
  return lines.join('\n') + '\n';
}

async function write(name: string, content: string) {
  const f = path.join(dir, name);
  await writeFile(f, content);
  return f;
}

beforeAll(async () => {
  ({ pool, drop } = await freshDb());
  dir = await mkdtemp(path.join(tmpdir(), 'recon-test-'));
});
afterAll(() => drop());

describe('stripe T+1 reconciliation', () => {
  let day1: ReconSummary;
  let fileId: number;
  const exc = async (runId: number, type: string) =>
    (await pool.query(`SELECT * FROM recon_exceptions WHERE run_id = $1 AND type = $2 ORDER BY id`, [runId, type])).rows;

  beforeAll(async () => {
    const t = '2026-12-20T12:00:00Z';
    await insertOrders([
      order('O-ok', 'ch_ok', 1000, 35, t),
      order('O-amount', 'ch_amount', 2000, 50, t),
      order('O-fee', 'ch_fee', 3000, 65, t),
      order('O-currency', 'ch_currency', 4000, 80, t),
      order('O-dup', 'ch_dup', 5000, 95, t),
      order('O-missing', 'ch_missing', 6000, 110, t),
      order('O-tolerance', 'ch_tol', 1500, 40, t),
      order('O-today', 'ch_today', 700, 30, '2026-12-21T09:00:00Z'), // settles tomorrow: not missing yet
      order('O-old', 'ch_old', 800, 30, '2026-12-18T09:00:00Z'), // outside this file's window
    ]);
    const file = await write('stripe_2026-12-21.csv', stripeCsv([
      { ch: 'ch_ok', gross: '10.00', fee: '0.35', net: '9.65' },
      { ch: 'ch_amount', gross: '19.90', fee: '0.50', net: '19.40' },
      { ch: 'ch_fee', gross: '30.00', fee: '0.90', net: '29.10' },
      { ch: 'ch_currency', gross: '40.00', fee: '0.80', net: '39.20', cur: 'eur' },
      { ch: 'ch_dup', gross: '50.00', fee: '0.95', net: '49.05' },
      { ch: 'ch_tol', gross: '15.00', fee: '0.41', net: '14.59' },
      { ch: 'ch_ghost', gross: '12.00', fee: '0.38', net: '11.62' },
      { ch: 'ch_dup', gross: '50.00', fee: '0.95', net: '49.05' },
      { ch: 're_1', gross: '-5.00', fee: '0.00', net: '-5.00', cat: 'refund' },
      { ch: 'po_1', gross: '-100.00', fee: '0.00', net: '-100.00', cat: 'payout' },
      { ch: 'ch_bad', gross: '1.00', fee: '0.10', net: '0.80' }, // gross - fee != net: skipped
    ]));
    const ing = await ingestSettlementFile(pool, file, { psp: 'stripe', settlementDate: '2026-12-21', batchSize: 3 });
    expect(ing).toMatchObject({ rows: 10, skipped: 1, duplicateFile: false });
    fileId = ing.fileId;
    day1 = await reconcileFile(pool, fileId, { feeTolerance: 1 });
  });

  it('counts every exception type', () => {
    expect(day1.exceptions).toEqual({
      MISSING_IN_SETTLEMENT: 1,
      UNKNOWN_IN_SETTLEMENT: 1,
      AMOUNT_MISMATCH: 1,
      FEE_MISMATCH: 1,
      CURRENCY_MISMATCH: 1,
      DUPLICATE: 1,
    });
    expect(day1.settlementPaymentRows).toBe(8);
    expect(day1.ordersInWindow).toBe(7);
    expect(day1.matched).toBe(6);
    expect(day1.matchedClean).toBe(3); // ok, dup (its first line is clean), tolerance
  });

  it('flags missing payments only inside the T-1 capture window', async () => {
    const rows = await exc(day1.runId, 'MISSING_IN_SETTLEMENT');
    expect(rows.map((r) => r.order_ref)).toEqual(['O-missing']);
    expect(rows[0]).toMatchObject({ expected_amount: 6000, actual_amount: null });
  });

  it('flags settlements with no matching order', async () => {
    const [r] = await exc(day1.runId, 'UNKNOWN_IN_SETTLEMENT');
    expect(r).toMatchObject({ psp_reference: 'ch_ghost', order_ref: null, actual_amount: 1200, actual_fee: 38 });
  });

  it('flags amount mismatches with both sides recorded', async () => {
    const [r] = await exc(day1.runId, 'AMOUNT_MISMATCH');
    expect(r).toMatchObject({ order_ref: 'O-amount', expected_amount: 2000, actual_amount: 1990 });
  });

  it('flags fee mismatches beyond the tolerance only', async () => {
    const rows = await exc(day1.runId, 'FEE_MISMATCH');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ order_ref: 'O-fee', expected_fee: 65, actual_fee: 90 });
  });

  it('flags currency differences instead of comparing amounts across currencies', async () => {
    const [r] = await exc(day1.runId, 'CURRENCY_MISMATCH');
    expect(r).toMatchObject({ order_ref: 'O-currency', expected_currency: 'GBP', actual_currency: 'EUR' });
    const amountRows = await exc(day1.runId, 'AMOUNT_MISMATCH');
    expect(amountRows.map((x) => x.order_ref)).not.toContain('O-currency');
  });

  it('flags the second line of a repeated PSP reference as a duplicate', async () => {
    const [r] = await exc(day1.runId, 'DUPLICATE');
    expect(r).toMatchObject({ order_ref: 'O-dup', psp_reference: 'ch_dup' });
    const { rows } = await pool.query('SELECT line_no FROM settlement_rows WHERE id = $1', [r.settlement_row_id]);
    expect(rows[0].line_no).toBe(9); // header is line 1; the duplicate is the 8th data row
  });

  it('ignores refunds and payouts when matching payments', async () => {
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM recon_exceptions WHERE run_id = $1 AND psp_reference IN ('re_1', 'po_1')`,
      [day1.runId]);
    expect(rows[0].n).toBe(0);
  });

  it('books what was actually settled to the ledger, per currency', async () => {
    const b = Object.fromEntries((await getBalances(pool)).map((x) => [x.code, x.balance]));
    // GBP matched: ok 965 + amount 1940 + fee 2910 + dup 4905 + tol 1459
    expect(b['psp_balance:stripe:GBP']).toBe(965 + 1940 + 2910 + 4905 + 1459);
    expect(b['psp_fees:stripe:GBP']).toBe(35 + 50 + 90 + 95 + 41);
    expect(b['psp_balance:stripe:EUR']).toBe(3920);
    expect(day1.ledgerEntryIds).toHaveLength(2);
  });

  it('does nothing when the same file is ingested again', async () => {
    const again = await ingestSettlementFile(pool, path.join(dir, 'stripe_2026-12-21.csv'), {
      psp: 'stripe', settlementDate: '2026-12-21' });
    expect(again).toMatchObject({ duplicateFile: true, fileId });
    await expect(reconcileFile(pool, fileId)).rejects.toThrow(/duplicate key/);
  });

  it('resolves a missing payment when a later file settles it, and catches cross-file duplicates', async () => {
    const file = await write('stripe_2026-12-22.csv', stripeCsv([
      { ch: 'ch_missing', gross: '60.00', fee: '1.10', net: '58.90' },
      { ch: 'ch_today', gross: '7.00', fee: '0.30', net: '6.70' },
      { ch: 'ch_ok', gross: '10.00', fee: '0.35', net: '9.65' }, // already settled yesterday
    ]));
    const ing = await ingestSettlementFile(pool, file, { psp: 'stripe', settlementDate: '2026-12-22' });
    const day2 = await reconcileFile(pool, ing.fileId);
    expect(day2.lateSettlementsResolved).toBe(1);
    expect(day2.exceptions.DUPLICATE).toBe(1);
    expect(day2.exceptions.MISSING_IN_SETTLEMENT).toBe(0);
    const { rows } = await pool.query(
      `SELECT status, resolution_note FROM recon_exceptions WHERE order_ref = 'O-missing'`);
    expect(rows[0].status).toBe('resolved');
    expect(rows[0].resolution_note).toMatch(/settled late/);
  });

  it('writes JSON and CSV reports', async () => {
    const out = await writeReports(pool, day1.runId, dir);
    const json = JSON.parse(await readFile(out.json, 'utf8'));
    expect(json.summary.runId).toBe(day1.runId);
    expect(json.exceptions).toHaveLength(6);
    const csv = parse(await readFile(out.csv, 'utf8'), { columns: true }) as Record<string, string>[];
    expect(csv).toHaveLength(6);
    const amount = csv.find((r) => r.type === 'AMOUNT_MISMATCH')!;
    expect(amount).toMatchObject({ expected_amount: '20.00', actual_amount: '19.90', amount_diff: '-0.10' });
    const cur = csv.find((r) => r.type === 'CURRENCY_MISMATCH')!;
    expect(cur.amount_diff).toBe(''); // never subtract across currencies
  });
});

describe('adyen settlement details', () => {
  it('reconciles the Adyen report format', async () => {
    const t = '2026-12-20T08:00:00Z';
    await insertOrders([
      order('A-ok', '1000000000000001', 10000, 160, t, 'adyen', 'EUR'),
      order('A-fee', '1000000000000002', 20000, 230, t, 'adyen', 'EUR'),
      order('A-missing', '1000000000000003', 5000, 100, t, 'adyen', 'EUR'),
    ]);
    const row = (ref: string, gross: string, net: string, fees: [string, string, string, string], type = 'Settled') => {
      const v: Record<string, string> = {
        'Company Account': 'Co', 'Merchant Account': 'Shop', 'Psp Reference': ref, 'Merchant Reference': '',
        'Creation Date': '2026-12-20 08:01:00', TimeZone: 'UTC', Type: type, 'Gross Currency': 'EUR',
        'Gross Credit (GC)': gross, 'Net Currency': 'EUR', 'Net Credit (NC)': net, 'Exchange Rate': '1',
        'Commission (NC)': fees[0], 'Markup (NC)': fees[1], 'Scheme Fees (NC)': fees[2], 'Interchange (NC)': fees[3],
      };
      return ADYEN_COLUMNS.map((c) => v[c] ?? '').join(',');
    };
    const file = await write('adyen_2026-12-21.csv', [
      ADYEN_COLUMNS.join(','),
      row('1000000000000001', '100.00', '98.40', ['0.10', '0.30', '0.20', '1.00']),
      row('1000000000000002', '200.00', '197.20', ['0.10', '0.50', '0.40', '1.80']), // fee 2.80 vs 2.30
      row('9999999999999999', '30.00', '29.50', ['0.10', '0.10', '0.10', '0.20']),
    ].join('\n'));
    const ing = await ingestSettlementFile(pool, file, { psp: 'adyen', settlementDate: '2026-12-21' });
    const s = await reconcileFile(pool, ing.fileId);
    expect(s.exceptions).toMatchObject({ FEE_MISMATCH: 1, MISSING_IN_SETTLEMENT: 1, UNKNOWN_IN_SETTLEMENT: 1,
      AMOUNT_MISMATCH: 0, DUPLICATE: 0, CURRENCY_MISMATCH: 0 });
    expect(s.matchedClean).toBe(1);
  });

  it('rejects a file missing required columns and leaves no trace', async () => {
    const file = await write('adyen_broken.csv', 'Psp Reference,Type\n1,Settled\n');
    await expect(ingestSettlementFile(pool, file, { psp: 'adyen', settlementDate: '2026-12-23' }))
      .rejects.toThrow(/missing columns/);
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM settlement_files WHERE filename = 'adyen_broken.csv'`);
    expect(rows[0].n).toBe(0);
  });
});
