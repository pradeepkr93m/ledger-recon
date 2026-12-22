import { toMinor } from '../../money.ts';
import type { MapResult, RecordType, SettlementAdapter } from './types.ts';

/**
 * Stripe "Balance change from activity – itemized" report
 * (report type balance_change_from_activity.itemized.*).
 * Columns per Stripe's public report documentation; amounts are decimal
 * strings in major units, currency is lower-case, and net = gross - fee.
 * Only the columns used here are required; Stripe's other columns are ignored.
 */
export const STRIPE_COLUMNS = [
  'balance_transaction_id',
  'created_utc',
  'available_on_utc',
  'currency',
  'gross',
  'fee',
  'net',
  'reporting_category',
  'source_id',
  'description',
  'charge_id',
  'payment_intent_id',
  'payment_metadata[order_id]',
] as const;

const CATEGORY: Record<string, RecordType> = {
  charge: 'payment',
  refund: 'refund',
  fee: 'fee',
  payout: 'payout',
};

export const stripeAdapter: SettlementAdapter = {
  psp: 'stripe',
  requiredColumns: ['balance_transaction_id', 'currency', 'gross', 'fee', 'net', 'reporting_category'],
  map(r, lineNo): MapResult {
    const currency = (r.currency ?? '').toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) return { ok: false, reason: `invalid currency "${r.currency}"` };
    let gross: number, fee: number, net: number;
    try {
      gross = toMinor(r.gross ?? '', currency);
      fee = toMinor(r.fee ?? '', currency);
      net = toMinor(r.net ?? '', currency);
    } catch (e) {
      return { ok: false, reason: (e as Error).message };
    }
    if (gross - fee !== net) return { ok: false, reason: 'gross - fee != net' };
    const created = r.created_utc ? new Date(r.created_utc.replace(' ', 'T') + 'Z') : null;
    return {
      ok: true,
      row: {
        lineNo,
        recordType: CATEGORY[r.reporting_category ?? ''] ?? 'other',
        pspReference: r.charge_id || r.source_id || null,
        merchantReference: r['payment_metadata[order_id]'] || null,
        gross,
        fee,
        net,
        currency,
        bookedAt: created && !Number.isNaN(created.getTime()) ? created.toISOString() : null,
      },
    };
  },
};
