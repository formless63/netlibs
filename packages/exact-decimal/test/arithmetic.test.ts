import { describe, expect, it } from 'bun:test';
import fc from 'fast-check';

import {
  MAX_SCALE,
  ROUNDING_MODES,
  addDecimals,
  compareDecimals,
  decimalGrammar,
  divideExact,
  divideRounded,
  divideUnits,
  formatDecimal,
  formatUnits,
  midpoint,
  pow10,
  rescaleExact,
  roundUnits,
  sumDecimals,
  trimDecimal,
  type RoundingMode
} from '../src/index.ts';

const grammar = decimalGrammar({ signed: true });
const d = (value: string) => grammar.parse(value)!;

describe('strings and minor units', () => {
  it('round-trips every amount at every scale', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: -(10n ** 30n) + 1n, max: 10n ** 30n - 1n }), fc.integer({ min: 0, max: 12 }), (units, scale) => {
        const text = formatUnits(units, scale);
        expect(d(text)).toEqual({ units, scale });
        expect(rescaleExact(d(text), scale)).toBe(units);
      })
    );
  });

  it('pads small amounts and has no negative zero', () => {
    expect(formatUnits(5n, 2)).toBe('0.05');
    expect(formatUnits(-5n, 2)).toBe('-0.05');
    expect(formatUnits(-1200n, 0)).toBe('-1200');
    expect(formatDecimal(d('-0.00'))).toBe('0.00');
  });

  it('changes scale only when no digit is lost', () => {
    expect(rescaleExact(d('12.5'), 2)).toBe(1250n);
    expect(rescaleExact(d('12.500'), 2)).toBe(1250n);
    expect(rescaleExact(d('12.505'), 2)).toBeNull();
    expect(rescaleExact(d('-0.001'), 2)).toBeNull();
  });

  it('refuses a scale that is negative, fractional or beyond the limit', () => {
    for (const scale of [-1, 1.5, Number.NaN, Infinity, MAX_SCALE + 1]) {
      expect(() => pow10(scale)).toThrow(RangeError);
      expect(() => formatUnits(1n, scale)).toThrow(RangeError);
    }
    expect(() => rescaleExact(d('1'), MAX_SCALE + 1)).toThrow(RangeError);
    expect(pow10(MAX_SCALE).toString()).toHaveLength(MAX_SCALE + 1);
  });
});

describe('rounding', () => {
  // Tenths rounded to units.
  const table: Record<RoundingMode, [number, string][]> = {
    'half-up': [[14, '1'], [15, '2'], [25, '3'], [26, '3'], [-14, '-1'], [-15, '-2'], [-25, '-3'], [-26, '-3']],
    'half-even': [[14, '1'], [15, '2'], [25, '2'], [26, '3'], [-14, '-1'], [-15, '-2'], [-25, '-2'], [-26, '-3']],
    'half-down': [[14, '1'], [15, '1'], [25, '2'], [26, '3'], [-14, '-1'], [-15, '-1'], [-25, '-2'], [-26, '-3']],
    up: [[11, '2'], [15, '2'], [20, '2'], [-11, '-2'], [-15, '-2'], [-20, '-2']],
    down: [[19, '1'], [15, '1'], [20, '2'], [-19, '-1'], [-15, '-1'], [-20, '-2']],
    ceiling: [[11, '2'], [15, '2'], [20, '2'], [-19, '-1'], [-15, '-1'], [-20, '-2']],
    floor: [[19, '1'], [15, '1'], [20, '2'], [-11, '-2'], [-15, '-2'], [-20, '-2']]
  };

  for (const mode of ROUNDING_MODES) {
    it(`${mode}: ties, neighbours, exact values and negatives`, () => {
      for (const [tenths, expected] of table[mode]) {
        expect([tenths, roundUnits(BigInt(tenths), 1, 0, mode).toString()]).toEqual([tenths, expected]);
        // The sign of the denominator does not matter.
        expect(divideUnits(BigInt(-tenths), -10n, mode).toString()).toBe(expected);
      }
      expect(roundUnits(-5n, 1, 3, mode)).toBe(-500n);
    });
  }

  it('stays within one unit, and within half a unit for the nearest modes', () => {
    fc.assert(
      fc.property(fc.bigInt(), fc.bigInt({ min: 1n, max: 10n ** 20n }), fc.constantFrom(...ROUNDING_MODES), (n, den, mode) => {
        const off = divideUnits(n, den, mode) * den - n;
        const size = off < 0n ? -off : off;
        expect(size < den).toBe(true);
        if (mode.startsWith('half')) expect(size * 2n <= den).toBe(true);
      })
    );
  });

  it('refuses a zero denominator and an unknown mode', () => {
    expect(() => divideUnits(1n, 0n, 'half-up')).toThrow(RangeError);
    expect(() => divideUnits(1n, 3n, 'nearest' as RoundingMode)).toThrow(RangeError);
  });
});

