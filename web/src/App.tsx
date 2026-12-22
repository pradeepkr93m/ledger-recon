import { useCallback, useEffect, useState } from 'react';

type ExceptionType =
  | 'MISSING_IN_SETTLEMENT'
  | 'UNKNOWN_IN_SETTLEMENT'
  | 'AMOUNT_MISMATCH'
  | 'FEE_MISMATCH'
  | 'CURRENCY_MISMATCH'
  | 'DUPLICATE';

const TYPES: { type: ExceptionType; label: string; hint: string }[] = [
  { type: 'MISSING_IN_SETTLEMENT', label: 'Missing', hint: 'Captured by us, not settled by the PSP' },
  { type: 'UNKNOWN_IN_SETTLEMENT', label: 'Unknown', hint: 'Settled by the PSP, no matching order' },
  { type: 'AMOUNT_MISMATCH', label: 'Amount', hint: 'Settled gross differs from order amount' },
  { type: 'FEE_MISMATCH', label: 'Fee', hint: 'Fee differs from contracted pricing' },
  { type: 'CURRENCY_MISMATCH', label: 'Currency', hint: 'Settled in a different currency' },
  { type: 'DUPLICATE', label: 'Duplicate', hint: 'Same PSP reference settled more than once' },
];

interface Run {
  id: number;
  psp: string;
  settlement_date: string;
  filename: string;
  open_exceptions: number;
  summary: {
    matched: number;
    matchedClean: number;
    ordersInWindow: number;
    settlementPaymentRows: number;
    exceptions: Record<ExceptionType, number>;
    ms: number;
  } | null;
}

interface Exc {
  id: number;
  type: ExceptionType;
  status: 'open' | 'resolved';
  order_ref: string | null;
  psp_reference: string | null;
  expected_amount: number | null;
  actual_amount: number | null;
  expected_fee: number | null;
  actual_fee: number | null;
  expected_currency: string | null;
  actual_currency: string | null;
  resolution_note: string | null;
}

const ZERO_DECIMAL = new Set(['JPY', 'KRW', 'VND', 'CLP', 'ISK', 'UGX', 'XAF', 'XOF']);

function money(minor: number | null, currency: string | null): string {
  if (minor == null || !currency) return '—';
  const exp = ZERO_DECIMAL.has(currency) ? 0 : 2;
  return `${(minor / 10 ** exp).toLocaleString('en-GB', { minimumFractionDigits: exp, maximumFractionDigits: exp })} ${currency}`;
}

function diff(a: number | null, b: number | null, cur: string | null, sameCur: boolean) {
  if (a == null || b == null || !sameCur || a === b) return null;
  const d = b - a;
  return <span className={d < 0 ? 'neg' : 'pos'}>{d > 0 ? '+' : ''}{money(d, cur)}</span>;
}

const PAGE = 25;

