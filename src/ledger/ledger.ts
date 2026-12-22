import type pg from 'pg';
import { withTx } from '../db/pool.ts';

export type AccountType = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
export type Direction = 'debit' | 'credit';

export interface Account {
  id: number;
  code: string;
  name: string;
  type: AccountType;
  currency: string;
}

export interface LineInput {
  /** Account id or account code. */
  account: number | string;
  direction: Direction;
  /** Minor units, > 0. */
  amount: number;
  currency: string;
}

export interface EntryInput {
  description: string;
  effectiveDate: string; // YYYY-MM-DD
  idempotencyKey?: string;
  lines: LineInput[];
}

export interface Entry {
  id: number;
  description: string;
  effectiveDate: string;
  idempotencyKey: string | null;
  reversesEntryId: number | null;
  lines: { accountId: number; direction: Direction; amount: number; currency: string }[];
}

type Queryable = pg.Pool | pg.PoolClient;

export async function createAccount(
  db: Queryable,
  a: { code: string; name: string; type: AccountType; currency: string },
): Promise<Account> {
  const { rows } = await db.query<Account>(
    `INSERT INTO accounts (code, name, type, currency) VALUES ($1, $2, $3, $4)
     RETURNING id, code, name, type, currency`,
    [a.code, a.name, a.type, a.currency],
  );
  return rows[0]!;
}

/** Create the account if it does not exist; returns it either way. */
export async function ensureAccount(
  db: Queryable,
  a: { code: string; name: string; type: AccountType; currency: string },
): Promise<Account> {
  await db.query(
    `INSERT INTO accounts (code, name, type, currency) VALUES ($1, $2, $3, $4)
     ON CONFLICT (code) DO NOTHING`,
    [a.code, a.name, a.type, a.currency],
  );
  const { rows } = await db.query<Account>(
    'SELECT id, code, name, type, currency FROM accounts WHERE code = $1',
    [a.code],
  );
  const acct = rows[0]!;
  if (acct.type !== a.type || acct.currency !== a.currency) {
    throw new Error(`account ${a.code} exists with type ${acct.type} / ${acct.currency}`);
  }
  return acct;
}

/**
 * Post a journal entry. The database enforces balancing, immutability and
 * currency rules; this function only shapes the inserts. Inserting the entry
 * and its lines in one transaction is what lets the deferred balance check see
 * the whole entry at commit.
 *
 * Pass a client that is already inside a transaction to post several entries
 * atomically; pass a pool to get a transaction of its own.
 */
export async function postEntry(db: Queryable, input: EntryInput): Promise<Entry> {
  if ('totalCount' in db) return withTx(db, (c) => insertEntry(c, input, null));
  return insertEntry(db, input, null);
}

/**
 * Reverse an entry by posting its mirror image. The original is never
 * changed; the reversal links to it, and the unique constraint on
 * reverses_entry_id stops a second reversal.
 */
export async function reverseEntry(
  db: Queryable,
  entryId: number,
  opts: { description?: string; effectiveDate?: string } = {},
): Promise<Entry> {
  const run = async (c: pg.PoolClient | pg.Pool) => {
    const original = await getEntry(c, entryId);
    if (!original) throw new Error(`journal entry ${entryId} not found`);
    const flipped: LineInput[] = original.lines.map((l) => ({
      account: l.accountId,
      direction: l.direction === 'debit' ? 'credit' : 'debit',
      amount: l.amount,
      currency: l.currency,
    }));
    return insertEntry(
      c as pg.PoolClient,
      {
        description: opts.description ?? `Reversal of entry ${entryId}: ${original.description}`,
        effectiveDate: opts.effectiveDate ?? new Date().toISOString().slice(0, 10),
        lines: flipped,
      },
      entryId,
    );
  };
  if ('totalCount' in db) return withTx(db, run);
  return run(db);
}

