export type Psp = 'stripe' | 'adyen';
export type RecordType = 'payment' | 'refund' | 'fee' | 'payout' | 'other';

/** One settlement line in PSP-neutral form. Amounts are signed minor units. */
export interface SettlementRow {
  lineNo: number;
  recordType: RecordType;
  pspReference: string | null;
  merchantReference: string | null;
  gross: number;
  fee: number;
  net: number;
  currency: string;
  bookedAt: string | null; // ISO-8601
}

export type MapResult = { ok: true; row: SettlementRow } | { ok: false; reason: string };

export interface SettlementAdapter {
  psp: Psp;
  /** Columns that must be present in the header row. */
  requiredColumns: readonly string[];
  map(record: Record<string, string>, lineNo: number): MapResult;
}
