import path from 'node:path';
import { parseArgs } from 'node:util';
import { createPool } from '../db/pool.ts';
import { ingestSettlementFile } from './ingest.ts';
import { reconcileFile } from './match.ts';
import { writeReports } from './report.ts';

const USAGE = `usage: npm run recon -- --psp <stripe|adyen> --file <settlement.csv> [--date YYYY-MM-DD]
                     [--fee-tolerance <minor units>] [--out reports/]
  --date defaults to the first YYYY-MM-DD found in the file name.`;

export async function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      psp: { type: 'string' },
      file: { type: 'string' },
      date: { type: 'string' },
      'fee-tolerance': { type: 'string', default: '1' },
      out: { type: 'string', default: 'reports' },
    },
  });
  const date = values.date ?? /\d{4}-\d{2}-\d{2}/.exec(path.basename(values.file ?? ''))?.[0];
  if (!values.psp || !values.file || !date) {
    console.error(USAGE);
    process.exit(2);
  }
  const pool = createPool();
  try {
    const ing = await ingestSettlementFile(pool, values.file, { psp: values.psp, settlementDate: date });
    if (ing.duplicateFile) {
      console.log(`file already ingested as #${ing.fileId}; not reconciling again`);
      return;
    }
    console.log(`ingested ${ing.rows} rows (${ing.skipped} skipped) in ${Math.round(ing.ms)} ms`);
    for (const [reason, n] of Object.entries(ing.skippedReasons)) console.log(`  skipped ${n}: ${reason}`);
    const summary = await reconcileFile(pool, ing.fileId, { feeTolerance: Number(values['fee-tolerance']) });
    console.log(`run #${summary.runId}: matched ${summary.matched} (${summary.matchedClean} clean) in ${summary.ms} ms`);
    for (const [type, n] of Object.entries(summary.exceptions)) if (n) console.log(`  ${type.padEnd(22)} ${n}`);
    const files = await writeReports(pool, summary.runId, values.out!);
    console.log(`reports: ${files.json}, ${files.csv}`);
  } finally {
    await pool.end();
  }
}

if (import.meta.main) await main();
