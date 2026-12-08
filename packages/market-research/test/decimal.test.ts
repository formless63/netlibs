import { describe, expect, it } from 'bun:test';

import { canonicalJson, MarketResearchError } from '../src/index.ts';
import { add, compare, divide, formatDecimal, midpoint, parseDecimal } from '../src/decimal.ts';

const d = (value: string) => parseDecimal(value)!;

describe('exact decimals', () => {
  it('accepts only plain non-negative decimal strings', () => {
    for (const bad of ['', '-1', '1e3', '01', '1,000', ' 1', '1.', '.5', 'NaN', '1.0000000000001']) {
      expect(parseDecimal(bad)).toBeNull();
    }
    expect(formatDecimal(d('0.50'))).toBe('0.50');
    expect(formatDecimal(d('1234'))).toBe('1234');
  });

  it('stays exact far beyond 2^53', () => {
    const big = '90071992547409930.07';
    expect(formatDecimal(add(d(big), d('0.01')))).toBe('90071992547409930.08');
    expect(compare(d('9007199254740993'), d('9007199254740992.99'))).toBe(1);
    expect(formatDecimal(midpoint(d('123456789012345678901234.00'), d('123456789012345678901234.01')))).toBe(
      '123456789012345678901234.005',
    );
  });

  it('takes exact midpoints with no rounding', () => {
    expect(formatDecimal(midpoint(d('10.00'), d('30.00')))).toBe('20.00');
    expect(formatDecimal(midpoint(d('10.01'), d('10.02')))).toBe('10.015');
    expect(formatDecimal(midpoint(d('1'), d('2')))).toBe('1.5');
    expect(compare(d('1.50'), d('1.5'))).toBe(0);
  });

  it('divides exactly when it can and rounds half up at max(scale, 2) + 6 places when it cannot', () => {
    expect(divide(d('10.00'), 4n)).toEqual({ value: d('2.50'), exact: true });
    expect(divide(d('10.00'), 16n)).toEqual({ value: d('0.625'), exact: true });
    expect(divide(d('10.00'), 3n)).toEqual({ value: d('3.33333333'), exact: false });
    expect(divide(d('20'), 3n)).toEqual({ value: d('6.66666667'), exact: false });
    expect(() => divide(d('1'), 0n)).toThrow(RangeError);
  });

  it('never turns a positive amount into zero', () => {
    expect(divide(d('1'), 1_000_000n)).toEqual({ value: d('0.000001'), exact: true });
    expect(divide(d('1'), 999_999n)).toEqual({ value: d('0.00000100'), exact: false });
    const tiny = divide(d('0.000000000001'), 999_999n);
    expect(tiny.value.units > 0n).toBe(true);
    expect(formatDecimal(divide(d('0.01'), 1_000_000n).value)).toBe('0.00000001');
  });
});

describe('canonical JSON', () => {
  it('sorts keys by code unit, drops undefined members and refuses non-JSON values with its own error', () => {
    expect(canonicalJson({ b: 1, a: [1, undefined, 'x'], Z: { y: undefined, x: true } })).toBe('{"Z":{"x":true},"a":[1,null,"x"],"b":1}');
    expect(canonicalJson({ é: 1, z: 2 })).toBe('{"z":2,"é":1}');
    expect(canonicalJson(Object.assign(Object.create(null), { a: 1 }))).toBe('{"a":1}');
    for (const bad of [
      { a: Number.NaN },
      { a: '\ud800' },
      { '\udc00': 1 },
      { a: 1n },
      { a: new Date(0) },
      { a: new Map([[1, 2]]) },
      { a: new (class Point {})() },
      { a: () => 1 },
    ]) {
      expect(() => canonicalJson(bad)).toThrow(MarketResearchError);
    }
    let deep: unknown = 1;
    for (let level = 0; level < 300; level += 1) deep = [deep];
    expect(() => canonicalJson(deep)).toThrow(MarketResearchError);
  });
});
