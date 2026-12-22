import type pg from 'pg';
import { withTx } from '../db/pool.ts';
import { ensureAccount, postEntry } from '../ledger/ledger.ts';

export const EXCEPTION_TYPES = [
  'MISSING_IN_SETTLEMENT',
  'UNKNOWN_IN_SETTLEMENT',
  'AMOUNT_MISMATCH',
  'FEE_MISMATCH',
  'CURRENCY_MISMATCH',
  'DUPLICATE',
] as const;
export type ExceptionType = (typeof EXCEPTION_TYPES)[number];

export interface ReconSummary {
  runId: number;
  psp: string;
  settlementDate: string;
  captureWindow: { from: string; to: string };
  settlementPaymentRows: number;
  ordersInWindow: number;
  matched: number;
  matchedClean: number;
  lateSettlementsResolved: number;
  exceptions: Record<ExceptionType, number>;
  settledByCurrency: { currency: string; gross: number; fee: number; net: number; count: number }[];
  ledgerEntryIds: number[];
  ms: number;
}

export interface ReconOptions {
  /** Allowed |actual fee - expected fee| in minor units before FEE_MISMATCH. */
  feeTolerance?: number;
  /** Post a settlement journal entry per currency for matched rows. Default true. */
  postToLedger?: boolean;
}

/**
 * Reconcile one ingested settlement file against internal orders (T+1).
 *
 * A file dated D settles captures from D-1 (UTC). Matching is by PSP
 * reference and runs entirely in SQL, so 100k+ rows never pass through Node.
 *
 *   settlement row, first of its reference     -> match against orders
 *   settlement row, repeated reference          -> DUPLICATE
 *   settlement row, reference matched by an
 *     earlier file                              -> DUPLICATE
 *   settlement row, no such order               -> UNKNOWN_IN_SETTLEMENT
 *   matched, currency differs                   -> CURRENCY_MISMATCH
 *   matched, same currency, gross differs       -> AMOUNT_MISMATCH
 *   matched, same currency, fee off by > tol.   -> FEE_MISMATCH
 *   order captured D-1, settled by no file      -> MISSING_IN_SETTLEMENT
 *
 * A MISSING_IN_SETTLEMENT from an earlier run is resolved automatically when
 * a later file settles that order.
 */
