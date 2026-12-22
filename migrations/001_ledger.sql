-- Double-entry ledger.
--
-- Invariants enforced by the database (not only by application code):
--   1. Every journal entry balances per currency: sum(debits) = sum(credits).
--   2. Every journal entry has at least two lines.
--   3. A line's currency equals its account's currency.
--   4. Entries and lines are immutable: no UPDATE, DELETE or TRUNCATE.
--   5. Lines can only be added in the transaction that created the entry,
--      so a committed entry can never be extended later.
--   6. An entry can be reversed at most once; corrections are new entries.
-- Amounts are integers in minor units (cents, pence, yen).

CREATE TABLE accounts (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code        text        NOT NULL UNIQUE,
  name        text        NOT NULL,
  type        text        NOT NULL CHECK (type IN ('asset', 'liability', 'equity', 'revenue', 'expense')),
  currency    char(3)     NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE journal_entries (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- Caller-supplied idempotency key: posting the same key twice is rejected.
  idempotency_key   text        UNIQUE,
  description       text        NOT NULL,
  effective_date    date        NOT NULL,
  reverses_entry_id bigint      UNIQUE REFERENCES journal_entries (id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  created_txid      xid8        NOT NULL DEFAULT pg_current_xact_id(),
  CHECK (reverses_entry_id IS NULL OR reverses_entry_id <> id)
);

CREATE TABLE journal_lines (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entry_id    bigint  NOT NULL REFERENCES journal_entries (id),
  account_id  bigint  NOT NULL REFERENCES accounts (id),
  direction   text    NOT NULL CHECK (direction IN ('debit', 'credit')),
  amount      bigint  NOT NULL CHECK (amount > 0),
  currency    char(3) NOT NULL
);

CREATE INDEX journal_lines_entry_idx   ON journal_lines (entry_id);
CREATE INDEX journal_lines_account_idx ON journal_lines (account_id, currency);

-- (4) Immutability -----------------------------------------------------------

CREATE FUNCTION ledger_reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ledger is append-only: % on % is not allowed (post a reversal instead)',
    TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END $$;

CREATE TRIGGER journal_entries_immutable BEFORE UPDATE OR DELETE ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_reject_mutation();
CREATE TRIGGER journal_entries_no_truncate BEFORE TRUNCATE ON journal_entries
  FOR EACH STATEMENT EXECUTE FUNCTION ledger_reject_mutation();
CREATE TRIGGER journal_lines_immutable BEFORE UPDATE OR DELETE ON journal_lines
  FOR EACH ROW EXECUTE FUNCTION ledger_reject_mutation();
CREATE TRIGGER journal_lines_no_truncate BEFORE TRUNCATE ON journal_lines
  FOR EACH STATEMENT EXECUTE FUNCTION ledger_reject_mutation();

-- Accounts may be renamed, but their currency and type are fixed once created.
CREATE FUNCTION accounts_freeze_columns() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.currency <> OLD.currency OR NEW.type <> OLD.type OR NEW.code <> OLD.code THEN
    RAISE EXCEPTION 'account code, type and currency are immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER accounts_frozen BEFORE UPDATE ON accounts
  FOR EACH ROW EXECUTE FUNCTION accounts_freeze_columns();
CREATE TRIGGER accounts_no_delete BEFORE DELETE ON accounts
  FOR EACH ROW EXECUTE FUNCTION ledger_reject_mutation();

-- (3) and (5): checked as each line is inserted ------------------------------

CREATE FUNCTION journal_line_check_insert() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  acct_currency char(3);
  entry_txid    xid8;
BEGIN
  SELECT currency INTO acct_currency FROM accounts WHERE id = NEW.account_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'account % does not exist', NEW.account_id USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF acct_currency IS DISTINCT FROM NEW.currency THEN
    RAISE EXCEPTION 'line currency % does not match account % currency %',
      NEW.currency, NEW.account_id, acct_currency
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT created_txid INTO entry_txid FROM journal_entries WHERE id = NEW.entry_id;
  IF entry_txid IS DISTINCT FROM pg_current_xact_id() THEN
    RAISE EXCEPTION 'journal entry % is already committed; lines cannot be added', NEW.entry_id
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER journal_lines_check_insert BEFORE INSERT ON journal_lines
  FOR EACH ROW EXECUTE FUNCTION journal_line_check_insert();

-- (1) and (2): checked at COMMIT, once all lines of the entry exist ----------
-- A deferred constraint trigger fires at commit time, so lines may be inserted
-- one by one inside a transaction; the transaction fails if any entry is
-- unbalanced when it tries to commit.

CREATE FUNCTION journal_entry_check_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  line_count int;
  bad_currency char(3);
BEGIN
  SELECT count(*) INTO line_count FROM journal_lines WHERE entry_id = NEW.entry_id;
  IF line_count < 2 THEN
    RAISE EXCEPTION 'journal entry % must have at least two lines (has %)', NEW.entry_id, line_count
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT currency INTO bad_currency
  FROM journal_lines
  WHERE entry_id = NEW.entry_id
  GROUP BY currency
  HAVING sum(CASE direction WHEN 'debit' THEN amount ELSE -amount END) <> 0
  LIMIT 1;

  IF bad_currency IS NOT NULL THEN
    RAISE EXCEPTION 'journal entry % is unbalanced in %', NEW.entry_id, bad_currency
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER journal_lines_balanced
  AFTER INSERT ON journal_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION journal_entry_check_balanced();

-- An entry with no lines at all would never fire the line trigger above, so
-- check entries too.
CREATE FUNCTION journal_entry_check_has_lines() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM journal_lines WHERE entry_id = NEW.id) THEN
    RAISE EXCEPTION 'journal entry % has no lines', NEW.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER journal_entries_has_lines
  AFTER INSERT ON journal_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION journal_entry_check_has_lines();

-- (6) A reversal must mirror the original entry exactly ----------------------

CREATE FUNCTION journal_entry_check_reversal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.reverses_entry_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF EXISTS (
    (SELECT account_id, currency,
            sum(CASE direction WHEN 'debit' THEN amount ELSE -amount END) AS net
       FROM journal_lines WHERE entry_id = NEW.reverses_entry_id
      GROUP BY account_id, currency)
    EXCEPT
    (SELECT account_id, currency,
            -sum(CASE direction WHEN 'debit' THEN amount ELSE -amount END)
       FROM journal_lines WHERE entry_id = NEW.id
      GROUP BY account_id, currency)
  ) OR EXISTS (
    (SELECT account_id, currency,
            -sum(CASE direction WHEN 'debit' THEN amount ELSE -amount END) AS net
       FROM journal_lines WHERE entry_id = NEW.id
      GROUP BY account_id, currency)
    EXCEPT
    (SELECT account_id, currency,
            sum(CASE direction WHEN 'debit' THEN amount ELSE -amount END)
       FROM journal_lines WHERE entry_id = NEW.reverses_entry_id
      GROUP BY account_id, currency)
  ) THEN
    RAISE EXCEPTION 'entry % does not exactly reverse entry %', NEW.id, NEW.reverses_entry_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER journal_entries_reversal_mirrors
  AFTER INSERT ON journal_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION journal_entry_check_reversal();

-- Balances -------------------------------------------------------------------
-- Signed balance in the account's normal direction: assets and expenses are
-- debit-normal, the rest credit-normal.

CREATE VIEW account_balances AS
SELECT a.id   AS account_id,
       a.code,
       a.name,
       a.type,
       a.currency,
       coalesce(sum(CASE l.direction WHEN 'debit' THEN l.amount ELSE 0 END), 0)::bigint AS debits,
       coalesce(sum(CASE l.direction WHEN 'credit' THEN l.amount ELSE 0 END), 0)::bigint AS credits,
       (CASE WHEN a.type IN ('asset', 'expense') THEN 1 ELSE -1 END *
        coalesce(sum(CASE l.direction WHEN 'debit' THEN l.amount ELSE -l.amount END), 0))::bigint AS balance
FROM accounts a
LEFT JOIN journal_lines l ON l.account_id = a.id
GROUP BY a.id;
