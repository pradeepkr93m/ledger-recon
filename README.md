# ledger-recon

A double-entry ledger and a payment reconciliation engine in Node.js, TypeScript and PostgreSQL.

It reads large PSP settlement files (Stripe balance-change reports and Adyen settlement detail reports) as a stream. It matches them against internal orders on a T+1 basis and flags each break: missing payments, unknown settlements, amount, fee and currency mismatches, and duplicates. It books what was actually settled into a ledger whose rules are enforced by the database. The breaks come out as JSON and CSV reports and on a small React page where you review and resolve them.

All data is synthetic. A seed script generates orders and settlement files in the PSPs' public column formats, with a known number of each kind of break. The tests and the benchmark check that the engine finds exactly those breaks.

```bash
docker compose up
# then open http://localhost:3000
```

This generates 100,000 orders captured yesterday, plus the Stripe and Adyen files that settle them today. It then ingests and reconciles both files and serves the review page. Set `SEED_ORDERS=1000000 docker compose up` for a bigger run.

## Architecture

```mermaid
flowchart LR
  subgraph PSP files
    S[Stripe<br/>balance_change_from_activity<br/>.itemized CSV]
    A[Adyen<br/>settlement_detail_report CSV]
  end
  S --> P
  A --> P
  P[csv-parse<br/>stream] --> AD[format adapter<br/>decimal string to minor units] --> B[batch of 5,000<br/>one INSERT via unnest] --> SR[(settlement_rows)]
  O[(orders)] --> M
  SR --> M[reconcileFile<br/>set-based SQL, one transaction]
  M --> MT[(recon_matches)]
  M --> EX[(recon_exceptions)]
  M -- settled totals per currency --> L[postEntry] --> J[(journal_entries<br/>journal_lines)]
  EX --> R[JSON + CSV report<br/>streamed via cursor]
  EX --> API[Fastify API] --> UI[React review page]
  J --> API
```

Rows never pass through Node in bulk. Ingest holds at most one batch in memory, matching runs inside PostgreSQL, and reports are streamed out through a server-side cursor.

## The ledger

`migrations/001_ledger.sql` is the core of it. These rules are enforced by PostgreSQL, so they hold for any client, including `psql`:

| Rule | How |
|---|---|
| Every entry balances, **per currency** | `DEFERRABLE INITIALLY DEFERRED` constraint trigger checks `sum(debits) = sum(credits)` for each currency at `COMMIT` |
| At least two lines per entry, and no empty entries | the same deferred triggers |
| Line currency = account currency | `BEFORE INSERT` trigger on `journal_lines` |
| Amounts are positive integers in minor units | `CHECK (amount > 0)` on `bigint` |
| Entries and lines are immutable | `BEFORE UPDATE OR DELETE` and `BEFORE TRUNCATE` triggers raise |
| A committed entry cannot gain lines later | each entry records `pg_current_xact_id()`; lines may only be added in that transaction |
| Corrections are reversals, not edits | `reverses_entry_id UNIQUE` (one reversal per entry), and a deferred trigger checks that the reversal exactly mirrors the original |
| Retries are safe | optional `idempotency_key UNIQUE` |

The balance check is deferred to commit so an entry's lines can be inserted in any order inside one transaction. An unbalanced entry fails the whole transaction, so nothing partial is written. Balances come from the `account_balances` view, signed in each account's normal direction.

**Accounting flow.** Captures are booked as a daily sales journal per PSP. Each settlement file is booked from what the PSP actually paid:

| Event | Debit | Credit |
|---|---|---|
| Orders captured (daily, per PSP) | `psp_clearing:<psp>:<cur>` | `sales:<cur>` |
| Settlement file reconciled (per currency) | `psp_balance:<psp>:<cur>` (net)<br/>`psp_fees:<psp>:<cur>` (fee) | `psp_clearing:<psp>:<cur>` (gross) |

What is left on `psp_clearing` is what was captured but not settled as expected. Its balance comes from the same breaks the recon report lists.

## Reconciliation

A settlement file dated **D** settles captures from **D−1** (UTC). `src/recon/match.ts` runs these steps as a handful of set-based statements in one transaction:

| Situation | Result |
|---|---|
| Settlement line whose PSP reference matches an order | match (each order and each line can match at most once) |
| …the settled currency differs from the order's | `CURRENCY_MISMATCH` (amounts are never compared across currencies) |
| …same currency, gross differs from the order amount | `AMOUNT_MISMATCH` |
| …same currency, fee differs from the contracted fee by more than the tolerance (default 1 minor unit) | `FEE_MISMATCH` |
| Second line with the same reference, in this file or matched by an earlier file | `DUPLICATE` |
| Settlement line with no such order | `UNKNOWN_IN_SETTLEMENT` |
| Order captured on D−1 that no file has settled | `MISSING_IN_SETTLEMENT` |
| A later file settles an order flagged missing earlier | the old exception is resolved automatically ("settled late") |

Refund, fee and payout lines are stored but not matched against orders. Re-ingesting a file with the same SHA-256 does nothing. A file with missing columns is rejected and leaves no rows behind.