async function insertEntry(c: pg.PoolClient, input: EntryInput, reverses: number | null): Promise<Entry> {
  const { rows } = await c.query<{ id: number }>(
    `INSERT INTO journal_entries (description, effective_date, idempotency_key, reverses_entry_id)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [input.description, input.effectiveDate, input.idempotencyKey ?? null, reverses],
  );
  const entryId = rows[0]!.id;
  if (input.lines.length > 0) {
    const ids: (number | null)[] = [];
    const codes: (string | null)[] = [];
    for (const l of input.lines) {
      ids.push(typeof l.account === 'number' ? l.account : null);
      codes.push(typeof l.account === 'string' ? l.account : null);
    }
    const wanted = codes.filter((x): x is string => x !== null);
    if (wanted.length) {
      const { rows: found } = await c.query<{ code: string }>('SELECT code FROM accounts WHERE code = ANY($1)', [wanted]);
      const known = new Set(found.map((r) => r.code));
      const unknown = wanted.filter((x) => !known.has(x));
      if (unknown.length) throw new Error(`unknown account code(s): ${[...new Set(unknown)].join(', ')}`);
    }
    // One statement for all lines.
    await c.query(
      `INSERT INTO journal_lines (entry_id, account_id, direction, amount, currency)
       SELECT $1, coalesce(t.id, a.id), t.direction, t.amount, t.currency
       FROM unnest($2::bigint[], $3::text[], $4::text[], $5::bigint[], $6::text[])
            WITH ORDINALITY AS t(id, code, direction, amount, currency, ord)
       LEFT JOIN accounts a ON a.code = t.code
       ORDER BY t.ord`,
      [
        entryId,
        ids,
        codes,
        input.lines.map((l) => l.direction),
        input.lines.map((l) => l.amount),
        input.lines.map((l) => l.currency),
      ],
    );
  }
  return (await getEntry(c, entryId))!;
}

export async function getEntry(db: Queryable, id: number): Promise<Entry | null> {
  const { rows } = await db.query(
    `SELECT e.id, e.description, to_char(e.effective_date, 'YYYY-MM-DD') AS effective_date,
            e.idempotency_key, e.reverses_entry_id,
            json_agg(json_build_object('accountId', l.account_id, 'direction', l.direction,
                     'amount', l.amount, 'currency', l.currency) ORDER BY l.id)
              FILTER (WHERE l.id IS NOT NULL) AS lines
     FROM journal_entries e LEFT JOIN journal_lines l ON l.entry_id = e.id
     WHERE e.id = $1 GROUP BY e.id`,
    [id],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    id: r.id,
    description: r.description,
    effectiveDate: r.effective_date,
    idempotencyKey: r.idempotency_key,
    reversesEntryId: r.reverses_entry_id,
    lines: r.lines ?? [],
  };
}

export interface Balance {
  accountId: number;
  code: string;
  type: AccountType;
  currency: string;
  debits: number;
  credits: number;
  /** In the account's normal direction (debit-normal for assets/expenses). */
  balance: number;
}

export async function getBalances(db: Queryable, opts: { codePrefix?: string } = {}): Promise<Balance[]> {
  const { rows } = await db.query(
    `SELECT account_id, code, type, currency, debits, credits, balance
     FROM account_balances WHERE $1::text IS NULL OR code LIKE $1 || '%' ORDER BY code`,
    [opts.codePrefix ?? null],
  );
  return rows.map((r) => ({
    accountId: r.account_id,
    code: r.code,
    type: r.type,
    currency: r.currency.trim(),
    debits: r.debits,
    credits: r.credits,
    balance: r.balance,
  }));
}

/** Trial balance per currency: total debits must equal total credits. */
export async function trialBalance(db: Queryable): Promise<{ currency: string; debits: number; credits: number }[]> {
  const { rows } = await db.query(
    `SELECT currency, sum(CASE direction WHEN 'debit' THEN amount ELSE 0 END)::bigint AS debits,
            sum(CASE direction WHEN 'credit' THEN amount ELSE 0 END)::bigint AS credits
     FROM journal_lines GROUP BY currency ORDER BY currency`,
  );
  return rows.map((r) => ({ currency: r.currency, debits: r.debits, credits: r.credits }));
}
