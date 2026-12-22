import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import type pg from 'pg';
import { createPool } from '../db/pool.ts';
import { getBalances, trialBalance } from '../ledger/ledger.ts';
import { EXCEPTION_TYPES } from '../recon/match.ts';
import { writeCsvReport, writeJsonReport } from '../recon/report.ts';

const WEB_DIST = fileURLToPath(new URL('../../web/dist/', import.meta.url));

export function buildServer(pool: pg.Pool): FastifyInstance {
  const app = Fastify({ logger: process.env.NODE_ENV !== 'test' });

  app.get('/api/health', async () => {
    await pool.query('SELECT 1');
    return { ok: true };
  });

  app.get('/api/runs', async () => {
    const { rows } = await pool.query(
      `SELECT r.id, r.psp, to_char(r.settlement_date, 'YYYY-MM-DD') AS settlement_date, f.filename,
              r.finished_at, r.summary,
              (SELECT count(*)::int FROM recon_exceptions e WHERE e.run_id = r.id AND e.status = 'open') AS open_exceptions
       FROM recon_runs r JOIN settlement_files f ON f.id = r.file_id ORDER BY r.id DESC`,
    );
    return rows;
  });

  app.get<{
    Params: { id: string };
    Querystring: { type?: string; status?: string; q?: string; limit?: string; offset?: string };
  }>('/api/runs/:id/exceptions', async (req, reply) => {
    const { type, status, q } = req.query;
    if (type && !(EXCEPTION_TYPES as readonly string[]).includes(type)) {
      return reply.code(400).send({ error: `unknown type ${type}` });
    }
    const limit = Math.min(Number(req.query.limit ?? 50) || 50, 500);
    const offset = Math.max(Number(req.query.offset ?? 0) || 0, 0);
    const where = `run_id = $1 AND ($2::text IS NULL OR type = $2) AND ($3::text IS NULL OR status = $3)
                   AND ($4::text IS NULL OR order_ref ILIKE '%' || $4 || '%' OR psp_reference ILIKE '%' || $4 || '%')`;
    const params = [Number(req.params.id), type ?? null, status ?? null, q || null];
    const [{ rows }, { rows: count }] = await Promise.all([
      pool.query(
        `SELECT id, type, status, order_ref, psp_reference, expected_amount, actual_amount, expected_fee, actual_fee,
                trim(expected_currency) AS expected_currency, trim(actual_currency) AS actual_currency,
                resolution_note, resolved_at
         FROM recon_exceptions WHERE ${where} ORDER BY id LIMIT ${limit} OFFSET ${offset}`,
        params,
      ),
      pool.query(`SELECT count(*)::int AS n FROM recon_exceptions WHERE ${where}`, params),
    ]);
    return { total: count[0].n, limit, offset, items: rows };
  });

  app.post<{ Params: { id: string }; Body: { note?: string } }>('/api/exceptions/:id/resolve', async (req, reply) => {
    const note = req.body?.note?.trim();
    if (!note) return reply.code(400).send({ error: 'a resolution note is required' });
    const { rows } = await pool.query(
      `UPDATE recon_exceptions SET status = 'resolved', resolution_note = $2, resolved_at = now()
       WHERE id = $1 AND status = 'open' RETURNING id, status, resolution_note, resolved_at`,
      [Number(req.params.id), note],
    );
    if (!rows[0]) return reply.code(409).send({ error: 'exception not found or already resolved' });
    return rows[0];
  });

  app.get<{ Params: { id: string; fmt: string } }>('/api/runs/:id/report.:fmt', async (req, reply) => {
    const runId = Number(req.params.id);
    const fmt = req.params.fmt;
    if (fmt !== 'csv' && fmt !== 'json') return reply.code(404).send({ error: 'use .csv or .json' });
    reply.header('content-type', fmt === 'csv' ? 'text/csv' : 'application/json');
    reply.header('content-disposition', `attachment; filename="recon_run${runId}.${fmt}"`);
    reply.hijack();
    reply.raw.writeHead(200, reply.getHeaders() as Record<string, string>);
    await (fmt === 'csv' ? writeCsvReport : writeJsonReport)(pool, runId, reply.raw);
  });

  app.get('/api/balances', async () => ({ accounts: await getBalances(pool), trialBalance: await trialBalance(pool) }));

  if (existsSync(WEB_DIST)) {
    app.register(fastifyStatic, { root: WEB_DIST });
  }
  return app;
}

if (import.meta.main) {
  const pool = createPool();
  const app = buildServer(pool);
  const port = Number(process.env.PORT ?? 3000);
  await app.listen({ port, host: process.env.HOST ?? '0.0.0.0' });
  const stop = async () => {
    await app.close();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
