import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { freshDb } from './helpers.ts';
import { buildServer } from '../src/api/server.ts';
import { generate } from '../src/seed/generate.ts';
import { ingestSettlementFile } from '../src/recon/ingest.ts';
import { reconcileFile } from '../src/recon/match.ts';

process.env.NODE_ENV = 'test';
let pool: pg.Pool;
let drop: () => Promise<void>;
let app: FastifyInstance;
let runId: number;

beforeAll(async () => {
  ({ pool, drop } = await freshDb());
  const dir = await mkdtemp(path.join(tmpdir(), 'api-test-'));
  const m = await generate({ orders: 1000, date: '2026-12-21', outDir: dir, pool, seed: 3,
    rates: { missing: 0.02, amount: 0.02, fee: 0.02, currency: 0.02, duplicate: 0.02, unknown: 0.02 } });
  const ing = await ingestSettlementFile(pool, m.files.stripe, { psp: 'stripe', settlementDate: m.date });
  runId = (await reconcileFile(pool, ing.fileId)).runId;
  app = buildServer(pool);
});
afterAll(async () => {
  await app.close();
  await drop();
});

describe('API', () => {
  it('lists runs with open exception counts', async () => {
    const res = await app.inject('/api/runs');
    expect(res.statusCode).toBe(200);
    const [run] = res.json();
    expect(run).toMatchObject({ id: runId, psp: 'stripe', settlement_date: '2026-12-21' });
    expect(run.open_exceptions).toBeGreaterThan(0);
  });

  it('filters exceptions by type and pages them', async () => {
    const res = await app.inject(`/api/runs/${runId}/exceptions?type=FEE_MISMATCH&limit=2`);
    const body = res.json();
    expect(body.items.length).toBeLessThanOrEqual(2);
    expect(body.total).toBeGreaterThan(0);
    for (const e of body.items) expect(e.type).toBe('FEE_MISMATCH');
    expect((await app.inject(`/api/runs/${runId}/exceptions?type=NOPE`)).statusCode).toBe(400);
  });

  it('resolves an exception only with a note, and only once', async () => {
    const { items } = (await app.inject(`/api/runs/${runId}/exceptions?limit=1`)).json();
    const id = items[0].id;
    expect((await app.inject({ method: 'POST', url: `/api/exceptions/${id}/resolve`, payload: {} })).statusCode).toBe(400);
    const ok = await app.inject({ method: 'POST', url: `/api/exceptions/${id}/resolve`, payload: { note: 'refund issued' } });
    expect(ok.json()).toMatchObject({ id, status: 'resolved', resolution_note: 'refund issued' });
    const again = await app.inject({ method: 'POST', url: `/api/exceptions/${id}/resolve`, payload: { note: 'x' } });
    expect(again.statusCode).toBe(409);
  });

  it('streams the CSV report', async () => {
    const res = await app.inject(`/api/runs/${runId}/report.csv`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.body.split('\n')[0]).toMatch(/^exception_id,type,status,order_ref/);
  });

  it('returns balances and a trial balance', async () => {
    const body = (await app.inject('/api/balances')).json();
    for (const t of body.trialBalance) expect(t.debits).toBe(t.credits);
  });
});
