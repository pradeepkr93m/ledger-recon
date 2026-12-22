import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { freshDb } from './helpers.ts';
import { createAccount, getBalances, getEntry, postEntry, reverseEntry, trialBalance } from '../src/ledger/ledger.ts';

let pool: pg.Pool;
let drop: () => Promise<void>;
const day = '2026-12-21';

beforeAll(async () => {
  ({ pool, drop } = await freshDb());
  await createAccount(pool, { code: 'cash:GBP', name: 'Cash GBP', type: 'asset', currency: 'GBP' });
  await createAccount(pool, { code: 'sales:GBP', name: 'Sales GBP', type: 'revenue', currency: 'GBP' });
  await createAccount(pool, { code: 'fees:GBP', name: 'Fees GBP', type: 'expense', currency: 'GBP' });
  await createAccount(pool, { code: 'cash:EUR', name: 'Cash EUR', type: 'asset', currency: 'EUR' });
  await createAccount(pool, { code: 'sales:EUR', name: 'Sales EUR', type: 'revenue', currency: 'EUR' });
});
afterAll(() => drop());

const balanceOf = async (code: string) => (await getBalances(pool)).find((b) => b.code === code)!.balance;

describe('balancing rules (enforced by PostgreSQL)', () => {
  it('accepts a balanced entry and updates balances in the normal direction', async () => {
    const e = await postEntry(pool, {
      description: 'sale', effectiveDate: day,
      lines: [
        { account: 'cash:GBP', direction: 'debit', amount: 965, currency: 'GBP' },
        { account: 'fees:GBP', direction: 'debit', amount: 35, currency: 'GBP' },
        { account: 'sales:GBP', direction: 'credit', amount: 1000, currency: 'GBP' },
      ],
    });
    expect(e.lines).toHaveLength(3);
    expect(await balanceOf('cash:GBP')).toBe(965);
    expect(await balanceOf('fees:GBP')).toBe(35);
    expect(await balanceOf('sales:GBP')).toBe(1000);
  });

  it('rejects an unbalanced entry and writes nothing', async () => {
    const before = await balanceOf('cash:GBP');
    await expect(postEntry(pool, {
      description: 'bad', effectiveDate: day,
      lines: [
        { account: 'cash:GBP', direction: 'debit', amount: 1000, currency: 'GBP' },
        { account: 'sales:GBP', direction: 'credit', amount: 999, currency: 'GBP' },
      ],
    })).rejects.toThrow(/unbalanced in GBP/);
    expect(await balanceOf('cash:GBP')).toBe(before);
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM journal_entries WHERE description = 'bad'`);
    expect(rows[0].n).toBe(0);
  });

  it('rejects an entry with a single line', async () => {
    await expect(postEntry(pool, {
      description: 'one line', effectiveDate: day,
      lines: [{ account: 'cash:GBP', direction: 'debit', amount: 1, currency: 'GBP' }],
    })).rejects.toThrow(/at least two lines/);
  });

  it('rejects an entry with no lines', async () => {
    await expect(postEntry(pool, { description: 'empty', effectiveDate: day, lines: [] })).rejects.toThrow(/no lines/);
  });

  it('balances each currency separately', async () => {
    // 10.00 GBP debit vs 10.00 EUR credit: totals are equal numerically but it is not balanced.
    await expect(postEntry(pool, {
      description: 'cross-currency', effectiveDate: day,
      lines: [
        { account: 'cash:GBP', direction: 'debit', amount: 1000, currency: 'GBP' },
        { account: 'sales:EUR', direction: 'credit', amount: 1000, currency: 'EUR' },
      ],
    })).rejects.toThrow(/unbalanced/);

    const ok = await postEntry(pool, {
      description: 'two currencies, each balanced', effectiveDate: day,
      lines: [
        { account: 'cash:GBP', direction: 'debit', amount: 500, currency: 'GBP' },
        { account: 'sales:GBP', direction: 'credit', amount: 500, currency: 'GBP' },
        { account: 'cash:EUR', direction: 'debit', amount: 700, currency: 'EUR' },
        { account: 'sales:EUR', direction: 'credit', amount: 700, currency: 'EUR' },
      ],
    });
    expect(ok.lines).toHaveLength(4);
  });

  it('rejects a line whose currency differs from its account', async () => {
    await expect(postEntry(pool, {
      description: 'wrong currency', effectiveDate: day,
      lines: [
        { account: 'cash:GBP', direction: 'debit', amount: 100, currency: 'EUR' },
        { account: 'sales:EUR', direction: 'credit', amount: 100, currency: 'EUR' },
      ],
    })).rejects.toThrow(/does not match account/);
  });

  it('rejects zero and negative amounts', async () => {
    for (const amount of [0, -100]) {
      await expect(postEntry(pool, {
        description: 'non-positive', effectiveDate: day,
        lines: [
          { account: 'cash:GBP', direction: 'debit', amount, currency: 'GBP' },
          { account: 'sales:GBP', direction: 'credit', amount, currency: 'GBP' },
        ],
      })).rejects.toThrow(/check constraint/);
    }
  });

  it('rejects unknown account codes', async () => {
    await expect(postEntry(pool, {
      description: 'unknown', effectiveDate: day,
      lines: [
        { account: 'nope:GBP', direction: 'debit', amount: 1, currency: 'GBP' },
        { account: 'sales:GBP', direction: 'credit', amount: 1, currency: 'GBP' },
      ],
    })).rejects.toThrow(/unknown account code\(s\): nope:GBP/);
  });

  it('rejects a reused idempotency key', async () => {
    const entry = (key: string) => ({
      description: 'idem', effectiveDate: day, idempotencyKey: key,
      lines: [
        { account: 'cash:GBP', direction: 'debit' as const, amount: 1, currency: 'GBP' },
        { account: 'sales:GBP', direction: 'credit' as const, amount: 1, currency: 'GBP' },
      ],
    });
    await postEntry(pool, entry('k-1'));
    await expect(postEntry(pool, entry('k-1'))).rejects.toThrow(/duplicate key/);
  });

  it('keeps the trial balance equal per currency', async () => {
    for (const t of await trialBalance(pool)) expect(t.debits).toBe(t.credits);
  });
});

describe('immutability', () => {
  let entryId: number;
  beforeAll(async () => {
    entryId = (await postEntry(pool, {
      description: 'immutable', effectiveDate: day,
      lines: [
        { account: 'cash:GBP', direction: 'debit', amount: 200, currency: 'GBP' },
        { account: 'sales:GBP', direction: 'credit', amount: 200, currency: 'GBP' },
      ],
    })).id;
  });

  it('rejects UPDATE and DELETE on entries and lines', async () => {
    await expect(pool.query(`UPDATE journal_lines SET amount = 1 WHERE entry_id = $1`, [entryId])).rejects.toThrow(/append-only/);
    await expect(pool.query(`DELETE FROM journal_lines WHERE entry_id = $1`, [entryId])).rejects.toThrow(/append-only/);
    await expect(pool.query(`UPDATE journal_entries SET description = 'x' WHERE id = $1`, [entryId])).rejects.toThrow(/append-only/);
    await expect(pool.query(`DELETE FROM journal_entries WHERE id = $1`, [entryId])).rejects.toThrow(/append-only/);
  });

  it('rejects TRUNCATE', async () => {
    await expect(pool.query('TRUNCATE journal_lines CASCADE')).rejects.toThrow(/append-only/);
  });

  it('rejects adding lines to an entry after it was committed', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      // Even a balanced pair would change history, so it is refused.
      await expect(c.query(
        `INSERT INTO journal_lines (entry_id, account_id, direction, amount, currency)
         SELECT $1, id, 'debit', 50, 'GBP' FROM accounts WHERE code = 'cash:GBP'`,
        [entryId],
      )).rejects.toThrow(/already committed/);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });

  it('rejects changing an account currency', async () => {
    await expect(pool.query(`UPDATE accounts SET currency = 'USD' WHERE code = 'cash:GBP'`)).rejects.toThrow(/immutable/);
  });
});

describe('reversals', () => {
  it('posts a mirror entry that nets the original to zero', async () => {
    const before = await balanceOf('cash:GBP');
    const original = await postEntry(pool, {
      description: 'mistake', effectiveDate: day,
      lines: [
        { account: 'cash:GBP', direction: 'debit', amount: 4200, currency: 'GBP' },
        { account: 'sales:GBP', direction: 'credit', amount: 4200, currency: 'GBP' },
      ],
    });
    expect(await balanceOf('cash:GBP')).toBe(before + 4200);

    const rev = await reverseEntry(pool, original.id, { effectiveDate: day });
    expect(rev.reversesEntryId).toBe(original.id);
    expect(rev.lines.map((l) => [l.direction, l.amount])).toEqual([['credit', 4200], ['debit', 4200]]);
    expect(await balanceOf('cash:GBP')).toBe(before);

    // The original is untouched.
    expect(await getEntry(pool, original.id)).toEqual(original);
  });

  it('allows only one reversal per entry', async () => {
    const e = await postEntry(pool, {
      description: 'reverse me once', effectiveDate: day,
      lines: [
        { account: 'cash:GBP', direction: 'debit', amount: 10, currency: 'GBP' },
        { account: 'sales:GBP', direction: 'credit', amount: 10, currency: 'GBP' },
      ],
    });
    await reverseEntry(pool, e.id);
    await expect(reverseEntry(pool, e.id)).rejects.toThrow(/duplicate key/);
  });

  it('rejects a "reversal" that does not mirror the original', async () => {
    const e = await postEntry(pool, {
      description: 'original', effectiveDate: day,
      lines: [
        { account: 'cash:GBP', direction: 'debit', amount: 300, currency: 'GBP' },
        { account: 'sales:GBP', direction: 'credit', amount: 300, currency: 'GBP' },
      ],
    });
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const { rows } = await c.query(
        `INSERT INTO journal_entries (description, effective_date, reverses_entry_id) VALUES ('partial', $1, $2) RETURNING id`,
        [day, e.id],
      );
      await c.query(
        `INSERT INTO journal_lines (entry_id, account_id, direction, amount, currency)
         SELECT $1, a.id, v.dir, 100, 'GBP'
         FROM (VALUES ('cash:GBP', 'credit'), ('sales:GBP', 'debit')) v(code, dir) JOIN accounts a ON a.code = v.code`,
        [rows[0].id],
      );
      await expect(c.query('COMMIT')).rejects.toThrow(/does not exactly reverse/);
    } finally {
      c.release();
    }
  });
});

describe('concurrency', () => {
  it('keeps balances exact under concurrent posting', async () => {
    const before = await balanceOf('cash:EUR');
    await Promise.all(
      Array.from({ length: 40 }, (_, i) => postEntry(pool, {
        description: `concurrent ${i}`, effectiveDate: day,
        lines: [
          { account: 'cash:EUR', direction: 'debit', amount: 25, currency: 'EUR' },
          { account: 'sales:EUR', direction: 'credit', amount: 25, currency: 'EUR' },
        ],
      })),
    );
    expect(await balanceOf('cash:EUR')).toBe(before + 40 * 25);
  });
});
