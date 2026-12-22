-- Reconciliation: internal orders vs PSP settlement files.

CREATE TABLE orders (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_ref     text        NOT NULL UNIQUE,
  psp           text        NOT NULL CHECK (psp IN ('stripe', 'adyen')),
  psp_reference text        NOT NULL,
  amount        bigint      NOT NULL CHECK (amount > 0),
  currency      char(3)     NOT NULL,
  -- Fee we expect the PSP to charge, from our contracted pricing.
  expected_fee  bigint      NOT NULL CHECK (expected_fee >= 0),
  captured_at   timestamptz NOT NULL,
  UNIQUE (psp, psp_reference)
);

CREATE INDEX orders_captured_idx ON orders (psp, captured_at);

CREATE TABLE settlement_files (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  psp             text        NOT NULL,
  filename        text        NOT NULL,
  -- Re-ingesting the same bytes is a no-op.
  sha256          text        NOT NULL UNIQUE,
  settlement_date date        NOT NULL,
  row_count       int         NOT NULL DEFAULT 0,
  skipped_rows    int         NOT NULL DEFAULT 0,
  ingested_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE settlement_rows (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  file_id            bigint      NOT NULL REFERENCES settlement_files (id),
  line_no            int         NOT NULL,
  psp                text        NOT NULL,
  record_type        text        NOT NULL CHECK (record_type IN ('payment', 'refund', 'fee', 'payout', 'other')),
  psp_reference      text,
  merchant_reference text,
  gross              bigint      NOT NULL,
  fee                bigint      NOT NULL,
  net                bigint      NOT NULL,
  currency           char(3)     NOT NULL,
  booked_at          timestamptz,
  UNIQUE (file_id, line_no)
);

CREATE INDEX settlement_rows_ref_idx ON settlement_rows (psp, psp_reference);

CREATE TABLE recon_runs (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  psp             text        NOT NULL,
  settlement_date date        NOT NULL,
  file_id         bigint      NOT NULL UNIQUE REFERENCES settlement_files (id),
  fee_tolerance   bigint      NOT NULL,
  started_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz,
  summary         jsonb,
  ledger_entry_ids bigint[]   NOT NULL DEFAULT '{}'
);

-- No foreign keys here on purpose: rows are only ever written by
-- reconcileFile() from a join over the referenced tables in the same
-- transaction, and FK checks (one row trigger per key) made this insert ~4x
-- slower at 600k rows. The UNIQUE constraints are what matter: an order and a
-- settlement line can each be matched at most once.
CREATE TABLE recon_matches (
  run_id            bigint NOT NULL,
  order_id          bigint NOT NULL UNIQUE,
  settlement_row_id bigint NOT NULL UNIQUE,
  PRIMARY KEY (run_id, order_id)
);

CREATE TABLE recon_exceptions (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id            bigint      NOT NULL REFERENCES recon_runs (id),
  type              text        NOT NULL CHECK (type IN (
                      'MISSING_IN_SETTLEMENT',  -- we captured it, the PSP did not settle it
                      'UNKNOWN_IN_SETTLEMENT',  -- the PSP settled it, we have no such order
                      'AMOUNT_MISMATCH',
                      'FEE_MISMATCH',
                      'CURRENCY_MISMATCH',
                      'DUPLICATE')),
  order_id          bigint      REFERENCES orders (id),
  settlement_row_id bigint      REFERENCES settlement_rows (id),
  order_ref         text,
  psp_reference     text,
  expected_amount   bigint,
  actual_amount     bigint,
  expected_fee      bigint,
  actual_fee        bigint,
  expected_currency char(3),
  actual_currency   char(3),
  status            text        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  resolution_note   text,
  resolved_at       timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX recon_exceptions_run_idx ON recon_exceptions (run_id, type, status);
CREATE INDEX recon_exceptions_order_idx ON recon_exceptions (order_id) WHERE order_id IS NOT NULL;
