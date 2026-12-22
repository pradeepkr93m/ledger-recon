import { describe, expect, it } from 'vitest';
import { adyenAdapter } from '../src/recon/adapters/adyen.ts';
import { stripeAdapter } from '../src/recon/adapters/stripe.ts';

describe('stripe adapter', () => {
  const base = {
    balance_transaction_id: 'txn_1', created_utc: '2026-12-20 10:00:00', currency: 'gbp', gross: '10.00',
    fee: '0.35', net: '9.65', reporting_category: 'charge', source_id: 'ch_1', charge_id: 'ch_1',
    'payment_metadata[order_id]': 'ORD-1',
  };

  it('maps a charge to a payment row in minor units', () => {
    const r = stripeAdapter.map(base, 2);
    expect(r).toEqual({
      ok: true,
      row: {
        lineNo: 2, recordType: 'payment', pspReference: 'ch_1', merchantReference: 'ORD-1',
        gross: 1000, fee: 35, net: 965, currency: 'GBP', bookedAt: '2026-12-20T10:00:00.000Z',
      },
    });
  });

  it('handles zero-decimal currencies', () => {
    const r = stripeAdapter.map({ ...base, currency: 'jpy', gross: '1500', fee: '84', net: '1416' }, 3);
    expect(r.ok && r.row).toMatchObject({ gross: 1500, fee: 84, net: 1416, currency: 'JPY' });
  });

  it('classifies non-charge categories', () => {
    const r = stripeAdapter.map({ ...base, reporting_category: 'refund', gross: '-10.00', fee: '0.00', net: '-10.00' }, 4);
    expect(r.ok && r.row.recordType).toBe('refund');
  });

  it('skips rows whose gross - fee != net', () => {
    expect(stripeAdapter.map({ ...base, net: '9.66' }, 5)).toEqual({ ok: false, reason: 'gross - fee != net' });
  });

  it('skips rows with bad amounts or currency', () => {
    expect(stripeAdapter.map({ ...base, gross: '10.001' }, 6).ok).toBe(false);
    expect(stripeAdapter.map({ ...base, currency: '' }, 7).ok).toBe(false);
  });
});

describe('adyen adapter', () => {
  const base = {
    'Psp Reference': '8815000000000001', 'Merchant Reference': 'ORD-1', 'Creation Date': '2026-12-20 10:00:00',
    Type: 'Settled', 'Gross Currency': 'EUR', 'Gross Debit (GC)': '', 'Gross Credit (GC)': '100.00',
    'Net Currency': 'EUR', 'Net Debit (NC)': '', 'Net Credit (NC)': '98.40', 'Commission (NC)': '0.10',
    'Markup (NC)': '0.30', 'Scheme Fees (NC)': '0.20', 'Interchange (NC)': '1.00',
  };

  it('sums the four fee components and maps Settled to payment', () => {
    const r = adyenAdapter.map(base, 2);
    expect(r.ok && r.row).toMatchObject({
      recordType: 'payment', pspReference: '8815000000000001', gross: 10000, fee: 160, net: 9840, currency: 'EUR',
    });
  });

  it('reads debit columns as negative (refunds)', () => {
    const r = adyenAdapter.map({ ...base, Type: 'Refunded', 'Gross Credit (GC)': '', 'Gross Debit (GC)': '20.00',
      'Net Credit (NC)': '', 'Net Debit (NC)': '20.00', 'Commission (NC)': '', 'Markup (NC)': '',
      'Scheme Fees (NC)': '', 'Interchange (NC)': '' }, 3);
    expect(r.ok && r.row).toMatchObject({ recordType: 'refund', gross: -2000, net: -2000, fee: 0 });
  });

  it('accepts payout lines that only carry a net amount', () => {
    const r = adyenAdapter.map({ ...base, Type: 'MerchantPayout', 'Psp Reference': '', 'Gross Currency': '',
      'Gross Credit (GC)': '', 'Net Credit (NC)': '', 'Net Debit (NC)': '500.00', 'Commission (NC)': '',
      'Markup (NC)': '', 'Scheme Fees (NC)': '', 'Interchange (NC)': '' }, 4);
    expect(r.ok && r.row).toMatchObject({ recordType: 'payout', net: -50000, currency: 'EUR' });
  });

  it('skips FX-converted settlements and inconsistent rows', () => {
    expect(adyenAdapter.map({ ...base, 'Net Currency': 'GBP' }, 5)).toMatchObject({ ok: false });
    expect(adyenAdapter.map({ ...base, 'Net Credit (NC)': '98.41' }, 6)).toMatchObject({ ok: false });
  });
});