### File formats

The adapters in `src/recon/adapters/` follow the publicly documented column layouts:

- **Stripe**, "Balance change from activity, itemized" ([report types](https://docs.stripe.com/reports/report-types)): `balance_transaction_id, created_utc, currency, gross, fee, net, reporting_category, charge_id, payment_metadata[order_id], …`. Amounts are major-unit decimals, currency is lower-case, `net = gross − fee`.
- **Adyen**, "Settlement details report" ([docs](https://docs.adyen.com/reporting/settlement-detail-report)): `Psp Reference, Merchant Reference, Type, Gross Currency, Gross Debit (GC), Gross Credit (GC), Net Currency, Net Debit (NC), Net Credit (NC), Commission (NC), Markup (NC), Scheme Fees (NC), Interchange (NC), …`. The fee is the sum of the four fee columns.

Decimal strings become integer minor units without passing through floating point. Zero-decimal (JPY) and three-decimal (KWD) currencies are handled. Rows that fail validation, such as `gross − fee ≠ net` or an unparseable amount, are counted and reported with a reason instead of failing the file.

## Review page

`web/` is a Vite + React page served by the API. It shows each run's matched and clean counts and the break counts per type. You can filter and search exceptions, see expected vs settled amounts and fees with their differences, resolve an exception with a required note, and download the run's CSV or JSON report.

API: `GET /api/runs`, `GET /api/runs/:id/exceptions?type=&status=&q=&limit=&offset=`, `POST /api/exceptions/:id/resolve {note}`, `GET /api/runs/:id/report.csv|json`, `GET /api/balances`.

## Benchmark

Measured with `npm run bench -- --orders <n>` on an Apple M5 (10 cores, 16 GB), Node 24.24, PostgreSQL 16.16 (Homebrew, default config), all on one machine. The raw output is in [`bench/`](bench/). Each run also checked that the recon results equal the injected anomalies.

**100,000 orders** → Stripe file 59,840 rows (13.2 MB), Adyen file 40,029 rows (6.7 MB):

| Phase | Rows | Time | Rows/s | Peak RSS | Peak heap |
|---|---:|---:|---:|---:|---:|
| Generate orders + both files, insert orders | 102,000 | 0.67 s | 151,786 | 158 MB | 42 MB |
| Ingest Stripe file: stream, batches of 5,000 | 59,840 | 0.71 s | 84,282 | 154 MB | 37 MB |
| *Baseline: same file read and parsed whole* | 59,840 | 0.67 s | 89,715 | 297 MB | 131 MB |
| Reconcile Stripe | 59,839 | 0.44 s | 135,077 | | 7 MB |
| Ingest Adyen file: stream | 40,029 | 0.51 s | 78,953 | 127 MB | 31 MB |
| Reconcile Adyen | 40,028 | 0.29 s | 139,470 | | 7 MB |
| JSON + CSV report, per run | all of the run's exceptions | 0.01 s | | | |

**1,000,000 orders** → Stripe file 599,553 rows (132.7 MB), Adyen file 399,352 rows (67.2 MB):

| Phase | Rows | Time | Rows/s | Peak RSS | Peak heap |
|---|---:|---:|---:|---:|---:|
| Generate orders + both files, insert orders | 1,020,000 | 6.84 s | 149,145 | 224 MB | 74 MB |
| Ingest Stripe file: stream, batches of 5,000 | 599,553 | 7.57 s | 79,170 | 242 MB | 63 MB |
| *Baseline: same file read and parsed whole* | 599,553 | 8.12 s | 73,837 | 1,033 MB | 728 MB |
| Reconcile Stripe | 599,552 | 7.52 s | 79,749 | | 7 MB |
| Ingest Adyen file: stream | 399,352 | 5.20 s | 76,754 | 248 MB | 60 MB |
| Reconcile Adyen | 399,351 | 4.16 s | 96,090 | | 7 MB |
| JSON + CSV report, per run | all of the run's exceptions | 0.05–0.07 s | | | |

How to read this:

- **Memory.** Each ingest runs in its own child process, so its peak RSS belongs to that phase alone. A Node 24 process that has only loaded `pg` and `csv-parse` already sits at 69 MB. With 10× the rows, streaming ingest grew from 154 MB to 242 MB RSS (heap 37 to 63 MB). Loading the whole file grew from 297 MB to 1,033 MB (heap 131 to 728 MB): about 4× the memory of streaming for the 133 MB file, and it keeps growing with file size.
- **Time.** Streaming is not slower than loading the whole file: both are bound by the INSERTs into PostgreSQL, at about 80k rows/s.
- **Reconcile** heap stays at 7 MB because the work happens in SQL. Its RSS column is blank because it runs in the long-lived bench process, whose RSS never shrinks.
- An earlier version took 15.2 s to reconcile the 600k-row Stripe file. Dropping the foreign keys on `recon_matches` brought that down to 7.5 s (see trade-offs).

Reproduce: `docker compose up -d db`, then `DATABASE_URL=postgres://postgres:postgres@localhost:5432/ledger npm run bench -- --orders 100000`.

## Running locally

Requirements: Node 24+ (it runs the TypeScript sources directly through Node's type stripping) and PostgreSQL 14+.

```bash
npm ci
docker compose up -d db                       # or point DATABASE_URL at any PostgreSQL
export DATABASE_URL=postgres://postgres:postgres@localhost:5432/ledger
npm run migrate
npm run seed -- --orders 100000 --date 2026-12-21        # writes data/*.csv + manifest, inserts orders
npm run recon -- --psp stripe --file data/stripe_balance_change_from_activity_2026-12-21.csv
npm run recon -- --psp adyen  --file data/adyen_settlement_detail_report_2026-12-21.csv
npm run build:web && npm run serve           # http://localhost:3000
npm test                                     # needs DATABASE_URL; each test file gets its own schema
```

`npm run recon` prints the counts per exception type and writes `reports/recon_<psp>_<date>_run<id>.json` and `.csv`.

## Tests

`npm test` runs 53 tests with Vitest against a real PostgreSQL, using a fresh schema per test file:

- **Ledger** (`test/ledger.test.ts`). Rejected: unbalanced entries, single-line and empty entries, cross-currency "balancing", a line in the wrong currency for its account, zero or negative amounts, unknown accounts, reused idempotency keys, UPDATE/DELETE/TRUNCATE, adding lines to a committed entry, a second reversal, a reversal that does not mirror the original. Also checked: exact balances under 40 concurrent postings, and the trial balance.
- **Recon** (`test/recon.test.ts`). A hand-written Stripe file with one case of each exception type, plus a within-tolerance fee, a same-day order (must not be flagged), an order outside the window, and refund/payout/invalid lines. Also covered: Adyen format, cross-file duplicates, late settlement auto-resolve, idempotent re-ingest, rejection of files with missing columns, ledger postings, and report contents.
- **Seed** (`test/seed.test.ts`). For 5,000 generated orders, the recon exception counts equal the generator's manifest for both PSPs, and the ledger trial balance is equal in every currency.
- **Adapters, money and API**: unit tests for parsing and a Fastify `inject` test for each endpoint.

CI (`.github/workflows/ci.yml`) runs typecheck, build, the tests against a PostgreSQL service, a 20k-order benchmark that fails on any mismatch, and a `docker compose up --wait` smoke test.

## Trade-offs and limits

- **Matching is in SQL, not in Node.** Joins and anti-joins over indexed columns are what PostgreSQL is good at, and this keeps Node's memory flat. The cost is that the matching rules are SQL, which is less easy to unit-test in isolation. The integration tests cover each rule instead.
- **Batched `INSERT … SELECT FROM unnest(arrays)` rather than `COPY`.** It stays parameterised, uses plain `pg`, and gives about 80k rows/s here. `COPY FROM STDIN` would be faster but needs another dependency and a different error path.
- **The whole file is one transaction**, so a crash never leaves half a file. A very large file holds one long transaction; splitting into chunked commits with a resume marker would be the next step.
- **No foreign keys on `recon_matches`.** They made the match insert about 4× slower at 600k rows. The table is written only from a join over the referenced rows in the same transaction, and orders and settlement lines are never deleted. Its `UNIQUE` constraints, which stop an order or a line from matching twice, are kept.
- **Balances are a view**, computed from lines on each read. That is simple and always correct, but it slows down as history grows. Production would keep a running balance per account, updated in the same transaction, or a balance snapshot per period.
- **Exact match on PSP reference only.** There is no fuzzy matching on merchant reference, amount or date. The generator uses an internally consistent reference per payment. Real integrations would add a secondary key and a match-confidence score.
- **One settlement record per payment.** Refunds, chargebacks, payouts and fee lines are stored but not reconciled, and FX-converted Adyen settlements (gross currency ≠ net currency) are skipped with a reason, since they need FX accounts in the ledger.
- **Fee expectations come from a flat pricing rule** stored on each order (`expected_fee`). Interchange++ pricing would need per-scheme, per-card-type rates.
- **Exception status is mutable** (`open` → `resolved` with a note) because it is workflow state, not accounting data. A full audit trail of who resolved what would go in an append-only events table.
- **Runtime TypeScript.** Node 24 strips types natively, so there is no build step for the server; `tsc --noEmit` is the type check. This keeps the Docker image simple, but it requires Node 24+ and rules out TypeScript features that emit code (enums, parameter properties).

## Layout

```
migrations/          001_ledger.sql (accounts, journal, invariants), 002_recon.sql
src/ledger/          postEntry, reverseEntry, balances
src/recon/adapters/  stripe.ts, adyen.ts: PSP columns to SettlementRow
src/recon/           ingest.ts (stream), match.ts (T+1 rules + ledger posting), report.ts, cli.ts
src/seed/            deterministic synthetic orders + settlement files + anomaly manifest
src/bench/           benchmark harness
src/api/             Fastify API, serves web/dist
web/                 React review page
test/                Vitest suites
```

## License

MIT
