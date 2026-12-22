import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { freshDb } from './helpers.ts';
import { generate, rng, type Manifest } from '../src/seed/generate.ts';
import { ingestSettlementFile } from '../src/recon/ingest.ts';
import { reconcileFile } from '../src/recon/match.ts';
import { trialBalance } from '../src/ledger/ledger.ts';
import type { Psp } from '../src/recon/adapters/types.ts';

let pool: pg.Pool;
let drop: () => Promise<void>;
let manifest: Manifest;

beforeAll(async () => {
  ({ pool, drop } = await freshDb());
  const dir = await mkdtemp(path.join(tmpdir(), 'seed-test-'));
  // Higher anomaly rates than the default so every type shows up in 5k orders.
  manifest = await generate({
    orders: 5000, date: '2026-12-21', outDir: dir, pool, seed: 7,
    rates: { missing: 0.02, amount: 0.02, fee: 0.02, currency: 0.02, duplicate: 0.02, unknown: 0.02 },
  });
});
afterAll(() => drop());

describe('synthetic data', () => {
  it('is deterministic for a given seed', () => {
    const a = rng(1), b = rng(1);
    expect(Array.from({ length: 5 }, () => a.id(8))).toEqual(Array.from({ length: 5 }, () => b.id(8)));
  });

  it.each(['stripe', 'adyen'] as Psp[])('recon finds exactly the anomalies injected into the %s file', async (psp) => {
    const ing = await ingestSettlementFile(pool, manifest.files[psp], { psp, settlementDate: manifest.date });
    expect(ing.skipped).toBe(0);
    expect(ing.rows).toBe(manifest.expected[psp].settlementRows);
    const s = await reconcileFile(pool, ing.fileId);
    const { matched, settlementRows, ...expectedExceptions } = manifest.expected[psp];
    expect(s.exceptions).toEqual(expectedExceptions);
    expect(s.matched).toBe(matched);
    for (const n of Object.values(expectedExceptions)) expect(n).toBeGreaterThan(0);
  });

  it('leaves the ledger balanced in every currency', async () => {
    const tb = await trialBalance(pool);
    expect(tb.map((t) => t.currency).sort()).toEqual(['EUR', 'GBP', 'JPY', 'USD']);
    for (const t of tb) expect(t.debits).toBe(t.credits);
  });
});