export function App() {
  const [runs, setRuns] = useState<Run[]>([]);
  const [runId, setRunId] = useState<number | null>(null);
  const [type, setType] = useState<ExceptionType | null>(null);
  const [status, setStatus] = useState<'open' | 'resolved' | ''>('open');
  const [q, setQ] = useState('');
  const [offset, setOffset] = useState(0);
  const [data, setData] = useState<{ total: number; items: Exc[] }>({ total: 0, items: [] });
  const [error, setError] = useState<string | null>(null);
  const [resolving, setResolving] = useState<number | null>(null);
  const [note, setNote] = useState('');

  const loadRuns = useCallback(async () => {
    const res = await fetch('/api/runs');
    const rs: Run[] = await res.json();
    setRuns(rs);
    setRunId((cur) => cur ?? rs[0]?.id ?? null);
  }, []);

  useEffect(() => {
    loadRuns().catch((e) => setError(String(e)));
  }, [loadRuns]);

  const loadExceptions = useCallback(async () => {
    if (runId == null) return;
    const p = new URLSearchParams({ limit: String(PAGE), offset: String(offset) });
    if (type) p.set('type', type);
    if (status) p.set('status', status);
    if (q) p.set('q', q);
    const res = await fetch(`/api/runs/${runId}/exceptions?${p}`);
    if (!res.ok) throw new Error((await res.json()).error);
    setData(await res.json());
  }, [runId, type, status, q, offset]);

  useEffect(() => {
    loadExceptions().catch((e) => setError(String(e)));
  }, [loadExceptions]);

  async function resolve(id: number) {
    const res = await fetch(`/api/exceptions/${id}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ note }),
    });
    if (!res.ok) {
      setError((await res.json()).error);
      return;
    }
    setResolving(null);
    setNote('');
    await Promise.all([loadExceptions(), loadRuns()]);
  }

  const run = runs.find((r) => r.id === runId);
  const s = run?.summary;

  return (
    <div className="page">
      <header>
        <h1>Reconciliation exceptions</h1>
        <select value={runId ?? ''} onChange={(e) => { setRunId(Number(e.target.value)); setOffset(0); }}>
          {runs.map((r) => (
            <option key={r.id} value={r.id}>
              #{r.id} · {r.psp} · {r.settlement_date} · {r.open_exceptions} open
            </option>
          ))}
        </select>
        {run && (
          <span className="downloads">
            <a href={`/api/runs/${run.id}/report.csv`}>CSV</a>
            <a href={`/api/runs/${run.id}/report.json`}>JSON</a>
          </span>
        )}
      </header>

      {error && <p className="error" onClick={() => setError(null)}>{error}</p>}
      {runs.length === 0 && <p className="muted">No reconciliation runs yet. Run the seed and recon first.</p>}

      {s && (
        <section className="summary">
          <div className="stat">
            <span className="label">Settlement rows</span>
            <span className="value">{s.settlementPaymentRows.toLocaleString()}</span>
          </div>
          <div className="stat">
            <span className="label">Matched</span>
            <span className="value">{s.matched.toLocaleString()}</span>
            <span className="sub">{((s.matchedClean / Math.max(s.matched, 1)) * 100).toFixed(2)}% clean</span>
          </div>
          <div className="stat">
            <span className="label">Orders captured T−1</span>
            <span className="value">{s.ordersInWindow.toLocaleString()}</span>
          </div>
          <div className="stat">
            <span className="label">Run time</span>
            <span className="value">{s.ms.toLocaleString()} ms</span>
          </div>
        </section>
      )}

      {s && (
        <nav className="types">
          <button className={type === null ? 'active' : ''} onClick={() => { setType(null); setOffset(0); }}>
            All <b>{Object.values(s.exceptions).reduce((a, b) => a + b, 0)}</b>
          </button>
          {TYPES.map((t) => (
            <button
              key={t.type}
              title={t.hint}
              className={type === t.type ? 'active' : ''}
              onClick={() => { setType(t.type); setOffset(0); }}
            >
              {t.label} <b>{s.exceptions[t.type]}</b>
            </button>
          ))}
        </nav>
      )}

      {run && (
        <div className="filters">
          <select value={status} onChange={(e) => { setStatus(e.target.value as typeof status); setOffset(0); }}>
            <option value="open">Open</option>
            <option value="resolved">Resolved</option>
            <option value="">All statuses</option>
          </select>
          <input
            placeholder="Search order or PSP reference"
            value={q}
            onChange={(e) => { setQ(e.target.value); setOffset(0); }}
          />
          <span className="muted">{data.total.toLocaleString()} exceptions</span>
        </div>
      )}

      {run && (
        <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Type</th>
              <th>Order</th>
              <th>PSP reference</th>
              <th className="num">Expected</th>
              <th className="num">Settled</th>
              <th className="num">Δ amount</th>
              <th className="num">Exp. fee</th>
              <th className="num">Fee</th>
              <th className="num">Δ fee</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {data.items.map((e) => {
              const same = e.expected_currency != null && e.expected_currency === e.actual_currency;
              return (
                <tr key={e.id}>
                  <td><span className={`tag t-${e.type}`}>{TYPES.find((t) => t.type === e.type)?.label}</span></td>
                  <td className="mono">{e.order_ref ?? '—'}</td>
                  <td className="mono">{e.psp_reference ?? '—'}</td>
                  <td className="num">{money(e.expected_amount, e.expected_currency)}</td>
                  <td className={`num ${e.type === 'CURRENCY_MISMATCH' ? 'warn' : ''}`}>
                    {money(e.actual_amount, e.actual_currency)}
                  </td>
                  <td className="num">{diff(e.expected_amount, e.actual_amount, e.actual_currency, same)}</td>
                  <td className="num">{money(e.expected_fee, e.expected_currency)}</td>
                  <td className="num">{money(e.actual_fee, e.actual_currency)}</td>
                  <td className="num">{diff(e.expected_fee, e.actual_fee, e.actual_currency, same)}</td>
                  <td>
                    {e.status === 'resolved' ? (
                      <span className="muted" title={e.resolution_note ?? ''}>✓ {e.resolution_note}</span>
                    ) : resolving === e.id ? (
                      <form className="resolve" onSubmit={(ev) => { ev.preventDefault(); void resolve(e.id); }}>
                        <input autoFocus placeholder="Resolution note" value={note} onChange={(ev) => setNote(ev.target.value)} />
                        <button type="submit" disabled={!note.trim()}>Save</button>
                        <button type="button" onClick={() => setResolving(null)}>Cancel</button>
                      </form>
                    ) : (
                      <button onClick={() => { setResolving(e.id); setNote(''); }}>Resolve</button>
                    )}
                  </td>
                </tr>
              );
            })}
            {data.items.length === 0 && (
              <tr><td colSpan={10} className="muted center">Nothing here.</td></tr>
            )}
          </tbody>
        </table>
        </div>
      )}

      {data.total > PAGE && (
        <div className="pager">
          <button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>← Prev</button>
          <span className="muted">{offset + 1}–{Math.min(offset + PAGE, data.total)} of {data.total}</span>
          <button disabled={offset + PAGE >= data.total} onClick={() => setOffset(offset + PAGE)}>Next →</button>
        </div>
      )}
    </div>
  );
}
