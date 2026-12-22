import { createWriteStream } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import path from 'node:path';
import type { Writable } from 'node:stream';
import type pg from 'pg';
import { fromMinor } from '../money.ts';
import { ensureAccount, postEntry } from '../ledger/ledger.ts';
import { withTx } from '../db/pool.ts';
import { addDays, type ExceptionType } from '../recon/match.ts';
import { ADYEN_COLUMNS } from '../recon/adapters/adyen.ts';
import { STRIPE_COLUMNS } from '../recon/adapters/stripe.ts';
import type { Psp } from '../recon/adapters/types.ts';

/** Small deterministic PRNG (mulberry32) so a seed always yields the same files. */
export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!,
    id: (len: number, alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789') => {
      let s = '';
      for (let i = 0; i < len; i++) s += alphabet[Math.floor(next() * alphabet.length)];
      return s;
    },
  };
}

// Weighted currency mix; JPY exercises zero-decimal handling.
const CURRENCIES = ['GBP', 'GBP', 'GBP', 'EUR', 'EUR', 'USD', 'USD', 'JPY'] as const;
const TWO_DECIMAL = ['GBP', 'EUR', 'USD'] as const;

/** Contracted pricing, used for orders.expected_fee. */
export function expectedFee(psp: Psp, amount: number, currency: string): number {
  const fixed = currency === 'JPY' ? 30 : 20;
  return psp === 'stripe' ? Math.round(amount * 0.015) + fixed : Math.round(amount * 0.011) + Math.round(fixed / 2);
}

export interface Anomalies {
  missing: number;
  amount: number;
  fee: number;
  currency: number;
  duplicate: number;
  unknown: number;
}

export const DEFAULT_RATES: Anomalies = {
  missing: 0.005,
  amount: 0.002,
  fee: 0.003,
  currency: 0.001,
  duplicate: 0.002,
  unknown: 0.002,
};

export interface GenerateOptions {
  orders: number;
  /** Settlement file date D; orders are captured on D-1. */
  date: string;
  outDir: string;
  seed?: number;
  rates?: Anomalies;
  /** Share of orders going to Stripe; the rest go to Adyen. */
  stripeShare?: number;
  /** Extra orders captured on D itself: they settle tomorrow and must not be flagged. */
  sameDayShare?: number;
  /** Insert orders and post capture entries. Without a pool only files are written. */
  pool?: pg.Pool;
  batchSize?: number;
}

export interface Manifest {
  date: string;
  seed: number;
  orders: number;
  files: Record<Psp, string>;
  expected: Record<Psp, Record<ExceptionType, number> & { matched: number; settlementRows: number }>;
}

interface Order {
  order_ref: string;
  psp: Psp;
  psp_reference: string;
  amount: number;
  currency: string;
  expected_fee: number;
  captured_at: string;
}

const emptyExpected = () => ({
  MISSING_IN_SETTLEMENT: 0, UNKNOWN_IN_SETTLEMENT: 0, AMOUNT_MISMATCH: 0, FEE_MISMATCH: 0,
  CURRENCY_MISMATCH: 0, DUPLICATE: 0, matched: 0, settlementRows: 0,
});

class CsvOut {
  private out: Writable;
  constructor(file: string, header: readonly string[]) {
    this.out = createWriteStream(file);
    this.out.write(header.map(esc).join(',') + '\n');
  }
  async row(values: (string | number)[]) {
    if (!this.out.write(values.map((v) => esc(String(v))).join(',') + '\n')) await once(this.out, 'drain');
  }
  async close() {
    this.out.end();
    await once(this.out, 'finish');
  }
}
const esc = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
const ts = (d: Date) => d.toISOString().slice(0, 19).replace('T', ' ');

/**
 * Generate orders captured on D-1 plus matching Stripe and Adyen settlement
 * files dated D, with a known number of injected anomalies of each type.
 * Everything is streamed: files are written row by row and orders are
 * inserted in batches, so memory does not grow with `orders`.
 */