export async function reconcileFile(pool: pg.Pool, fileId: number, opts: ReconOptions = {}): Promise<ReconSummary> {
  const started = performance.now();
  const feeTolerance = opts.feeTolerance ?? 1;

  return withTx(pool, async (c) => {
    const { rows: files } = await c.query(
      `SELECT id, psp, to_char(settlement_date, 'YYYY-MM-DD') AS settlement_date FROM settlement_files WHERE id = $1`,
      [fileId],
    );
    const file = files[0];
    if (!file) throw new Error(`settlement file ${fileId} not found`);
    const psp: string = file.psp;
    const settlementDate: string = file.settlement_date;

    // One reconciliation at a time per PSP: duplicate detection across files
    // depends on seeing earlier runs' matches.
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`recon:${psp}`]);

    const { rows: runRows } = await c.query<{ id: number }>(
      `INSERT INTO recon_runs (psp, settlement_date, file_id, fee_tolerance) VALUES ($1, $2, $3, $4) RETURNING id`,
      [psp, settlementDate, fileId, feeTolerance],
    );
    const runId = runRows[0]!.id;
    const from = `${addDays(settlementDate, -1)}T00:00:00Z`;
    const to = `${settlementDate}T00:00:00Z`;

    // Candidate payment rows, numbered within each reference.
    await c.query(
      `CREATE TEMP TABLE _cand ON COMMIT DROP AS
       SELECT s.id AS row_id, s.psp_reference, s.gross, s.fee, s.currency, s.line_no,
              row_number() OVER (PARTITION BY s.psp_reference ORDER BY s.line_no) AS rn,
              false AS dup
       FROM settlement_rows s
       WHERE s.file_id = $1 AND s.record_type = 'payment'`,
      [fileId],
    );
    await c.query(
      `UPDATE _cand c SET dup = true
       WHERE c.psp_reference IS NOT NULL AND (
         c.rn > 1 OR EXISTS (
           SELECT 1 FROM recon_matches m JOIN settlement_rows s ON s.id = m.settlement_row_id
           WHERE s.psp = $1 AND s.psp_reference = c.psp_reference))`,
      [psp],
    );
    await c.query('ANALYZE _cand');

    // DUPLICATE
    await c.query(
      `INSERT INTO recon_exceptions (run_id, type, order_id, settlement_row_id, order_ref, psp_reference,
                                     expected_amount, actual_amount, expected_fee, actual_fee,
                                     expected_currency, actual_currency)
       SELECT $1, 'DUPLICATE', o.id, c.row_id, o.order_ref, c.psp_reference,
              o.amount, c.gross, o.expected_fee, c.fee, o.currency, c.currency
       FROM _cand c LEFT JOIN orders o ON o.psp = $2 AND o.psp_reference = c.psp_reference
       WHERE c.dup`,
      [runId, psp],
    );

    // Matches (by reference, first occurrence only)
    await c.query(
      `INSERT INTO recon_matches (run_id, order_id, settlement_row_id)
       SELECT $1, o.id, c.row_id
       FROM _cand c JOIN orders o ON o.psp = $2 AND o.psp_reference = c.psp_reference
       WHERE NOT c.dup`,
      [runId, psp],
    );

    // UNKNOWN_IN_SETTLEMENT
    await c.query(
      `INSERT INTO recon_exceptions (run_id, type, settlement_row_id, psp_reference, actual_amount, actual_fee,
                                     actual_currency)
       SELECT $1, 'UNKNOWN_IN_SETTLEMENT', c.row_id, c.psp_reference, c.gross, c.fee, c.currency
       FROM _cand c
       WHERE NOT c.dup AND NOT EXISTS (
         SELECT 1 FROM orders o WHERE o.psp = $2 AND o.psp_reference = c.psp_reference)`,
      [runId, psp],
    );

    // CURRENCY / AMOUNT / FEE mismatches on matched pairs
    await c.query(
      `INSERT INTO recon_exceptions (run_id, type, order_id, settlement_row_id, order_ref, psp_reference,
                                     expected_amount, actual_amount, expected_fee, actual_fee,
                                     expected_currency, actual_currency)
       SELECT $1, t.type, o.id, s.id, o.order_ref, s.psp_reference,
              o.amount, s.gross, o.expected_fee, s.fee, o.currency, s.currency
       FROM recon_matches m
       JOIN orders o ON o.id = m.order_id
       JOIN settlement_rows s ON s.id = m.settlement_row_id
       CROSS JOIN LATERAL (VALUES
         (CASE WHEN s.currency <> o.currency THEN 'CURRENCY_MISMATCH' END),
         (CASE WHEN s.currency = o.currency AND s.gross <> o.amount THEN 'AMOUNT_MISMATCH' END),
         (CASE WHEN s.currency = o.currency AND abs(s.fee - o.expected_fee) > $2 THEN 'FEE_MISMATCH' END)
       ) AS t(type)
       WHERE m.run_id = $1 AND t.type IS NOT NULL`,
      [runId, feeTolerance],
    );

    // MISSING_IN_SETTLEMENT: captured in the T-1 window and settled by no file so far
    await c.query(
      `INSERT INTO recon_exceptions (run_id, type, order_id, order_ref, psp_reference,
                                     expected_amount, expected_fee, expected_currency)
       SELECT $1, 'MISSING_IN_SETTLEMENT', o.id, o.order_ref, o.psp_reference, o.amount, o.expected_fee, o.currency
       FROM orders o
       WHERE o.psp = $2 AND o.captured_at >= $3 AND o.captured_at < $4
         AND NOT EXISTS (SELECT 1 FROM recon_matches m WHERE m.order_id = o.id)`,
      [runId, psp, from, to],
    );

    // Orders flagged missing by an earlier run that this file has now settled
    const late = await c.query(
      `UPDATE recon_exceptions e
       SET status = 'resolved', resolved_at = now(),
           resolution_note = 'auto: settled late in run ' || $1
       FROM recon_matches m
       WHERE m.run_id = $1 AND e.order_id = m.order_id
         AND e.type = 'MISSING_IN_SETTLEMENT' AND e.status = 'open' AND e.run_id <> $1`,
      [runId],
    );

    const { rows: counts } = await c.query<{ type: ExceptionType; n: number }>(
      'SELECT type, count(*)::int AS n FROM recon_exceptions WHERE run_id = $1 GROUP BY type',
      [runId],
    );
    const exceptions = Object.fromEntries(EXCEPTION_TYPES.map((t) => [t, 0])) as Record<ExceptionType, number>;
    for (const r of counts) exceptions[r.type] = r.n;

    const { rows: stats } = await c.query(
      `SELECT
         (SELECT count(*)::int FROM _cand) AS payment_rows,
         (SELECT count(*)::int FROM orders WHERE psp = $2 AND captured_at >= $3 AND captured_at < $4) AS in_window,
         (SELECT count(*)::int FROM recon_matches WHERE run_id = $1) AS matched,
         (SELECT count(*)::int FROM recon_matches m WHERE m.run_id = $1 AND NOT EXISTS (
            SELECT 1 FROM recon_exceptions e
            WHERE e.run_id = $1 AND e.order_id = m.order_id AND e.type <> 'DUPLICATE')) AS clean`,
      [runId, psp, from, to],
    );
    const st = stats[0]!;

    const { rows: settled } = await c.query(
      `SELECT s.currency, sum(s.gross)::bigint AS gross, sum(s.fee)::bigint AS fee, sum(s.net)::bigint AS net,
              count(*)::int AS count
       FROM recon_matches m JOIN settlement_rows s ON s.id = m.settlement_row_id
       WHERE m.run_id = $1 GROUP BY s.currency ORDER BY s.currency`,
      [runId],
    );
    const settledByCurrency = settled.map((r) => ({
      currency: String(r.currency).trim(), gross: r.gross, fee: r.fee, net: r.net, count: r.count,
    }));

    const ledgerEntryIds: number[] = [];
    if (opts.postToLedger ?? true) {
      for (const s of settledByCurrency) {
        ledgerEntryIds.push(await postSettlement(c, psp, fileId, settlementDate, s));
      }
    }

    const summary: ReconSummary = {
      runId,
      psp,
      settlementDate,
      captureWindow: { from, to },
      settlementPaymentRows: st.payment_rows,
      ordersInWindow: st.in_window,
      matched: st.matched,
      matchedClean: st.clean,
      lateSettlementsResolved: late.rowCount ?? 0,
      exceptions,
      settledByCurrency,
      ledgerEntryIds,
      ms: Math.round(performance.now() - started),
    };
    await c.query(
      'UPDATE recon_runs SET finished_at = now(), summary = $2, ledger_entry_ids = $3 WHERE id = $1',
      [runId, summary, ledgerEntryIds],
    );
    return summary;
  });
}

