import { toMinor } from '../../money.ts';
import type { MapResult, RecordType, SettlementAdapter } from './types.ts';

/**
 * Adyen "Settlement details report" (settlement_detail_report_batch_N.csv).
 * Columns per Adyen's public report documentation. Amounts are decimal strings
 * in major units, split into Debit/Credit columns; GC = gross currency,
 * NC = net currency. Fees are Commission + Markup + Scheme Fees + Interchange.
 */
export const ADYEN_COLUMNS = [
  'Company Account',
  'Merchant Account',
  'Psp Reference',
  'Merchant Reference',
  'Payment Method',
  'Creation Date',
  'TimeZone',
  'Type',
  'Modification Reference',
  'Gross Currency',
  'Gross Debit (GC)',
  'Gross Credit (GC)',
  'Exchange Rate',
  'Net Currency',
  'Net Debit (NC)',
  'Net Credit (NC)',
  'Commission (NC)',
  'Markup (NC)',
  'Scheme Fees (NC)',
  'Interchange (NC)',
  'Payment Method Variant',
  'Modification Merchant Reference',
  'Batch Number',
] as const;

const TYPES: Record<string, RecordType> = {
  Settled: 'payment',
  SettledBulk: 'payment',
  Refunded: 'refund',
  RefundedBulk: 'refund',
  Fee: 'fee',
  MiscCosts: 'fee',
  MerchantPayout: 'payout',
};

const amt = (v: string | undefined, currency: string) => (v && v.trim() !== '' ? toMinor(v, currency) : 0);

export const adyenAdapter: SettlementAdapter = {
  psp: 'adyen',
  requiredColumns: ['Psp Reference', 'Type', 'Gross Currency', 'Gross Debit (GC)', 'Gross Credit (GC)',
    'Net Currency', 'Net Debit (NC)', 'Net Credit (NC)'],
  map(r, lineNo): MapResult {
    const gc = (r['Gross Currency'] ?? '').toUpperCase();
    const nc = (r['Net Currency'] ?? '').toUpperCase() || gc;
    const recordType = TYPES[r.Type ?? ''] ?? 'other';
    if (!/^[A-Z]{3}$/.test(gc)) {
      // Payout and fee lines often carry only a net amount.
      if (recordType === 'payment' || recordType === 'refund' || !/^[A-Z]{3}$/.test(nc)) {
        return { ok: false, reason: `invalid currency "${r['Gross Currency']}"` };
      }
    }
    const currency = /^[A-Z]{3}$/.test(gc) ? gc : nc;
    if (nc !== currency) {
      // Converted settlements need FX accounts in the ledger; out of scope.
      return { ok: false, reason: `FX settlement ${currency}->${nc} not supported` };
    }
    let gross: number, net: number, fee: number;
    try {
      gross = amt(r['Gross Credit (GC)'], currency) - amt(r['Gross Debit (GC)'], currency);
      net = amt(r['Net Credit (NC)'], nc) - amt(r['Net Debit (NC)'], nc);
      fee = amt(r['Commission (NC)'], nc) + amt(r['Markup (NC)'], nc) +
        amt(r['Scheme Fees (NC)'], nc) + amt(r['Interchange (NC)'], nc);
    } catch (e) {
      return { ok: false, reason: (e as Error).message };
    }
    if ((recordType === 'payment' || recordType === 'refund') && gross - fee !== net) {
      return { ok: false, reason: 'gross - fees != net' };
    }
    const created = r['Creation Date'] ? new Date(r['Creation Date'].replace(' ', 'T') + 'Z') : null;
    return {
      ok: true,
      row: {
        lineNo,
        recordType,
        pspReference: r['Psp Reference'] || null,
        merchantReference: r['Merchant Reference'] || null,
        gross,
        fee,
        net,
        currency,
        bookedAt: created && !Number.isNaN(created.getTime()) ? created.toISOString() : null,
      },
    };
  },
};