export async function generate(opts: GenerateOptions): Promise<Manifest> {
  const seed = opts.seed ?? 42;
  const r = rng(seed);
  const rates = opts.rates ?? DEFAULT_RATES;
  const stripeShare = opts.stripeShare ?? 0.6;
  const sameDayShare = opts.sameDayShare ?? 0.02;
  const batchSize = opts.batchSize ?? 5000;
  const captureDay = addDays(opts.date, -1);
  const dayStart = Date.parse(`${captureDay}T00:00:00Z`);
  const stamp = captureDay.replaceAll('-', '');

  await mkdir(opts.outDir, { recursive: true });
  const files = {
    stripe: path.join(opts.outDir, `stripe_balance_change_from_activity_${opts.date}.csv`),
    adyen: path.join(opts.outDir, `adyen_settlement_detail_report_${opts.date}.csv`),
  };
  const stripe = new CsvOut(files.stripe, STRIPE_COLUMNS);
  const adyen = new CsvOut(files.adyen, ADYEN_COLUMNS);
  const expected: Manifest['expected'] = { stripe: emptyExpected(), adyen: emptyExpected() };
  const dupTail: { psp: Psp; values: (string | number)[] }[] = [];

  // Totals for the daily capture journal entry, per PSP and currency.
  const captured = new Map<string, number>();
  let batch: Order[] = [];
  const flush = async () => {
    if (opts.pool && batch.length) await insertOrders(opts.pool, batch);
    batch = [];
  };

  const stripeRow = (o: { ref: string; ch: string; amount: number; fee: number; currency: string; at: Date }) => [
    `txn_${r.id(24)}`, ts(o.at), `${opts.date} 00:00:00`, o.currency.toLowerCase(),
    fromMinor(o.amount, o.currency), fromMinor(o.fee, o.currency), fromMinor(o.amount - o.fee, o.currency),
    'charge', o.ch, `Order ${o.ref}`, o.ch, `pi_${r.id(24)}`, o.ref,
  ];
  const adyenRow = (o: { ref: string; psp: string; amount: number; fee: number; currency: string; at: Date }) => {
    const interchange = Math.round(o.fee * 0.5);
    const scheme = Math.round(o.fee * 0.2);
    const markup = Math.round(o.fee * 0.2);
    const commission = o.fee - interchange - scheme - markup;
    const f = (v: number) => fromMinor(v, o.currency);
    return [
      'DemoCompany', 'DemoShopECOM', o.psp, o.ref, r.pick(['visa', 'mc', 'amex']), ts(o.at), 'UTC', 'Settled',
      o.psp, o.currency, '', f(o.amount), 1, o.currency, '', f(o.amount - o.fee),
      f(commission), f(markup), f(scheme), f(interchange), 'visacredit', '', 1,
    ];
  };
  const emit = async (psp: Psp, values: (string | number)[]) => {
    expected[psp].settlementRows++;
    await (psp === 'stripe' ? stripe : adyen).row(values);
  };

  const total = opts.orders;
  const sameDay = Math.round(total * sameDayShare);
  for (let i = 0; i < total + sameDay; i++) {
    const isSameDay = i >= total;
    const psp: Psp = r.next() < stripeShare ? 'stripe' : 'adyen';
    const currency = r.pick(CURRENCIES);
    const amount = currency === 'JPY' ? r.int(300, 60000) : r.int(199, 250000);
    const fee = expectedFee(psp, amount, currency);
    // Spread captures evenly over the day (same-day extras over day D).
    const at = new Date(dayStart + (isSameDay ? 86_400_000 : 0) + Math.floor(((i % total) / total) * 86_400_000));
    const ref = `ORD-${stamp}-${String(i + 1).padStart(7, '0')}`;
    const pspRef = psp === 'stripe' ? `ch_${r.id(24)}` : r.id(16, '0123456789');
    const order: Order = {
      order_ref: ref, psp, psp_reference: pspRef, amount, currency, expected_fee: fee,
      captured_at: at.toISOString(),
    };
    batch.push(order);
    const key = `${psp}|${currency}|${isSameDay ? opts.date : captureDay}`;
    captured.set(key, (captured.get(key) ?? 0) + amount);
    if (batch.length >= batchSize) await flush();

    if (isSameDay) continue; // settles in tomorrow's file

    const settledAt = new Date(at.getTime() + 60_000);
    const row = { ref, ch: pspRef, psp: pspRef, amount, fee, currency, at: settledAt };
    const exp = expected[psp];
    const roll = r.next();
    let p = 0;
    if (roll < (p += rates.missing)) {
      exp.MISSING_IN_SETTLEMENT++;
      continue;
    }
    exp.matched++;
    if (roll < (p += rates.amount)) {
      // e.g. a partial capture the order system never heard about
      row.amount = Math.max(1, amount - r.int(1, Math.min(500, amount - 1)));
      exp.AMOUNT_MISMATCH++;
    } else if (roll < (p += rates.fee)) {
      row.fee = fee + r.int(5, 50);
      exp.FEE_MISMATCH++;
    } else if (roll < (p += rates.currency)) {
      if (currency === 'JPY') {
        exp.matched--; exp.MISSING_IN_SETTLEMENT++; // keep it simple: drop it
        continue;
      }
      row.currency = r.pick(TWO_DECIMAL.filter((c) => c !== currency));
      exp.CURRENCY_MISMATCH++;
    } else if (roll < (p += rates.duplicate)) {
      exp.DUPLICATE++;
      const values = psp === 'stripe' ? stripeRow(row) : adyenRow(row);
      await emit(psp, values);
      dupTail.push({ psp, values: psp === 'stripe' ? stripeRow(row) : adyenRow(row) });
      continue;
    } else if (roll < (p += rates.unknown)) {
      // A settlement for a payment we never recorded, alongside this order's own row.
      exp.UNKNOWN_IN_SETTLEMENT++;
      const ghostRef = psp === 'stripe' ? `ch_${r.id(24)}` : r.id(16, '0123456789');
      const ghost = { ...row, ref: `UNKNOWN-${i}`, ch: ghostRef, psp: ghostRef };
      await emit(psp, psp === 'stripe' ? stripeRow(ghost) : adyenRow(ghost));
    }
    await emit(psp, psp === 'stripe' ? stripeRow(row) : adyenRow(row));
  }
  // Duplicates arrive later in the file, as re-sent lines usually do.
  for (const d of dupTail) await emit(d.psp, d.values);

  // Non-payment lines that a real file contains and recon must ignore.
  await emit('stripe', [`txn_${r.id(24)}`, `${opts.date} 02:00:00`, `${opts.date} 00:00:00`, 'gbp', '-25.00', '0.00',
    '-25.00', 'refund', `re_${r.id(24)}`, 'Refund', '', '', '']);
  await emit('adyen', ['DemoCompany', 'DemoShopECOM', '', '', '', `${opts.date} 03:00:00`, 'UTC', 'MerchantPayout',
    '', '', '', '', '', 'GBP', '1000.00', '', '', '', '', '', '', '', 1]);
  await flush();
  await stripe.close();
  await adyen.close();

  if (opts.pool) await postCaptures(opts.pool, captured);

  const manifest: Manifest = { date: opts.date, seed, orders: total + sameDay, files, expected };
  await writeFile(path.join(opts.outDir, `manifest_${opts.date}.json`), JSON.stringify(manifest, null, 2));
  return manifest;
}