describe('arithmetic', () => {
  it('stays exact beyond 2^53 and across scales', () => {
    expect(formatDecimal(addDecimals(d('90071992547409930.07'), d('-0.015')))).toBe('90071992547409930.055');
    expect(compareDecimals(d('9007199254740993'), d('9007199254740992.99'))).toBe(1);
    expect(compareDecimals(d('-1.50'), d('-1.5'))).toBe(0);
    expect(compareDecimals(d('-2'), d('-1.5'))).toBe(-1);
    expect(formatDecimal(sumDecimals([d('1.5'), d('-0.25'), d('2')]))).toBe('3.25');
    expect(formatDecimal(sumDecimals([], 2))).toBe('0.00');
    expect(formatDecimal(trimDecimal(d('12.5000'), 2))).toBe('12.50');
    expect(formatDecimal(trimDecimal(d('100'), 0))).toBe('100');
  });

  it('takes midpoints without rounding', () => {
    expect(formatDecimal(midpoint(d('10.00'), d('30.00')))).toBe('20.00');
    expect(formatDecimal(midpoint(d('10.01'), d('10.02')))).toBe('10.015');
    expect(formatDecimal(midpoint(d('-0.01'), d('0.02')))).toBe('0.005');
  });
});

describe('quotients', () => {
  it('returns an exact quotient with the fewest places, or null', () => {
    const options = { minScale: 2, maxScale: 6 };
    expect(divideExact(d('45.00'), d('2'), options)).toEqual(d('22.50'));
    expect(divideExact(d('-10'), d('0.16'), options)).toEqual(d('-62.50'));
    expect(divideExact(d('10'), d('16'), options)).toEqual(d('0.625'));
    expect(divideExact(d('10'), d('3'), options)).toBeNull();
    // `minScale` pads; it does not allow more places than `maxScale`.
    expect(divideExact(d('1.00000001'), d('1'), { minScale: 8, maxScale: 6 })).toBeNull();
    expect(() => divideExact(d('1'), d('0.00'), options)).toThrow(RangeError);
  });

  it('rounds only when it must, and says so', () => {
    const options = { minScale: 2, maxScale: 4, rounding: 'half-up' as const };
    expect(divideRounded(d('10.00'), d('4'), options)).toEqual({ value: d('2.50'), exact: true });
    expect(divideRounded(d('20'), d('3'), options)).toEqual({ value: d('6.6667'), exact: false });
    expect(divideRounded(d('-20'), d('3'), { ...options, rounding: 'floor' })).toEqual({ value: d('-6.6667'), exact: false });
  });

  it('keeps a non-zero quotient from becoming zero when asked', () => {
    const options = { minScale: 0, maxScale: 2, rounding: 'half-up' as const };
    expect(divideRounded(d('1'), d('30000'), options)).toEqual({ value: d('0.00'), exact: false });
    expect(divideRounded(d('1'), d('30000'), { ...options, keepNonZero: true })).toEqual({ value: d('0.00003'), exact: false });
    expect(divideRounded(d('0'), d('3'), { ...options, keepNonZero: true })).toEqual({ value: d('0'), exact: true });
  });
});
