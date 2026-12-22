import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parse } from 'csv-parse';
import type pg from 'pg';
import { getAdapter } from './adapters/index.ts';
import type { SettlementRow } from './adapters/types.ts';

export interface IngestResult {
  fileId: number;
  duplicateFile: boolean;
  rows: number;
  skipped: number;
  skippedReasons: Record<string, number>;
  ms: number;
}

export interface IngestOptions {
  psp: string;
  settlementDate: string; // YYYY-MM-DD: the day the PSP produced the file
  batchSize?: number;
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

/**
 * Stream a settlement CSV into settlement_rows.
 *
 * Memory stays flat regardless of file size: csv-parse yields one record at a
 * time, records are buffered only up to `batchSize`, and each batch is written
 * with a single multi-row INSERT before more of the file is read (the
 * for-await loop applies back-pressure to the file stream).
 *
 * The whole file is ingested in one transaction, so a half-loaded file is
 * never visible. The same bytes ingested twice are detected by SHA-256 and
 * skipped.
 */
export async function ingestSettlementFile(pool: pg.Pool, file: string, opts: IngestOptions): Promise<IngestResult> {
  const started = performance.now();
  const adapter = getAdapter(opts.psp);
  const batchSize = opts.batchSize ?? 5000;
  const sha = await sha256File(file);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ins = await client.query<{ id: number }>(
      `INSERT INTO settlement_files (psp, filename, sha256, settlement_date)
       VALUES ($1, $2, $3, $4) ON CONFLICT (sha256) DO NOTHING RETURNING id`,
      [adapter.psp, path.basename(file), sha, opts.settlementDate],
    );
    if (ins.rowCount === 0) {
      await client.query('ROLLBACK');
      const { rows } = await pool.query<{ id: number; row_count: number; skipped_rows: number }>(
        'SELECT id, row_count, skipped_rows FROM settlement_files WHERE sha256 = $1',
        [sha],
      );
      const f = rows[0]!;
      return { fileId: f.id, duplicateFile: true, rows: f.row_count, skipped: f.skipped_rows, skippedReasons: {},
        ms: performance.now() - started };
    }
    const fileId = ins.rows[0]!.id;

    const parser = createReadStream(file).pipe(
      parse({
        columns: (header: string[]) => {
          const cols = header.map((h) => h.trim());
          const missing = adapter.requiredColumns.filter((c) => !cols.includes(c));
          if (missing.length) throw new Error(`${adapter.psp} file is missing columns: ${missing.join(', ')}`);
          return cols;
        },
        bom: true,
        skip_empty_lines: true,
        relax_column_count: true,
      }),
    );

    let batch: SettlementRow[] = [];
    let rows = 0;
    let skipped = 0;
    const skippedReasons: Record<string, number> = {};
    let lineNo = 1; // header is line 1

    for await (const record of parser as AsyncIterable<Record<string, string>>) {
      lineNo++;
      const res = adapter.map(record, lineNo);
      if (!res.ok) {
        skipped++;
        skippedReasons[res.reason] = (skippedReasons[res.reason] ?? 0) + 1;
        continue;
      }
      batch.push(res.row);
      if (batch.length >= batchSize) {
        await insertBatch(client, fileId, adapter.psp, batch);
        rows += batch.length;
        batch = [];
      }
    }
    if (batch.length) {
      await insertBatch(client, fileId, adapter.psp, batch);
      rows += batch.length;
    }

    await client.query('UPDATE settlement_files SET row_count = $2, skipped_rows = $3 WHERE id = $1', [
      fileId,
      rows,
      skipped,
    ]);
    await client.query('COMMIT');
    return { fileId, duplicateFile: false, rows, skipped, skippedReasons, ms: performance.now() - started };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** One INSERT per batch, passing columns as arrays to keep the parameter count fixed. */
async function insertBatch(c: pg.PoolClient, fileId: number, psp: string, b: SettlementRow[]): Promise<void> {
  await c.query(
    `INSERT INTO settlement_rows
       (file_id, psp, line_no, record_type, psp_reference, merchant_reference, gross, fee, net, currency, booked_at)
     SELECT $1, $2, * FROM unnest($3::int[], $4::text[], $5::text[], $6::text[],
                                  $7::bigint[], $8::bigint[], $9::bigint[], $10::text[], $11::timestamptz[])`,
    [
      fileId,
      psp,
      b.map((r) => r.lineNo),
      b.map((r) => r.recordType),
      b.map((r) => r.pspReference),
      b.map((r) => r.merchantReference),
      b.map((r) => r.gross),
      b.map((r) => r.fee),
      b.map((r) => r.net),
      b.map((r) => r.currency),
      b.map((r) => r.bookedAt),
    ],
  );
}