async function insertOrders(pool: pg.Pool, b: Order[]) {
  await pool.query(
    `INSERT INTO orders (order_ref, psp, psp_reference, amount, currency, expected_fee, captured_at)
     SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::bigint[], $5::text[], $6::bigint[], $7::timestamptz[])`,
    [
      b.map((o) => o.order_ref), b.map((o) => o.psp), b.map((o) => o.psp_reference), b.map((o) => o.amount),
      b.map((o) => o.currency), b.map((o) => o.expected_fee), b.map((o) => o.captured_at),
    ],
  );
}

/**
 * Daily sales journal: one entry per PSP per day,
 *   Dr psp_clearing:<psp>:<cur>   Cr sales:<cur>
 * with one pair of lines per currency (each currency balances on its own).
 */
async function postCaptures(pool: pg.Pool, captured: Map<string, number>) {
  const byPspDay = new Map<string, { currency: string; amount: number }[]>();
  for (const [key, amount] of captured) {
    const [psp, currency, day] = key.split('|') as [string, string, string];
    const k = `${psp}|${day}`;
    byPspDay.set(k, [...(byPspDay.get(k) ?? []), { currency, amount }]);
  }
  await withTx(pool, async (c) => {
    for (const [k, parts] of byPspDay) {
      const [psp, day] = k.split('|') as [string, string];
      const lines = [];
      for (const { currency, amount } of parts) {
        const clearing = await ensureAccount(c, { code: `psp_clearing:${psp}:${currency}`, name: `${psp} clearing ${currency}`, type: 'asset', currency });
        const sales = await ensureAccount(c, { code: `sales:${currency}`, name: `Sales ${currency}`, type: 'revenue', currency });
        lines.push({ account: clearing.id, direction: 'debit' as const, amount, currency });
        lines.push({ account: sales.id, direction: 'credit' as const, amount, currency });
      }
      await postEntry(c, { description: `${psp} captures ${day}`, effectiveDate: day, idempotencyKey: `captures:${psp}:${day}`, lines });
    }
  });
}
