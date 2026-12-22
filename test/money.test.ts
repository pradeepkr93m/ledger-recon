import { describe, expect, it } from 'vitest';
import { fromMinor, toMinor } from '../src/money.ts';

describe('money', () => {
  it('parses decimal strings to minor units without floating point', () => {
    expect(toMinor('12.34', 'GBP')).toBe(1234);
    expect(toMinor('0.1', 'EUR')).toBe(10);
    expect(toMinor('-25.00', 'usd')).toBe(-2500);
    expect(toMinor('1,234.50', 'GBP')).toBe(123450);
    expect(toMinor('1.005', 'KWD')).toBe(1005);
    expect(toMinor('4500', 'JPY')).toBe(4500);
    // 1.1 + 2.2 style float error would give 330.00000000000006
    expect(toMinor('3.30', 'GBP')).toBe(330);
  });

  it('rejects malformed amounts and excess precision', () => {
    expect(() => toMinor('', 'GBP')).toThrow();
    expect(() => toMinor('abc', 'GBP')).toThrow();
    expect(() => toMinor('1.234', 'GBP')).toThrow(/decimals/);
    expect(() => toMinor('10.5', 'JPY')).toThrow(/decimals/);
    expect(toMinor('10.50', 'GBP')).toBe(1050);
    expect(toMinor('10.0', 'JPY')).toBe(10); // trailing zeros are fine
  });

  it('formats minor units back to decimal strings', () => {
    expect(fromMinor(1234, 'GBP')).toBe('12.34');
    expect(fromMinor(5, 'GBP')).toBe('0.05');
    expect(fromMinor(-2500, 'USD')).toBe('-25.00');
    expect(fromMinor(4500, 'JPY')).toBe('4500');
    expect(fromMinor(1005, 'KWD')).toBe('1.005');
  });
});