/**
 * Book what the PSP actually settled:
 *   Dr psp_balance (net)  Dr psp_fees (fee)  Cr psp_clearing (gross)
 * psp_clearing was debited at capture time, so its remaining balance is what
 * we captured but the PSP has not (yet) settled: the unreconciled amount.
 */
async function postSettlement(
  c: pg.PoolClient,
  psp: string,
  fileId: number,
  date: string,
  s: { currency: string; gross: number; fee: number; net: number },
): Promise<number> {
  const cur = s.currency;
  const clearing = await ensureAccount(c, { code: `psp_clearing:${psp}:${cur}`, name: `${psp} clearing ${cur}`, type: 'asset', currency: cur });
  const balance = await ensureAccount(c, { code: `psp_balance:${psp}:${cur}`, name: `${psp} balance ${cur}`, type: 'asset', currency: cur });
  const fees = await ensureAccount(c, { code: `psp_fees:${psp}:${cur}`, name: `${psp} fees ${cur}`, type: 'expense', currency: cur });
  const lines = [
    { account: balance.id, direction: 'debit' as const, amount: s.net, currency: cur },
    { account: fees.id, direction: 'debit' as const, amount: s.fee, currency: cur },
    { account: clearing.id, direction: 'credit' as const, amount: s.gross, currency: cur },
  ].filter((l) => l.amount > 0);
  const entry = await postEntry(c, {
    description: `${psp} settlement ${date} (${cur})`,
    effectiveDate: date,
    idempotencyKey: `settlement:${fileId}:${cur}`,
    lines,
  });
  return entry.id;
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
