// Amounts are integers in minor units. PSP reports use decimal strings in major
// units ("12.34"), so parsing must never go through floating point.

const EXPONENTS: Record<string, number> = {
  // ISO 4217 zero-decimal currencies commonly seen in card settlement.
  BIF: 0, CLP: 0, DJF: 0, GNF: 0, ISK: 0, JPY: 0, KMF: 0, KRW: 0, PYG: 0,
  RWF: 0, UGX: 0, VND: 0, VUV: 0, XAF: 0, XOF: 0, XPF: 0,
  // Three-decimal currencies.
  BHD: 3, JOD: 3, KWD: 3, OMR: 3, TND: 3,
};

export function exponent(currency: string): number {
  return EXPONENTS[currency.toUpperCase()] ?? 2;
}

/** "1,234.5" in GBP -> 123450. Throws on malformed input or too many decimals. */
export function toMinor(value: string, currency: string): number {
  const s = value.trim().replace(/,/g, '');
  const m = /^([+-])?(\d*)(?:\.(\d*))?$/.exec(s);
  if (!m || (m[2] === '' && (m[3] ?? '') === '')) {
    throw new Error(`invalid amount "${value}"`);
  }
  const exp = exponent(currency);
  const frac = (m[3] ?? '').replace(/0+$/, '');
  if (frac.length > exp) {
    throw new Error(`amount "${value}" has more than ${exp} decimals for ${currency}`);
  }
  const minor = Number((m[2] || '0') + frac.padEnd(exp, '0'));
  if (!Number.isSafeInteger(minor)) throw new Error(`amount "${value}" out of range`);
  return m[1] === '-' ? -minor : minor;
}

/** 123450 in GBP -> "1234.50". */
export function fromMinor(minor: number, currency: string): string {
  const exp = exponent(currency);
  const sign = minor < 0 ? '-' : '';
  const digits = String(Math.abs(minor)).padStart(exp + 1, '0');
  return exp === 0 ? sign + digits : `${sign}${digits.slice(0, -exp)}.${digits.slice(-exp)}`;
}
